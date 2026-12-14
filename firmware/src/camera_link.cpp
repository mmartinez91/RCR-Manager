#include "camera_link.h"
#include "config.h"
#include "settings.h"
#include "node_info.h"    // resolucion termica calibrada por camara
#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <base64.h>
#include <MD5Builder.h>
#include <math.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>

CameraLink Camera;

namespace {

struct Job { uint8_t cameraId; uint16_t eventId; };

QueueHandle_t g_jobs    = nullptr;
QueueHandle_t g_results = nullptr;

const char NUL = 0;   // para comparar hosts vacios sin literales de caracter

// ---------------------------------------------------------------------
// MD5 y HTTP Digest (RFC 2617). Hikvision exige digest por defecto.
// ---------------------------------------------------------------------
// MD5Builder viene en el core de Arduino-ESP32: evita depender de que
// mbedtls exponga las funciones antiguas o las variantes _ret segun IDF.
void md5Hex(const String& in, char out[33]) {
    MD5Builder md5;
    md5.begin();
    md5.add(in);
    md5.calculate();
    const String hex = md5.toString();
    strncpy(out, hex.c_str(), 32);
    out[32] = NUL;
}

// Extrae el valor de un parametro del WWW-Authenticate: clave="valor"
String authParam(const String& header, const char* key) {
    String needle = String(key) + "=\"";
    int i = header.indexOf(needle);
    if (i < 0) return String();
    i += needle.length();
    int j = header.indexOf("\"", i);
    if (j < 0) return String();
    return header.substring(i, j);
}

// Busca un token exacto dentro de una lista separada por comas, del estilo
// qop="auth,auth-int". Comparar por subcadena no vale: "auth" esta contenido
// en "auth-int".
bool listaTiene(const String& lista, const char* token) {
    const size_t n = strlen(token);
    int i = 0;
    while (i <= (int)lista.length()) {
        int j = lista.indexOf(',', i);
        if (j < 0) j = lista.length();
        int a = i, b = j;
        while (a < b && (lista[a] == ' ' || lista[a] == '\t')) a++;
        while (b > a && (lista[b - 1] == ' ' || lista[b - 1] == '\t')) b--;
        if ((size_t)(b - a) == n && strncmp(lista.c_str() + a, token, n) == 0) return true;
        i = j + 1;
    }
    return false;
}

String buildDigestHeader(const String& challenge, const char* uri) {
    const String realm   = authParam(challenge, "realm");
    const String nonce   = authParam(challenge, "nonce");
    const String opaque  = authParam(challenge, "opaque");
    if (realm.isEmpty() || nonce.isEmpty()) return String();

    // Se lee el VALOR de qop, no la mera presencia de la subcadena "qop" en
    // el reto. Antes bastaba con que apareciera en cualquier sitio -- incluso
    // dentro de otro parametro -- para calcular la respuesta en modo qop=auth
    // y anunciar "qop=auth" sin que la camara lo hubiera ofrecido: el servidor
    // rechazaba la autenticacion y el diagnostico del puerto serie apuntaba a
    // credenciales equivocadas, que es el peor sitio al que puede apuntar.
    const String qop = authParam(challenge, "qop");
    const bool qopAuth = listaTiene(qop, "auth");
    if (!qop.isEmpty() && !qopAuth) {
        Serial.printf("[isapi] modo de autenticacion no soportado: qop=\"%s\" "
                      "(solo se admite auth)\n", qop.c_str());
        return String();
    }

    // El algoritmo, si se declara, tiene que ser MD5: MD5-sess y SHA-256
    // cambian el calculo de HA1 y devolverian una respuesta invalida.
    const String alg = authParam(challenge, "algorithm");
    if (!alg.isEmpty() && !alg.equalsIgnoreCase("MD5")) {
        Serial.printf("[isapi] algoritmo Digest no soportado: %s\n", alg.c_str());
        return String();
    }

    char ha1[33], ha2[33], resp[33];
    md5Hex(String(Settings.camUser()) + ":" + realm + ":" + Settings.camPass(), ha1);
    md5Hex(String("GET:") + uri, ha2);

    const char* nc = "00000001";
    char cnonce[9];
    snprintf(cnonce, sizeof(cnonce), "%08x", (unsigned)esp_random());

    if (qopAuth) {
        md5Hex(String(ha1) + ":" + nonce + ":" + nc + ":" + cnonce + ":auth:" + ha2, resp);
    } else {
        md5Hex(String(ha1) + ":" + nonce + ":" + ha2, resp);
    }

    String h = "Digest username=\"" + String(Settings.camUser()) + "\", realm=\"" + realm +
               "\", nonce=\"" + nonce + "\", uri=\"" + String(uri) + "\", response=\"" +
               String(resp) + "\"";
    if (qopAuth) h += ", qop=auth, nc=" + String(nc) + ", cnonce=\"" + String(cnonce) + "\"";
    if (!opaque.isEmpty()) h += ", opaque=\"" + opaque + "\"";
    return h;
}

// ---------------------------------------------------------------------
// Parseo del XML de ISAPI (busqueda de etiquetas, sin cargar un parser)
// ---------------------------------------------------------------------
bool tagValue(const String& xml, const char* tag, float& out) {
    const String open = String("<") + tag + ">";
    int i = xml.indexOf(open);
    if (i < 0) return false;
    i += open.length();
    int j = xml.indexOf("<", i);
    if (j < 0) return false;
    out = xml.substring(i, j).toFloat();
    return true;
}

uint16_t toPixel(float raw, uint16_t axisPx) {
    if (THERMAL_COORD_NORMALIZED) {
        // Hikvision devuelve 0..1000 respecto al ancho/alto de la imagen
        raw = raw * (float)axisPx / (float)THERMAL_COORD_FULLSCALE;
    }
    if (raw < 0) raw = 0;
    if (raw > (float)(axisPx - 1)) raw = (float)(axisPx - 1);
    return (uint16_t)lroundf(raw);
}

// ---------------------------------------------------------------------
// Una consulta completa a la camara (bloqueante: corre en la tarea)
// ---------------------------------------------------------------------
bool queryCamera(uint8_t cameraId, CameraReading& out) {
    if (cameraId == 0 || cameraId > 4) return false;
    const char* host = Settings.cameraHost(cameraId);
    if (host == nullptr || host[0] == NUL) return false;
    if (!WiFi.isConnected()) return false;

    char path[128];
    snprintf(path, sizeof(path), ISAPI_THERMO_PATH, (unsigned)ISAPI_CHANNEL);

    char url[192];
    snprintf(url, sizeof(url), "http://%s:%u%s", host, (unsigned)CAMERA_HTTP_PORT, path);

    const uint32_t t0 = millis();
    HTTPClient http;
    http.setConnectTimeout(CAMERA_HTTP_TIMEOUT_MS);
    http.setTimeout(CAMERA_HTTP_TIMEOUT_MS);
    if (!http.begin(url)) return false;

    static const char* headerKeys[] = { "WWW-Authenticate" };
    http.collectHeaders(headerKeys, 1);

    int code = http.GET();

    // Reto Digest: repetimos la peticion firmada
    if (code == HTTP_CODE_UNAUTHORIZED) {
        const String challenge = http.header("WWW-Authenticate");
        http.end();

        String auth;
        if (challenge.indexOf("Digest") >= 0) {
            auth = buildDigestHeader(challenge, path);
        }
        if (auth.isEmpty()) {
            // NO se retrocede a Basic. Basic manda usuario y contrasena en
            // base64 -- reversible, no cifrado -- sobre HTTP en claro, y el
            // retroceso lo disparaba cualquiera que contestase un 401 sin
            // ofrecer Digest. Es decir, bastaba con suplantar a la camara en
            // la red del nodo para que el propio nodo entregase las
            // credenciales. Las credenciales son unicas para las cuatro
            // camaras, asi que se pierden todas de una vez.
            Serial.printf("[isapi] camara %u: esquema de autenticacion no "
                          "soportado (el reto no ofrece Digest). No se envian "
                          "credenciales.\n", cameraId);
            return false;
        }

        if (!http.begin(url)) return false;
        http.setConnectTimeout(CAMERA_HTTP_TIMEOUT_MS);
        http.setTimeout(CAMERA_HTTP_TIMEOUT_MS);
        http.addHeader("Authorization", auth);
        code = http.GET();
    }

    if (code != HTTP_CODE_OK) {
        Serial.printf("[isapi] camara %u -> HTTP %d\n", cameraId, code);
        http.end();
        return false;
    }

    // Lectura ACOTADA en tamano y en tiempo. Antes era http.getString(),
    // que crece hasta que la camara cierre la conexion: una camara
    // comprometida, suplantada en la LAN del poste o simplemente averiada
    // podia agotar el heap y reiniciar el nodo. Se acota por bytes y por un
    // plazo propio, y se cede el nucleo entre lecturas (esto corre en la
    // tarea "isapi", que ya usa vTaskDelay, pero probe() lo llama desde el
    // bucle principal).
    String xml;
    {
        const int declared = http.getSize();     // -1 si viene troceada
        if (declared > (int)CAMERA_MAX_RESPONSE) {
            Serial.printf("[isapi] camara %u: anuncia %d B, techo %u: descartada\n",
                          cameraId, declared, (unsigned)CAMERA_MAX_RESPONSE);
            http.end();
            return false;
        }
        WiFiClient* stream = http.getStreamPtr();
        if (stream == nullptr) { http.end(); return false; }
        xml.reserve(declared > 0 ? (size_t)declared + 1 : 512);

        char chunk[129];
        const uint32_t plazo = millis() + CAMERA_HTTP_TIMEOUT_MS;
        bool cortada = false;
        while ((int32_t)(millis() - plazo) < 0) {
            if (declared > 0 && xml.length() >= (size_t)declared) break;
            const int hay = stream->available();
            if (hay <= 0) {
                if (!stream->connected()) break;   // la camara cerro: hemos acabado
                vTaskDelay(pdMS_TO_TICKS(2));
                continue;
            }
            size_t room = CAMERA_MAX_RESPONSE - xml.length();
            if (room == 0) { cortada = true; break; }
            size_t want = (size_t)hay;
            if (want > sizeof(chunk) - 1) want = sizeof(chunk) - 1;
            if (want > room) want = room;
            const int got = stream->readBytes((uint8_t*)chunk, want);
            if (got <= 0) break;
            chunk[got] = 0;
            xml.concat(chunk);
        }
        http.end();
        if (cortada) {
            Serial.printf("[isapi] camara %u: respuesta por encima de %u B: descartada\n",
                          cameraId, (unsigned)CAMERA_MAX_RESPONSE);
            return false;
        }
    }

    float temp = 0, x = -1, y = -1;
    const bool hasTemp = tagValue(xml, ISAPI_TAG_TEMP, temp);
    const bool hasX    = tagValue(xml, ISAPI_TAG_X, x);
    const bool hasY    = tagValue(xml, ISAPI_TAG_Y, y);

    if (!hasTemp && !(hasX && hasY)) {
        // La camara contesto pero con un esquema que no reconocemos. Se
        // imprime el principio para poder ajustar ISAPI_TAG_* en campo.
        Serial.printf("[isapi] camara %u: XML sin etiquetas conocidas: %.120s\n",
                      cameraId, xml.c_str());
        return false;
    }

    // La resolucion termica es la CALIBRADA de esta camara, no las macros de
    // compilacion. La plataforma divide por la resolucion provisionada
    // (geo.js: fov_h_deg / cam.res_x), asi que escalar aqui con 640x512
    // mientras alla se dividia por 384x288 desviaba el rumbo del foco unos
    // 15 grados sin que nada lo detectara: el recorte de toPixel() es a
    // axisPx-1 = 639, muy por encima del 0..383 que espera el receptor.
    //
    // Se copian a locales al entrar: la tarea "isapi" corre en el nucleo 0 y
    // config_link puede reescribir NodeInfo desde loop() en el nucleo 1.
    const CamCalib& cal = NodeInfo.cam[cameraId - 1];
    const uint16_t axisX = cal.resX ? cal.resX : (uint16_t)THERMAL_WIDTH;
    const uint16_t axisY = cal.resY ? cal.resY : (uint16_t)THERMAL_HEIGHT;

    out.cameraId     = cameraId;
    // "Tengo temperatura" y "tengo pixel" son dos cosas distintas. Antes, una
    // respuesta con temperatura y sin coordenadas dejaba el pixel en (0,0) y
    // lo publicaba con ALARM_FLAG_ENRICHED, o sea sellado como MEDIDO: la
    // plataforma sobreescribia con eso la estimacion por eje optico, que si
    // era buena, y se quedaba sin coordenadas o con un punto falso.
    out.hasPixel     = (hasX && hasY);
    out.pixelX       = out.hasPixel ? toPixel(x, axisX) : 0;
    out.pixelY       = out.hasPixel ? toPixel(y, axisY) : 0;
    out.maxTempDeciC = hasTemp ? (int16_t)lroundf(temp * 10.0f) : 0;
    out.latencyMs    = (uint16_t)(millis() - t0);
    out.ok           = true;
    return true;
}

} // namespace

// ---------------------------------------------------------------------
// Tarea de red (nucleo 0). El bucle LoRa vive en el nucleo 1.
// ---------------------------------------------------------------------
void cameraLinkTask(void*) {
    for (;;) {
        Job job;
        if (xQueueReceive(g_jobs, &job, portMAX_DELAY) != pdTRUE) continue;

        CameraReading r;
        bool got = false;
        for (uint8_t t = 0; t < CAMERA_ENRICH_MAX_TRIES && !got; ++t) {
            got = queryCamera(job.cameraId, r);
            if (!got) vTaskDelay(pdMS_TO_TICKS(250));
        }

        r.cameraId = job.cameraId;
        r.eventId  = job.eventId;
        r.ok       = got;

        // Quede en linea o caida, esta camara YA se ha sondeado: a partir de
        // aqui _onlineMask dice la verdad sobre ella y no hay que presumir.
        Camera._probedMask |= (uint8_t)(1u << (job.cameraId - 1));

        if (got) {
            Camera._ok++;
            Camera._onlineMask |= (uint8_t)(1u << (job.cameraId - 1));
        } else {
            Camera._fail++;
            Camera._onlineMask &= (uint8_t)~(1u << (job.cameraId - 1));
        }

        xQueueSend(g_results, &r, 0);
    }
}

uint8_t CameraLink::configuredMask() const {
    uint8_t m = 0;
    for (uint8_t i = 0; i < Settings.camCount(); ++i) {
        if (Settings.cameraHost(i + 1)[0] != NUL) m |= (uint8_t)(1u << i);
    }
    return m;
}

void CameraLink::begin() {
    if (!CAMERA_ENRICH_ENABLED) {
        Serial.println("[isapi] enriquecimiento desactivado (solo contacto seco)");
        return;
    }

    uint8_t configured = 0;
    for (uint8_t i = 0; i < Settings.camCount(); ++i) {
        if (Settings.cameraHost(i + 1)[0] != NUL) configured++;
    }
    if (configured == 0) {
        Serial.println("[isapi] ninguna camara con IP configurada: la alarma "
                       "saldra solo con el eje optico");
        return;
    }

    // El nodo camara necesita IP para hablar con la camara
    // El WiFi ya lo ha levantado setup(): aqui solo se arranca la tarea.

    g_jobs    = xQueueCreate(4, sizeof(Job));
    g_results = xQueueCreate(4, sizeof(CameraReading));
    if (!g_jobs || !g_results) {
        Serial.println("[isapi] ERROR: sin memoria para las colas");
        return;
    }

    // Nucleo 0: nunca compite con el bucle de radio (nucleo 1)
    xTaskCreatePinnedToCore(cameraLinkTask, "isapi", 6144, nullptr, 1, nullptr, 0);

    _online = true;
    Serial.printf("[isapi] %u camara(s) configurada(s), consulta en nucleo 0\n", configured);
}

bool CameraLink::configured(uint8_t cameraId) const {
    if (cameraId == 0 || cameraId > Settings.camCount()) return false;
    return Settings.cameraHost(cameraId)[0] != NUL;
}

bool CameraLink::request(uint8_t cameraId, uint16_t eventId) {
    if (!_online || !g_jobs || !configured(cameraId)) return false;
    Job job{ cameraId, eventId };
    return xQueueSend(g_jobs, &job, 0) == pdTRUE;
}

bool CameraLink::poll(CameraReading& out) {
    if (!g_results) return false;
    return xQueueReceive(g_results, &out, 0) == pdTRUE;
}

void CameraLink::status(char* out, size_t cap) const {
    if (!CAMERA_ENRICH_ENABLED) { snprintf(out, cap, "ISAPI off"); return; }
    if (!_online)               { snprintf(out, cap, "ISAPI sin config"); return; }
    if (!WiFi.isConnected())    { snprintf(out, cap, "ISAPI sin red"); return; }
    snprintf(out, cap, "ISAPI ok:%lu err:%lu", (unsigned long)_ok, (unsigned long)_fail);
}
