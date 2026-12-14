#include "config_link.h"
#include "data_node.h"
#include <esp_mac.h>
#include "config.h"
#include "settings.h"
#include "node_info.h"
#include "mesh_crypto.h"
#include "mesh_node.h"
#include "mesh_radio.h"
#include "display_ui.h"
#include "remote_access.h"
#include "firmware_version.h"
#include <Arduino.h>
#include <ArduinoJson.h>
#include <WiFi.h>
#include <string.h>

// Los dos se incluyen siempre: con un solo firmware, cualquier nodo puede
// pasar a ser camara o router sin recompilar.
#include "camera_link.h"
#include "uplink.h"

// Definida en main.cpp
extern void uiStartBeacon();

namespace cfglink {
namespace {

// --- version del protocolo del enlace (independiente de RCR_VERSION) ---
constexpr uint8_t  PROTO      = 1;
constexpr uint8_t  MAX_FAILS  = 5;
constexpr uint32_t LOCK_MS    = 300000;   // 300 s
// La sesion caduca por INACTIVIDAD, no en absoluto. Antes eran 600 s desde
// la autenticacion: una puesta en marcha real (subir al poste, medir azimut
// con la brujula, teclear notas) pasa de largo, y la app se encontraba con un
// auth a mitad de la faena. Cada operacion que exige sesion la renueva.
constexpr uint32_t SESSION_IDLE_MS = 600000;   // ttlS = 600 sin usarse
// Tope absoluto, por higiene: una sesion renovable sin fin es una sesion
// eterna. Cuatro horas cubren cualquier jornada en un poste.
constexpr uint32_t SESSION_MAX_MS  = 4UL * 3600UL * 1000UL;

uint8_t  g_configKey[16] = {0};
char     g_code[40]      = {0};
bool     g_hasKey        = false;
char     g_codeHalf[2][20] = {{0}, {0}};

uint8_t  g_chal[8]     = {0};
bool     g_chalValid   = false;

char     g_session[33] = {0};
uint32_t g_sessionUntil = 0;    // caducidad por inactividad
uint32_t g_sessionStart = 0;    // para el tope absoluto
uint8_t  g_sessionVia  = VIA_HTTP;
// Numero de conexion BLE. La sesion abierta por BLE guarda el numero que
// habia al abrirse; si cambia, deja de valer. Asi la sesion muere con la
// conexion por construccion, no porque alguien se acuerde de cerrarla.
uint32_t g_bleConn     = 0;
uint32_t g_sessionConn = 0;

uint8_t  g_fails       = 0;

// Bloqueo por intentos fallidos. El plazo se lleva con un flag PROPIO en
// lugar de usar el 0 como centinela de "no bloqueado": con el centinela,
// "(int32_t)(now - 0) < 0" pasa a ser cierto en cuanto millis() supera
// 0x7FFFFFFF (~24,86 dias en pie), y a partir de ahi auth y enroll
// respondian "locked" indefinidamente hasta reiniciar el nodo. Es decir: el
// enlace de configuracion se cerraba solo en el equipo que mas tiempo lleva
// instalado, que es justo el que necesitas poder tocar.
bool     g_locked      = false;
uint32_t g_lockedUntil = 0;

bool lockActive(uint32_t now) {
    if (!g_locked) return false;
    if ((int32_t)(now - g_lockedUntil) < 0) return true;
    g_locked = false;          // el plazo ha vencido
    return false;
}

void lockFor(uint32_t now, uint32_t ms) {
    g_locked      = true;
    g_lockedUntil = now + ms;
}

// El plazo del acceso remoto y el override del modo de red viven en
// remote_access.cpp: aqui solo se consultan.
bool     g_rebootPending = false;

void toHex(const uint8_t* in, size_t n, char* out) {
    static const char H[] = "0123456789ABCDEF";
    for (size_t i = 0; i < n; ++i) {
        out[i * 2]     = H[in[i] >> 4];
        out[i * 2 + 1] = H[in[i] & 0x0F];
    }
    out[n * 2] = 0;
}

bool fromHex(const char* in, uint8_t* out, size_t n) {
    for (size_t i = 0; i < n; ++i) {
        uint8_t v = 0;
        for (uint8_t k = 0; k < 2; ++k) {
            const char c = in[i * 2 + k];
            uint8_t d;
            if      (c >= '0' && c <= '9') d = (uint8_t)(c - '0');
            else if (c >= 'a' && c <= 'f') d = (uint8_t)(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') d = (uint8_t)(c - 'A' + 10);
            else return false;
            v = (uint8_t)((v << 4) | d);
        }
        out[i] = v;
    }
    return true;
}

// Respuesta de error minima, sin montar un JsonDocument: se usa tambien
// cuando el problema es que el JSON de entrada no se pudo ni parsear.
size_t fail(char* out, size_t cap, long rid, const char* err,
            const char* detail = nullptr) {
    if (detail) {
        return (size_t)snprintf(out, cap,
            "{\"rid\":%ld,\"ok\":false,\"err\":\"%s\",\"detail\":\"%s\"}",
            rid, err, detail);
    }
    return (size_t)snprintf(out, cap,
        "{\"rid\":%ld,\"ok\":false,\"err\":\"%s\"}", rid, err);
}

bool sessionValid(const char* sessionHex, uint8_t via, uint32_t now) {
    if (g_session[0] == 0) return false;
    if ((int32_t)(now - g_sessionUntil) >= 0) return false;
    if ((uint32_t)(now - g_sessionStart) > SESSION_MAX_MS) return false;
    if (via == VIA_BLE) {
        // Misma conexion, no solo mismo transporte
        return (g_sessionVia == VIA_BLE) && (g_sessionConn == g_bleConn);
    }
    // La rama HTTP tambien queda atada a SU transporte, simetrica a la de
    // arriba. Antes solo comparaba el token, asi que una sesion abierta por
    // BLE valia igual por HTTP: la sesion BLE muere con la conexion por
    // construccion, pero ese token seguia sirviendo por el AP y se saltaba
    // esa garantia entera.
    return (g_sessionVia == VIA_HTTP) && (sessionHex != nullptr) &&
           strcmp(sessionHex, g_session) == 0;
}

const char* roleName() {
    return Settings.roleName();
}

// --- bloques de lectura ----------------------------------------------
void fillStatus(JsonObject o) {
    const uint32_t now = millis();
    const MeshStats& st = Mesh.stats();
    o["id"]        = Settings.v.nodeId;
    o["role"]      = Settings.role();
    o["roleName"]  = roleName();
    o["name"]      = Settings.displayName();
    o["fw"]        = RCR_FW_VERSION;
    o["proto"]     = PROTO;
    o["rcrVersion"] = RCR_VERSION;
    o["uptimeMin"] = now / 60000UL;
    o["bootCount"] = Ui.host.bootCount;
    o["resetReason"] = Ui.host.resetReason;
    o["crashStreak"] = Ui.host.crashStreak;
    o["safeMode"]  = Ui.host.safeMode;
    o["batteryPct"] = Ui.host.batteryPct;
    o["batteryMv"] = Ui.host.batteryMv;
    o["dutyPermille"]   = Mesh.duty().usedPermille(now);
    o["dutyRemainingS"] = Mesh.duty().remainingSeconds(now);
    o["neighbors"] = Mesh.neighborCount(now);
    o["rxValid"]   = st.rxValid;
    o["txCount"]   = Radio.txCount;
    o["lastRssiDbm"] = (int)(Mesh.lastRx().valid ? Mesh.lastRx().rssi : 0);
    o["alarmMask"] = Mesh.alarmMask();
    o["camRelayMask"] = Ui.host.camRelayMask;
    // 0 en un nodo que no es camara. Ojo: 0 tambien es lo que envia una
    // camara con las cuatro caidas, y por eso enroll() rechaza el rol camara
    // con 0 camaras cableadas: si no, la central no podria distinguir "no
    // aplica" de "todas muertas".
    o["camOnlineMask"] = Settings.isRole(ROLE_CAMERA) ? Camera.onlineMask() : 0;
    o["cameras"]     = Settings.camCount();
    o["netId"]      = Settings.netFingerprint();
    o["netName"]    = Settings.v.netName;
    o["queueDepth"] = Mesh.queueDepth();
    o["heapFreeKb"] = ESP.getFreeHeap() / 1024;

    // Ultima lectura de camara, para que act:probeCamera pueda ser ASINCRONA:
    // encola y contesta al momento, y el resultado se recoge aqui. Antes la
    // accion hacia el GET HTTP en el hilo de loop(), parando el bucle de radio
    // varios segundos con una camara muda.
    if (Ui.host.isapiValid) {
        JsonObject i = o["isapi"].to<JsonObject>();
        i["cam"]       = Ui.host.isapiCam;
        i["pixelX"]    = Ui.host.isapiPixelX;
        i["pixelY"]    = Ui.host.isapiPixelY;
        i["tempC"]     = serialized(String(Ui.host.isapiTempDeci / 10.0, 1));
        i["latencyMs"] = Ui.host.isapiLatency;
        i["ageMs"]     = (uint32_t)(millis() - Ui.host.isapiAtMs);
    }

    // Reenvios: tramas autenticas descartadas por viejas. Si esto sube sin que
    // nadie este de pruebas, alguien esta reproduciendo trafico grabado.
    o["rxStale"]    = st.rxStale;
    // Contadores anti-reuso que no se han podido persistir. Distinto de 0
    // significa que este nodo no garantiza la unicidad de sus msgId.
    o["nvsFails"]   = st.nvsWriteFails;
}

void fillSettings(JsonObject o) {
    o["nodeId"]      = Settings.v.nodeId;
    o["name"]        = Settings.v.name;
    o["role"]        = Settings.role();
    o["cameras"]     = Settings.camCount();
    o["wifiMode"]    = Settings.v.wifiMode;
    o["ssid"]        = Settings.v.ssid;
    o["helloMs"]     = Settings.v.helloIntervalMs;
    o["telemMs"]     = Settings.v.telemetryMs;
    o["txPowerDbm"]  = Settings.v.txPowerDbm;
    o["lbt"]         = Settings.v.useLbt;
    o["rotateMs"]    = Settings.v.autoRotateMs;
    o["contrast"]    = Settings.v.contrast;
    o["gestShortMs"] = Settings.v.gestShortMs;
    o["gestPairMs"]  = Settings.v.gestPairMs;
    o["ttl"]         = Settings.v.ttl;
    o["bleOn"]       = Settings.v.bleOn;
}

// Red de malla: nombre y huella. La huella permite ver de un vistazo en la
// lista de la app que los seis nodos estan en la MISMA red, sin ensenar la
// clave. Es lo que delata el nodo que se quedo en la red vieja.
void fillMesh(JsonObject o) {
    o["netName"]   = Settings.v.netName;
    o["netId"]     = Settings.netFingerprint();
    o["customKey"] = Settings.hasCustomMeshKey();
    o["kdf"]       = "PBKDF2-HMAC-SHA256";
    o["kdfIters"]  = 10000;
    o["kdfSalt"]   = "RCR-MESH:<netName>";
}

void fillSite(JsonObject o) {
    const SiteInfo& s = NodeInfo.site;
    o["lat"]        = serialized(String(NodeInfo.lat(), 7));
    o["lon"]        = serialized(String(NodeInfo.lon(), 7));
    o["altM"]       = s.altM;
    o["towerM"]     = serialized(String(s.towerCm / 100.0, 2));
    o["fixSource"]  = s.fixSource;
    o["hAccM"]      = s.hAccM;
    o["setAtEpoch"] = s.setAtEpoch;
    o["name"]       = s.name;
    o["notes"]      = s.notes;
}

void fillCams(JsonArray arr) {
    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) {
        const CamCalib& c = NodeInfo.cam[i];
        JsonObject o = arr.add<JsonObject>();
        o["id"]         = i + 1;
        o["label"]      = c.label;
        o["azimuthDeg"] = serialized(String(c.azimuthCdeg / 100.0, 2));
        o["tiltDeg"]    = serialized(String(c.tiltCdeg / 100.0, 2));
        o["fovHDeg"]    = serialized(String(c.fovHCdeg / 100.0, 2));
        o["fovVDeg"]    = serialized(String(c.fovVCdeg / 100.0, 2));
        o["resX"]       = c.resX;
        o["resY"]       = c.resY;
        o["calibVersion"] = c.calibVersion;
        o["calibratedAt"] = c.calibratedAt;
    }
}

void fillNet(JsonObject o, uint32_t now) {
    o["wifiMode"]      = Settings.v.wifiMode;            // el configurado
    o["wifiModeNow"]   = Settings.effectiveWifiMode();   // el efectivo
    o["accessIface"]   = remote::ifaceId(remote::active());
    o["accessLeftS"]   = remote::leftS(now);
    o["staConnected"] = WiFi.isConnected();
    if (WiFi.isConnected()) {
        const IPAddress ip = WiFi.localIP();
        char b[16];
        snprintf(b, sizeof(b), "%u.%u.%u.%u", ip[0], ip[1], ip[2], ip[3]);
        o["ip"] = b;
        o["rssiDbm"] = WiFi.RSSI();
    } else {
        o["ip"] = "";
        o["rssiDbm"] = 0;
    }
    o["ssid"]      = Settings.v.ssid;
    o["apActive"]  = (Settings.activeWifiMode() == RCR_WIFI_AP);
    o["apSsid"]    = Settings.apSsid();
    o["apClients"] = WiFi.softAPgetStationNum();
    o["apOffInS"]  = apOffInS(now);
    o["bleOn"]     = Settings.v.bleOn;
    char host[24];
    snprintf(host, sizeof(host), "rcr-%s%u.local", Settings.roleName(), Settings.v.nodeId);
    for (char* p = host; *p; ++p) *p = (char)tolower((unsigned char)*p);
    o["mdns"] = host;
}

// Regla dura del contrato: los secretos se escriben pero NO se leen. El
// enlace de configuracion no es un canal para extraer credenciales de un
// poste al que alguien se ha subido.
const char* mask(const char* v) { return (v && v[0]) ? "***" : ""; }

void fillProv(JsonObject o) {
    o["ssid"]        = Settings.v.ssid;
    o["pass"]        = mask(Settings.v.pass);
    o["apPass"]      = mask(Settings.v.apPass);
    o["ssid2"]       = Settings.v.ssid2;
    o["linkKind1"]   = Settings.linkKindName(0);
    o["linkKind2"]   = Settings.linkKindName(1);
    o["pass2"]       = mask(Settings.v.pass2);
    o["ingestToken"] = mask(Settings.ingestToken());
    o["httpPostUrl"] = Settings.httpPostUrl();
    o["httpCaPem"]   = mask(Settings.httpCaPem());
    o["mqttHost"]    = Settings.mqttHost();
    o["mqttUser"]    = Settings.mqttUser();
    o["mqttPass"]    = mask(Settings.mqttPass());
    JsonArray hosts = o["camHost"].to<JsonArray>();
    for (uint8_t i = 1; i <= CAMERA_COUNT; ++i) hosts.add(Settings.cameraHost(i));
    o["camUser"]     = Settings.camUser();
    o["camPass"]     = mask(Settings.camPass());
    JsonObject src = o["source"].to<JsonObject>();
    src["ingestToken"] = Settings.v.provIngestToken[0] ? "provisionado" : "vacio";
    src["httpPostUrl"] = Settings.v.provHttpUrl[0]     ? "provisionado" : "vacio";
    src["httpCaPem"]   = Settings.v.provHttpCaPem[0]   ? "provisionado" : "vacio";
    src["camUser"]     = Settings.v.provCamUser[0]     ? "provisionado" : "vacio";
    src["camPass"]     = Settings.v.provCamPass[0]     ? "provisionado" : "vacio";
}


// --- escritura -------------------------------------------------------
// Aceptacion parcial a proposito: un set con un campo malo aplica el resto y
// lista lo rechazado. La alternativa obliga al tecnico a adivinar cual de los
// ocho campos que acaba de tocar es el que falla, subido a un poste.
struct SetResult {
    JsonArray applied;
    JsonArray rejected;
    bool rebootNeeded = false;

    void ok(const char* field) { applied.add(field); }
    void bad(const char* field, const char* why) {
        JsonObject r = rejected.add<JsonObject>();
        r["field"] = field;
        r["why"]   = why;
    }
};

// Valida en el tipo ANCHO y solo despues estrecha.
//
// Sin esto, un valor fuera de rango daba la vuelta al convertirse a uint16_t
// o int16_t y podia caer DENTRO del rango que node_info valida despues:
// azimuthDeg=655.36 se volvia 65536 centesimas, que truncado a 16 bits es 0,
// y se aceptaba tal cual como "0 grados" sin una sola queja. Con una camara
// apuntando a un azimut inventado, la triangulacion de la plataforma situa el
// fuego donde no esta. La validacion de node_info se queda donde esta: esto
// es una guarda PREVIA, no un sustituto.
bool cdegOk(JsonVariantConst v, long lo, long hi, long& out) {
    const double d = v.as<double>();
    if (!isfinite(d)) return false;
    const double e = d * 100.0;
    // Fuera del rango de long long, llround() es comportamiento indefinido.
    if (!(e >= -9.0e15 && e <= 9.0e15)) return false;
    const long long x = llround(e);
    if (x < (long long)lo || x > (long long)hi) return false;
    out = (long)x;
    return true;
}

bool intOk(JsonVariantConst v, long lo, long hi, long& out) {
    const long long x = v.as<long long>();
    if (x < (long long)lo || x > (long long)hi) return false;
    out = (long)x;
    return true;
}

bool inSet(uint32_t v, const uint32_t* opts, uint8_t n) {
    for (uint8_t i = 0; i < n; ++i) if (v == opts[i]) return true;
    return false;
}

// ---------------------------------------------------------------------
// set:prov  -- escribir el destino en la nube y las credenciales de camara.
//
// Sin esto, cambiar de plataforma o rotar el token de ingesta obligaba a
// bajar los seis nodos del poste y reflashearlos.
//
// Cadena vacia = VOLVER al valor de compilacion. Es la unica forma de
// deshacer una provision equivocada sin reflashear, asi que es deliberada y
// no un efecto secundario.
// ---------------------------------------------------------------------
bool copiaProv(JsonVariant v, char* dst, size_t cap, const char* campo,
               SetResult& res) {
    if (!v.is<const char*>()) { res.bad(campo, "type"); return false; }
    const char* s = v.as<const char*>();
    if (s == nullptr) { res.bad(campo, "type"); return false; }
    const size_t n = strlen(s);
    if (n >= cap) { res.bad(campo, "length"); return false; }
    // Sin caracteres de control: estos valores acaban en cabeceras HTTP y en
    // una URL, donde un \r\n permitiria inyectar una cabecera entera.
    for (size_t i = 0; i < n; ++i) {
        const unsigned char c = (unsigned char)s[i];
        if (c < 0x20 || c == 0x7F) { res.bad(campo, "charset"); return false; }
    }
    memcpy(dst, s, n);
    dst[n] = 0;
    res.ok(campo);
    return true;
}

bool copiaCa(JsonVariant v, SetResult& res) {
    if (!v.is<const char*>()) { res.bad("prov.httpCaPem", "type"); return false; }
    const char* s = v.as<const char*>();
    if (s == nullptr) { res.bad("prov.httpCaPem", "type"); return false; }
    const size_t n = strlen(s);
    if (n == 0) {
        Settings.v.provHttpCaPem[0] = 0;
        res.ok("prov.httpCaPem");
        return true;
    }
    if (n >= sizeof(Settings.v.provHttpCaPem)) {
        res.bad("prov.httpCaPem", "length");
        return false;
    }
    if (strncmp(s, "-----BEGIN CERTIFICATE-----", 27) != 0 ||
        strstr(s, "-----END CERTIFICATE-----") == nullptr) {
        res.bad("prov.httpCaPem", "pem");
        return false;
    }
    for (size_t i = 0; i < n; ++i) {
        const unsigned char c = (unsigned char)s[i];
        if (c == '\r' || c == '\n') continue;
        if (c < 0x20 || c > 0x7E) {
            res.bad("prov.httpCaPem", "charset");
            return false;
        }
    }
    memcpy(Settings.v.provHttpCaPem, s, n + 1);
    res.ok("prov.httpCaPem");
    return true;
}

void applyProv(JsonObject in, SetResult& res) {
    const size_t appliedBefore = res.applied.size();
    if (in["pass"].is<JsonVariant>()) {
        if (in["pass"].is<const char*>() && Settings.setPass(in["pass"]))
            res.ok("prov.pass");
        else res.bad("prov.pass", "range");
    }
    if (in["apPass"].is<JsonVariant>()) {
        if (in["apPass"].is<const char*>() && Settings.setApPass(in["apPass"]))
            res.ok("prov.apPass");
        else res.bad("prov.apPass", "range");
    }
    for (uint8_t i = 0; i < 2; ++i) {
        const char* clave = i ? "linkKind2" : "linkKind1";
        if (!in[clave].is<JsonVariant>()) continue;
        const char* k = in[clave].is<const char*>() ? in[clave].as<const char*>() : "";
        // Literal y no un bufer local: applied/rejected guardan el puntero.
        const char* nombre = i ? "prov.linkKind2" : "prov.linkKind1";
        if (!strcmp(k, "wifi") || !strcmp(k, "4g")) {
            Settings.v.linkKind[i] = (k[0] == '4') ? LINK_KIND_4G : LINK_KIND_WIFI;
            Settings.markDirty();
            res.ok(nombre);
        } else {
            res.bad(nombre, "range");
        }
    }
    if (in["ssid2"].is<JsonVariant>()) {
        if (in["ssid2"].is<const char*>() && Settings.setSsid2(in["ssid2"]))
            res.ok("prov.ssid2");
        else res.bad("prov.ssid2", "range");
    }
    if (in["pass2"].is<JsonVariant>()) {
        if (in["pass2"].is<const char*>() && Settings.setPass2(in["pass2"]))
            res.ok("prov.pass2");
        else res.bad("prov.pass2", "range");
    }
    if (in["ingestToken"].is<JsonVariant>()) {
        copiaProv(in["ingestToken"], Settings.v.provIngestToken,
                  sizeof(Settings.v.provIngestToken), "prov.ingestToken", res);
    }
    if (in["httpPostUrl"].is<JsonVariant>()) {
        JsonVariant v = in["httpPostUrl"];
        const char* s = v.is<const char*>() ? v.as<const char*>() : nullptr;
        // La ingesta lleva un token reutilizable: solo HTTPS o vacio. El
        // servidor HTTP local de configuracion es otra superficie distinta.
        if (s != nullptr && s[0] != 0 && strncmp(s, "https://", 8) != 0) {
            res.bad("prov.httpPostUrl", "scheme");
        } else {
            copiaProv(v, Settings.v.provHttpUrl,
                      sizeof(Settings.v.provHttpUrl), "prov.httpPostUrl", res);
        }
    }
    if (in["httpCaPem"].is<JsonVariant>()) {
        copiaCa(in["httpCaPem"], res);
    }
    if (in["camUser"].is<JsonVariant>()) {
        copiaProv(in["camUser"], Settings.v.provCamUser,
                  sizeof(Settings.v.provCamUser), "prov.camUser", res);
    }
    if (in["camPass"].is<JsonVariant>()) {
        copiaProv(in["camPass"], Settings.v.provCamPass,
                  sizeof(Settings.v.provCamPass), "prov.camPass", res);
    }
    // MQTT/1883 carece de TLS y autenticacion de aplicacion. Se permite
    // vaciar configuracion antigua, pero no activar una salida insegura.
    if (in["mqttHost"].is<JsonVariant>()) {
        const char* s = in["mqttHost"].is<const char*>() ? in["mqttHost"].as<const char*>() : nullptr;
        if (s && s[0] == 0) copiaProv(in["mqttHost"], Settings.v.mqttHost,
                                     sizeof(Settings.v.mqttHost), "prov.mqttHost", res);
        else res.bad("prov.mqttHost", "disabled");
    }
    if (in["mqttUser"].is<JsonVariant>()) {
        const char* s = in["mqttUser"].is<const char*>() ? in["mqttUser"].as<const char*>() : nullptr;
        if (s && s[0] == 0) copiaProv(in["mqttUser"], Settings.v.mqttUser,
                                     sizeof(Settings.v.mqttUser), "prov.mqttUser", res);
        else res.bad("prov.mqttUser", "disabled");
    }
    if (in["mqttPass"].is<JsonVariant>()) {
        const char* s = in["mqttPass"].is<const char*>() ? in["mqttPass"].as<const char*>() : nullptr;
        if (s && s[0] == 0) copiaProv(in["mqttPass"], Settings.v.mqttPass,
                                     sizeof(Settings.v.mqttPass), "prov.mqttPass", res);
        else res.bad("prov.mqttPass", "disabled");
    }
    if (in["camHost"].is<JsonArray>()) {
        JsonArray arr = in["camHost"].as<JsonArray>();
        if (arr.size() > CAMERA_COUNT) {
            res.bad("prov.camHost", "range");
        } else {
            bool ok = true;
            char staged[CAMERA_COUNT][64] = {{0}};
            for (uint8_t i = 0; i < arr.size(); ++i) {
                JsonVariant x = arr[i];
                if (!x.is<const char*>()) { ok = false; break; }
                const char* s = x.as<const char*>();
                const size_t n = strlen(s);
                if (n >= sizeof(staged[i])) { ok = false; break; }
                // Lista BLANCA del juego de caracteres de un host, no solo
                // "imprimible". camera_link.cpp concatena esto tal cual en
                // "http://%s:%u%s", asi que admitir cualquier caracter visible
                // dejaba colar '@' (userinfo: "1.2.3.4@atacante.com" apunta al
                // atacante y se lleva las credenciales), ':' (otro puerto) y
                // '/' (cambiar la ruta y sacar el GET de la API ISAPI).
                for (size_t j = 0; j < n; ++j) {
                    const unsigned char c = (unsigned char)s[j];
                    const bool permitido = (c >= '0' && c <= '9') ||
                                           (c >= 'a' && c <= 'z') ||
                                           (c >= 'A' && c <= 'Z') ||
                                           c == '.' || c == '-';
                    if (!permitido) { ok = false; break; }
                }
                // Ni punto ni guion al principio o al final: no es un host
                // valido y ".." abriria recorrido de ruta si algun dia esto
                // se usara en otro contexto.
                if (ok && n > 0) {
                    const char pri = s[0], ult = s[n - 1];
                    if (pri == '.' || pri == '-' || ult == '.' || ult == '-') ok = false;
                }
                if (!ok) break;
                memcpy(staged[i], s, n + 1);
            }
            if (!ok) {
                res.bad("prov.camHost", "value");
            } else {
                memcpy(Settings.v.camHost, staged, sizeof(staged));
                res.ok("prov.camHost");
            }
        }
    }
    if (res.applied.size() > appliedBefore) {
        Settings.markDirty();
        Settings.markNeedsReboot();
        res.rebootNeeded = true;
    }
}

void applySettings(JsonObject in, SetResult& res) {
    static const uint32_t HELLO_OK[] = { 60000UL, 120000UL, 300000UL };
    static const uint32_t TELEM_OK[] = { 60000UL, 300000UL, 900000UL };
    static const uint32_t ROT_OK[]   = { 0UL, 4000UL, 8000UL };
    static const uint32_t PW_OK[]    = { 17, 20, 22 };
    static const uint32_t GEST_OK[]  = { 400, 600, 900 };
    static const uint32_t PAIR_OK[]  = { 250, 320, 400 };

    if (in["role"].is<JsonVariant>() || in["cameras"].is<JsonVariant>()) {
        const int role = in["role"].is<int>() ? in["role"].as<int>()
                                               : (int)Settings.role();
        const int cameras = in["cameras"].is<int>() ? in["cameras"].as<int>()
                                                     : (int)Settings.v.cameras;
        if (role < ROLE_CAMERA || role > ROLE_ROUTER) {
            res.bad("settings.role", "range");
        } else if (cameras < 0 || cameras > CAMERA_COUNT ||
                   (role == ROLE_CAMERA && cameras == 0) ||
                   (role != ROLE_CAMERA && in["cameras"].is<JsonVariant>() && cameras != 0)) {
            res.bad("settings.cameras", "range");
        } else {
            if (in["role"].is<JsonVariant>()) res.ok("settings.role");
            if (in["cameras"].is<JsonVariant>() || role != ROLE_CAMERA)
                res.ok("settings.cameras");
            Settings.v.role = (uint8_t)role;
            Settings.v.cameras = role == ROLE_CAMERA ? (uint8_t)cameras : 0;
            Settings.markDirty();
            Settings.markNeedsReboot();
            res.rebootNeeded = true;
        }
    }

    if (in["nodeId"].is<int>()) {
        if (Settings.setNodeId((uint32_t)in["nodeId"].as<int>())) {
            res.ok("settings.nodeId");
            res.rebootNeeded = true;
        } else res.bad("settings.nodeId", "range");
    }
    if (in["name"].is<const char*>()) {
        if (Settings.setName(in["name"])) res.ok("settings.name");
        else res.bad("settings.name", "range");
    }
    if (in["wifiMode"].is<int>()) {
        const int m = in["wifiMode"];
        if (m >= 0 && m <= 2) { Settings.v.wifiMode = (uint8_t)m;
                                Settings.markDirty(); res.ok("settings.wifiMode"); }
        else res.bad("settings.wifiMode", "range");
    }
    if (in["ssid"].is<const char*>()) {
        if (Settings.setSsid(in["ssid"])) res.ok("settings.ssid");
        else res.bad("settings.ssid", "range");
    }
    if (in["helloMs"].is<uint32_t>()) {
        const uint32_t v = in["helloMs"];
        if (inSet(v, HELLO_OK, 3)) { Settings.v.helloIntervalMs = v;
                                     Settings.markDirty(); res.ok("settings.helloMs"); }
        else res.bad("settings.helloMs", "range");
    }
    if (in["telemMs"].is<uint32_t>()) {
        const uint32_t v = in["telemMs"];
        if (inSet(v, TELEM_OK, 3)) { Settings.v.telemetryMs = v;
                                     Settings.markDirty(); res.ok("settings.telemMs"); }
        else res.bad("settings.telemMs", "range");
    }
    if (in["txPowerDbm"].is<int>()) {
        const uint32_t v = (uint32_t)in["txPowerDbm"].as<int>();
        if (inSet(v, PW_OK, 3)) { Settings.v.txPowerDbm = (uint8_t)v;
                                  Settings.markDirty(); Settings.applyLive();
                                  res.ok("settings.txPowerDbm"); }
        else res.bad("settings.txPowerDbm", "range");
    }
    if (in["lbt"].is<bool>()) {
        Settings.v.useLbt = in["lbt"]; Settings.markDirty(); res.ok("settings.lbt");
    }
    if (in["rotateMs"].is<uint32_t>()) {
        const uint32_t v = in["rotateMs"];
        if (inSet(v, ROT_OK, 3)) { Settings.v.autoRotateMs = v;
                                   Settings.markDirty(); res.ok("settings.rotateMs"); }
        else res.bad("settings.rotateMs", "range");
    }
    if (in["contrast"].is<int>()) {
        const int v = in["contrast"];
        if (v >= 0 && v <= 2) { Settings.v.contrast = (uint8_t)v;
                                Settings.markDirty(); res.ok("settings.contrast"); }
        else res.bad("settings.contrast", "range");
    }
    if (in["gestShortMs"].is<int>()) {
        const uint32_t v = (uint32_t)in["gestShortMs"].as<int>();
        if (inSet(v, GEST_OK, 3)) { Settings.v.gestShortMs = (uint16_t)v;
                                    Settings.markDirty(); res.ok("settings.gestShortMs"); }
        else res.bad("settings.gestShortMs", "range");
    }
    if (in["gestPairMs"].is<int>()) {
        const uint32_t v = (uint32_t)in["gestPairMs"].as<int>();
        if (inSet(v, PAIR_OK, 3)) { Settings.v.gestPairMs = (uint16_t)v;
                                    Settings.markDirty(); res.ok("settings.gestPairMs"); }
        else res.bad("settings.gestPairMs", "range");
    }
    if (in["ttl"].is<int>()) {
        const int v = in["ttl"];
        if (v >= 1 && v <= 6) { Settings.v.ttl = (uint8_t)v;
                                Settings.markDirty(); res.ok("settings.ttl"); }
        else res.bad("settings.ttl", "range");
    }
    if (in["bleOn"].is<bool>()) {
        Settings.v.bleOn = in["bleOn"]; Settings.markDirty(); res.ok("settings.bleOn");
    }
}

void applySite(JsonObject in, uint32_t epoch, SetResult& res) {
    // La posicion se escribe entera de una vez: lat sin lon no significa
    // nada, y aplicar solo una dejaria una coordenada mezclada con la
    // anterior, que es peor que rechazar el cambio.
    const bool hasLat = in["lat"].is<double>();
    const bool hasLon = in["lon"].is<double>();
    if (hasLat != hasLon) {
        res.bad(hasLat ? "site.lon" : "site.lat", "range");
    } else if (hasLat && hasLon) {
        // Cada campo se valida en su rango ANTES de estrecharlo, con los
        // mismos limites que aplica NodeInfo::setPosition(). Si alguno no
        // entra se rechaza SOLO el bloque de posicion, que es todo o nada, y
        // se sigue con name/notes.
        bool rango = true;
        long tmp = 0;

        const double la = in["lat"], lo = in["lon"];
        if (!isfinite(la) || !isfinite(lo) ||
            la < -90.0 || la > 90.0 || lo < -180.0 || lo > 180.0) {
            res.bad("site.lat", "range");
            rango = false;
        }

        int16_t alt = NodeInfo.site.altM;
        if (rango && in["altM"].is<int>()) {
            if (intOk(in["altM"], -500, 5000, tmp)) alt = (int16_t)tmp;
            else { res.bad("site.altM", "range"); rango = false; }
        }
        uint16_t tower = NodeInfo.site.towerCm;
        if (rango && in["towerM"].is<double>()) {
            if (cdegOk(in["towerM"], 0, 10000, tmp)) tower = (uint16_t)tmp;
            else { res.bad("site.towerM", "range"); rango = false; }
        }
        uint8_t fix = NodeInfo.site.fixSource;
        if (rango && in["fixSource"].is<int>()) {
            if (intOk(in["fixSource"], 0, FIX_AVERAGED, tmp)) fix = (uint8_t)tmp;
            else { res.bad("site.fixSource", "range"); rango = false; }
        }
        uint8_t acc = NodeInfo.site.hAccM;
        if (rango && in["hAccM"].is<int>()) {
            if (intOk(in["hAccM"], 0, 255, tmp)) acc = (uint8_t)tmp;
            else { res.bad("site.hAccM", "range"); rango = false; }
        }

        const int32_t laE7 = (int32_t)llround(la * 1e7);
        const int32_t loE7 = (int32_t)llround(lo * 1e7);

        if (!rango) {
            // ya se ha dicho que campo y por que
        } else if (NodeInfo.setPosition(laE7, loE7, alt, tower, fix, acc, epoch)) {
            res.ok("site.lat"); res.ok("site.lon");
            if (in["altM"].is<int>())        res.ok("site.altM");
            if (in["towerM"].is<double>())   res.ok("site.towerM");
            if (in["fixSource"].is<int>())   res.ok("site.fixSource");
            if (in["hAccM"].is<int>())       res.ok("site.hAccM");
        } else {
            res.bad("site.lat", "range");
        }
    }

    if (in["name"].is<const char*>()) {
        if (NodeInfo.setName(in["name"])) res.ok("site.name");
        else res.bad("site.name", "range");
    }
    if (in["notes"].is<const char*>()) {
        if (NodeInfo.setNotes(in["notes"])) res.ok("site.notes");
        else res.bad("site.notes", "range");
    }
}

void applyCams(JsonArray in, uint32_t epoch, SetResult& res, JsonObject calibOut) {
    for (JsonObject c : in) {
        if (!c["id"].is<int>()) { res.bad("cams.id", "range"); continue; }
        const uint8_t id = (uint8_t)c["id"].as<int>();
        if (!NodeInfoStore::camIdOk(id)) { res.bad("cams.id", "range"); continue; }
        CamCalib& cur = NodeInfo.cam[id - 1];

        char field[24];
        if (c["label"].is<const char*>()) {
            snprintf(field, sizeof(field), "cams.%u.label", id);
            if (NodeInfo.setCamLabel(id, c["label"])) res.ok(field);
            else res.bad(field, "range");
        }

        // La geometria se aplica en bloque para que calibVersion suba UNA vez
        // por sesion de calibracion, no una por campo tocado.
        const bool touched = c["azimuthDeg"].is<double>() || c["tiltDeg"].is<double>()
                          || c["fovHDeg"].is<double>()    || c["fovVDeg"].is<double>()
                          || c["resX"].is<int>()          || c["resY"].is<int>();
        if (!touched) continue;

        // Cada campo se valida en su rango ANTES de estrecharlo, con los
        // mismos limites que aplica NodeInfo::setCalib(). La geometria es todo
        // o nada: si un campo no entra, no se aplica ninguno de esta camara.
        bool rango = true;
        long tmp = 0;

        uint16_t az = cur.azimuthCdeg;
        if (c["azimuthDeg"].is<double>()) {
            if (cdegOk(c["azimuthDeg"], 0, 35999, tmp)) az = (uint16_t)tmp;
            else { snprintf(field, sizeof(field), "cams.%u.azimuthDeg", id);
                   res.bad(field, "range"); rango = false; }
        }
        int16_t tilt = cur.tiltCdeg;
        if (rango && c["tiltDeg"].is<double>()) {
            if (cdegOk(c["tiltDeg"], -9000, 9000, tmp)) tilt = (int16_t)tmp;
            else { snprintf(field, sizeof(field), "cams.%u.tiltDeg", id);
                   res.bad(field, "range"); rango = false; }
        }
        uint16_t fh = cur.fovHCdeg;
        if (rango && c["fovHDeg"].is<double>()) {
            if (cdegOk(c["fovHDeg"], 10, 18000, tmp)) fh = (uint16_t)tmp;
            else { snprintf(field, sizeof(field), "cams.%u.fovHDeg", id);
                   res.bad(field, "range"); rango = false; }
        }
        uint16_t fv = cur.fovVCdeg;
        if (rango && c["fovVDeg"].is<double>()) {
            if (cdegOk(c["fovVDeg"], 10, 18000, tmp)) fv = (uint16_t)tmp;
            else { snprintf(field, sizeof(field), "cams.%u.fovVDeg", id);
                   res.bad(field, "range"); rango = false; }
        }
        uint16_t rx = cur.resX;
        if (rango && c["resX"].is<int>()) {
            if (intOk(c["resX"], 1, 4096, tmp)) rx = (uint16_t)tmp;
            else { snprintf(field, sizeof(field), "cams.%u.resX", id);
                   res.bad(field, "range"); rango = false; }
        }
        uint16_t ry = cur.resY;
        if (rango && c["resY"].is<int>()) {
            if (intOk(c["resY"], 1, 4096, tmp)) ry = (uint16_t)tmp;
            else { snprintf(field, sizeof(field), "cams.%u.resY", id);
                   res.bad(field, "range"); rango = false; }
        }
        if (!rango) continue;

        if (NodeInfo.setCalib(id, az, tilt, fh, fv, rx, ry, epoch)) {
            if (c["azimuthDeg"].is<double>()) { snprintf(field, sizeof(field), "cams.%u.azimuthDeg", id); res.ok(field); }
            if (c["tiltDeg"].is<double>())    { snprintf(field, sizeof(field), "cams.%u.tiltDeg", id);    res.ok(field); }
            if (c["fovHDeg"].is<double>())    { snprintf(field, sizeof(field), "cams.%u.fovHDeg", id);    res.ok(field); }
            if (c["fovVDeg"].is<double>())    { snprintf(field, sizeof(field), "cams.%u.fovVDeg", id);    res.ok(field); }
            if (c["resX"].is<int>())          { snprintf(field, sizeof(field), "cams.%u.resX", id);       res.ok(field); }
            if (c["resY"].is<int>())          { snprintf(field, sizeof(field), "cams.%u.resY", id);       res.ok(field); }
            char key[4];
            snprintf(key, sizeof(key), "%u", id);
            calibOut[key] = NodeInfo.cam[id - 1].calibVersion;
        } else {
            snprintf(field, sizeof(field), "cams.%u", id);
            res.bad(field, "range");
        }
    }
}

// --- acciones --------------------------------------------------------
bool doAction(const char* a, JsonObject req, JsonObject resp) {
    const uint32_t now = millis();

    if (!strcmp(a, "ping")) {
        if (Ui.pingTooSoon(now)) { resp["note"] = "un ping cada 10 s"; return false; }
        return Mesh.sendPing();
    }
    if (!strcmp(a, "hello")) return Mesh.sendHello(true);

    if (!strcmp(a, "neighbors")) {
        JsonArray arr = resp["neighbors"].to<JsonArray>();
        for (uint8_t i = 0; i < MeshNode::neighborSlots(); ++i) {
            const Neighbor& n = Mesh.neighborSlot(i);
            if (!n.valid) continue;
            JsonObject o = arr.add<JsonObject>();
            o["id"]        = n.nodeId;
            o["rssiDbm"]   = (int)n.rssi;
            o["bestDbm"]   = (int)n.bestRssi;
            o["worstDbm"]  = (int)n.worstRssi;
            o["heard"]     = n.heard;
            o["theyHearMe"] = n.theyHearMe;
            o["reverseDbm"] = n.reverseRssi;
            o["ageS"]      = (uint32_t)(now - n.lastSeenMs) / 1000UL;
            o["alive"]     = Mesh.neighborAlive(i, now);
        }
        return true;
    }
    if (!strcmp(a, "testAlarm")) {
        const uint16_t ev = Mesh.raiseAlarm(1, ALARM_TEST, 0, 0, 0,
                                           ALARM_FLAG_SIMULATED);
        resp["eventId"] = ev;
        return ev != 0;
    }
    if (!strcmp(a, "rearm")) {
        if (!req["cam"].is<int>()) return false;
        const uint8_t c = (uint8_t)req["cam"].as<int>();
        if (c < 1 || c > 4) return false;
        return Mesh.sendAlarmClear(c, Ui.host.camEventId[c - 1]);
    }
    // ASINCRONA. Camera.probe() es sincrona: hace el GET HTTP en el hilo del
    // llamante, y este llega desde loop() -- por BLE o por el AP -- o sea el
    // mismo nucleo donde vive el bucle de radio. Con una camara que no
    // contesta eso paraba la malla hasta CAMERA_HTTP_TIMEOUT_MS por intento,
    // multiplicado por CAMERA_ENRICH_MAX_TRIES, y durante ese rato el nodo no
    // recibe, no repite y no atiende alarmas de sus vecinos. Que la peticion
    // venga de la app no la hace menos peligrosa: la hace disparable a
    // distancia.
    //
    // Ahora se ENCOLA con eventId 0 (diagnostico) en la tarea del nucleo 0,
    // que es la misma via que usa la alarma real, y la respuesta llega por
    // Camera.poll() -> Ui.host.isapi*. La app lee el resultado en get:status.
    if (!strcmp(a, "probeCamera")) {
        if (!Settings.isRole(ROLE_CAMERA)) return false;
        if (!req["cam"].is<int>()) return false;
        const int cam = req["cam"].as<int>();
        if (cam < 1 || cam > CAMERA_COUNT) return false;
        if (!Camera.request((uint8_t)cam, 0)) return false;   // cola llena
        resp["queued"] = true;
        resp["note"]   = "resultado en get:status (isapi*)";
        return true;
    }
    if (!strcmp(a, "beacon")) { uiStartBeacon(); return true; }
    if (!strcmp(a, "save")) {
        Settings.save();
        return NodeInfo.dirty() ? NodeInfo.save() : true;
    }
    if (!strcmp(a, "defaults")) {
        // No toca la ficha de instalacion a proposito: "valores de fabrica"
        // no puede significar "olvida donde estas". Recuperar unas
        // coordenadas exige volver al monte.
        // resetTunables y no resetDefaults: "de fabrica" no puede
        // significar "olvida en que red de malla estas".
        Settings.resetTunables();
        Settings.applyLive();
        return true;
    }
    if (!strcmp(a, "apOn")) {
        const int mins = req["minutes"].is<int>() ? req["minutes"].as<int>()
                                                 : remote::defaultMinutes();
        if (!remote::grant(remote::IF_AP, (uint16_t)mins, "app")) return false;
        resp["apSsid"]  = Settings.apSsid();
        resp["minutes"] = remote::leftS(now) / 60 + 1;
        return true;
    }
    if (!strcmp(a, "apOff")) {
        remote::revoke("apOff desde la app");
        return true;
    }
    // Generico: cualquiera de las tres interfaces, con plazo
    if (!strcmp(a, "access")) {
        const char* w = req["iface"] | "";
        uint8_t iface = remote::IF_NONE;
        if      (!strcmp(w, "ap"))  iface = remote::IF_AP;
        else if (!strcmp(w, "sta")) iface = remote::IF_STA;
        else if (!strcmp(w, "ble")) iface = remote::IF_BLE;
        else if (!strcmp(w, "off")) {
            remote::revoke("access off");
            // El contrato dice que access devuelve iface y leftS SIEMPRE. Sin
            // esto, la app no tenia con que confirmar la retirada.
            resp["iface"] = "";
            resp["leftS"] = 0;
            return true;
        }
        const int mins = req["minutes"].is<int>() ? req["minutes"].as<int>()
                                                 : remote::defaultMinutes();
        if (!remote::grant(iface, (uint16_t)mins, "app")) return false;
        resp["iface"]   = remote::ifaceId(iface);
        resp["leftS"]   = remote::leftS(now);
        if (iface == remote::IF_AP) resp["apSsid"] = Settings.apSsid();
        return true;
    }
    if (!strcmp(a, "reboot")) {
        Settings.save();
        if (NodeInfo.dirty()) NodeInfo.save();
        resp["rebooting"] = true;
        g_rebootPending = true;   // lo ejecuta el transporte tras responder
        return true;
    }
    return false;
}

} // namespace

// =====================================================================
void begin() {
    // Sin clave de malla no hay NADA que derivar, y hay que decirlo en lugar
    // de derivar de ceros. Antes esto habria calculado una configKey a partir
    // de 16 bytes de ceros: el codigo de emparejamiento resultante seria
    // falso, la clave del AP tambien, y la autenticacion por reto/respuesta
    // seria teatro -- cualquiera con el codigo "de ceros" entraria.
    if (!Settings.initialized() || Settings.meshKey() == nullptr) {
        memset(g_configKey, 0, sizeof(g_configKey));
        g_code[0] = 0;
        g_codeHalf[0][0] = 0;
        g_codeHalf[1][0] = 0;
        g_hasKey = false;
        Serial.println("[movil] nodo SIN INICIALIZAR: no hay configKey");
        Serial.printf("[movil] codigo de ENROLAMIENTO: %s\n",
                      Settings.enrollCode());
        Serial.println("[movil] solo se admite op:\"enroll\" hasta enrolarlo");
        return;
    }
    g_hasKey = true;

    // configKey = CMAC(clave de malla, "RCR-CFG" || nodeId little-endian)
    uint8_t msg[9];
    memcpy(msg, "RCR-CFG", 7);
    msg[7] = (uint8_t)(Settings.v.nodeId & 0xFF);
    msg[8] = (uint8_t)(Settings.v.nodeId >> 8);
    mesh_crypto::cmac(msg, sizeof(msg), g_configKey);

    char hex[33];
    toHex(g_configKey, 16, hex);
    // Formato del contrato: grupos de 4 separados por guion
    size_t o = 0;
    for (uint8_t i = 0; i < 8; ++i) {
        memcpy(g_code + o, hex + i * 4, 4);
        o += 4;
        if (i < 7) g_code[o++] = '-';
    }
    g_code[o] = 0;
    memcpy(g_codeHalf[0], g_code, 19); g_codeHalf[0][19] = 0;
    memcpy(g_codeHalf[1], g_code + 20, 19); g_codeHalf[1][19] = 0;

    // Clave del AP derivada de la configKey: 16 hex. La app autorizada la
    // puede calcular sola (ya tiene la configKey), asi que no hace falta
    // ninguna clave de fabrica ni transmitirla por ningun sitio.
    uint8_t apk[16];
    mesh_crypto::cmacWithKey(g_configKey, (const uint8_t*)"RCR-AP", 6, apk);
    char apHex[17];
    toHex(apk, 8, apHex);
    Settings.setDerivedApPass(apHex);

    Serial.println("[movil] enlace de configuracion listo");
    Serial.printf("[movil] codigo de emparejamiento: %s\n", g_code);
    Serial.printf("[movil] clave del AP (derivada): %s\n", Settings.apPassword());
    Serial.println("[movil] (derivado de la clave de malla, distinto en cada nodo;");
    Serial.println("[movil]  la FRASE de la red si esta en el movil que da altas)");
}

void codeFor(const uint8_t meshKey[16], uint16_t nodeId, char out[40]) {
    uint8_t msg[9];
    memcpy(msg, "RCR-CFG", 7);
    msg[7] = (uint8_t)(nodeId & 0xFF);
    msg[8] = (uint8_t)(nodeId >> 8);
    uint8_t ck[16];
    mesh_crypto::cmacWithKey(meshKey, msg, sizeof(msg), ck);
    char hex[33];
    toHex(ck, 16, hex);
    size_t o = 0;
    for (uint8_t i = 0; i < 8; ++i) {
        memcpy(out + o, hex + i * 4, 4);
        o += 4;
        if (i < 7) out[o++] = '-';
    }
    out[o] = 0;
}

const char* pairingCode() { return g_code; }
const char* pairingCodeHalf(uint8_t half) { return g_codeHalf[half & 1]; }
bool consumeRebootRequest() {
    const bool v = g_rebootPending;
    g_rebootPending = false;
    return v;
}

bool sessionActive() { return g_session[0] != 0 &&
                              (int32_t)(millis() - g_sessionUntil) < 0; }

uint32_t apOffInS(uint32_t now) {
    return (remote::active() == remote::IF_AP) ? remote::leftS(now) : 0;
}

void dropSession() {
    if (g_session[0] != 0) Serial.println("[movil] sesion cerrada");
    g_session[0]  = 0;
    g_chalValid   = false;
}

void bleConnectionChanged() {
    g_bleConn++;
    // Si habia una sesion abierta por BLE, la conexion nueva la invalida ya:
    // no se espera a que caduque.
    if (g_sessionVia == VIA_BLE) dropSession();
}

void loop(uint32_t now) {
    if (g_session[0] != 0 &&
        ((int32_t)(now - g_sessionUntil) >= 0 ||
         (uint32_t)(now - g_sessionStart) > SESSION_MAX_MS)) {
        g_session[0] = 0;
        Serial.println("[movil] sesion caducada por inactividad");
    }
    // El plazo del acceso remoto lo lleva remote::loop(): ahi vive tambien
    // el override que evita que un modo temporal acabe en NVS.
}

size_t handle(const char* req, size_t reqLen, char* out, size_t outCap,
              uint8_t transport, const char* sessionHex) {
    const uint32_t now = millis();

    if (reqLen > REQ_MAX) return fail(out, outCap, 0, "toobig");

    JsonDocument doc;
    if (deserializeJson(doc, req, reqLen) != DeserializationError::Ok) {
        return fail(out, outCap, 0, "badjson");
    }
    const long rid = doc["rid"] | 0L;
    const char* op = doc["op"] | "";

    JsonDocument rdoc;
    JsonObject r = rdoc.to<JsonObject>();
    r["rid"] = rid;

    // --- hello: la unica operacion sin sesion ---
    if (!strcmp(op, "hello")) {
        esp_fill_random(g_chal, sizeof(g_chal));
        g_chalValid = true;
        char chalHex[17];
        toHex(g_chal, 8, chalHex);
        r["ok"]     = true;
        r["proto"]  = PROTO;
        r["id"]     = Settings.v.nodeId;
        r["role"]   = Settings.role();
        r["name"]   = Settings.displayName();
        r["fw"]     = RCR_FW_VERSION;
        r["update"] = RCR_FW_UPDATE_CHANNEL;
        r["ota"]    = (bool)RCR_FW_OTA_ENABLED;
        r["chal"]   = chalHex;
        r["authed"] = sessionValid(sessionHex, transport, now);
        // Lo que necesita el asistente de la app para decidir si arrancar:
        //   init=false  -> nodo sin inicializar, solo admite op:"enroll"
        //   mac         -> identidad estable del hardware. La plataforma la
        //                  usa para devolverle su nodeId de siempre a una
        //                  placa reflasheada, y para darle uno nuevo a una
        //                  placa de repuesto.
        r["init"]   = Settings.initialized();
        {
            uint8_t m[6] = {0};
            esp_read_mac(m, ESP_MAC_WIFI_STA);
            char macHex[18];
            snprintf(macHex, sizeof(macHex), "%02X:%02X:%02X:%02X:%02X:%02X",
                     m[0], m[1], m[2], m[3], m[4], m[5]);
            r["mac"] = macHex;
        }
        if (!Settings.initialized()) r["needs"] = "enroll";
        return serializeJson(rdoc, out, outCap);
    }

    // -----------------------------------------------------------------
    // op:"enroll"  -- alta del nodo. Ver docs/firmware-unico-diseno.md.
    //
    // Es la UNICA operacion que se admite sin sesion, y solo mientras el nodo
    // este sin inicializar. No se reutilizan set/act para esto a proposito:
    // son portones completos sin modelo de capacidades, y abrirlos sin
    // autenticacion seria peor que el problema que resuelven.
    //
    // Exige el codigo que el nodo muestra EN SU PANTALLA. Eso es lo que
    // convierte "cualquiera a distancia de radio" en "hay que estar delante
    // del aparato".
    //
    // Es TODO O NADA: si algun campo falla no se aplica ninguno. Un nodo a
    // medio enrolar es peor que uno sin enrolar, porque parece configurado. Y
    // de paso resuelve el caso de dos moviles actuando a la vez sobre el
    // mismo nodo, que sin sesion perderian la exclusion mutua.
    // -----------------------------------------------------------------
    if (!strcmp(op, "enroll")) {
        if (Settings.initialized()) return fail(out, outCap, rid, "already");
        if (lockActive(now)) {
            return fail(out, outCap, rid, "locked");
        }

        const char* code = doc["code"] | "";
        const char* esperado = Settings.enrollCode();
        const size_t n = strlen(esperado);
        const size_t m = strlen(code);
        bool igual = false;
        if (n > 0 && m == n) {
            // Recorrido COMPLETO, sin salida anticipada: el codigo es corto y
            // esta a la vista del que lo teclea, pero no se filtra por tiempo
            // de todas formas. La condicion del bucle era "i < n && igual",
            // que cortaba en el primer byte distinto: exactamente lo que el
            // comentario de al lado decia evitar. La longitud si decide antes,
            // y puede: el formato es fijo y publico, y comparar sin igualarla
            // seria leer fuera de "code".
            uint8_t diff = 0;
            for (size_t i = 0; i < n; ++i) {
                diff |= (uint8_t)(code[i] ^ esperado[i]);
            }
            igual = (diff == 0);
        }
        if (!igual) {
            if (++g_fails >= MAX_FAILS) {
                lockFor(now, LOCK_MS);
                g_fails = 0;
                Serial.println("[movil] demasiados codigos de alta fallidos: "
                               "bloqueado 300 s");
            }
            return fail(out, outCap, rid, "code");
        }
        g_fails = 0;

        const char* netName = doc["netName"] | "";
        const char* pass    = doc["passphrase"] | "";
        const uint32_t nid  = doc["nodeId"] | 0UL;
        const uint32_t rol  = doc["role"] | 0xFFUL;
        const uint32_t ncam = doc["cameras"] | 0UL;

        if (!Settings.enroll(netName, pass, (uint16_t)nid, (uint8_t)rol,
                             (uint8_t)ncam)) {
            return fail(out, outCap, rid, "invalid");
        }

        // El codigo de emparejamiento NUEVO sale ANTES de reiniciar: si nadie
        // lo guarda, el nodo solo se recupera por puerto serie o con otro
        // reset de fabrica.
        char nuevo[40];
        codeFor(Settings.v.meshKey, Settings.v.nodeId, nuevo);
        r["ok"]           = true;
        r["id"]           = Settings.v.nodeId;
        r["role"]         = Settings.role();
        r["netId"]        = Settings.netFingerprint();
        r["pairingCode"]  = nuevo;
        r["warning"]      = "guarda el codigo antes de reiniciar";
        r["rebootNeeded"] = true;
        g_rebootPending   = true;
        Serial.printf("[movil] ALTA COMPLETADA: %s-%u, codigo %s\n",
                      Settings.roleName(), Settings.v.nodeId, nuevo);
        return serializeJson(rdoc, out, outCap);
    }

    // Mientras el nodo no este inicializado no hay configKey, asi que no hay
    // forma de autenticar nada: todo lo demas se rechaza con un error que le
    // dice a la app exactamente que hacer.
    if (!Settings.initialized()) {
        return fail(out, outCap, rid, "needsinit");
    }

    // --- auth ---
    if (!strcmp(op, "auth")) {
        // initialized() no basta como guarda: entre un enroll que responde OK
        // y el reinicio que lo aplica, el flag ya es true pero begin() todavia
        // no ha derivado nada, asi que g_configKey sigue a 16 ceros. Si ese
        // reinicio no llega a producirse, el nodo quedaria autenticable con una
        // clave que cualquiera conoce. g_hasKey solo es true cuando begin() ha
        // derivado de verdad, y hasta ahora no lo leia nadie.
        if (!g_hasKey) {
            return fail(out, outCap, rid, "needsinit");
        }
        if (lockActive(now)) {
            return fail(out, outCap, rid, "locked");
        }
        const char* proofHex = doc["proof"] | "";
        if (!g_chalValid || strlen(proofHex) != 16) {
            return fail(out, outCap, rid, "auth");
        }
        uint8_t given[8];
        if (!fromHex(proofHex, given, 8)) return fail(out, outCap, rid, "auth");

        // proof = primeros 8 bytes de CMAC(configKey, "RCR-AUTH" || chal)
        uint8_t msg[16];
        memcpy(msg, "RCR-AUTH", 8);
        memcpy(msg + 8, g_chal, 8);
        uint8_t mac[16];
        mesh_crypto::cmacWithKey(g_configKey, msg, sizeof(msg), mac);

        if (!mesh_crypto::constantTimeEqual(mac, given, 8)) {
            if (++g_fails >= MAX_FAILS) {
                lockFor(now, LOCK_MS);
                g_fails = 0;
                Serial.println("[movil] 5 intentos fallidos: enlace bloqueado 300 s");
            }
            g_chalValid = false;      // un reto no se reutiliza
            return fail(out, outCap, rid, "auth");
        }

        g_fails = 0;
        g_chalValid = false;
        uint8_t tok[16];
        esp_fill_random(tok, sizeof(tok));
        toHex(tok, 16, g_session);
        g_sessionUntil = now + SESSION_IDLE_MS;
        g_sessionStart = now;
        g_sessionVia   = transport;
        g_sessionConn  = g_bleConn;
        r["ok"]      = true;
        r["session"] = g_session;
        r["ttlS"]    = SESSION_IDLE_MS / 1000UL;
        Serial.printf("[movil] sesion abierta por %s\n",
                      transport == VIA_BLE ? "BLE" : "WiFi");
        return serializeJson(rdoc, out, outCap);
    }

    // --- de aqui en adelante hace falta sesion ---
    if (!sessionValid(sessionHex, transport, now)) {
        return fail(out, outCap, rid, "auth");
    }
    // Renovacion por uso, AQUI y no dentro de sessionValid(): hello tambien
    // la llama, y si la renovacion viviera dentro, cualquiera podria mantener
    // viva la sesion de otro sin autenticarse simplemente saludando.
    g_sessionUntil = now + SESSION_IDLE_MS;

    if (!strcmp(op, "get")) {
        bool all = false;
        bool want[9] = {false, false, false, false, false, false, false, false, false};
        JsonArray what = doc["what"].as<JsonArray>();
        for (JsonVariant v : what) {
            const char* s = v.as<const char*>();
            if (!s) continue;
            if (!strcmp(s, "all")) all = true;
            else if (!strcmp(s, "status"))   want[0] = true;
            else if (!strcmp(s, "settings")) want[1] = true;
            else if (!strcmp(s, "site"))     want[2] = true;
            else if (!strcmp(s, "cams"))     want[3] = true;
            else if (!strcmp(s, "net"))      want[4] = true;
            else if (!strcmp(s, "prov"))     want[5] = true;
            else if (!strcmp(s, "mesh"))     want[6] = true;
            else if (!strcmp(s, "datos"))    want[7] = true;
            else if (!strcmp(s, "lecturas")) want[8] = true;
        }
        r["ok"] = true;
        if (all || want[0]) fillStatus(r["status"].to<JsonObject>());
        if (all || want[1]) fillSettings(r["settings"].to<JsonObject>());
        if (all || want[2]) fillSite(r["site"].to<JsonObject>());
        if (all || want[3]) fillCams(r["cams"].to<JsonArray>());
        if (all || want[4]) fillNet(r["net"].to<JsonObject>(), now);
        if (all || want[5]) fillProv(r["prov"].to<JsonObject>());
        if (all || want[6]) fillMesh(r["mesh"].to<JsonObject>());
        // "all" no incluye datos ni lecturas: con 16 canales la respuesta no
        // cabria en RESP_MAX junto a lo demas. Se piden por su nombre.
        if (want[7]) datanode::fillJson(r["datos"].to<JsonObject>());
        if (want[8]) datanode::fillLecturas(r["lecturas"].to<JsonObject>());
        return serializeJson(rdoc, out, outCap);
    }

    if (!strcmp(op, "set")) {
        const uint32_t epoch = doc["epoch"] | 0UL;
        SetResult res{ r["applied"].to<JsonArray>(), r["rejected"].to<JsonArray>() };
        JsonObject calib = r["calibVersion"].to<JsonObject>();

        if (doc["settings"].is<JsonObject>()) applySettings(doc["settings"], res);
        if (doc["site"].is<JsonObject>())     applySite(doc["site"], epoch, res);
        if (doc["cams"].is<JsonArray>())      applyCams(doc["cams"], epoch, res, calib);
        if (doc["prov"].is<JsonObject>())     applyProv(doc["prov"], res);
        // Canales y modo del puerto RS-485. Se guardan en su propio namespace
        // de NVS al aplicarse: no dependen de "save".
        if (doc["datos"].is<JsonObject>())    datanode::applyJson(doc["datos"], res.applied, res.rejected);

        // --- cambio de red de malla ---------------------------------
        // Exige confirm:true porque no es un ajuste mas: al reiniciar, el
        // nodo deja de entenderse con los que sigan en la red anterior, y su
        // codigo de emparejamiento cambia. Se devuelve el codigo nuevo para
        // que la app lo guarde ANTES de reiniciar; si no lo guarda, el nodo
        // solo se recupera por el puerto serie o reflasheando.
        if (doc["mesh"].is<JsonObject>()) {
            JsonObject m = doc["mesh"];
            const char* nn = m["netName"] | "";
            const char* pp = m["passphrase"] | "";
            if (!(m["confirm"] | false)) {
                res.bad("mesh.confirm", "range");
            } else if (Settings.deriveMeshKey(nn, pp)) {
                res.ok("mesh.netName");
                res.ok("mesh.passphrase");
                res.rebootNeeded = true;
                char future[40];
                codeFor(Settings.v.meshKey, Settings.v.nodeId, future);
                JsonObject mo = r["mesh"].to<JsonObject>();
                mo["netId"]          = Settings.netFingerprint();
                mo["netName"]        = Settings.v.netName;
                mo["newPairingCode"] = future;
                mo["warning"]        = "guarda el codigo nuevo antes de reiniciar";
            } else {
                // Nombre vacio o demasiado largo, o frase de menos de 8
                res.bad("mesh.passphrase", "range");
            }
        }

        bool saved = false;
        if (doc["save"] | false) {
            saved = Settings.dirty() ? (Settings.save(), true) : true;
            if (NodeInfo.dirty() && !NodeInfo.save()) {
                return fail(out, outCap, rid, "nvs", "site");
            }
        }
        // ok es true si se aplico ALGO: con applied vacio, el set no sirvio
        r["ok"]           = res.applied.size() > 0;
        r["saved"]        = saved;
        // Un campo por concepto. rebootNeeded se queda como esta por
        // compatibilidad con la app, pero mezcla dos cosas: "lo que acabas de
        // escribir exige reiniciar" y "quedaba un reinicio pendiente de
        // antes". Como needsReboot() no se limpia hasta que el nodo reinicia
        // de verdad, una vez escrito algo que lo exige TODO set posterior de
        // la misma sesion respondia rebootNeeded:true, incluidos los que se
        // aplican en caliente. rebootPending publica el estado del nodo por
        // separado para que la app pueda distinguirlos.
        r["rebootNeeded"] = res.rebootNeeded || Settings.needsReboot();
        r["rebootPending"] = Settings.needsReboot();
        return serializeJson(rdoc, out, outCap);
    }

    if (!strcmp(op, "act")) {
        const char* a = doc["action"] | "";
        const bool ok = doAction(a, doc.as<JsonObject>(), r);
        r["ok"] = ok;
        if (!ok && r["note"].isNull()) r["err"] = "unsupported";
        return serializeJson(rdoc, out, outCap);
    }

    return fail(out, outCap, rid, "unknownop");
}

} // namespace cfglink
