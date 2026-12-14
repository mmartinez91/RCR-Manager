#include "settings.h"
#include <esp_random.h>
#include <string.h>
#include "mesh_radio.h"
#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include "mesh_crypto.h"
#include <mbedtls/pkcs5.h>
#include <mbedtls/md.h>

SettingsStore Settings;

namespace {
Preferences cfg;

// Cordura: un valor absurdo en NVS (flash a medio escribir, version vieja
// del firmware) no debe dejar el nodo inutilizable. Todo lo que se lee pasa
// por aqui y, si no encaja, se usa el valor de config.h.
uint32_t pick(uint32_t got, const uint32_t* allowed, uint8_t n, uint32_t fallback) {
    for (uint8_t i = 0; i < n; ++i) if (got == allowed[i]) return got;
    return fallback;
}

const uint32_t HELLO_OPTS[] = { 60000UL, 120000UL, 300000UL };
const uint32_t TELEM_OPTS[] = { 60000UL, 300000UL, 900000UL };
const uint32_t ROT_OPTS[]   = { 0UL, 4000UL, 8000UL };
} // namespace

// Copia acotada de una cadena de configuracion. Devuelve false si venia
// vacia o no cabia: mejor rechazar que guardar algo truncado a medias.
static bool copyField(char* dst, size_t cap, const char* src, size_t minLen) {
    if (src == nullptr) return false;
    const size_t n = strlen(src);
    if (n < minLen || n >= cap) return false;
    memcpy(dst, src, n + 1);
    return true;
}

void SettingsStore::resetDefaults() {
    v.helloIntervalMs = HELLO_INTERVAL_MS;
    v.telemetryMs     = TELEMETRY_INTERVAL_MS;
    v.txPowerDbm      = LORA_TX_POWER_DBM;
    v.useLbt          = MESH_USE_LBT;
    v.autoRotateMs    = DISPLAY_AUTO_ROTATE_MS;
    v.contrast        = 2;
    v.gestShortMs     = 600;
    v.gestPairMs      = 320;
    v.initialized     = false;
    v.role            = ROLE_UNSET;
    v.cameras         = 0;
    v.enrollCode[0]   = 0;
    v.provIngestToken[0] = 0;
    v.provHttpUrl[0]     = 0;
    v.provHttpCaPem[0]   = 0;
    v.provCamUser[0]     = 0;
    v.provCamPass[0]     = 0;
    v.mqttHost[0]        = 0;
    v.mqttUser[0]        = 0;
    v.mqttPass[0]        = 0;
    memset(v.camHost, 0, sizeof(v.camHost));
    v.ttl             = MESH_DEFAULT_TTL;
    v.nodeId          = 0;
    v.name[0]         = 0;
    v.wifiMode        = RCR_WIFI_OFF;
    v.ssid[0]         = 0;
    v.pass[0]         = 0;
    v.apPass[0] = 0;      // sin clave propia: se usara la derivada
    v.ssid2[0]        = 0;
    v.pass2[0]        = 0;
    v.uplinkTimeoutMs = 2500;
    v.linkPref        = 0;
    v.linkKind[0]     = LINK_KIND_WIFI;
    v.linkKind[1]     = LINK_KIND_WIFI;
    v.bleOn           = true;
    v.netName[0]      = 0;
    memset(v.meshKey, 0, sizeof(v.meshKey));
    _dirty = true;
}

void SettingsStore::resetTunables() {
    // Solo restaura ajustes operativos. Identidad, rol, red y credenciales
    // permanecen intactos; borrarlos corresponde exclusivamente al reset de
    // fabrica, que exige una confirmacion distinta.
    v.helloIntervalMs = HELLO_INTERVAL_MS;
    v.telemetryMs     = TELEMETRY_INTERVAL_MS;
    v.txPowerDbm      = LORA_TX_POWER_DBM;
    v.useLbt          = MESH_USE_LBT;
    v.autoRotateMs    = DISPLAY_AUTO_ROTATE_MS;
    v.contrast        = 2;
    v.gestShortMs     = 600;
    v.gestPairMs      = 320;
    v.ttl             = MESH_DEFAULT_TTL;
    _dirty = true;
}

void SettingsStore::begin() {
    resetDefaults();
    cfg.begin("cfg", false);

    v.helloIntervalMs = pick(cfg.getUInt("hello", v.helloIntervalMs),
                             HELLO_OPTS, 3, HELLO_INTERVAL_MS);
    v.telemetryMs     = pick(cfg.getUInt("telem", v.telemetryMs),
                             TELEM_OPTS, 3, TELEMETRY_INTERVAL_MS);
    v.autoRotateMs    = pick(cfg.getUInt("rot", v.autoRotateMs),
                             ROT_OPTS, 3, DISPLAY_AUTO_ROTATE_MS);

    const uint8_t pw = cfg.getUChar("txpw", v.txPowerDbm);
    v.txPowerDbm = (pw == 17 || pw == 20 || pw == 22) ? pw : (uint8_t)LORA_TX_POWER_DBM;

    v.useLbt   = cfg.getBool("lbt", v.useLbt);
    const uint8_t ct = cfg.getUChar("ctr", v.contrast);
    v.contrast = (ct <= 2) ? ct : 2;

    const uint16_t gs = cfg.getUShort("gest", v.gestShortMs);
    v.gestShortMs = (gs == 400 || gs == 600 || gs == 900) ? gs : 600;
    const uint16_t gp = cfg.getUShort("gpar", v.gestPairMs);
    v.gestPairMs = (gp == 250 || gp == 320 || gp == 400) ? gp : 320;

    // --- estado de vida ---------------------------------------------
    // 0xFF = la clave no existe todavia en NVS.
    const uint8_t ini = cfg.getUChar("init", 0xFF);
    const uint8_t rol = cfg.getUChar("role", ROLE_UNSET);
    v.role    = (rol == ROLE_CAMERA || rol == ROLE_REPEATER ||
                 rol == ROLE_ROUTER) ? rol : ROLE_UNSET;
    v.cameras = cfg.getUChar("ncam", 0);
    if (v.cameras > CAMERA_COUNT) v.cameras = CAMERA_COUNT;
    cfg.getString("enrc", v.enrollCode, sizeof(v.enrollCode));
    cfg.getString("pvtok", v.provIngestToken, sizeof(v.provIngestToken));
    cfg.getString("pvurl", v.provHttpUrl,     sizeof(v.provHttpUrl));
    cfg.getString("pvca",  v.provHttpCaPem,   sizeof(v.provHttpCaPem));
    cfg.getString("pvcu",  v.provCamUser,     sizeof(v.provCamUser));
    cfg.getString("pvcp",  v.provCamPass,     sizeof(v.provCamPass));
    cfg.getString("mhost", v.mqttHost,        sizeof(v.mqttHost));
    cfg.getString("muser", v.mqttUser,        sizeof(v.mqttUser));
    cfg.getString("mpass", v.mqttPass,        sizeof(v.mqttPass));
    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) {
        char key[6];
        snprintf(key, sizeof(key), "cam%u", i + 1);
        cfg.getString(key, v.camHost[i], sizeof(v.camHost[i]));
    }

    const uint8_t t = cfg.getUChar("ttl", v.ttl);
    v.ttl = (t >= 1 && t <= 6) ? t : (uint8_t)MESH_DEFAULT_TTL;

    // --- identidad y red ---
    const uint32_t id = cfg.getUInt("nodeid", v.nodeId);
    if (id > 0 && id < 0xFFFF) v.nodeId = (uint16_t)id;
    cfg.getString("name",   v.name,   sizeof(v.name));
    cfg.getString("ssid",   v.ssid,   sizeof(v.ssid));
    cfg.getString("pass",   v.pass,   sizeof(v.pass));
    cfg.getString("appass", v.apPass, sizeof(v.apPass));
    cfg.getString("ssid2",  v.ssid2,  sizeof(v.ssid2));
    cfg.getString("pass2",  v.pass2,  sizeof(v.pass2));
    const uint16_t to = cfg.getUShort("upto", v.uplinkTimeoutMs);
    v.uplinkTimeoutMs = (to >= 1000 && to <= 8000) ? to : 2500;
    v.bleOn = cfg.getBool("ble", v.bleOn);
    cfg.getString("netname", v.netName, sizeof(v.netName));
    if (cfg.getBytesLength("meshkey") == sizeof(v.meshKey)) {
        cfg.getBytes("meshkey", v.meshKey, sizeof(v.meshKey));
    }
    const uint8_t lp = cfg.getUChar("lpref", v.linkPref);
    v.linkPref = (lp <= 2) ? lp : 0;
    for (uint8_t i = 0; i < 2; ++i) {
        const uint8_t k = cfg.getUChar(i ? "lkind2" : "lkind1", LINK_KIND_WIFI);
        v.linkKind[i] = (k == LINK_KIND_4G) ? LINK_KIND_4G : LINK_KIND_WIFI;
    }
    const uint8_t wm = cfg.getUChar("wifi", v.wifiMode);
    v.wifiMode = (wm <= (uint8_t)RCR_WIFI_AP) ? wm : (uint8_t)RCR_WIFI_OFF;
    // Una clave guardada invalida se descarta y se cae a la derivada. Antes
    // se reimponia el literal de fabrica en CADA arranque, que es justo lo
    // que hacia predecible el AP de todos los nodos.
    if (strlen(v.apPass) < 8) v.apPass[0] = 0;

    if (ini == 0xFF) {
        // Migracion de instalaciones anteriores: todos los indicios se leen
        // de NVS ANTES de decidir. La implementacion antigua hacia esta
        // comprobacion con nodeId, netName y meshKey aun a cero.
        const bool teniaIdentidad = v.nodeId != 0 && v.role != ROLE_UNSET &&
                                    hasCustomMeshKey();
        v.initialized = teniaIdentidad;
        cfg.putUChar("init", v.initialized ? 1 : 0);
        Serial.printf("[cfg] migracion de estado: %s\n",
                      v.initialized ? "ya estaba en servicio" : "sin inicializar");
    } else {
        v.initialized = (ini != 0);
    }

    // Un flag antiguo no basta: al retirar secrets.h puede quedar una placa
    // marcada como inicializada que dependia de la clave compilada. En ese
    // estado meshKey() seria nullptr. Se devuelve a alta de forma explicita
    // en vez de arrancar la radio con una identidad incompleta.
    if (v.initialized &&
        (v.nodeId == 0 || v.role == ROLE_UNSET || !hasCustomMeshKey())) {
        v.initialized = false;
        v.role = ROLE_UNSET;
        v.cameras = 0;
        cfg.putUChar("init", 0);
        cfg.putUChar("role", ROLE_UNSET);
        cfg.putUChar("ncam", 0);
        Serial.println("[cfg] identidad antigua incompleta: requiere nuevo enrolamiento");
    }

    // Un nodo sin inicializar necesita un codigo que ensenar. Se genera una
    // sola vez y sobrevive a los reinicios.
    if (!v.initialized && v.enrollCode[0] == 0) {
        uint8_t r[8];
        esp_fill_random(r, sizeof(r));
        snprintf(v.enrollCode, sizeof(v.enrollCode),
                 "%02X%02X-%02X%02X-%02X%02X-%02X%02X",
                 r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]);
        cfg.putString("enrc", v.enrollCode);
        Serial.printf("[cfg] codigo de enrolamiento generado: %s\n", v.enrollCode);
    }

    _dirty = false;

    Serial.printf("[cfg] hello=%lus telem=%lus pot=%udBm lbt=%s rot=%lus "
                  "ctr=%u corta=%ums ttl=%u\n",
                  (unsigned long)(v.helloIntervalMs / 1000UL),
                  (unsigned long)(v.telemetryMs / 1000UL),
                  v.txPowerDbm, v.useLbt ? "si" : "no",
                  (unsigned long)(v.autoRotateMs / 1000UL),
                  v.contrast, v.gestShortMs, v.ttl);
}

void SettingsStore::save() {
    if (!_dirty) return;
    cfg.putUInt("hello", v.helloIntervalMs);
    cfg.putUInt("telem", v.telemetryMs);
    cfg.putUInt("rot",   v.autoRotateMs);
    cfg.putUChar("txpw", v.txPowerDbm);
    cfg.putBool("lbt",   v.useLbt);
    cfg.putUChar("ctr",  v.contrast);
    cfg.putUShort("gest", v.gestShortMs);
    cfg.putUShort("gpar", v.gestPairMs);
    cfg.putUChar("init", v.initialized ? 1 : 0);
    cfg.putUChar("role", v.role);
    cfg.putUChar("ncam", v.cameras);
    cfg.putString("pvtok", v.provIngestToken);
    cfg.putString("pvurl", v.provHttpUrl);
    cfg.putString("pvca",  v.provHttpCaPem);
    cfg.putString("pvcu",  v.provCamUser);
    cfg.putString("pvcp",  v.provCamPass);
    cfg.putString("mhost", v.mqttHost);
    cfg.putString("muser", v.mqttUser);
    cfg.putString("mpass", v.mqttPass);
    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) {
        char key[6];
        snprintf(key, sizeof(key), "cam%u", i + 1);
        cfg.putString(key, v.camHost[i]);
    }
    cfg.putUChar("ttl",  v.ttl);
    cfg.putUInt("nodeid", v.nodeId);
    cfg.putString("name",   v.name);
    cfg.putString("ssid",   v.ssid);
    cfg.putString("pass",   v.pass);
    cfg.putString("appass", v.apPass);
    cfg.putString("ssid2",  v.ssid2);
    cfg.putString("pass2",  v.pass2);
    cfg.putUShort("upto",  v.uplinkTimeoutMs);
    cfg.putUChar("lpref",  v.linkPref);
    cfg.putUChar("lkind1", v.linkKind[0]);
    cfg.putUChar("lkind2", v.linkKind[1]);
    cfg.putBool("ble",   v.bleOn);
    cfg.putString("netname", v.netName);
    // La clave solo se escribe si hay una propia: guardar 16 ceros
    // ocuparia NVS para decir "no hay nada".
    if (hasCustomMeshKey()) cfg.putBytes("meshkey", v.meshKey, sizeof(v.meshKey));
    cfg.putUChar("wifi",  v.wifiMode);
    _dirty = false;
    Serial.println("[cfg] ajustes guardados en NVS");
}

void SettingsStore::setTempWifiMode(uint8_t mode) { _tempMode = mode; }
void SettingsStore::setTempBle(uint8_t force)      { _tempBle  = force; }

uint8_t SettingsStore::effectiveWifiMode() const {
    return (_tempMode == 0xFF) ? v.wifiMode : _tempMode;
}

bool SettingsStore::effectiveBleOn() const {
    return (_tempBle == 0xFF) ? v.bleOn : (_tempBle != 0);
}

bool SettingsStore::tempOverrideActive() const {
    return _tempMode != 0xFF || _tempBle != 0xFF;
}

const char* SettingsStore::apPassword() const {
    if (strlen(v.apPass) >= 8) return v.apPass;      // puesta a mano
    return _derivedApPass;                            // derivada de configKey
}

void SettingsStore::setDerivedApPass(const char* p) {
    if (p == nullptr) return;
    strncpy(_derivedApPass, p, sizeof(_derivedApPass) - 1);
    _derivedApPass[sizeof(_derivedApPass) - 1] = 0;
}

bool SettingsStore::hasCustomMeshKey() const {
    for (uint8_t i = 0; i < sizeof(v.meshKey); ++i) if (v.meshKey[i]) return true;
    return false;
}

// ---------------------------------------------------------------------
// Provision: todos los valores vienen de NVS. El firmware distribuible no
// contiene secretos ni datos propios de una instalacion.
// ---------------------------------------------------------------------
const char* SettingsStore::ingestToken() const {
    return v.provIngestToken;
}

const char* SettingsStore::httpPostUrl() const {
    return v.provHttpUrl;
}

const char* SettingsStore::httpCaPem() const {
    return v.provHttpCaPem;
}

const char* SettingsStore::camUser() const {
    return v.provCamUser;
}

const char* SettingsStore::camPass() const {
    return v.provCamPass;
}

const char* SettingsStore::cameraHost(uint8_t cameraId) const {
    if (cameraId == 0 || cameraId > CAMERA_COUNT) return "";
    return v.camHost[cameraId - 1];
}

const uint8_t* SettingsStore::meshKey() const {
    return hasCustomMeshKey() ? v.meshKey : nullptr;
}

const char* SettingsStore::roleName() const {
    if (!v.initialized) return "S/I";      // sin inicializar
    switch (v.role) {
        case ROLE_CAMERA:   return "CAM";
        case ROLE_REPEATER: return "REP";
        case ROLE_ROUTER:   return "RTR";
        default:            return "S/I";
    }
}

// ---------------------------------------------------------------------
// Enrolamiento: todo o nada. Un nodo a medio enrolar es peor que uno sin
// enrolar, porque parece configurado.
// ---------------------------------------------------------------------
bool SettingsStore::enroll(const char* netName, const char* passphrase,
                           uint16_t nodeId, uint8_t role, uint8_t cameras) {
    if (netName == nullptr || passphrase == nullptr) return false;
    if (nodeId < 1 || nodeId >= 0xFFFF) return false;
    if (role != ROLE_CAMERA && role != ROLE_REPEATER && role != ROLE_ROUTER)
        return false;
    if (cameras > CAMERA_COUNT) return false;
    // Un nodo camara sin camaras enviaria mascara 0, que es EXACTAMENTE lo
    // mismo que envia un repetidor y lo mismo que una camara con las cuatro
    // caidas: la central no podria distinguir "no aplica" de "todas muertas".
    if (role == ROLE_CAMERA && cameras == 0) return false;

    // Se valida y deriva ANTES de tocar nada persistente.
    if (!deriveMeshKey(netName, passphrase)) return false;

    v.nodeId      = nodeId;
    v.role        = role;
    v.cameras     = cameras;
    v.initialized = true;
    _dirty        = true;
    _needsReboot  = true;
    save();
    Serial.printf("[cfg] ENROLADO: %s-%u en la red '%s', %u camaras\n",
                  roleName(), v.nodeId, v.netName, v.cameras);
    return true;
}

// ---------------------------------------------------------------------
// Reset de fabrica.
//
// Lo que NO se toca es tan importante como lo que se borra: el namespace
// "rcr" guarda msglim, evtlim y epoch, que sostienen la unicidad del nonce de
// AES-CTR y la deduplicacion. Borrarlos haria que un nodo re-enrolado en la
// misma red con el mismo id emitiese con nonces ya usados, y que sus tramas
// -incluida una alarma de incendio- se descartasen como duplicadas durante
// los 10 min de vida de la tabla. Es el fallo [CRI-001] por otra puerta.
//
// Por lo mismo, NO se usa nvs_flash_erase(): se llevaria esos contadores.
// ---------------------------------------------------------------------
void SettingsStore::factoryReset() {
    Serial.println("[cfg] *** RESET DE FABRICA ***");

    // Ajustes, red, identidad y provision.
    cfg.clear();

    // Ficha del emplazamiento: obligatorio borrarla. Si no, un equipo
    // devuelto o reasignado viaja con las coordenadas y la calibracion del
    // poste anterior, y la plataforma estimaria el foco donde no esta.
    { Preferences p; if (p.begin("rcrinfo", false)) { p.clear(); p.end(); } }

    // Contadores de arranque y de cuelgues: si no, un nodo recien
    // inicializado puede arrancar en MODO SEGURO por caidas que no son suyas.
    { Preferences p; if (p.begin("boot", false)) { p.clear(); p.end(); } }

    // Canales de datos: son de la instalacion, no del equipo.
    { Preferences p; if (p.begin("datos", false)) { p.clear(); p.end(); } }

    // El namespace "rcr" (msglim/evtlim/epoch) se queda INTACTO. Ver arriba.

    // Dormir el transceptor ANTES de reiniciar. Al volver, el nodo ya estara
    // sin inicializar y no llamara a Radio.begin(), asi que nadie tocaria el
    // SX1262: se quedaba en RX -- consumiendo y escuchando -- mientras la
    // pantalla y la consola afirmaban que la radio esta apagada. Aqui todavia
    // estamos en servicio, asi que _ready es true y el sleep si se ejecuta;
    // en un nodo que ya estaba virgen es un no-op correcto.
    Radio.sleep();

    Serial.println("[cfg] reiniciando sin inicializar");
    delay(200);
    ESP.restart();
}

bool SettingsStore::deriveMeshKey(const char* netName, const char* passphrase) {
    if (netName == nullptr || passphrase == nullptr) return false;
    const size_t nlen = strlen(netName);
    const size_t plen = strlen(passphrase);
    // Una frase corta no protege nada, y un nombre vacio hace imposible
    // saber en que red esta un nodo mirando la pantalla.
    if (nlen == 0 || nlen >= sizeof(v.netName)) return false;
    if (plen < 8 || plen > 63) return false;

    // Solo ASCII imprimible, en el nombre y en la frase. No es purismo: con
    // acentos, el teclado de Android puede entregar la misma palabra en NFC o
    // en NFD, sus bytes UTF-8 son distintos y PBKDF2 daria DOS claves
    // distintas para lo que el tecnico ve como la misma frase. El sintoma
    // seria un nodo que no entra en la red y una tarde perdida.
    for (size_t i = 0; i < plen; ++i) {
        const unsigned char c = (unsigned char)passphrase[i];
        if (c < 0x20 || c > 0x7E) return false;
    }
    for (size_t i = 0; i < nlen; ++i) {
        const unsigned char c = (unsigned char)netName[i];
        if (c < 0x20 || c > 0x7E) return false;
    }

    // salt = "RCR-MESH:" || nombre de red. Incluir el nombre en la sal hace
    // que dos redes con la misma frase tengan claves distintas.
    char salt[32];
    const int slen = snprintf(salt, sizeof(salt), "RCR-MESH:%s", netName);
    if (slen <= 0 || (size_t)slen >= sizeof(salt)) return false;

    const mbedtls_md_info_t* md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (md == nullptr) return false;
    mbedtls_md_context_t ctx;
    mbedtls_md_init(&ctx);
    if (mbedtls_md_setup(&ctx, md, 1) != 0) { mbedtls_md_free(&ctx); return false; }

    uint8_t out[16];
    const int rc = mbedtls_pkcs5_pbkdf2_hmac(&ctx,
        (const unsigned char*)passphrase, plen,
        (const unsigned char*)salt, (size_t)slen,
        10000, sizeof(out), out);
    mbedtls_md_free(&ctx);
    if (rc != 0) return false;

    memcpy(v.meshKey, out, sizeof(v.meshKey));
    memcpy(v.netName, netName, nlen + 1);
    markDirty();
    // La clave se usa en mesh_crypto::begin(), que corre una vez al arrancar,
    // y los contadores de mensaje y la tabla de deduplicacion estan ligados a
    // la red anterior. No se cambia en caliente.
    markNeedsReboot();
    Serial.printf("[malla] clave derivada para la red %s (huella %s)\n",
                  v.netName, netFingerprint());
    Serial.println("[malla] NO se aplica hasta reiniciar, y al reiniciar cambia");
    Serial.println("[malla] el codigo de emparejamiento del movil: guardalo antes.");
    return true;
}

const char* SettingsStore::netFingerprint() const {
    // CMAC con la clave en uso sobre una etiqueta fija: identifica la red sin
    // revelar nada de la clave.
    //
    // Sin clave de malla NO hay huella que calcular: meshKey() devuelve
    // nullptr y entregarselo a cmacWithKey() acaba en mbedtls_aes_setkey_enc()
    // leyendo 16 bytes de la direccion 0, o sea un panic. Y eso no es un caso
    // raro: es el estado de fabrica de cada equipo que sale por la puerta.
    // pageSistema() llama aqui SIN condicion, asi que el cuelgue se alcanzaba
    // pulsando el boton en un nodo recien flasheado.
    const uint8_t* k = meshKey();
    if (k == nullptr) {
        _fpBuf[0] = '-';
        _fpBuf[1] = '-';
        _fpBuf[2] = '-';
        _fpBuf[3] = '-';
        _fpBuf[4] = 0;
        return _fpBuf;
    }

    uint8_t mac[16];
    mesh_crypto::cmacWithKey(k, (const uint8_t*)"RCR-NETID", 9, mac);
    static const char H[] = "0123456789ABCDEF";
    _fpBuf[0] = H[mac[0] >> 4];
    _fpBuf[1] = H[mac[0] & 0x0F];
    _fpBuf[2] = H[mac[1] >> 4];
    _fpBuf[3] = H[mac[1] & 0x0F];
    _fpBuf[4] = 0;
    return _fpBuf;
}

void SettingsStore::applyNetwork(uint8_t link) {
    // Modo EFECTIVO: si hay un acceso temporal concedido, manda ese
    const uint8_t mode = effectiveWifiMode();
    _appliedMode = mode;      // lo que de verdad queda aplicado en la radio
    switch (mode) {
        case RCR_WIFI_OFF:
            WiFi.disconnect(true);
            WiFi.mode(WIFI_MODE_NULL);
            Serial.println("[net] WiFi apagado");
            break;

        case RCR_WIFI_AP: {
            // Punto de acceso propio: el modo de configuracion in-situ.
            // Mientras esta activo NO hay salida a Internet, asi que un
            // router en AP deja de subir a la plataforma. Es temporal y a
            // proposito.
            //
            // El AP va SIEMPRE con WPA2. El nodo sin inicializar no tiene
            // clave de malla de la que derivar la suya, asi que usa el codigo
            // de alta: 19 caracteres, 64 bits aleatorios, que solo se ven en
            // su pantalla. Antes ese AP iba ABIERTO a proposito, y por el
            // viaja el alta con el nombre y la frase de la red: quien lo
            // escuchara con una tarjeta en modo monitor sacaba la clave de
            // toda la malla (ALT-02 de la auditoria del 2026-10-20).
            //
            // Sin clave valida NO se levanta el AP: una red abierta ya no es
            // una opcion, ni por decision ni por descuido. En un nodo
            // provisionado eso significa que la derivacion no ha corrido
            // (cfglink::begin() debe ir antes); en uno virgen, que no hay
            // codigo de alta. Las dos cosas son un fallo y se dicen.
            //
            // Se comprueba ANTES de WiFi.mode(WIFI_AP): ese cambio de modo ya
            // arranca la interfaz con la configuracion de AP que hubiera
            // guardada, y salir despues dejaria esa red en el aire.
            const char* apPw = v.initialized ? apPassword() : v.enrollCode;
            if (strlen(apPw) < 8) {
                WiFi.disconnect(true);
                WiFi.mode(WIFI_MODE_NULL);
                _appliedMode = RCR_WIFI_OFF;
                Serial.printf("[net] ERROR: punto de acceso %s NO levantado: %s\n",
                              apSsid(),
                              v.initialized
                                  ? "la clave derivada no esta lista "
                                    "(cfglink::begin() debe correr antes)"
                                  : "el nodo no tiene codigo de alta");
                break;
            }

            WiFi.disconnect(true);
            WiFi.mode(WIFI_AP);
            const bool ok = WiFi.softAP(apSsid(), apPw);
            Serial.printf("[net] punto de acceso %s: %s (WPA2, clave %s)\n",
                          apSsid(), ok ? "levantado" : "FALLO",
                          v.initialized ? "derivada" : "= codigo de alta");
            if (ok) {
                const IPAddress ip = WiFi.softAPIP();
                Serial.printf("[net] conectate a %s y entra en %u.%u.%u.%u\n",
                              apSsid(), ip[0], ip[1], ip[2], ip[3]);
                Serial.println("[net] la pagina de configuracion aun no existe:");
                Serial.println("[net] por ahora se configura por este puerto serie");
            }
            break;
        }

        case RCR_WIFI_CLIENT:
        default:
            WiFi.persistent(false);
            WiFi.mode(WIFI_STA);
            WiFi.setSleep(true);
            if (ssidFor(link)[0] == 0) {
                Serial.printf("[net] perfil %u sin SSID: usa 'set ssid%s <red>'\n",
                              link + 1, link ? "2" : "");
                break;
            }
            WiFi.begin(ssidFor(link), passFor(link));
            Serial.printf("[net] uniendose a %s (perfil %u)\n",
                          ssidFor(link), link + 1);
            break;
    }
}

void SettingsStore::netStatus(char* out, size_t cap) const {
    switch (activeWifiMode()) {
        case RCR_WIFI_OFF: snprintf(out, cap, "WiFi apagado"); return;
        case RCR_WIFI_AP:  snprintf(out, cap, "AP %s", apSsid()); return;
        default:
            if (WiFi.isConnected()) snprintf(out, cap, "WIFI ok");
            else                    snprintf(out, cap, "sin red");
            return;
    }
}

void SettingsStore::applyLive() {
    Radio.setTxPower(v.txPowerDbm);
}

const char* SettingsStore::displayName() const {
    if (v.name[0] != 0) return v.name;
    snprintf(_nameBuf, sizeof(_nameBuf), "%s-%u", roleName(), v.nodeId);
    return _nameBuf;
}

const char* SettingsStore::apSsid() const {
    snprintf(_apBuf, sizeof(_apBuf), "RCR-%s%u", roleName(), v.nodeId);
    return _apBuf;
}

bool SettingsStore::setName(const char* val) {
    if (val != nullptr && val[0] == 0) { v.name[0] = 0; markDirty(); return true; }
    if (!copyField(v.name, sizeof(v.name), val, 1)) return false;
    markDirty();
    return true;
}

bool SettingsStore::setSsid(const char* val) {
    if (!copyField(v.ssid, sizeof(v.ssid), val, 1)) return false;
    markDirty();
    return true;
}

bool SettingsStore::setPass(const char* val) {
    if (!copyField(v.pass, sizeof(v.pass), val, 0)) return false;
    markDirty();
    return true;
}

bool SettingsStore::setSsid2(const char* val) {
    if (val != nullptr && val[0] == 0) { v.ssid2[0] = 0; markDirty(); return true; }
    if (!copyField(v.ssid2, sizeof(v.ssid2), val, 1)) return false;
    markDirty();
    return true;
}

bool SettingsStore::setPass2(const char* val) {
    if (!copyField(v.pass2, sizeof(v.pass2), val, 0)) return false;
    markDirty();
    return true;
}

bool SettingsStore::setApPass(const char* val) {
    // El ESP32 no levanta un AP con clave de menos de 8 caracteres
    if (!copyField(v.apPass, sizeof(v.apPass), val, 8)) return false;
    markDirty();
    return true;
}

bool SettingsStore::setNodeId(uint32_t val) {
    if (val == 0 || val >= 0xFFFF) return false;
    if (val == v.nodeId) return true;
    v.nodeId = (uint16_t)val;
    markDirty();
    // El ID viaja en cada trama: no se cambia en caliente
    markNeedsReboot();
    return true;
}

void SettingsStore::dump() const {
    Serial.println("=== AJUSTES (menu > Configuracion) ===");
    Serial.printf("  HELLO       %lu s\n", (unsigned long)(v.helloIntervalMs / 1000UL));
    Serial.printf("  telemetria  %lu s\n", (unsigned long)(v.telemetryMs / 1000UL));
    Serial.printf("  potencia    %u dBm\n", v.txPowerDbm);
    Serial.printf("  LBT         %s\n", v.useLbt ? "si" : "no");
    Serial.printf("  rotacion    %lu s (0 = quieta)\n",
                  (unsigned long)(v.autoRotateMs / 1000UL));
    Serial.printf("  contraste   %u (0 bajo, 2 alto)\n", v.contrast);
    Serial.printf("  toque hasta %u ms\n", v.gestShortMs);
    Serial.printf("  par con hueco <=%u ms\n", v.gestPairMs);
    Serial.printf("  TTL propio  %u saltos\n", v.ttl);
    Serial.println("  --- red de malla ---");
    Serial.printf("  red         %s (huella %s)\n",
                  v.netName[0] ? v.netName : "(sin red)",
                  netFingerprint());
    Serial.printf("  clave       %s\n",
                  hasCustomMeshKey() ? "en NVS" : "sin clave");
    Serial.println("  --- identidad y red ---");
    Serial.printf("  ID          %u\n", v.nodeId);
    Serial.printf("  nombre      %s\n", displayName());
    Serial.printf("  WiFi        %s\n",
                  v.wifiMode == RCR_WIFI_OFF ? "apagado"
                  : (v.wifiMode == RCR_WIFI_CLIENT ? "cliente" : "punto de acceso"));
    Serial.printf("  SSID 1      %s (%s)\n", v.ssid[0] ? v.ssid : "(vacio)",
                  linkKindName(0));
    Serial.printf("  SSID 2      %s (%s)\n", v.ssid2[0] ? v.ssid2 : "(sin respaldo)",
                  linkKindName(1));
    Serial.printf("  timeout     %u ms antes de conmutar\n", v.uplinkTimeoutMs);
    Serial.printf("  enlace      %s\n",
                  v.linkPref == 0 ? "automatico"
                  : (v.linkPref == 1 ? "solo principal" : "solo respaldo"));
    Serial.printf("  clave       %s\n", v.pass[0] ? "(definida)" : "(vacia)");
    Serial.printf("  AP propio   %s\n", apSsid());
    Serial.printf("  sin guardar: %s\n", _dirty ? "SI" : "no");
    if (_needsReboot) Serial.println("  * hay cambios que exigen reiniciar");
}
