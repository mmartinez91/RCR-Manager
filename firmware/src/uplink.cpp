#include "uplink.h"
#include "settings.h"
#include <Arduino.h>
#include <string.h>
#include <stdio.h>

// Con el firmware unificado esto se compila SIEMPRE, en los tres roles.
//
// La pila de red forma parte del binario comun, pero solo se inicia y procesa
// cuando Settings indica el rol ROUTER.
//
// Coste medido: el flash pasa de ~46% (repetidor, sin pila de red) a ~55%
// de una particion de 3.34 MB. No es el factor limitante.
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <time.h>

UplinkManager Uplink;

namespace {

uint32_t     g_lastWifiTry = 0;
bool         g_timeSyncStarted = false;
uint32_t     g_lastTlsWarning = 0;

constexpr uint32_t FLUSH_BACKOFF_MS = 10000;
constexpr uint32_t WIFI_RETRY_MS    = 30000;
// Cada cuanto se reintenta el enlace principal cuando estamos en el respaldo
constexpr uint32_t LINK_RETURN_MS   = 600000;   // 10 min
// Cuarentena despues de conmutar: una reasociacion tarda 3-8 s y durante ese
// rato las entregas fallan por definicion. Sin esta espera, cada fallo
// conmutaba otra vez, y como el vaciado de la cola reintenta cada 10 s, un
// corte de Internet con dos perfiles provisionados dejaba el WiFi dando
// tumbos entre las dos redes en lugar de quedarse quieto en una.
constexpr uint32_t LINK_SETTLE_MS   = 60000;    // 1 min
// Tope del handshake TLS. WiFiClientSecure::setHandshakeTimeout recibe
// SEGUNDOS y los multiplica por 1000, asi que aqui van segundos: pasarle
// uplinkTimeoutMs fijaria 2500 s, mucho peor que el defecto de 120 s.
constexpr unsigned long TLS_HANDSHAKE_S = 5;
constexpr time_t   TLS_MIN_UNIX_TIME = 1735689600; // 2025-01-01

bool tlsClockReady() {
    if (time(nullptr) >= TLS_MIN_UNIX_TIME) return true;
    if (!g_timeSyncStarted) {
        // No se bloquea el bucle de radio: las alarmas quedan en la cola de
        // uplink y el SNTP se completa de forma asincrona.
        configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
        g_timeSyncStarted = true;
        Serial.println("[uplink] sincronizando reloj para validar TLS");
    }
    return false;
}

void warnTls(const char* why) {
    const uint32_t now = millis();
    if (g_lastTlsWarning == 0 || (uint32_t)(now - g_lastTlsWarning) >= 60000UL) {
        Serial.printf("[uplink] HTTPS bloqueado: %s\n", why);
        g_lastTlsWarning = now;
    }
}

void addFirePayload(JsonObject p, const FireAlarmPayload& f) {
    p["eventId"]      = f.eventId;
    p["cameraId"]     = f.cameraId;
    p["alarmType"]    = f.alarmType;
    p["pixelX"]       = f.pixelX;
    p["pixelY"]       = f.pixelY;
    p["maxTempDeciC"] = f.maxTempDeciC;
    p["batteryPct"]   = f.batteryPct;
    p["flags"]        = f.flags;
    p["attempt"]      = f.attempt;
    p["dutyRemainingS"] = f.dutyRemainingS;
    // Banderas utiles para la central, ya desglosadas
    p["enriched"]     = (f.flags & ALARM_FLAG_ENRICHED) != 0;
    p["dutyOverride"] = (f.flags & ALARM_FLAG_DUTY_OVERRIDE) != 0;
}

void addTelemetryPayload(JsonObject p, const TelemetryPayload& t) {
    p["batteryPct"]      = t.batteryPct;
    p["batteryMv"]       = t.batteryMv;
    p["cameraOnlineMask"]= t.cameraOnlineMask;
    p["cameraAlarmMask"] = t.cameraAlarmMask;
    p["lastRssiDbm"]     = t.lastRssiDbm;
    p["uptimeMin"]       = t.uptimeMin;
    p["rxCount"]         = t.rxCount;
    p["dutyPermille"]    = t.dutyPermille;
    p["resetReason"]     = t.resetReason;
    p["dutyRemainingS"]  = t.dutyRemainingS;
    // Acceso de configuracion abierto: la central tiene que poder alarmar
    p["accessIface"]     = (uint8_t)(t.accessState & 0x03);
    p["accessLeftMin"]   = (uint8_t)(t.accessState >> 2);
}

} // namespace

void UplinkManager::begin() {
    // El WiFi ya lo ha levantado setup() para los tres roles: aqui solo se
    // valida la configuracion del uplink. No se enlaza una pila MQTT: reducir
    // protocolos accesibles tambien reduce superficie de ataque.

    if (Settings.mqttHost()[0] != '\0') {
        // Configuracion heredada: no se borra automaticamente, pero tampoco
        // se usa. MQTT/1883 expondria usuario, clave y alarmas en claro.
        Serial.println("[uplink] MQTT legado deshabilitado: use HTTPS con CA");
    }

    // El token entra en la cuenta de "configurado": sin el, la plataforma
    // responde 401 a todo, asi que anunciarse listo era una mentira que solo
    // se descubria al primer POST.
    const bool httpsReady = strncmp(Settings.httpPostUrl(), "https://", 8) == 0 &&
                            Settings.httpCaPem()[0] != '\0' &&
                            Settings.ingestToken()[0] != '\0';
    Serial.printf("[uplink] SSID %s | HTTPS+CA+token: %s | MQTT: off\n",
                  Settings.v.ssid, httpsReady ? "configurado" : "incompleto");
}

bool UplinkManager::online() const {
    if (!WiFi.isConnected()) return false;
    return strncmp(Settings.httpPostUrl(), "https://", 8) == 0 &&
           Settings.httpCaPem()[0] != '\0' &&
           Settings.ingestToken()[0] != '\0' && tlsClockReady();
}

uint8_t UplinkManager::queueDepth() const {
    uint8_t n = 0;
    for (const auto& s : _q) if (s.used) n++;
    return n;
}

void UplinkManager::status(char* out, size_t cap) const {
    if (WiFi.isConnected()) {
        if (strncmp(Settings.httpPostUrl(), "https://", 8) == 0 &&
            Settings.httpCaPem()[0] != '\0' && time(nullptr) >= TLS_MIN_UNIX_TIME) {
            snprintf(out, cap, "WIFI+TLS ok");
        } else {
            snprintf(out, cap, "WIFI sin TLS");
        }
    } else {
        snprintf(out, cap, "sin red");
    }
}

// ---------------------------------------------------------------------
// Construccion del JSON (contrato docs/platform-api.md)
// ---------------------------------------------------------------------

uint8_t UplinkManager::publish(const MeshHeader& hdr, const uint8_t* payload,
                               const RxInfo& rx) {
    JsonDocument doc;

    doc["msgType"]   = hdr.msgType;
    doc["originId"]  = hdr.originId;
    doc["msgId"]     = hdr.msgId;
    doc["nodeType"]  = hdr.nodeType;
    doc["hopCount"]  = hdr.hopCount;
    doc["lastRelay"] = hdr.lastRelay;
    doc["gatewayId"] = Settings.v.nodeId;
    // Por que camino ha salido: permite ver en la plataforma que enlace esta
    // sosteniendo la red, no solo que el mensaje llego.
    doc["link"]      = _link + 1;
    doc["linkSsid"]  = Settings.ssidFor(_link);
    doc["linkType"]  = Settings.linkKindName(_link);
    doc["nodeName"]  = Settings.displayName();
    doc["rxRssi"]    = ((int)(rx.rssi * 10)) / 10.0f;
    doc["rxSnr"]     = ((int)(rx.snr * 10)) / 10.0f;

    // Un payload mas corto que su estructura solo puede venir de firmware
    // incompatible o de una trama manipulada. Se sube la envolvente (que
    // ya es informacion: quien, cuando, con que RSSI) pero no se leen
    // bytes que no existen.
    if (payload == nullptr || !frame::payloadLenOk(hdr.msgType, hdr.payloadLen)) {
        doc["payloadError"] = "longitud incompatible";
        payload = nullptr;
    }

    JsonObject p = doc["payload"].to<JsonObject>();
    switch (hdr.msgType) {
        case MSG_FIRE_ALARM:
        case MSG_ALARM_CLEAR:
            if (payload) addFirePayload(p, *(const FireAlarmPayload*)payload);
            break;
        case MSG_TELEMETRY:
            if (payload) addTelemetryPayload(p, *(const TelemetryPayload*)payload);
            break;
        case MSG_CLOUD_ACK: {
            if (!payload) break;
            const CloudAckPayload& a = *(const CloudAckPayload*)payload;
            p["ackOriginId"] = a.ackOriginId;
            p["ackEventId"]  = a.ackEventId;
            p["gatewayId"]   = a.gatewayId;
            p["status"]      = a.status;
            break;
        }
        case MSG_PING: {
            if (!payload) break;
            const PingPayload& pp = *(const PingPayload*)payload;
            p["nonce"]      = pp.nonce;
            p["txPowerDbm"] = pp.txPowerDbm;
            break;
        }
        case MSG_DATA: {
            // El router NO interpreta los elementos: sube el payload en hex.
            // Asi un tipo de valor nuevo en los nodos de campo solo exige
            // actualizar el decodificador de la plataforma, no reflashear
            // los routers, que son los que peor acceso tienen.
            if (!payload) break;
            char hex[2 * RCR_MAX_FRAME + 1];
            for (uint8_t i = 0; i < hdr.payloadLen; ++i) {
                snprintf(hex + 2 * i, 3, "%02x", payload[i]);
            }
            hex[2 * hdr.payloadLen] = 0;
            p["hex"] = hex;
            break;
        }
        default:
            break;
    }

    char json[UPLINK_PAYLOAD_MAX];
    // Se mide ANTES de serializar. La guarda anterior comparaba el valor que
    // devuelve serializeJson contra sizeof(json), y eso NUNCA puede cumplirse:
    // serializeJson trunca y devuelve como maximo sizeof-1. O sea que un JSON
    // que no cabia se enviaba cortado y sintacticamente invalido, la
    // plataforma lo rechazaba y aqui no se contaba como descartado. Fallar en
    // silencio en el unico camino que saca las alarmas a la nube es el peor
    // sitio posible para un fallo silencioso.
    const size_t need = measureJson(doc);
    if (need + 1 > sizeof(json)) {
        _dropped++;
        _tooBig++;
        Serial.printf("[uplink] JSON de %u B no cabe en %u (tipo %u): DESCARTADO\n",
                      (unsigned)need, (unsigned)sizeof(json), hdr.msgType);
        return 1;
    }
    const size_t len = serializeJson(doc, json, sizeof(json));
    if (len == 0) {
        _dropped++;
        return 1;
    }

    if (online()) {
        const Delivery d = deliverNow(json, len, hdr.msgType);
        if (d == Delivery::Ok) {
            _delivered++;
            return 0;
        }
        // Rechazo permanente: NO se encola. Reintentarlo daria el mismo 4xx y
        // solo gastaria un hueco de cola y otro POST. Y se devuelve 1, o sea
        // "sin ACK LoRa", a proposito: el nodo de origen debe seguir creyendo
        // que su trama no ha llegado a la nube, porque es precisamente eso lo
        // que hace util al segundo router.
        if (d == Delivery::Rejected) return 1;
    }
    if (!push(json, len, hdr.msgType)) _dropped++;
    return 1;
}

uint8_t UplinkManager::publishSerial(const MeshHeader& hdr, const RxInfo& rx,
                                     uint8_t puerto, uint8_t seq, uint8_t frags,
                                     const uint8_t* datos, size_t n) {
    JsonDocument doc;

    // Misma envolvente que publish(), con los datos del ultimo fragmento.
    // msgId es el del ultimo fragmento: la clave de deduplicacion de una
    // trama recompuesta es (red, originId, puerto, seq), que va en payload.
    doc["msgType"]   = MSG_SERIAL;
    doc["originId"]  = hdr.originId;
    doc["msgId"]     = hdr.msgId;
    doc["nodeType"]  = hdr.nodeType;
    doc["hopCount"]  = hdr.hopCount;
    doc["lastRelay"] = hdr.lastRelay;
    doc["gatewayId"] = Settings.v.nodeId;
    doc["link"]      = _link + 1;
    doc["linkSsid"]  = Settings.ssidFor(_link);
    doc["linkType"]  = Settings.linkKindName(_link);
    doc["nodeName"]  = Settings.displayName();
    doc["rxRssi"]    = ((int)(rx.rssi * 10)) / 10.0f;
    doc["rxSnr"]     = ((int)(rx.snr * 10)) / 10.0f;

    JsonObject p = doc["payload"].to<JsonObject>();
    p["puerto"] = puerto;
    p["seq"]    = seq;
    p["frags"]  = frags;
    p["n"]      = (unsigned)n;
    // Mismo criterio que MSG_DATA: el router no interpreta, sube en hex.
    char hex[2 * 300 + 1];
    if (n > 300) n = 300;
    for (size_t i = 0; i < n; ++i) snprintf(hex + 2 * i, 3, "%02x", datos[i]);
    hex[2 * n] = 0;
    p["hex"] = hex;

    char json[UPLINK_PAYLOAD_MAX];
    // Se mide ANTES de serializar: ver publish().
    const size_t need = measureJson(doc);
    if (need + 1 > sizeof(json)) {
        _dropped++;
        _tooBig++;
        Serial.printf("[uplink] JSON de %u B no cabe en %u (tipo %u): DESCARTADO\n",
                      (unsigned)need, (unsigned)sizeof(json), (unsigned)MSG_SERIAL);
        return 1;
    }
    const size_t len = serializeJson(doc, json, sizeof(json));
    if (len == 0) {
        _dropped++;
        return 1;
    }

    if (online()) {
        const Delivery d = deliverNow(json, len, MSG_SERIAL);
        if (d == Delivery::Ok) {
            _delivered++;
            return 0;
        }
        if (d == Delivery::Rejected) return 1;
    }
    if (!push(json, len, MSG_SERIAL)) _dropped++;
    return 1;
}

uint8_t UplinkManager::publishDirect(uint8_t msgType, const void* payload,
                                     uint8_t payloadLen, uint16_t msgId,
                                     uint8_t nodeType) {
    JsonDocument doc;

    doc["msgType"]   = msgType;
    doc["originId"]  = Settings.v.nodeId;
    doc["msgId"]     = msgId;
    doc["nodeType"]  = nodeType;
    doc["hopCount"]  = 0;
    doc["lastRelay"] = Settings.v.nodeId;
    doc["gatewayId"] = Settings.v.nodeId;
    doc["rxRssi"]    = WiFi.isConnected() ? (float)WiFi.RSSI() : 0.0f;
    doc["rxSnr"]     = 0;
    doc["linkType"]  = Settings.linkKindName(_link);

    JsonObject p = doc["payload"].to<JsonObject>();
    switch (msgType) {
        case MSG_TELEMETRY:
            if (payloadLen >= sizeof(TelemetryPayload))
                addTelemetryPayload(p, *(const TelemetryPayload*)payload);
            break;
        case MSG_FIRE_ALARM:
        case MSG_ALARM_CLEAR:
            if (payloadLen >= sizeof(FireAlarmPayload))
                addFirePayload(p, *(const FireAlarmPayload*)payload);
            break;
        default:
            break;
    }

    char json[UPLINK_PAYLOAD_MAX];
    // Se mide ANTES de serializar. La guarda anterior comparaba el valor que
    // devuelve serializeJson contra sizeof(json), y eso NUNCA puede cumplirse:
    // serializeJson trunca y devuelve como maximo sizeof-1. O sea que un JSON
    // que no cabia se enviaba cortado y sintacticamente invalido, la
    // plataforma lo rechazaba y aqui no se contaba como descartado. Fallar en
    // silencio en el unico camino que saca las alarmas a la nube es el peor
    // sitio posible para un fallo silencioso.
    const size_t need = measureJson(doc);
    if (need + 1 > sizeof(json)) {
        _dropped++;
        _tooBig++;
        Serial.printf("[uplink] JSON de %u B no cabe en %u (tipo %u): DESCARTADO\n",
                      (unsigned)need, (unsigned)sizeof(json), msgType);
        return 1;
    }
    const size_t len = serializeJson(doc, json, sizeof(json));
    if (len == 0) {
        _dropped++;
        return 1;
    }

    if (online()) {
        const Delivery d = deliverNow(json, len, msgType);
        if (d == Delivery::Ok) {
            _delivered++;
            return 0;
        }
        if (d == Delivery::Rejected) return 1;   // ver publish(): no se encola
    }
    if (!push(json, len, msgType)) _dropped++;
    return 1;
}

// ---------------------------------------------------------------------
// Cola de entrega
// ---------------------------------------------------------------------

bool UplinkManager::push(const char* json, size_t len, uint8_t msgType) {
    for (auto& s : _q) {
        if (!s.used) {
            memcpy(s.json, json, len);
            s.json[len] = '\0';
            s.len      = (uint16_t)len;
            s.msgType  = msgType;
            s.queuedAt = millis();
            s.used     = true;
            return true;
        }
    }
    // Cola llena: una alarma no puede perderse. Expulsamos la telemetria
    // mas antigua para hacerle hueco.
    if (msgType == MSG_FIRE_ALARM || msgType == MSG_ALARM_CLEAR) {
        for (auto& s : _q) {
            if (s.used && s.msgType == MSG_TELEMETRY) {
                memcpy(s.json, json, len);
                s.json[len] = '\0';
                s.len      = (uint16_t)len;
                s.msgType  = msgType;
                s.queuedAt = millis();
                return true;
            }
        }
    }
    return false;
}

UplinkManager::Delivery UplinkManager::deliverNow(const char* json, size_t len,
                                                 uint8_t msgType) {
    // Intento por el enlace activo: HTTPS es el unico transporte habilitado.
    const int code = tryHttp(json, len);

    if (code == HTTP_CODE_OK || code == HTTP_CODE_CREATED) {
        _linkOk[_link]++;
        _linkSince = millis();      // el enlace da senales de vida
        return Delivery::Ok;
    }

    // Un 4xx NO es un fallo de linea: el POST llego, el TLS valido y el
    // servidor contesto que no lo quiere. Reintentarlo es inutil, porque el
    // mismo JSON con el mismo token dara el mismo 4xx, y como la cola solo
    // avanzaba con exito, _q[0] se quedaba atascado PARA SIEMPRE y nada de lo
    // que venia detras salia nunca -- alarmas de incendio incluidas. Con un
    // token por router y hasheado en la plataforma, un 401 no es una
    // hipotesis: basta rotar el token o provisionar mal la URL.
    //
    // 408 y 429 son la excepcion: no dicen "no", dicen "ahora no", y por eso
    // si merecen reintento.
    if (code >= 400 && code < 500 && code != 408 && code != 429) {
        _rejected++;
        Serial.printf("[uplink] la plataforma RECHAZA el envio (HTTP %d): se "
                      "DESCARTA para no bloquear la cola. Revisa el token de "
                      "ingesta y la URL de la plataforma.\n", code);
        return Delivery::Rejected;
    }

    // code == 0: no se ha llegado a intentar (falta URL, falta CA o el reloj
    // todavia no permite validar el certificado). Tampoco es un fallo de la
    // linea, asi que no cuenta como tal ni conmuta de perfil: al arrancar,
    // con el reloj aun sin sincronizar, esto habria tirado el WiFi una y otra
    // vez justo mientras esperaba la hora que necesita para validar la CA.
    if (code == 0) return Delivery::Retry;

    // Ha fallado la linea entera. Si hay respaldo y el modo lo permite, se
    // CONMUTA de red. El elemento se queda en la cola y se reintentara solo
    // cuando el enlace nuevo este arriba: por eso no se pierde nada, aunque
    // la entrega tarde unos segundos mas.
    //
    // Pero NO se conmuta si acabamos de conmutar: la reasociacion tarda 3-8 s
    // y en ese hueco las entregas fallan por definicion. Sin la cuarentena,
    // un corte de Internet con dos perfiles provisionados hacia rebotar el
    // WiFi entre las dos redes cada 10 s -- y de paso tiraba la red LOCAL,
    // que es por donde se llega al nodo para diagnosticarlo.
    _linkFail[_link]++;
    if (Settings.v.linkPref == 0 && Settings.hasSecondary() &&
        (uint32_t)(millis() - _switchedAt) > LINK_SETTLE_MS) {
        switchLink("la linea no responde");
    }
    return Delivery::Retry;
}

void UplinkManager::switchLink(const char* why) {
    const uint8_t next = (uint8_t)(_link ^ 1);
    if (Settings.ssidFor(next)[0] == 0) return;   // no hay a donde ir
    Serial.printf("[uplink] %s: conmutando del perfil %u al %u (%s)\n",
                  why, _link + 1, next + 1, Settings.ssidFor(next));
    _link         = next;
    _linkSince    = millis();
    _switchedAt   = millis();
    _linkSwitches++;
    WiFi.disconnect(true);
    Settings.applyNetwork(_link);
}

const char* UplinkManager::linkName() const {
    return Settings.ssidFor(_link);
}

int UplinkManager::tryHttp(const char* json, size_t len) {
    const char* url = Settings.httpPostUrl();
    if (url[0] == '\0') return 0;
    if (strncmp(url, "https://", 8) != 0) {
        warnTls("la URL no usa https://");
        return 0;
    }
    if (Settings.httpCaPem()[0] == '\0') {
        warnTls("falta la CA provisionada");
        return 0;
    }
    if (!tlsClockReady()) {
        warnTls("reloj aun no sincronizado");
        return 0;
    }
    // Sin token, la plataforma contesta 401 a todo. Antes se posteaba igual:
    // el nodo se declaraba en linea, mandaba la telemetria sin credencial y
    // -- con el 4xx ahora tratado como rechazo permanente -- se habria puesto
    // a tirar a la basura todo lo que encolara, incluidas las alarmas.
    if (Settings.ingestToken()[0] == '\0') {
        warnTls("falta el token de ingesta");
        return 0;
    }

    // Timeout configurable (2.5 s por defecto): es el margen tras el cual
    // se da la linea por caida y se conmuta al respaldo. Antes eran 5 s
    // fijos, demasiado para una alarma de incendio. Cuenta DOS veces, para
    // conectar y para esperar respuesta, y el handshake TLS va por su cuenta:
    // el tope de la llamada completa es ~10 s. Ver la cabecera.
    HTTPClient http;
    WiFiClientSecure tls;
    tls.setCACert(Settings.httpCaPem());
    // setConnectTimeout/setTimeout NO acotan el handshake TLS: el suyo es un
    // temporizador propio de WiFiClientSecure con un defecto de 120 s. Un
    // extremo que acepta la conexion TCP y luego no completa el handshake
    // bloqueaba el bucle principal esos dos minutos -- con la radio sin
    // atender y las alarmas esperando -- por mucho que el comentario de al
    // lado prometiera 2,5 s.
    tls.setHandshakeTimeout(TLS_HANDSHAKE_S);
    http.setConnectTimeout(Settings.v.uplinkTimeoutMs);
    http.setTimeout(Settings.v.uplinkTimeoutMs);
    if (!http.begin(tls, url)) return -1;
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-RCR-Token", Settings.ingestToken());

    // POST() devuelve el codigo HTTP, o un HTTPC_ERROR_* negativo si no ha
    // llegado a haber respuesta. Los negativos caen en la rama de reintento
    // por ser menores que 400, que es lo correcto: son fallos de transporte.
    const int code = http.POST((uint8_t*)json, len);
    http.end();
    return code;
}

int8_t UplinkManager::wifiRssi() const {
    return WiFi.isConnected() ? (int8_t)WiFi.RSSI() : (int8_t)0;
}

const char* UplinkManager::ip() const {
    if (!WiFi.isConnected()) { snprintf(_ipBuf, sizeof(_ipBuf), "sin IP"); return _ipBuf; }
    const IPAddress a = WiFi.localIP();
    snprintf(_ipBuf, sizeof(_ipBuf), "%u.%u.%u.%u", a[0], a[1], a[2], a[3]);
    return _ipBuf;
}

uint32_t UplinkManager::offlineMs(uint32_t nowMs) const {
    if (WiFi.isConnected() || _offlineSince == 0) return 0;
    return (uint32_t)(nowMs - _offlineSince);
}

uint32_t UplinkManager::oldestQueuedMs(uint32_t nowMs) const {
    uint32_t oldest = 0;
    for (const auto& s : _q) {
        if (!s.used || s.queuedAt == 0) continue;
        const uint32_t age = (uint32_t)(nowMs - s.queuedAt);
        if (age > oldest) oldest = age;
    }
    return oldest;
}

// ---------------------------------------------------------------------
// Bucle: mantenimiento de WiFi y vaciado de la cola HTTPS
// ---------------------------------------------------------------------

void UplinkManager::loop() {
    const uint32_t now = millis();

    // Transiciones de WiFi: en un router en el monte, "cuantas veces se ha
    // caido" y "cuanto lleva caido" son la mitad del diagnostico.
    const bool up = WiFi.isConnected();
    if (up && _onlineSince == 0) {
        _onlineSince   = now;
        _offlineSince  = 0;
        // La PRIMERA asociacion no es una reconexion. Contarla inflaba el
        // diagnostico de todo router recien arrancado.
        if (_everOnline && _reconnects < 0xFFFF) _reconnects++;
        _everOnline = true;
    } else if (!up && _offlineSince == 0) {
        // La condicion era "_onlineSince != 0", o sea "solo si antes estaba
        // arriba". Un router que nunca ha logrado asociarse no fijaba nunca el
        // origen del contador, y offlineMs() devolvia 0: en pantalla y en la
        // consola figuraba como "0 ms sin red" precisamente el nodo que no ha
        // tenido red en su vida.
        _onlineSince  = 0;
        _offlineSince = now;
    }

    // Reintento de union a la red, solo en modo cliente: en modo AP el nodo
    // ES la red, y en modo apagado no hay nada que reintentar.
    if (Settings.netIsClient() && !WiFi.isConnected()) {
        if ((int32_t)(now - g_lastWifiTry) >= 0) {
            g_lastWifiTry = now + WIFI_RETRY_MS;
            // Si el perfil activo no levanta, se prueba el otro: una red
            // que ha desaparecido no se arregla insistiendo en ella.
            if (Settings.v.linkPref == 0 && Settings.hasSecondary()) {
                switchLink("no se puede unir a la red");
            } else {
                WiFi.disconnect(true);
                WiFi.begin(Settings.ssidFor(_link), Settings.passFor(_link));
            }
        }
    }

    // Vuelta al principal: una linea de respaldo es respaldo, no destino. Si
    // llevamos LINK_RETURN_MS en el secundario, se prueba el principal otra
    // vez; si sigue caido, la propia entrega volvera a conmutar.
    //
    // Se mide con _switchedAt y no con _linkSince: _linkSince se refresca con
    // cada entrega correcta, asi que mientras el respaldo funcionaba nunca
    // llegaba a cumplir los 10 minutos y el nodo se quedaba en el secundario
    // para siempre. Es decir, la vuelta solo ocurria si el respaldo tambien
    // fallaba, que es justo cuando no sirve de nada.
    if (Settings.v.linkPref == 0 && _link == 1 &&
        (uint32_t)(now - _switchedAt) > LINK_RETURN_MS) {
        switchLink("toca reintentar el principal");
    }

    // Un elemento por pasada, con backoff si la entrega falla. Sin asociacion
    // no se intenta: un POST sin WiFi falla en el transporte, y eso contaba
    // como fallo de linea y conmutaba de perfil cada 10 s.
    if (_q[0].used && up && (int32_t)(now - _nextFlush) >= 0) {
        const Delivery d = deliverNow(_q[0].json, _q[0].len, _q[0].msgType);
        if (d == Delivery::Retry) {
            _nextFlush = now + FLUSH_BACKOFF_MS;
        } else {
            // Ok o Rejected: en los dos casos el elemento SALE de la cola. Un
            // rechazo permanente no se puede reintentar sin condenar todo lo
            // que venga detras, asi que se pierde ese envio a proposito y se
            // cuenta en _rejected para que el fallo sea visible.
            if (d == Delivery::Ok) _delivered++;
            for (size_t i = 0; i + 1 < UPLINK_QUEUE_SLOTS; ++i) {
                _q[i] = _q[i + 1];
            }
            _q[UPLINK_QUEUE_SLOTS - 1].used = false;
            _nextFlush = now;
        }
    }
}
