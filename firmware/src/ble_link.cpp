#include "ble_link.h"
#include "config.h"
#include "config_link.h"
#include "display_ui.h"
#include "settings.h"
#include "mesh_frame.h"
#include <Arduino.h>

#if BLE_ENABLED

#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <BLESecurity.h>
#include <esp_gap_ble_api.h>

namespace blelink {
namespace {

constexpr char SVC_UUID[] = "f1a70000-0000-1000-8000-00805f9b0001";
constexpr char RX_UUID[]  = "f1a70000-0000-1000-8000-00805f9b0002";
constexpr char TX_UUID[]  = "f1a70000-0000-1000-8000-00805f9b0003";

// Cuantos trozos como maximo por vuelta del bucle. Con MTU 23 son 20 bytes
// utiles, asi que 6 trozos son 120 bytes por vuelta: una respuesta de 4 KB
// tarda unas 34 vueltas y el bucle no se para en ninguna.
constexpr uint8_t CHUNKS_POR_VUELTA = 6;

// Lo que tarda como mucho el tecnico en leer el PIN de la pantalla y
// teclearlo. El SMP de Bluedroid corta a los 30 s; el cartel dura lo mismo.
constexpr uint32_t PIN_VISIBLE_MS = 30000;

BLEServer*         g_srv  = nullptr;
BLECharacteristic* g_tx   = nullptr;
BLE2902*           g_cccd = nullptr;
BLEAdvertising*    g_adv  = nullptr;

bool     g_up       = false;   // pila levantada
bool     g_conn     = false;
uint32_t g_requests = 0;
uint16_t g_mtu      = 23;
uint8_t  g_battery  = 0;

// --- recepcion: la rellena la tarea de BLE, la consume el bucle -------
SemaphoreHandle_t g_mx = nullptr;
char   g_rx[cfglink::REQ_MAX + 1];
size_t g_rxLen      = 0;
bool   g_rxReady    = false;   // hay una linea completa esperando
size_t g_rxReadyLen = 0;
bool   g_rxOverflow = false;
// Descartar hasta el proximo terminador. Se pone cuando llegan bytes mientras
// hay una peticion pendiente de contestar: hay que tirar esa linea COMPLETA,
// incluida la parte que llegue despues de haber contestado, o se procesaria un
// trozo suelto como si fuera una peticion.
bool   g_rxSkip     = false;

// --- envio: lo bombea el bucle a trozos -------------------------------
char   g_txBuf[cfglink::RESP_MAX + 2];
size_t g_txLen  = 0;
size_t g_txSent = 0;
bool   g_rebootTrasEnviar = false;

// --- emparejamiento: lo anota la tarea de BLE, lo pinta el bucle --------
// La pantalla no se toca desde la tarea de Bluedroid (ver la nota 1 de
// ble_link.h): aqui solo se deja el PIN y el resultado, y loop() los recoge.
volatile uint32_t g_pin        = 0;
volatile bool     g_pinNuevo   = false;
volatile bool     g_pinVisible = false;   // hay un PIN en pantalla
volatile uint8_t  g_authFin    = 0;       // 0 nada, 1 vinculado, 2 fallo
volatile uint8_t  g_authMotivo = 0;
uint32_t          g_pinHasta   = 0;

inline void lock()   { if (g_mx) xSemaphoreTake(g_mx, portMAX_DELAY); }
inline void unlock() { if (g_mx) xSemaphoreGive(g_mx); }

const char* nombreBle() {
    static char n[24];
    snprintf(n, sizeof(n), "RCR-%s", Settings.displayName());
    return n;
}

// ---------------------------------------------------------------------
// Anuncio: 6 bytes de fabricante para que la app pueda pintar la lista de
// nodos sin conectarse a cada uno, y el nombre en la respuesta de escaneo
// (los dos juntos no caben en los 31 bytes de una trama de anuncio).
// ---------------------------------------------------------------------
void construirAnuncio() {
    if (g_adv == nullptr) return;

    uint8_t man[6];
    const uint16_t id = Settings.v.nodeId;
    man[0] = (uint8_t)(id & 0xFF);
    man[1] = (uint8_t)(id >> 8);
    man[2] = Settings.role();
    man[3] = (uint8_t)RCR_VERSION;
    man[4] = g_battery;
    man[5] = (uint8_t)(cfglink::sessionActive() ? 0x01 : 0x00);

    BLEAdvertisementData datos;
    datos.setFlags(0x06);          // LE General Discoverable, sin BR/EDR
    datos.setManufacturerData(std::string((const char*)man, sizeof(man)));

    BLEAdvertisementData resp;
    resp.setName(std::string(nombreBle()));

    g_adv->setAdvertisementData(datos);
    g_adv->setScanResponseData(resp);
}

// ---------------------------------------------------------------------
// Callbacks de la pila. TODO lo que hay aqui corre en la tarea de
// Bluedroid: se acumula y se sale. Nada de NVS, nada de radio.
// ---------------------------------------------------------------------
class SrvCB : public BLEServerCallbacks {
    void onConnect(BLEServer* srv) override {
        (void)srv;
        g_conn = true;
        g_mtu  = 23;               // hasta que se negocie, lo minimo
        // La sesion muere con la conexion: se avisa al conectar Y al
        // desconectar, para que una conexion nueva no herede la sesion de la
        // anterior aunque algo se olvidase de cerrarla.
        cfglink::bleConnectionChanged();
        Serial.println("[ble] movil conectado");
    }

    void onDisconnect(BLEServer* srv) override {
        g_conn = false;
        g_mtu  = 23;
        cfglink::bleConnectionChanged();
        cfglink::dropSession();
        // Se descarta lo que hubiera a medias en las dos direcciones: una
        // peticion partida por una desconexion no es una peticion.
        lock();
        g_rxLen = 0; g_rxReady = false; g_rxOverflow = false; g_rxSkip = false;
        unlock();
        g_txLen = 0; g_txSent = 0;
        // El CCCD es uno para todo el servidor, no uno por conexion: sin
        // esto la suscripcion del movil anterior seguiria "activa" para el
        // siguiente que se conecte, cifre o no. Cada conexion se suscribe de
        // nuevo, y para eso tiene que estar ya vinculada.
        if (g_cccd) g_cccd->setNotifications(false);
        g_pinVisible = false;
        Serial.println("[ble] movil desconectado, volviendo a anunciar");
        if (srv) srv->startAdvertising();
    }

    void onMtuChanged(BLEServer* srv, esp_ble_gatts_cb_param_t* param) override {
        (void)srv;
        if (param && param->mtu.mtu >= 23) {
            g_mtu = param->mtu.mtu;
            Serial.printf("[ble] MTU negociado: %u (%u utiles por trozo)\n",
                          g_mtu, (unsigned)(g_mtu - 3));
        }
    }
};

class RxCB : public BLECharacteristicCallbacks {
    void onWrite(BLECharacteristic* c) override {
        const uint8_t* d = c->getData();
        const size_t   n = c->getLength();
        if (d == nullptr || n == 0) return;
        lock();
        for (size_t i = 0; i < n; ++i) {
            const char ch = (char)d[i];
            // Con una linea ya lista y sin contestar, NO se aceptan bytes
            // nuevos. Antes seguian entrando en g_rx y pisaban la peticion
            // pendiente: la primera se perdia sin respuesta y la segunda salia
            // con fragmentos de la anterior por delante. No hace falta una
            // carrera entre dos clientes -- basta una sola escritura con dos
            // lineas dentro, y entonces el pisado es determinista.
            //
            // Se marca como desbordamiento para que la linea encadenada se
            // descarte ENTERA en su propio terminador, con el mecanismo que ya
            // existe, en lugar de mezclarse.
            if (g_rxReady) { g_rxLen = 0; g_rxSkip = true; continue; }
            if (ch == '\n' || ch == '\r') {
                if (g_rxOverflow || g_rxSkip) {
                    g_rxOverflow = false;
                    g_rxSkip     = false;
                    g_rxLen = 0;
                    continue;              // linea descartada entera
                }
                if (g_rxLen && !g_rxReady) {
                    g_rx[g_rxLen] = 0;
                    g_rxReadyLen  = g_rxLen;
                    g_rxReady     = true;
                }
                g_rxLen = 0;
                continue;
            }
            if (g_rxLen < cfglink::REQ_MAX) g_rx[g_rxLen++] = ch;
            else g_rxOverflow = true;      // no se trunca a medias: se tira
        }
        unlock();
    }
};

// Emparejamiento LE Secure Connections con passkey: el nodo GENERA un PIN
// aleatorio de 6 cifras en cada emparejamiento y lo ensena en su pantalla; el
// movil lo pide al tecnico. Es lo mismo que el codigo de alta: obliga a estar
// delante del aparato.
class SecCB : public BLESecurityCallbacks {
    // El nodo no tiene teclado: nunca se le pide un PIN.
    uint32_t onPassKeyRequest() override { return 0; }

    void onPassKeyNotify(uint32_t pin) override {
        g_pin      = pin;
        g_pinNuevo = true;
    }

    // Solo llega si el nodo hiciera de central. Como servidor no aplica.
    bool onSecurityRequest() override { return true; }

    // Comparacion numerica: con capacidad "solo pantalla" no deberia
    // ofrecerse nunca. Si llega, se rechaza: aceptarla a ciegas seria
    // un Just Works disfrazado, sin nadie mirando la pantalla.
    bool onConfirmPIN(uint32_t pin) override { (void)pin; return false; }

    void onAuthenticationComplete(esp_ble_auth_cmpl_t r) override {
        g_pinVisible = false;
        if (r.success) {
            g_authFin = 1;
            return;
        }
        g_authMotivo = r.fail_reason;
        g_authFin    = 2;
        // Sin vinculo el movil no puede escribir ni suscribirse: se le
        // corta ya para que la app falle en el acto y no a los 20 s.
        esp_ble_gap_disconnect(r.bd_addr);
    }
};

SrvCB  g_srvCB;
RxCB   g_rxCB;
SecCB  g_secCB;

// Se llama tras cada BLEDevice::init(): init() deja la capacidad de E/S en
// "ninguna" (BLEDevice.cpp:420 del framework 2.0.17), asi que esto no puede
// hacerse una sola vez al arrancar.
void configurarSeguridad() {
    // Con nivel fijado, el servidor pide cifrado en cuanto se conecta el
    // movil (esp_ble_set_encryption en ESP_GATTS_CONNECT_EVT): el PIN sale
    // en pantalla mientras la app aun esta listando servicios.
    BLEDevice::setEncryptionLevel(ESP_BLE_SEC_ENCRYPT_MITM);
    BLEDevice::setSecurityCallbacks(&g_secCB);

    BLESecurity sec;
    sec.setCapability(ESP_IO_CAP_OUT);                    // solo pantalla
    sec.setAuthenticationMode(ESP_LE_AUTH_REQ_SC_MITM_BOND);
    sec.setKeySize(16);
    sec.setInitEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
    sec.setRespEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);

    // Solo Secure Connections, y con clave de 16 bytes. Sin esto un movil que
    // pidiera emparejamiento LEGACY obtendria tambien una clave "autenticada"
    // por passkey, y el passkey legacy se saca por fuerza bruta de una sola
    // captura del emparejamiento (crackle): volveriamos a ALT-02.
    uint8_t soloSc = ESP_BLE_ONLY_ACCEPT_SPECIFIED_AUTH_ENABLE;
    esp_ble_gap_set_security_param(ESP_BLE_SM_ONLY_ACCEPT_SPECIFIED_SEC_AUTH,
                                   &soloSc, sizeof(soloSc));
    uint8_t minKey = 16;
    esp_ble_gap_set_security_param(ESP_BLE_SM_MIN_KEY_SIZE, &minKey,
                                   sizeof(minKey));
}

void arrancar() {
    if (g_up) return;
    if (g_mx == nullptr) g_mx = xSemaphoreCreateMutex();

    BLEDevice::init(nombreBle());
    // Se PIDE un MTU comodo. Android suele conceder 185 o 517, pero puede
    // quedarse en 23: el troceado tiene que funcionar igual.
    BLEDevice::setMTU(185);
    configurarSeguridad();

    g_srv = BLEDevice::createServer();
    g_srv->setCallbacks(&g_srvCB);

    BLEService* svc = g_srv->createService(BLEUUID(SVC_UUID));

    // Los permisos son los que hacen cumplir el emparejamiento: sin enlace
    // cifrado Y autenticado (MITM), la pila contesta "Insufficient
    // Authentication" y onWrite() no llega a correr. Por estas
    // caracteristicas viajan el alta (frase de la malla) y los set de
    // secretos; ver docs/config-link.md 4.8.
    BLECharacteristic* rx = svc->createCharacteristic(
        BLEUUID(RX_UUID),
        BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
    rx->setAccessPermissions(ESP_GATT_PERM_WRITE_ENC_MITM);
    rx->setCallbacks(&g_rxCB);

    g_tx = svc->createCharacteristic(BLEUUID(TX_UUID),
                                     BLECharacteristic::PROPERTY_NOTIFY);
    g_tx->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM);
    // El CCCD tambien: es lo primero que escribe la app (BleTransport,
    // enableNotifications), y asi el emparejamiento queda dentro de la
    // conexion y no a mitad de la primera peticion.
    g_cccd = new BLE2902();
    g_cccd->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM |
                                 ESP_GATT_PERM_WRITE_ENC_MITM);
    g_tx->addDescriptor(g_cccd);

    svc->start();

    g_adv = BLEDevice::getAdvertising();
    g_adv->addServiceUUID(BLEUUID(SVC_UUID));
    g_adv->setScanResponse(true);
    construirAnuncio();
    g_srv->startAdvertising();

    g_up = true;
    Serial.printf("[ble] anunciando como %s\n", nombreBle());
    Serial.printf("[ble] heap libre con la pila levantada: %lu KB\n",
                  (unsigned long)(ESP.getFreeHeap() / 1024));
}

void parar() {
    if (!g_up) return;
    Serial.println("[ble] apagando el anuncio");
    BLEDevice::stopAdvertising();
    // deinit(FALSE) a proposito: con true no se podria volver a levantar en
    // este arranque (ver la nota 3 de ble_link.h).
    BLEDevice::deinit(false);
    g_up   = false;
    g_conn = false;
    g_srv  = nullptr;
    g_tx   = nullptr;
    g_cccd = nullptr;
    g_adv  = nullptr;
    g_pinVisible = false;
    g_txLen = 0; g_txSent = 0;
    lock(); g_rxLen = 0; g_rxReady = false; g_rxOverflow = false; unlock();
    cfglink::dropSession();
    Serial.printf("[ble] heap libre tras bajar la pila: %lu KB\n",
                  (unsigned long)(ESP.getFreeHeap() / 1024));
}

// Envia hasta CHUNKS_POR_VUELTA trozos. Devuelve true si queda algo.
bool bombearEnvio() {
    if (g_txLen == 0 || g_tx == nullptr || !g_conn) return false;

    // MTU - 3: 1 byte de opcode y 2 de handle en la notificacion.
    uint16_t util = (g_mtu > 3) ? (uint16_t)(g_mtu - 3) : 20;
    if (util > 512) util = 512;

    for (uint8_t k = 0; k < CHUNKS_POR_VUELTA && g_txSent < g_txLen; ++k) {
        size_t n = g_txLen - g_txSent;
        if (n > util) n = util;
        g_tx->setValue((uint8_t*)(g_txBuf + g_txSent), n);
        g_tx->notify();
        g_txSent += n;
    }
    if (g_txSent < g_txLen) return true;

    g_txLen  = 0;
    g_txSent = 0;
    if (g_rebootTrasEnviar) {
        g_rebootTrasEnviar = false;
        Serial.println("[ble] reinicio pedido por la app: respuesta entregada");
        delay(150);
        ESP.restart();
    }
    return false;
}

// Pinta en el bucle lo que la tarea de BLE ha dejado anotado. El PIN va por
// pantalla, que es donde lo tiene que leer el tecnico, y por el puerto serie,
// que para el banco es lo mismo: los dos exigen tener el aparato delante.
void atenderEmparejamiento(uint32_t now) {
    static bool pintado = false;   // el cartel del PIN es nuestro y sigue arriba
    if (g_pinNuevo) {
        g_pinNuevo   = false;
        g_pinVisible = true;
        g_pinHasta   = now + PIN_VISIBLE_MS;
        char t[26];
        snprintf(t, sizeof(t), "PIN %06lu", (unsigned long)g_pin);
        Ui.banner(t, "escribelo en el movil", PIN_VISIBLE_MS);
        pintado = true;
        Serial.printf("[ble] PIN de vinculacion: %06lu\n", (unsigned long)g_pin);
    }
    if (g_pinVisible && (int32_t)(now - g_pinHasta) >= 0) g_pinVisible = false;

    const uint8_t fin = g_authFin;
    if (fin == 0) {
        // El movil se ha ido a mitad sin resultado: el PIN ya no vale y no
        // debe quedarse en pantalla. Un cartel de 0 ms caduca en el acto.
        if (pintado && !g_pinVisible) {
            pintado = false;
            Ui.banner("", "", 0);
        }
        return;
    }
    g_authFin = 0;
    pintado   = false;
    if (fin == 1) {
        Serial.println("[ble] enlace cifrado y autenticado (LE Secure Connections)");
        Ui.banner("BLE VINCULADO", "enlace cifrado", 1500);
    } else {
        Serial.printf("[ble] emparejamiento rechazado (motivo 0x%02X): "
                      "movil desconectado\n", (unsigned)g_authMotivo);
        Ui.banner("BLE RECHAZADO", "PIN mal o cancelado", 3000);
    }
}

}  // namespace

// ---------------------------------------------------------------------
void loop(uint32_t now, uint8_t batteryPct) {
    g_battery = batteryPct;

    const bool quiere = Settings.effectiveBleOn();
    if (quiere && !g_up) arrancar();
    if (!quiere && g_up) parar();
    if (!g_up) return;

    atenderEmparejamiento(now);

    // Primero se termina de entregar lo pendiente: no se atiende una
    // peticion nueva con media respuesta anterior en el aire.
    if (bombearEnvio()) return;

    bool   hay = false;
    size_t len = 0;
    lock();
    if (g_rxReady) { hay = true; len = g_rxReadyLen; }
    unlock();
    if (!hay) return;

    static char req[cfglink::REQ_MAX + 1];
    lock();
    memcpy(req, g_rx, len);
    req[len]  = 0;
    g_rxReady = false;
    unlock();

    // La sesion en BLE va ligada a la conexion, asi que no se pasa token.
    const size_t n = cfglink::handle(req, len, g_txBuf, cfglink::RESP_MAX,
                                     cfglink::VIA_BLE, nullptr);
    g_requests++;
    g_txLen  = n;
    g_txSent = 0;
    if (g_txLen < sizeof(g_txBuf) - 1) {
        g_txBuf[g_txLen++] = '\n';        // delimitador de trama
    }
    // El contrato exige que la respuesta a act:reboot salga ANTES del
    // reinicio: se marca y se reinicia cuando el ultimo trozo ha salido.
    if (cfglink::consumeRebootRequest()) g_rebootTrasEnviar = true;

    bombearEnvio();
}

bool     running()   { return g_up; }
bool     connected() { return g_conn; }
uint32_t requests()  { return g_requests; }
uint16_t mtu()       { return g_mtu; }

const char* stateText() {
    static char t[24];
    if (!g_up)            snprintf(t, sizeof(t), "apagado");
    else if (g_pinVisible) snprintf(t, sizeof(t), "emparejando");
    else if (g_conn)      snprintf(t, sizeof(t), "movil MTU%u", g_mtu);
    else                  snprintf(t, sizeof(t), "anunciando");
    return t;
}

}  // namespace blelink

#else   // BLE_ENABLED == 0

namespace blelink {
void        loop(uint32_t, uint8_t) {}
bool        running()   { return false; }
bool        connected() { return false; }
uint32_t    requests()  { return 0; }
uint16_t    mtu()       { return 0; }
const char* stateText() { return "no compilado"; }
}  // namespace blelink

#endif
