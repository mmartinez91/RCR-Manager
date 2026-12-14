#include "config_http.h"
#include "config_link.h"
#include "config.h"
#include "settings.h"
#include "node_info.h"
#include "mesh_node.h"
#include "display_ui.h"
#include "firmware_version.h"
#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <ESPmDNS.h>

// =====================================================================
// Transporte HTTP del enlace de configuracion
//
// Dos caminos, y el mismo motor detras (src/config_link.cpp):
//
//   1. LAN existente. El nodo publica mDNS (_rcr._tcp) para que la app lo
//      encuentre sin teclear IPs.
//   2. AP propio del nodo, a demanda, en 192.168.4.1.
//
// El servidor solo se levanta cuando hay red, y se cae cuando no la hay: un
// socket escuchando en un nodo sin red no aporta nada y consume RAM.
// =====================================================================

namespace cfghttp {
namespace {

WebServer server(80);
bool     g_running = false;
bool     g_mdns    = false;
uint32_t g_lastCheck = 0;
uint32_t g_requests  = 0;

// Buffers fuera de la pila: 4 KB de respuesta no caben comodos en el stack
// de la tarea de Arduino.
char g_resp[cfglink::RESP_MAX + 1];

void handleRpc() {
    if (!server.hasArg("plain")) {
        server.send(400, "application/json",
                    "{\"ok\":false,\"err\":\"badjson\"}");
        return;
    }
    const String& body = server.arg("plain");
    if (body.length() > cfglink::REQ_MAX) {
        // 413 reservado para cuerpo excesivo, como dice el contrato
        server.send(413, "application/json",
                    "{\"ok\":false,\"err\":\"toobig\"}");
        return;
    }

    // La sesion viaja en cabecera en HTTP (en BLE va ligada a la conexion)
    String sess = server.header("X-RCR-Session");
    cfglink::handle(body.c_str(), body.length(), g_resp, sizeof(g_resp),
                    cfglink::VIA_HTTP,
                    sess.length() ? sess.c_str() : nullptr);
    g_requests++;
    // 200 siempre que el JSON sea valido, incluso con ok:false: los errores
    // del protocolo se leen en el cuerpo, no en el codigo HTTP.
    server.send(200, "application/json", g_resp);

    if (cfglink::consumeRebootRequest()) {
        Serial.println("[http] reinicio pedido por la app");
        delay(200);            // que salga el paquete de respuesta
        ESP.restart();
    }
}

// Escapado para contexto HTML. El nombre del nodo lo pone el tecnico desde la
// app y el contrato lo admite como texto libre, asi que un nombre con < o >
// se colaba tal cual en esta pagina: dos veces, ademas, en el <title> y en el
// <h2>. Se escapa en el SUMIDERO y no filtrando setName(), porque el problema
// es de esta pagina y no del campo: estrechar el campo cambiaria el contrato
// con la app para arreglar algo que solo ocurre aqui.
static void htmlEsc(char* dst, size_t cap, const char* src) {
    if (cap == 0) return;
    size_t o = 0;
    for (size_t i = 0; src[i] != '\0'; ++i) {
        const char* rep = nullptr;
        switch (src[i]) {
            case '&':  rep = "&amp;";  break;
            case '<':  rep = "&lt;";   break;
            case '>':  rep = "&gt;";   break;
            case '"':  rep = "&quot;"; break;
            case '\'': rep = "&#39;";  break;
            default:   break;
        }
        if (rep) {
            const size_t n = strlen(rep);
            if (o + n >= cap) break;      // no cabe entero: se corta antes
            memcpy(dst + o, rep, n);
            o += n;
        } else {
            if (o + 1 >= cap) break;
            dst[o++] = src[i];
        }
    }
    dst[o] = '\0';
}

// Pagina minima, para un navegador de emergencia cuando no hay app a mano.
// No permite escribir nada: para eso esta el protocolo autenticado.
void handleRoot() {
    // 900 y no 760: el nombre escapado ocupa hasta 6 veces mas y aparece dos
    // veces, y una pagina truncada por snprintf no rompe nada pero queda a
    // medias justo cuando se consulta por una averia.
    char page[900];
    const uint32_t now = millis();
    // settings.h declara name[16], y el peor caso es cada caracter convertido
    // en "&quot;" (6 bytes). Con margen para el nombre derivado del rol.
    char nombre[6 * 24 + 1];
    htmlEsc(nombre, sizeof(nombre), Settings.displayName());
    snprintf(page, sizeof(page),
        "<!doctype html><meta name=viewport content='width=device-width'>"
        "<title>RCR %s</title>"
        "<body style='font-family:sans-serif;max-width:30em;margin:2em auto'>"
        "<h2>RCR %s</h2>"
        "<p>nodo %u &middot; rol %s &middot; proto %u &middot; fw %s</p>"
        "<p>actualizacion: USB/flasher &middot; OTA deshabilitada</p>"
        "<p>en pie %lu min &middot; bateria %u%% &middot; vecinos %u</p>"
        "<p>posicion: %s</p>"
        "<p style='color:#666'>Esta pagina es solo informativa. La "
        "configuracion se hace desde la app movil, que se autentica con el "
        "codigo de emparejamiento del nodo.</p></body>",
        nombre, nombre,
        Settings.v.nodeId, Settings.roleName(), 1u, RCR_FW_VERSION,
        (unsigned long)(now / 60000UL), Ui.host.batteryPct,
        Mesh.neighborCount(now),
        NodeInfo.hasFix() ? "fijada" : "SIN FIJAR");
    server.send(200, "text/html", page);
}

void startMdns() {
    if (g_mdns) return;
    char host[24];
    snprintf(host, sizeof(host), "rcr-%s%u", Settings.roleName(), Settings.v.nodeId);
    for (char* p = host; *p; ++p) *p = (char)tolower((unsigned char)*p);
    if (!MDNS.begin(host)) return;
    MDNS.addService("rcr", "tcp", 80);
    MDNS.addServiceTxt("rcr", "tcp", "id", String(Settings.v.nodeId));
    MDNS.addServiceTxt("rcr", "tcp", "role", Settings.roleName());
    MDNS.addServiceTxt("rcr", "tcp", "proto", "1");
    MDNS.addServiceTxt("rcr", "tcp", "name", Settings.displayName());
    g_mdns = true;
    Serial.printf("[http] mDNS: %s.local (servicio _rcr._tcp)\n", host);
}

void startServer() {
    if (g_running) return;
    // collectHeaders es imprescindible: sin esto la cabecera de sesion no se
    // guarda y todas las peticiones responderian auth.
    static const char* headers[] = { "X-RCR-Session" };
    server.collectHeaders(headers, 1);
    server.on("/rpc", HTTP_POST, handleRpc);
    server.on("/", HTTP_GET, handleRoot);
    server.onNotFound([]() { server.send(404, "text/plain", "no"); });
    server.begin();
    g_running = true;
    Serial.println("[http] servidor de configuracion escuchando en el puerto 80");
    startMdns();
}

void stopServer() {
    if (!g_running) return;
    server.stop();
    g_running = false;
    Serial.println("[http] servidor detenido (sin red)");
}

} // namespace

void loop(uint32_t now) {
    // Se comprueba el estado de la red una vez por segundo: levantar o tirar
    // el servidor en cada vuelta seria absurdo.
    if ((uint32_t)(now - g_lastCheck) > 1000UL) {
        g_lastCheck = now;
        // Estado REAL de la radio, no la intencion configurada: si se mira la
        // intencion, girar el ajuste a "AP propio" en el menu (que a
        // proposito no aplica nada) levantaria el servidor y el mDNS
        // anunciando un nodo inalcanzable.
        const uint8_t mode = Settings.activeWifiMode();
        const bool haveNet = (mode == RCR_WIFI_AP) ||
                             (mode == RCR_WIFI_CLIENT && WiFi.isConnected());
        if (haveNet && !g_running)  startServer();
        if (!haveNet && g_running)  stopServer();
    }
    if (g_running) server.handleClient();
}

bool running() { return g_running; }
uint32_t requests() { return g_requests; }

} // namespace cfghttp
