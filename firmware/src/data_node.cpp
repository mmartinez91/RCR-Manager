#include "data_node.h"
#include "config.h"
#include "duty_cycle.h"
#include "mesh_frame.h"
#include "mesh_node.h"
#include "modbus_rtu.h"
#include "datos_acuse.h"
#include "datos_cfg.h"
#include "fuentes_locales.h"
#include "gps_nmea.h"
#include "serie_lora.h"
#include "settings.h"

#include "data_store.h"
#include "selector.h"
#include "selftest.h"
#include "tlv.h"
#include "value_types.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <esp_attr.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <math.h>
#include <string.h>
#include <strings.h>

using namespace datacore;
using namespace datos;

namespace {

// ---------------------------------------------------------------------
// Configuracion (NVS, namespace "datos"): la disposicion esta en
// datos_cfg.h, que comparte con las fuentes locales.
// v2: modo del puerto y tunel. v3: fuente por canal, GPS y nodo dormido.
// Las anteriores se migran sin perder canales.
// ---------------------------------------------------------------------
constexpr uint16_t MAX_BLOQUE   = 32;     // registros por peticion Modbus
constexpr uint32_t REENVIO_MORE_MS = 4000;

Config            g_cfg;
SemaphoreHandle_t g_mtx   = nullptr;
QueueHandle_t     g_cola  = nullptr;
volatile uint32_t g_cfgVer = 1;      // la tarea y el bucle detectan cambios
uint32_t          g_cfgAplicada = 0;

// Lo que la tarea deja para el bucle principal
struct Lectura {
    uint8_t canal;
    uint8_t err;
    int64_t raw;
};

// Estadisticas del bus, escritas por la tarea
volatile uint32_t g_mbOk = 0, g_mbFail = 0;
volatile uint8_t  g_mbUltimoErr = 0;

// ---------------------------------------------------------------------
// Monitor del puerto RS-485: vuelca por el USB todo lo que llega por el
// bus, tal cual, troceado por silencios. Sirve para probar el cableado y
// para ver que habla un equipo desconocido (la camara) antes de escribirle
// un driver. Mientras esta activo, la tarea Modbus no toca el bus.
// ---------------------------------------------------------------------
SemaphoreHandle_t g_busMtx    = nullptr;  // lo tiene la tarea mientras lee
volatile bool     g_monitor   = false;
volatile bool     g_busReinit = false;    // la tarea debe reconfigurar la UART
uint32_t g_monBaud   = 0;
// Diagnostico de cableado: intercambia RX y TX por software. En los modulos
// TXD/RXD no hay convenio de rotulado, y probar asi es mas rapido que
// recablear. No se guarda: al reiniciar vuelve a los pines de config.h.
bool     g_monCruzado = false;
// Reenvio por LoRa de cada trama recibida en el bus (MSG_SERIAL, serie_lora)
bool     g_monReenviar = false;
uint16_t g_monDestino  = SERIE_DESTINO_ROUTER;
uint8_t  g_monBuf[256];
size_t   g_monN      = 0;
uint32_t g_monUltimo = 0;
uint32_t g_monTramas = 0, g_monBytes = 0, g_monEnviadas = 0;

// ---------------------------------------------------------------------
// Nodo dormido (docs/datos-genericos.md §5)
//
// Lo que tiene que sobrevivir al deep sleep va en memoria RTC: el estado de
// alarma de cada canal. Sin el, cada ciclo empezaria "sin alarma" y la SALIDA
// de una geovalla no se notaria nunca: no habria transicion que enviar.
// El msgId no necesita nada: lo reserva la malla por bloques en NVS, y un
// bloque por ciclo (96 al dia con 15 min) da para anos de epoch.
// ---------------------------------------------------------------------
// Ciclo minimo. El duty cycle se cuenta en RAM y se pierde al dormir: con
// 5 min, el peor ciclo (reintentos de acuse y tramas MORE, unos 6 s de aire)
// es el 2 %, lejos del 10 %.
constexpr uint32_t DORMIDO_MIN_S   = 300;
constexpr uint32_t ACUSE_ESPERA_MS = 10000;
constexpr uint32_t RTC_MAGIA       = 0x444F524D;   // "DORM"

struct AlarmaRtc { uint8_t canal; uint8_t bits; };  // 1 alarma, 2 baja, 4 por enviar
RTC_DATA_ATTR uint32_t  g_rtcMagia = 0;
RTC_DATA_ATTR uint8_t   g_rtcN = 0;
RTC_DATA_ATTR AlarmaRtc g_rtcAl[MAX_CANALES];

bool     g_ciclo = false;        // este arranque es un ciclo, no la ventana
uint32_t g_ventanaHasta = 0;
uint32_t g_inicioCiclo = 0;
bool     g_enviadoCiclo = false;
bool     g_gpsForzado = false;

// Estado del envio (solo el bucle principal)
DataStore g_store;
uint32_t  g_ultimoEnvio   = 0;
uint32_t  g_ultimoIntento = 0;
bool      g_hayMas        = false;
uint32_t  g_tramas = 0, g_retenidas = 0, g_recibidas = 0;

// ---------------------------------------------------------------------
// Nombres de tipo: cortos para teclear en la consola, o el nombre completo
// ---------------------------------------------------------------------
struct Alias { const char* corto; uint8_t tipo; };
const Alias ALIAS[] = {
    { "din", VT_DIGITAL_IN },   { "dout", VT_DIGITAL_OUT }, { "cont", VT_COUNTER },
    { "temp", VT_TEMPERATURE }, { "hum", VT_HUMIDITY },     { "pres", VT_PRESSURE },
    { "lux", VT_ILLUMINANCE },  { "mv", VT_VOLTAGE },       { "ma", VT_CURRENT },
    { "suelo", VT_SOIL_MOISTURE }, { "ec", VT_CONDUCTIVITY }, { "ph", VT_PH },
    { "nivel", VT_LEVEL },      { "raw16", VT_RAW_I16 },    { "raw32", VT_RAW_I32 },
    { "pct", VT_PERCENT },      { "alt", VT_ALTITUDE },     { "vel", VT_SPEED },
    { "dist", VT_DISTANCE },    { "pos", VT_POSITION },     { "foco", VT_THERMAL_SPOT },
};

// Solo tipos de MEDIDA, que son los que tienen alias. ERROR y ALARM_STATE
// son tipos de control de la trama: un canal configurado con ellos no tiene
// sentido y confundiria al decodificador de la plataforma.
bool tipoDeTexto(const char* s, uint8_t& tipo) {
    for (const Alias& a : ALIAS) {
        const TypeInfo* t = typeInfo(a.tipo);
        if (!strcasecmp(s, a.corto) || (t && !strcasecmp(s, t->name))) {
            tipo = a.tipo;
            return true;
        }
    }
    return false;
}

const char* aliasDe(uint8_t tipo) {
    for (const Alias& a : ALIAS) if (a.tipo == tipo) return a.corto;
    return "?";
}

bool prioDeTexto(const char* s, uint8_t& p) {
    if (!strcasecmp(s, "info"))    { p = PRIO_INFO;     return true; }
    if (!strcasecmp(s, "aviso"))   { p = PRIO_WARNING;  return true; }
    if (!strcasecmp(s, "critica")) { p = PRIO_CRITICAL; return true; }
    return false;
}

const char* modoTexto(uint8_t m);   // mas abajo, con el resto del enlace

const char* prioTexto(uint8_t p) {
    return p == PRIO_CRITICAL ? "critica" : p == PRIO_WARNING ? "aviso" : "info";
}

// ---------------------------------------------------------------------
// NVS
// ---------------------------------------------------------------------
void guardar();

void cargar() {
    Preferences p;
    if (!p.begin("datos", true)) return;   // namespace inexistente = sin canales
    const size_t largo = p.getBytesLength("cfg");
    if (largo == sizeof(Config)) {
        Config c;
        p.getBytes("cfg", &c, sizeof(c));
        if (c.version == CFG_VERSION && c.n <= MAX_CANALES && c.modo <= MODO_TUNEL) g_cfg = c;
        else Serial.println("[datos] configuracion en NVS inconsistente: ignorada");
    } else if (largo == sizeof(ConfigV2) || largo == sizeof(ConfigV1)) {
        // Migracion a v3: se conservan bus, tunel y canales; los canales son
        // Modbus (lo unico que habia) y se graba ya en v3. La v1 no tenia
        // modo: pasa a MODBUS, que es lo que hacia siempre.
        const bool v1 = largo == sizeof(ConfigV1);
        ConfigV2 v;
        if (v1) {
            ConfigV1 a;
            p.getBytes("cfg", &a, sizeof(a));
            v.version = a.version; v.baudios = a.baudios; v.muestreoS = a.muestreoS;
            v.intervaloS = a.intervaloS; v.presupuesto = a.presupuesto; v.n = a.n;
            memcpy(v.c, a.c, sizeof(a.c));
            v.modo = MODO_MODBUS; v.tunelBaudios = 9600; v.tunelDestino = SERIE_DESTINO_ROUTER;
        } else {
            p.getBytes("cfg", &v, sizeof(v));
        }
        const uint8_t esperada = v1 ? 1 : 2;
        if (v.version == esperada && v.n <= MAX_CANALES && v.modo <= MODO_TUNEL) {
            g_cfg = Config{};
            g_cfg.baudios = v.baudios;
            g_cfg.muestreoS = v.muestreoS;
            g_cfg.intervaloS = v.intervaloS;
            g_cfg.presupuesto = v.presupuesto;
            g_cfg.modo = v.modo;
            g_cfg.tunelBaudios = v.tunelBaudios;
            g_cfg.tunelDestino = v.tunelDestino;
            g_cfg.n = v.n;
            for (uint8_t i = 0; i < v.n; ++i) g_cfg.c[i] = migrarCanal(v.c[i]);
            p.end();
            guardar();
            Serial.printf("[datos] configuracion migrada de v%u a v%u (%u canales)\n",
                          esperada, CFG_VERSION, g_cfg.n);
            return;
        }
        Serial.printf("[datos] configuracion v%u inconsistente: ignorada\n", esperada);
    } else if (largo != 0) {
        // Otro tamano: no se interpreta, en lugar de leer canales con los
        // campos corridos.
        Serial.println("[datos] configuracion en NVS de otra version: ignorada");
    }
    p.end();
}

void guardar() {
    Preferences p;
    if (p.begin("datos", false)) {
        p.putBytes("cfg", &g_cfg, sizeof(g_cfg));
        p.end();
    }
    g_cfgVer = g_cfgVer + 1;
}

// ---------------------------------------------------------------------
// Tarea de lectura del bus (nucleo 0)
// ---------------------------------------------------------------------
int64_t valorRegistro(const CanalCfg& c, const uint16_t* regs) {
    if (c.nRegs == 2) return ((int64_t)regs[0] << 16) | regs[1];
    return c.conSigno ? (int64_t)(int16_t)regs[0] : (int64_t)regs[0];
}

void leerBloques(ModbusRtuMaster& mb, const Config& cfg) {
    // Orden por (esclavo, fn, registro) para agrupar canales contiguos en
    // una sola peticion: 12 canales de un mismo sensor son 1 peticion, no 12.
    // Solo los canales Modbus: el resto se lee en el bucle principal.
    uint8_t idx[MAX_CANALES];
    uint8_t n = 0;
    for (uint8_t i = 0; i < cfg.n; ++i) if (cfg.c[i].fuente == F_MODBUS) idx[n++] = i;
    for (uint8_t i = 1; i < n; ++i) {
        uint8_t k = idx[i];
        int j = i - 1;
        auto clave = [&](uint8_t x) {
            const CanalCfg& c = cfg.c[x];
            return ((uint32_t)c.esclavo << 24) | ((uint32_t)c.fn << 16) | c.reg;
        };
        while (j >= 0 && clave(idx[j]) > clave(k)) { idx[j + 1] = idx[j]; --j; }
        idx[j + 1] = k;
    }

    uint8_t i = 0;
    while (i < n) {
        const CanalCfg& a = cfg.c[idx[i]];
        const uint16_t inicio = a.reg;
        uint16_t fin = a.reg + a.nRegs;
        uint8_t j = i + 1;
        while (j < n) {
            const CanalCfg& b = cfg.c[idx[j]];
            if (b.esclavo != a.esclavo || b.fn != a.fn) break;
            const uint16_t finB = b.reg + b.nRegs;
            if ((finB > fin ? finB : fin) - inicio > MAX_BLOQUE) break;
            if (finB > fin) fin = finB;
            ++j;
        }

        uint16_t regs[MAX_BLOQUE] = {};
        const uint8_t err = mb.read(a.esclavo, a.fn, inicio, fin - inicio, regs);
        if (err) { g_mbFail = g_mbFail + 1; g_mbUltimoErr = err; }
        else     { g_mbOk = g_mbOk + 1; }

        for (uint8_t k = i; k < j; ++k) {
            const CanalCfg& c = cfg.c[idx[k]];
            Lectura l{ c.canal, err, 0 };
            if (!err) {
                const double fisico = (double)valorRegistro(c, regs + (c.reg - inicio)) * c.escala;
                if (!toRaw(c.tipo, fisico, l.raw)) l.err = RD_OUT_OF_RANGE;
            }
            xQueueSend(g_cola, &l, 0);   // cola llena: se pierde una muestra, no se bloquea
        }
        i = j;
    }
}

bool hayModbus(const Config& c) {
    for (uint8_t i = 0; i < c.n; ++i) if (c.c[i].fuente == F_MODBUS) return true;
    return false;
}

void tareaBus(void*) {
    ModbusRtuMaster mb;
    uint32_t baudios = 0;
    Config cfg;
    for (;;) {
        xSemaphoreTake(g_mtx, portMAX_DELAY);
        cfg = g_cfg;
        xSemaphoreGive(g_mtx);

        if (!hayModbus(cfg) || cfg.modo != MODO_MODBUS || g_monitor) {
            vTaskDelay(pdMS_TO_TICKS(500));
            continue;
        }
        if (g_busReinit) { g_busReinit = false; baudios = 0; }   // el monitor la cambio
        xSemaphoreTake(g_busMtx, portMAX_DELAY);
        if (baudios != cfg.baudios) {
            Serial1.end();
            mb.begin(Serial1, cfg.baudios, PIN_RS485_RX, PIN_RS485_TX, PIN_RS485_DE);
            baudios = cfg.baudios;
        }
        leerBloques(mb, cfg);
        xSemaphoreGive(g_busMtx);
        vTaskDelay(pdMS_TO_TICKS(cfg.muestreoS * 1000UL));
    }
}

// ---------------------------------------------------------------------
// Bucle principal
// ---------------------------------------------------------------------
int64_t aRaw(uint8_t tipo, float fisico) {
    int64_t r = 0;
    toRaw(tipo, fisico, r);
    return r;
}

void reconstruirAlmacen() {
    g_store = DataStore{};
    xSemaphoreTake(g_mtx, portMAX_DELAY);
    for (uint8_t i = 0; i < g_cfg.n; ++i) {
        const CanalCfg& c = g_cfg.c[i];
        ChannelConfig k;
        k.channel        = c.canal;
        k.type           = c.tipo;
        k.reportPeriodMs = c.periodoS * 1000UL;
        k.deadbandRaw    = c.banda > 0 ? aRaw(c.tipo, c.banda) : 0;
        k.priority       = (Priority)c.prio;
        k.alarmPriority  = (Priority)c.prioAlarma;
        k.hystRaw        = aRaw(c.tipo, c.hist);
        if (c.umbral == 'H') { k.hasHigh = true; k.highRaw = aRaw(c.tipo, c.limite); }
        if (c.umbral == 'L') { k.hasLow  = true; k.lowRaw  = aRaw(c.tipo, c.limite); }
        g_store.define(k);
    }
    fuentes::configurar(g_cfg);
    g_cfgAplicada = g_cfgVer;
    xSemaphoreGive(g_mtx);
}

// Vuelve a marcar como pendiente el cambio de alarma de un canal cuya trama
// se abandono sin acuse: la siguiente lleva su estado actual.
void reMarcarAlarma(uint8_t canal) {
    ChannelState* s = g_store.find(canal);
    if (s) s->alarmChanged = true;
}

void recuperarAlarmas() {
    if (g_rtcMagia != RTC_MAGIA) return;
    uint8_t n = 0;
    for (uint8_t i = 0; i < g_rtcN && i < MAX_CANALES; ++i) {
        ChannelState* s = g_store.find(g_rtcAl[i].canal);
        if (!s) continue;
        s->inAlarm      = (g_rtcAl[i].bits & 1) != 0;
        s->alarmLow     = (g_rtcAl[i].bits & 2) != 0;
        s->alarmChanged = (g_rtcAl[i].bits & 4) != 0;
        n++;
    }
    g_rtcMagia = 0;
    if (n) Serial.printf("[datos] estado de alarma de %u canales recuperado del ciclo anterior\n", n);
}

void abrirVentana() {
    g_ventanaHasta = millis() + g_cfg.dormido.ventanaS * 1000UL;
}

void aplicarDormido() {
    Mesh.setRelay(g_cfg.dormido.cicloS == 0);
    if (g_cfg.dormido.cicloS) abrirVentana();
}

void enviar(uint32_t now) {
    g_ultimoIntento = now;
    uint8_t sel_buf[PAYLOAD_MAX];
    const uint8_t presupuesto = g_cfg.presupuesto <= PAYLOAD_MAX ? g_cfg.presupuesto : PAYLOAD_MAX;
    Selection sel = Selector::build(g_store, sel_buf, presupuesto, now);
    if (sel.len == 0) { g_ultimoEnvio = now; g_hayMas = false; return; }

    // Lo critico y los cambios de alarma piden acuse: llevan FRAME_ID justo
    // detras de los flags. Si con el FRAME_ID ya no cabe, se rehace la
    // seleccion con 4 B menos (puede quedar algo fuera para la siguiente).
    const bool acuse = datosacuse::necesita(sel.flags);
    if (acuse && sel.len + datosacuse::ITEM_FRAME_ID_LEN > presupuesto) {
        sel = Selector::build(g_store, sel_buf, presupuesto - datosacuse::ITEM_FRAME_ID_LEN, now);
        if (sel.len == 0) { g_ultimoEnvio = now; return; }
    }
    uint8_t payload[PAYLOAD_MAX];
    size_t len = sel.len;
    uint16_t id = 0;
    if (acuse) {
        id = datosacuse::nuevoId();
        payload[0] = sel_buf[0];
        payload[1] = 0;                 // canal 0: no es un canal de datos
        payload[2] = VT_FRAME_ID;
        payload[3] = (uint8_t)(id & 0xFF);
        payload[4] = (uint8_t)(id >> 8);
        memcpy(payload + 5, sel_buf + 1, sel.len - 1);
        len = sel.len + datosacuse::ITEM_FRAME_ID_LEN;
    } else {
        memcpy(payload, sel_buf, sel.len);
    }

    // La guarda de duty cycle se mira ANTES de encolar: la cola de la malla
    // descarta en silencio una trama ordinaria sin presupuesto, y aqui se
    // daria por enviada. Lo critico puede usar la reserva de emergencias.
    const bool critica = sel.maxPriority >= PRIO_CRITICAL;
    const uint32_t aire = DutyCycleGuard::airtimeMs(sizeof(MeshHeader) + len + RCR_MIC_LEN);
    const bool cabe = critica ? Mesh.duty().allows(aire, now)
                              : Mesh.duty().allowsRoutine(aire, now);
    if (!cabe || !Mesh.sendData(payload, (uint8_t)len, critica)) {
        g_retenidas++;
        g_ultimoEnvio = now;
        Serial.printf("[datos] trama de %u B retenida (%s): sigue pendiente\n",
                      (unsigned)len, cabe ? "cola de la malla" : "duty cycle");
        return;
    }
    if (acuse) {
        // Canales cuyo cambio de alarma va en esta trama: se miran ANTES del
        // commit, que borra alarmChanged.
        uint8_t canales[16];
        uint8_t nc = 0;
        for (uint8_t k = 0; k < sel.items && nc < sizeof(canales); ++k) {
            const ChannelState& s = g_store.at(sel.chosen[k]);
            if (s.alarmChanged && !s.error) canales[nc++] = s.cfg.channel;
        }
        datosacuse::registrar(id, payload, (uint8_t)len, critica, canales, nc);
    }
    Selector::commit(g_store, sel, now);
    g_tramas++;
    g_ultimoEnvio = now;
    g_hayMas = (sel.flags & FRAME_FLAG_MORE) != 0;

    char lista[80];
    size_t p = 0;
    lista[0] = 0;
    for (uint8_t k = 0; k < sel.items && p + 6 < sizeof(lista); ++k) {
        const ChannelState& s = g_store.at(sel.chosen[k]);
        p += snprintf(lista + p, sizeof(lista) - p, "%s%u%s", k ? "," : "",
                      s.cfg.channel, s.error ? "!" : "");
    }
    Serial.printf("[datos] TX %u/%u B canales=[%s] quedan=%u aire=%lu ms%s%s",
                  (unsigned)len, presupuesto, lista, sel.left, (unsigned long)aire,
                  critica ? " CRITICA" : "", (sel.flags & FRAME_FLAG_ALARM) ? " ALARMA" : "");
    if (acuse) Serial.printf(" id=%u (espera acuse)", id);
    Serial.println();
}

// ---------------------------------------------------------------------
// Coherencia de un canal con su fuente. La usan la consola y el enlace, y
// ajusta lo que la fuente fija (la banda muerta de una entrada digital).
// ---------------------------------------------------------------------
bool coherente(CanalCfg& c, const char*& campo, const char*& why) {
    why = "range";
    campo = "tipo";
    switch (c.fuente) {
        case F_MODBUS: case F_PULSOS: case F_ADC:
            if (isComposite(c.tipo)) return false;
            break;
        case F_DIN:  if (c.tipo != VT_DIGITAL_IN)  return false; break;
        case F_DOUT: if (c.tipo != VT_DIGITAL_OUT) return false; break;
        case F_SISTEMA: case F_GPS:
            if (c.tipo != fuentes::tipoDeMagnitud(c.magnitud)) return false;
            break;
        default:
            campo = "fuente";
            return false;
    }
    // Un compuesto no es un numero: ni umbral ni banda muerta
    if (isComposite(c.tipo)) {
        campo = "umbral";
        if (c.umbral) return false;
        c.banda = 0;
    }
    // Una entrada o salida digital informa de cada cambio en el acto
    if (c.fuente == F_DIN || c.fuente == F_DOUT) c.banda = 1;
    if (c.fuente == F_ADC && c.shunt > 0 && c.a4 == c.a20) { campo = "a20"; return false; }
    if (c.fuente == F_DOUT && c.sigue == c.canal) { campo = "sigue"; return false; }
    campo = nullptr;
    return true;
}

// Pin libre para este canal: en la lista de su fuente y sin otro canal en el
// (salvo el mismo canal, que se esta sustituyendo).
bool pinLibre(const CanalCfg& c, const CanalCfg* lista, uint8_t n, const Config& cfg) {
    if (!fuentes::usaPin(c.fuente)) return true;
    if (!fuentes::pinPermitido(c.fuente, c.pin, cfg)) return false;
    for (uint8_t i = 0; i < n; ++i) {
        if (lista[i].canal != c.canal && fuentes::usaPin(lista[i].fuente) && lista[i].pin == c.pin)
            return false;
    }
    return true;
}

// ---------------------------------------------------------------------
// Consola
// ---------------------------------------------------------------------
void imprimirCanal(const CanalCfg& c) {
    Serial.printf("  canal %u %s ", c.canal, aliasDe(c.tipo));
    switch (c.fuente) {
        case F_MODBUS:
            Serial.printf("%u:%u:%u:%u%s x=%g", c.esclavo, c.fn, c.reg, c.nRegs,
                          c.conSigno ? " s" : "", c.escala);
            break;
        case F_SISTEMA: case F_GPS:
            Serial.printf("%s:%s", fuentes::fuenteTexto(c.fuente), fuentes::magnitudTexto(c.magnitud));
            if (c.magnitud == M_DISTANCIA)
                Serial.printf(" base=%.7f,%.7f", c.baseLatE7 / 1e7, c.baseLonE7 / 1e7);
            break;
        default:
            Serial.printf("%s:%u", fuentes::fuenteTexto(c.fuente), c.pin);
            if (c.fuente == F_DIN || c.fuente == F_PULSOS)
                Serial.printf(" pullup=%u", (c.opc & OPC_PULLUP) ? 1 : 0);
            if (c.opc & OPC_INVERTIR) Serial.print(" inv");
            if (c.fuente == F_DOUT && c.sigue) Serial.printf(" sigue=%u", c.sigue);
            if (c.fuente == F_PULSOS) Serial.printf(" x=%g", c.escala);
            if (c.fuente == F_ADC) {
                if (c.shunt > 0) Serial.printf(" shunt=%g a4=%g a20=%g", c.shunt, c.a4, c.a20);
                else             Serial.printf(" x=%g", c.escala);
            }
            break;
    }
    Serial.printf(" per=%lu db=%g", (unsigned long)c.periodoS, c.banda);
    if (c.umbral) Serial.printf(" %s=%g hist=%g alarma=%s", c.umbral == 'H' ? "alto" : "bajo",
                                c.limite, c.hist, prioTexto(c.prioAlarma));
    Serial.printf(" prio=%s\n", prioTexto(c.prio));
}

void estado() {
    const uint32_t now = millis();
    Serial.printf("[datos] placa %s | modo del puerto: %s (tunel a %lu baudios, destino %u)\n",
                  fuentes::placaTexto(g_cfg.placa), modoTexto(g_cfg.modo), (unsigned long)g_cfg.tunelBaudios, g_cfg.tunelDestino);
    if (g_cfg.dormido.cicloS) {
        Serial.printf("[datos] NODO DORMIDO: ciclo %lu s, ventana %lu s, no repite | %s",
                      (unsigned long)g_cfg.dormido.cicloS, (unsigned long)g_cfg.dormido.ventanaS,
                      g_ciclo ? "este arranque es un ciclo\n" : "");
        if (!g_ciclo) {
            const int32_t queda = (int32_t)(g_ventanaHasta - now);
            Serial.printf("duerme en %ld s\n", queda > 0 ? (long)(queda / 1000) : 0L);
        }
    }
    Serial.printf("[datos] bus %lu 8N1 (RX=%d TX=%d DE=%d) | muestreo %lu s | intervalo %lu s | "
                  "presupuesto %u B\n",
                  (unsigned long)g_cfg.baudios, PIN_RS485_RX, PIN_RS485_TX, PIN_RS485_DE,
                  (unsigned long)g_cfg.muestreoS, (unsigned long)g_cfg.intervaloS,
                  g_cfg.presupuesto);
    Serial.printf("[datos] modbus ok=%lu fallos=%lu ultimoErr=0x%02X | tramas=%lu retenidas=%lu "
                  "recibidas=%lu\n",
                  (unsigned long)g_mbOk, (unsigned long)g_mbFail, g_mbUltimoErr,
                  (unsigned long)g_tramas, (unsigned long)g_retenidas,
                  (unsigned long)g_recibidas);
    datosacuse::estado();
    if (gps::activo()) gps::estado(now);
    if (g_cfg.n == 0) {
        Serial.println("[datos] sin canales. Ejemplo:");
        Serial.println("  datos canal 1 temp 1:4:0 s x=0.1 per=60 db=0.5 alto=30 hist=1 alarma=critica");
        return;
    }
    for (uint8_t i = 0; i < g_cfg.n; ++i) imprimirCanal(g_cfg.c[i]);
    Serial.println("[datos] valores:");
    for (size_t i = 0; i < g_store.count(); ++i) {
        const ChannelState& s = g_store.at(i);
        const TypeInfo* t = typeInfo(s.cfg.type);
        if (!s.hasSample) {
            Serial.printf("  %2u %-13s sin lectura\n", s.cfg.channel, t->name);
        } else if (s.error) {
            Serial.printf("  %2u %-13s ERROR 0x%02X\n", s.cfg.channel, t->name, s.error);
        } else if (s.cfg.type == VT_POSITION) {
            int32_t la, lo;
            unpackPosition(s.raw, la, lo);
            Serial.printf("  %2u %-13s %.7f, %.7f motivo=%u\n", s.cfg.channel, t->name,
                          la / 1e7, lo / 1e7, Selector::reason(s, now));
        } else {
            Serial.printf("  %2u %-13s %10.2f %-5s%s motivo=%u\n", s.cfg.channel, t->name,
                          toPhysical(s.cfg.type, s.raw), t->unit,
                          s.inAlarm ? " ALARMA" : "", Selector::reason(s, now));
        }
    }
}

// canal <n> <tipo> <origen> [opciones]
//   origen: <esclavo>:<fn>:<reg>[:<nregs>]   Modbus
//           din:<pin> | dout:<pin> | pulsos:<pin> | adc:<pin>
//           sistema:<magnitud> | gps:<magnitud>
//   opciones: [s] [x=] [per=] [db=] [alto=|bajo=] [hist=] [prio=] [alarma=]
//             [pullup=0|1] [inv] [sigue=] [shunt=] [a4=] [a20=] [base=lat,lon]
bool parsearCanal(char* linea, CanalCfg& c) {
    c = CanalCfg{};
    c.escala = 1.0f; c.periodoS = 300; c.nRegs = 1;
    c.prio = PRIO_INFO; c.prioAlarma = PRIO_CRITICAL;

    char* sv = nullptr;
    char* tok = strtok_r(linea, " ", &sv);
    const int n = tok ? atoi(tok) : 0;
    if (n < 1 || n > 0xFE) { Serial.println("[datos] canal 1..254"); return false; }
    c.canal = (uint8_t)n;

    tok = strtok_r(nullptr, " ", &sv);
    if (!tok || !tipoDeTexto(tok, c.tipo) || c.tipo == VT_ERROR) {
        Serial.print("[datos] tipo desconocido. Tipos:");
        for (const Alias& a : ALIAS) Serial.printf(" %s", a.corto);
        Serial.println();
        return false;
    }

    tok = strtok_r(nullptr, " ", &sv);
    char* dp = tok ? strchr(tok, ':') : nullptr;
    if (dp && !isdigit((unsigned char)tok[0])) {
        *dp = 0;
        const char* arg = dp + 1;
        if (!fuentes::fuenteDeTexto(tok, c.fuente) || c.fuente == F_MODBUS) {
            Serial.println("[datos] origen: din|dout|pulsos|adc:<pin> o sistema|gps:<magnitud>");
            return false;
        }
        if (c.fuente == F_SISTEMA || c.fuente == F_GPS) {
            if (!fuentes::magnitudDeTexto(arg, c.fuente, c.magnitud)) {
                Serial.println(c.fuente == F_GPS
                    ? "[datos] gps: posicion|altitud|velocidad|satelites|distancia"
                    : "[datos] sistema: bateria_mv|bateria_pct|temp_interna|uptime");
                return false;
            }
        } else {
            c.pin = (uint8_t)atoi(arg);
            if (c.fuente == F_DIN || c.fuente == F_PULSOS) c.opc |= OPC_PULLUP;
        }
    } else {
        unsigned esc = 0, fn = 0, reg = 0, nr = 1;
        if (!tok || sscanf(tok, "%u:%u:%u:%u", &esc, &fn, &reg, &nr) < 3 ||
            esc < 1 || esc > 247 || (fn != 3 && fn != 4) || reg > 0xFFFF || nr < 1 || nr > 2) {
            Serial.println("[datos] origen: <esclavo 1-247>:<fn 3|4>:<registro>[:<1|2 registros>]"
                           " | din|dout|pulsos|adc:<pin> | sistema|gps:<magnitud>");
            return false;
        }
        c.esclavo = (uint8_t)esc; c.fn = (uint8_t)fn; c.reg = (uint16_t)reg; c.nRegs = (uint8_t)nr;
    }

    while ((tok = strtok_r(nullptr, " ", &sv)) != nullptr) {
        char* eq = strchr(tok, '=');
        if (!strcmp(tok, "s")) { c.conSigno = 1; continue; }
        if (!strcmp(tok, "inv")) { c.opc |= OPC_INVERTIR; continue; }
        if (!eq) { Serial.printf("[datos] no entiendo '%s'\n", tok); return false; }
        *eq = 0;
        const char* v = eq + 1;
        if      (!strcmp(tok, "x"))    c.escala = atof(v);
        else if (!strcmp(tok, "per"))  c.periodoS = (uint32_t)atol(v);
        else if (!strcmp(tok, "db"))   c.banda = atof(v);
        else if (!strcmp(tok, "alto")) { c.umbral = 'H'; c.limite = atof(v); }
        else if (!strcmp(tok, "bajo")) { c.umbral = 'L'; c.limite = atof(v); }
        else if (!strcmp(tok, "hist")) c.hist = atof(v);
        else if (!strcmp(tok, "prio")) { if (!prioDeTexto(v, c.prio)) { Serial.println("[datos] prio: info|aviso|critica"); return false; } }
        else if (!strcmp(tok, "alarma")) { if (!prioDeTexto(v, c.prioAlarma)) { Serial.println("[datos] alarma: info|aviso|critica"); return false; } }
        else if (!strcmp(tok, "pullup")) { if (atoi(v)) c.opc |= OPC_PULLUP; else c.opc &= ~OPC_PULLUP; }
        else if (!strcmp(tok, "sigue")) c.sigue = (uint8_t)atoi(v);
        else if (!strcmp(tok, "shunt")) c.shunt = atof(v);
        else if (!strcmp(tok, "a4"))    c.a4 = atof(v);
        else if (!strcmp(tok, "a20"))   c.a20 = atof(v);
        else if (!strcmp(tok, "base")) {
            const char* coma = strchr(v, ',');
            if (!coma) { Serial.println("[datos] base=<lat>,<lon> en grados"); return false; }
            c.baseLatE7 = (int32_t)lround(atof(v) * 1e7);
            c.baseLonE7 = (int32_t)lround(atof(coma + 1) * 1e7);
        }
        else { Serial.printf("[datos] clave desconocida '%s'\n", tok); return false; }
    }
    if (c.escala == 0.0f) { Serial.println("[datos] x no puede ser 0"); return false; }
    const char* campo = nullptr;
    const char* why = nullptr;
    if (!coherente(c, campo, why)) {
        Serial.printf("[datos] '%s' no vale para un canal %s\n", campo, fuentes::fuenteTexto(c.fuente));
        return false;
    }
    return true;
}

void ayuda() {
    Serial.println("datos                     estado, canales y valores");
    Serial.println("datos canal <n> <tipo> <origen> [x=] [per=] [db=] [alto=|bajo=] [hist=]");
    Serial.println("            [prio=info|aviso|critica] [alarma=...]");
    Serial.println("  origen <esclavo>:<fn>:<reg>[:2] [s]      Modbus");
    Serial.println("         din:<pin> [pullup=0|1] [inv]       entrada digital");
    Serial.println("         dout:<pin> [inv] [sigue=<canal>]   salida: sigue la alarma de un canal");
    Serial.println("         pulsos:<pin> [pullup=] [x=por pulso]");
    Serial.println("         adc:<pin> [x=por mV] | [shunt=<ohm> a4= a20=]   tension o 4-20 mA");
    Serial.println("         sistema:bateria_mv|bateria_pct|temp_interna|uptime");
    Serial.println("         gps:posicion|altitud|velocidad|satelites|distancia [base=lat,lon]");
    Serial.println("datos gps [rx tx baudios espera] | gps $GPGGA,...   receptor, o una frase de prueba");
    Serial.println("datos pines               pines libres por fuente");
    Serial.println("datos placa heltec|base_a  donde va montada (placa base: rele 100, ADC 200-203)");
    Serial.println("datos dormido <ciclo s> [ventana s]   nodo dormido (collar); 0 = siempre despierto");
    Serial.println("datos borrar <n>|todo");
    Serial.println("datos bus <baudios> | muestreo <s> | intervalo <s> | presupuesto <4-46>");
    Serial.println("datos modo modbus|tunel|off   uso del puerto RS-485 (se guarda)");
    Serial.println("datos tunel <baudios> [destino]   tunel: velocidad y nodo destino (65535 = router)");
    Serial.println("datos prueba              autoprueba del nucleo de datos");
}

void logLinea(const char* l) { Serial.printf("[datos] %s\n", l); }

// Una linea por trama recibida. hex= es lo que compara el PC
// (tools/banco/rs485_prueba.py); txt= es para leerlo a ojo.
void volcarMonitor() {
    if (g_monN == 0) return;
    g_monTramas++;
    g_monBytes += g_monN;
    Serial.printf("[rs485] RX n=%u hex=", (unsigned)g_monN);
    for (size_t i = 0; i < g_monN; ++i) Serial.printf("%02x", g_monBuf[i]);
    Serial.print(" txt=\"");
    for (size_t i = 0; i < g_monN; ++i) {
        const uint8_t c = g_monBuf[i];
        Serial.write((c >= 0x20 && c < 0x7F && c != '"') ? (char)c : '.');
    }
    Serial.println("\"");

    if (g_monReenviar) serielora::enviar(SERIE_PUERTO_RS485, g_monDestino, g_monBuf, g_monN);
    g_monN = 0;
}

void arrancarMonitor(uint32_t baudios, bool cruzado = false, bool reenviar = false) {
    g_monCruzado  = cruzado;
    g_monReenviar = reenviar;
    const int rx = cruzado ? PIN_RS485_TX : PIN_RS485_RX;
    const int tx = cruzado ? PIN_RS485_RX : PIN_RS485_TX;
    g_monitor = true;                           // la tarea no empieza otra lectura
    xSemaphoreTake(g_busMtx, portMAX_DELAY);    // y esperamos a que acabe la que lleve
    Serial1.end();
    pinMode(PIN_RS485_DE, OUTPUT);
    digitalWrite(PIN_RS485_DE, LOW);            // escuchando
    Serial1.setRxBufferSize(1024);
    Serial1.begin(baudios, SERIAL_8N1, rx, tx);
    while (Serial1.available()) Serial1.read();
    xSemaphoreGive(g_busMtx);
    g_monBaud = baudios;
    g_monN = 0;
    Serial.printf("[rs485] escuchando a %lu 8N1 (RX=GPIO%d TX=GPIO%d DE=GPIO%d%s%s). "
                  "'rs485 parar' para salir\n",
                  (unsigned long)baudios, rx, tx, PIN_RS485_DE,
                  cruzado ? ", CRUZADO por software" : "",
                  reenviar ? ", REENVIO por LoRa" : "");
}

void pararMonitor() {
    if (!g_monitor) return;
    volcarMonitor();
    g_monitor   = false;
    g_busReinit = true;
    Serial.println("[rs485] monitor parado");
}

void enviarBus(const uint8_t* d, size_t n) {
    if (!g_monitor) arrancarMonitor(g_cfg.baudios, g_monCruzado, g_monReenviar);
    digitalWrite(PIN_RS485_DE, HIGH);
    Serial1.write(d, n);
    Serial1.flush();                            // hasta el ultimo bit, o se corta
    digitalWrite(PIN_RS485_DE, LOW);
    g_monEnviadas++;
    Serial.printf("[rs485] TX n=%u\n", (unsigned)n);
}

void servicioMonitor() {
    if (!g_monitor) return;
    // millis() aqui y no el 'now' del principio del bucle: con ese, una
    // vuelta lenta (pantalla, consola) parecia un silencio en el bus y la
    // trama salia partida en dos aunque los bytes llegaran seguidos.
    const uint32_t now = millis();
    while (Serial1.available()) {
        g_monBuf[g_monN++] = (uint8_t)Serial1.read();
        g_monUltimo = now;
        if (g_monN == sizeof(g_monBuf)) volcarMonitor();
    }
    // Fin de trama: ~4 caracteres de silencio, y nunca menos de 5 ms
    const uint32_t silencio = 5 + 40000UL / g_monBaud;
    if (g_monN && now - g_monUltimo > silencio) volcarMonitor();
}

int hexNibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// ---------------------------------------------------------------------
// Configuracion por el enlace con el movil (cfglink, seccion "datos")
//
// Formato en docs/config-link.md. Dos reglas:
//  · La lista de canales se SUSTITUYE ENTERA o no se toca: con un canal mal,
//    se rechaza la lista y se dice que campo falla. Aplicar media lista
//    dejaria el nodo con una configuracion que nadie ha escrito.
//  · Cada rechazo lleva la ruta del campo ("datos.canales[2].reg"), igual
//    que el resto del contrato, para que la app lo senale en su formulario.
// ---------------------------------------------------------------------
bool g_monPorModo = false;   // el monitor lo arranco el modo TUNEL, no la consola

const char* modoTexto(uint8_t m) {
    return m == MODO_TUNEL ? "tunel" : m == MODO_MODBUS ? "modbus" : "off";
}

bool baudiosValidos(long b) {
    return b == 1200 || b == 2400 || b == 4800 || b == 9600 || b == 19200 ||
           b == 38400 || b == 57600 || b == 115200;
}

// Aplica el modo del puerto en caliente
void aplicarModo() {
    if (g_cfg.modo == MODO_TUNEL) {
        g_monDestino = g_cfg.tunelDestino;
        arrancarMonitor(g_cfg.tunelBaudios, false, true);
        g_monPorModo = true;
    } else if (g_monPorModo) {
        pararMonitor();
        g_monPorModo = false;
    }
}

void canalAJson(const CanalCfg& c, JsonObject o) {
    o["canal"]  = c.canal;
    o["tipo"]   = aliasDe(c.tipo);
    o["fuente"] = fuentes::fuenteTexto(c.fuente);
    // Solo los campos de su fuente
    switch (c.fuente) {
        case F_MODBUS:
            o["esclavo"] = c.esclavo;
            o["fn"]      = c.fn;
            o["reg"]     = c.reg;
            o["nregs"]   = c.nRegs;
            o["signo"]   = c.conSigno != 0;
            o["x"]       = c.escala;
            break;
        case F_DIN:
            o["pin"]      = c.pin;
            o["pullup"]   = (c.opc & OPC_PULLUP) != 0;
            o["invertir"] = (c.opc & OPC_INVERTIR) != 0;
            break;
        case F_DOUT:
            o["pin"]      = c.pin;
            o["invertir"] = (c.opc & OPC_INVERTIR) != 0;
            if (c.sigue) o["sigue"] = c.sigue;
            else         o["sigue"] = nullptr;
            break;
        case F_PULSOS:
            o["pin"]    = c.pin;
            o["pullup"] = (c.opc & OPC_PULLUP) != 0;
            o["x"]      = c.escala;
            break;
        case F_ADC:
            o["pin"]   = c.pin;
            o["shunt"] = c.shunt;
            if (c.shunt > 0) { o["a4"] = c.a4; o["a20"] = c.a20; }
            else             o["x"] = c.escala;
            break;
        case F_SISTEMA: case F_GPS:
            o["magnitud"] = fuentes::magnitudTexto(c.magnitud);
            if (c.magnitud == M_DISTANCIA) {
                o["baseLat"] = c.baseLatE7 / 1e7;
                o["baseLon"] = c.baseLonE7 / 1e7;
            }
            break;
        default: break;
    }
    o["per"]     = c.periodoS;
    o["db"]      = c.banda;
    if (c.umbral) {
        o["umbral"] = c.umbral == 'H' ? "alto" : "bajo";
        o["limite"] = c.limite;
        o["hist"]   = c.hist;
        o["alarma"] = prioTexto(c.prioAlarma);
    } else {
        o["umbral"] = nullptr;
    }
    o["prio"] = prioTexto(c.prio);
}

void pinesAJson(const Config& c, JsonObject o) {
    for (uint8_t f : { F_DIN, F_DOUT, F_PULSOS, F_ADC })
        fuentes::pinesPermitidos(f, c, o[fuentes::fuenteTexto(f)].to<JsonArray>());
}

void fillJsonImpl(JsonObject o) {
    xSemaphoreTake(g_mtx, portMAX_DELAY);
    const Config c = g_cfg;
    xSemaphoreGive(g_mtx);
    o["modo"] = modoTexto(c.modo);
    o["placa"] = fuentes::placaTexto(c.placa);
    JsonObject bus = o["bus"].to<JsonObject>();
    bus["baudios"]     = c.baudios;
    bus["muestreoS"]   = c.muestreoS;
    bus["intervaloS"]  = c.intervaloS;
    bus["presupuesto"] = c.presupuesto;
    JsonObject t = o["tunel"].to<JsonObject>();
    t["baudios"] = c.tunelBaudios;
    t["destino"] = c.tunelDestino;          // 65535 = cualquier router
    JsonObject g = o["gps"].to<JsonObject>();
    g["rx"]      = c.gps.rx;
    g["tx"]      = c.gps.tx;
    g["baudios"] = c.gps.baudios;
    g["esperaS"] = c.gps.esperaS;
    JsonObject z = o["dormido"].to<JsonObject>();
    z["cicloS"]   = c.dormido.cicloS;
    z["ventanaS"] = c.dormido.ventanaS;
    o["maxCanales"] = MAX_CANALES;
    JsonArray tipos = o["tipos"].to<JsonArray>();
    for (const Alias& a : ALIAS) tipos.add(a.corto);
    pinesAJson(c, o["pines"].to<JsonObject>());
    JsonArray arr = o["canales"].to<JsonArray>();
    for (uint8_t i = 0; i < c.n; ++i) canalAJson(c.c[i], arr.add<JsonObject>());
}

// Lecturas en vivo y contadores: lo que el instalador mira junto al poste
// para saber si el sensor contesta, sin esperar a la plataforma.
void fillLecturasImpl(JsonObject o) {
    o["modo"] = modoTexto(g_cfg.modo);
    o["modbusOk"] = g_mbOk;
    o["modbusFallos"] = g_mbFail;
    o["ultimoErr"] = g_mbUltimoErr;
    o["tramas"] = g_tramas;
    o["retenidas"] = g_retenidas;
    o["tunelTramas"] = g_monTramas;
    if (gps::activo()) {
        const gps::Fix& f = gps::ultimo();
        const uint32_t ahora = millis();
        JsonObject g = o["gps"].to<JsonObject>();
        g["fix"]    = gps::fresco(ahora);
        g["sats"]   = f.sats;
        g["frases"] = f.frases;
        g["malas"]  = f.malas;
        if (f.valido) {
            g["lat"]   = f.latE7 / 1e7;
            g["lon"]   = f.lonE7 / 1e7;
            g["haceS"] = (ahora - f.ms) / 1000UL;
        }
    }
    JsonArray arr = o["canales"].to<JsonArray>();
    const uint32_t now = millis();
    for (size_t i = 0; i < g_store.count(); ++i) {
        const ChannelState& s = g_store.at(i);
        JsonObject x = arr.add<JsonObject>();
        x["canal"] = s.cfg.channel;
        if (!s.hasSample) { x["sinLectura"] = true; continue; }
        if (s.error) x["error"] = s.error;
        else if (s.cfg.type == VT_POSITION) {
            int32_t la, lo;
            unpackPosition(s.raw, la, lo);
            x["lat"] = la / 1e7;
            x["lon"] = lo / 1e7;
        } else {
            x["valor"]  = toPhysical(s.cfg.type, s.raw);
            x["unidad"] = typeInfo(s.cfg.type)->unit;
        }
        x["haceS"] = (now - s.sampledAtMs) / 1000UL;
        if (s.inAlarm) x["alarma"] = true;
    }
}

// Lee un numero de un campo opcional. false si esta pero no es valido.
bool numOpc(JsonVariantConst v, double lo, double hi, double& out) {
    if (v.isNull()) return true;
    if (!v.is<double>() && !v.is<long>()) return false;
    const double d = v.as<double>();
    if (!(d >= lo && d <= hi)) return false;
    out = d;
    return true;
}

bool canalDesdeJson(JsonObjectConst o, CanalCfg& c, const char*& campo, const char*& why) {
    c = CanalCfg{};
    c.escala = 1.0f; c.periodoS = 300; c.nRegs = 1;
    c.prio = PRIO_INFO; c.prioAlarma = PRIO_CRITICAL;
    double d = 0;
    why = "range";

    campo = "canal";
    if (!o["canal"].is<long>() || o["canal"].as<long>() < 1 || o["canal"].as<long>() > 0xFE) return false;
    c.canal = (uint8_t)o["canal"].as<long>();
    // Sin fuente es Modbus: un canal de la v2 se lee igual que antes
    campo = "fuente";
    c.fuente = F_MODBUS;
    if (!o["fuente"].isNull() && !fuentes::fuenteDeTexto(o["fuente"] | "", c.fuente)) {
        why = "unknown";
        return false;
    }
    if (c.fuente == F_SISTEMA || c.fuente == F_GPS) {
        campo = "magnitud";
        if (o["magnitud"].isNull()) { why = "required"; return false; }
        if (!fuentes::magnitudDeTexto(o["magnitud"] | "", c.fuente, c.magnitud)) { why = "unknown"; return false; }
    }
    campo = "tipo";
    if (o["tipo"].isNull() && c.magnitud) c.tipo = fuentes::tipoDeMagnitud(c.magnitud);
    else if (!tipoDeTexto(o["tipo"] | "", c.tipo)) { why = "unknown"; return false; }

    switch (c.fuente) {
        case F_MODBUS: {
            campo = "esclavo";
            if (!o["esclavo"].is<long>() || o["esclavo"].as<long>() < 1 || o["esclavo"].as<long>() > 247) return false;
            c.esclavo = (uint8_t)o["esclavo"].as<long>();
            campo = "fn";
            const long fn = o["fn"] | 4L;
            if (fn != 3 && fn != 4) return false;
            c.fn = (uint8_t)fn;
            campo = "reg";
            if (!o["reg"].is<long>() || o["reg"].as<long>() < 0 || o["reg"].as<long>() > 0xFFFF) return false;
            c.reg = (uint16_t)o["reg"].as<long>();
            campo = "nregs";
            const long nr = o["nregs"] | 1L;
            if (nr != 1 && nr != 2) return false;
            c.nRegs = (uint8_t)nr;
            c.conSigno = (o["signo"] | false) ? 1 : 0;
            campo = "x";
            d = 1;
            if (!numOpc(o["x"], -1e6, 1e6, d) || d == 0) return false;
            c.escala = (float)d;
            break;
        }
        case F_DIN: case F_DOUT: case F_PULSOS: case F_ADC:
            campo = "pin";
            if (o["pin"].isNull()) { why = "required"; return false; }
            if (!o["pin"].is<long>() || o["pin"].as<long>() < 0 || o["pin"].as<long>() > 255) return false;   // >= 100: pines virtuales de la placa base
            c.pin = (uint8_t)o["pin"].as<long>();
            if ((c.fuente == F_DIN || c.fuente == F_PULSOS) && (o["pullup"] | true)) c.opc |= OPC_PULLUP;
            if ((c.fuente == F_DIN || c.fuente == F_DOUT) && (o["invertir"] | false)) c.opc |= OPC_INVERTIR;
            if (c.fuente == F_DOUT && !o["sigue"].isNull()) {
                campo = "sigue";
                if (!o["sigue"].is<long>() || o["sigue"].as<long>() < 1 || o["sigue"].as<long>() > 0xFE) return false;
                c.sigue = (uint8_t)o["sigue"].as<long>();
            }
            if (c.fuente == F_PULSOS || c.fuente == F_ADC) {
                campo = "x";
                d = 1;
                if (!numOpc(o["x"], -1e6, 1e6, d) || d == 0) return false;
                c.escala = (float)d;
            }
            if (c.fuente == F_ADC) {
                campo = "shunt";
                d = 0;
                if (!numOpc(o["shunt"], 0, 10000, d)) return false;
                c.shunt = (float)d;
                if (c.shunt > 0) {
                    campo = "a4";
                    if (o["a4"].isNull()) { why = "required"; return false; }
                    if (!numOpc(o["a4"], -1e9, 1e9, d)) return false;
                    c.a4 = (float)d;
                    campo = "a20";
                    if (o["a20"].isNull()) { why = "required"; return false; }
                    if (!numOpc(o["a20"], -1e9, 1e9, d)) return false;
                    c.a20 = (float)d;
                }
            }
            break;
        case F_GPS:
            if (c.magnitud == M_DISTANCIA) {
                campo = "baseLat";
                if (o["baseLat"].isNull()) { why = "required"; return false; }
                if (!numOpc(o["baseLat"], -90, 90, d)) return false;
                c.baseLatE7 = (int32_t)lround(d * 1e7);
                campo = "baseLon";
                if (o["baseLon"].isNull()) { why = "required"; return false; }
                if (!numOpc(o["baseLon"], -180, 180, d)) return false;
                c.baseLonE7 = (int32_t)lround(d * 1e7);
            }
            break;
        default: break;
    }

    campo = "per";
    d = 300;
    if (!numOpc(o["per"], 0, 86400, d)) return false;
    c.periodoS = (uint32_t)d;
    campo = "db";
    d = 0;
    if (!numOpc(o["db"], 0, 1e6, d)) return false;
    c.banda = (float)d;
    campo = "prio";
    if (!o["prio"].isNull() && !prioDeTexto(o["prio"] | "", c.prio)) return false;

    campo = "umbral";
    const char* u = o["umbral"] | "";
    if (u[0]) {
        if (!strcmp(u, "alto")) c.umbral = 'H';
        else if (!strcmp(u, "bajo")) c.umbral = 'L';
        else return false;
        campo = "limite";
        if (o["limite"].isNull()) { why = "required"; return false; }
        d = 0;
        if (!numOpc(o["limite"], -1e9, 1e9, d)) return false;
        c.limite = (float)d;
        campo = "hist";
        d = 0;
        if (!numOpc(o["hist"], 0, 1e9, d)) return false;
        c.hist = (float)d;
        campo = "alarma";
        if (!o["alarma"].isNull() && !prioDeTexto(o["alarma"] | "", c.prioAlarma)) return false;
    }
    return coherente(c, campo, why);
}

void rechazo(JsonArray rejected, const String& campo, const char* why) {
    JsonObject r = rejected.add<JsonObject>();
    r["field"] = campo;
    r["why"]   = why;
}

void applyJsonImpl(JsonObjectConst in, JsonArray applied, JsonArray rejected) {
    xSemaphoreTake(g_mtx, portMAX_DELAY);
    Config nueva = g_cfg;
    xSemaphoreGive(g_mtx);
    bool cambio = false;
    const uint8_t modoAntes = nueva.modo;
    const uint32_t tunelAntes = nueva.tunelBaudios;
    const uint16_t destinoAntes = nueva.tunelDestino;

    if (!in["modo"].isNull()) {
        const char* m = in["modo"] | "";
        uint8_t v = 255;
        if (!strcmp(m, "off")) v = MODO_OFF;
        else if (!strcmp(m, "modbus")) v = MODO_MODBUS;
        else if (!strcmp(m, "tunel")) v = MODO_TUNEL;
        if (v == 255) rechazo(rejected, "datos.modo", "range");
        else { nueva.modo = v; applied.add("datos.modo"); cambio = true; }
    }

    JsonObjectConst bus = in["bus"];
    if (!bus.isNull()) {
        double d;
        if (!bus["baudios"].isNull()) {
            const long b = bus["baudios"] | 0L;
            if (!baudiosValidos(b)) rechazo(rejected, "datos.bus.baudios", "range");
            else { nueva.baudios = (uint32_t)b; applied.add("datos.bus.baudios"); cambio = true; }
        }
        if (!bus["muestreoS"].isNull()) {
            if (!numOpc(bus["muestreoS"], 1, 3600, d)) rechazo(rejected, "datos.bus.muestreoS", "range");
            else { nueva.muestreoS = (uint32_t)d; applied.add("datos.bus.muestreoS"); cambio = true; }
        }
        if (!bus["intervaloS"].isNull()) {
            if (!numOpc(bus["intervaloS"], 5, 86400, d)) rechazo(rejected, "datos.bus.intervaloS", "range");
            else { nueva.intervaloS = (uint32_t)d; applied.add("datos.bus.intervaloS"); cambio = true; }
        }
        if (!bus["presupuesto"].isNull()) {
            if (!numOpc(bus["presupuesto"], 4, PAYLOAD_MAX, d)) rechazo(rejected, "datos.bus.presupuesto", "range");
            else { nueva.presupuesto = (uint8_t)d; applied.add("datos.bus.presupuesto"); cambio = true; }
        }
    }

    JsonObjectConst tun = in["tunel"];
    if (!tun.isNull()) {
        if (!tun["baudios"].isNull()) {
            const long b = tun["baudios"] | 0L;
            if (!baudiosValidos(b)) rechazo(rejected, "datos.tunel.baudios", "range");
            else { nueva.tunelBaudios = (uint32_t)b; applied.add("datos.tunel.baudios"); cambio = true; }
        }
        if (!tun["destino"].isNull()) {
            const long dst = tun["destino"] | 0L;
            if (dst < 1 || dst > 0xFFFF) rechazo(rejected, "datos.tunel.destino", "range");
            else { nueva.tunelDestino = (uint16_t)dst; applied.add("datos.tunel.destino"); cambio = true; }
        }
    }

    const uint8_t placaAntes = nueva.placa;
    if (!in["placa"].isNull()) {
        uint8_t p;
        if (!fuentes::placaDeTexto(in["placa"] | "", p)) rechazo(rejected, "datos.placa", "unknown");
        else if (p == nueva.placa) applied.add("datos.placa");   // ya lo era
        else nueva.placa = p;
    }

    JsonObjectConst gp = in["gps"];
    if (!gp.isNull()) {
        double d;
        // Los pines no pueden ser de un canal local: la UART se los quedaria
        auto deCanal = [&](long pin) {
            for (uint8_t i = 0; i < nueva.n; ++i)
                if (fuentes::usaPin(nueva.c[i].fuente) && nueva.c[i].pin == pin) return true;
            return false;
        };
        for (const char* k : { "rx", "tx" }) {
            if (gp[k].isNull()) continue;
            const long pin = gp[k] | -1L;
            const long otro = !strcmp(k, "rx") ? nueva.gps.tx : nueva.gps.rx;
            const String ruta = String("datos.gps.") + k;
            if (!fuentes::pinDePlaca(pin, nueva) || pin == otro || deCanal(pin)) rechazo(rejected, ruta, "pin");
            else {
                if (!strcmp(k, "rx")) nueva.gps.rx = (uint8_t)pin; else nueva.gps.tx = (uint8_t)pin;
                applied.add(ruta);
                cambio = true;
            }
        }
        if (!gp["baudios"].isNull()) {
            const long b = gp["baudios"] | 0L;
            if (!baudiosValidos(b)) rechazo(rejected, "datos.gps.baudios", "range");
            else { nueva.gps.baudios = (uint32_t)b; applied.add("datos.gps.baudios"); cambio = true; }
        }
        if (!gp["esperaS"].isNull()) {
            if (!numOpc(gp["esperaS"], 0, 600, d)) rechazo(rejected, "datos.gps.esperaS", "range");
            else { nueva.gps.esperaS = (uint16_t)d; applied.add("datos.gps.esperaS"); cambio = true; }
        }
    }

    JsonObjectConst dz = in["dormido"];
    if (!dz.isNull()) {
        double d;
        if (!dz["cicloS"].isNull()) {
            // 0, o de 5 min a 1 dia. Un router no puede dormir: es el puente
            // de todos los demas.
            const bool ok = numOpc(dz["cicloS"], 0, 86400, d) && (d == 0 || d >= DORMIDO_MIN_S);
            if (!ok) rechazo(rejected, "datos.dormido.cicloS", "range");
            else if (d > 0 && Settings.isRole(ROLE_ROUTER)) rechazo(rejected, "datos.dormido.cicloS", "role");
            else { nueva.dormido.cicloS = (uint32_t)d; applied.add("datos.dormido.cicloS"); cambio = true; }
        }
        if (!dz["ventanaS"].isNull()) {
            if (!numOpc(dz["ventanaS"], 60, 3600, d)) rechazo(rejected, "datos.dormido.ventanaS", "range");
            else { nueva.dormido.ventanaS = (uint32_t)d; applied.add("datos.dormido.ventanaS"); cambio = true; }
        }
    }

    if (!in["canales"].isNull()) {
        JsonArrayConst arr = in["canales"];
        if (arr.isNull() || arr.size() > MAX_CANALES) {
            rechazo(rejected, "datos.canales", arr.isNull() ? "type" : "range");
        } else {
            CanalCfg lista[MAX_CANALES];
            uint8_t n = 0;
            bool bien = true;
            for (JsonObjectConst o : arr) {
                const char* campo = nullptr;
                const char* why = nullptr;
                if (!canalDesdeJson(o, lista[n], campo, why)) {
                    rechazo(rejected, String("datos.canales[") + (int)n + "]." + campo, why);
                    bien = false;
                } else {
                    for (uint8_t k = 0; k < n; ++k) {
                        if (lista[k].canal == lista[n].canal) {
                            rechazo(rejected, String("datos.canales[") + (int)n + "].canal", "duplicate");
                            bien = false;
                        }
                    }
                }
                ++n;
            }
            // Lo que depende de la lista entera: pines repetidos o de la
            // placa, y la salida que sigue a un canal que no existe.
            for (uint8_t k = 0; bien && k < n; ++k) {
                const String base = String("datos.canales[") + (int)k + "].";
                if (!pinLibre(lista[k], lista, n, nueva)) {
                    rechazo(rejected, base + "pin", "pin");
                    bien = false;
                }
                // GPS: la UART tiene que caber en esta placa
                if (lista[k].fuente == F_GPS &&
                    (!fuentes::pinDePlaca(nueva.gps.rx, nueva) || !fuentes::pinDePlaca(nueva.gps.tx, nueva))) {
                    rechazo(rejected, base + "fuente", "pin");
                    bien = false;
                }
                if (lista[k].fuente == F_DOUT && lista[k].sigue) {
                    bool existe = false;
                    for (uint8_t j = 0; j < n; ++j) existe |= lista[j].canal == lista[k].sigue;
                    if (!existe) { rechazo(rejected, base + "sigue", "range"); bien = false; }
                }
            }
            if (bien) {
                memcpy(nueva.c, lista, sizeof(CanalCfg) * n);
                nueva.n = n;
                applied.add("datos.canales");
                cambio = true;
            }
        }
    }

    // Cambio de placa con los canales de antes: tienen que seguir valiendo
    if (nueva.placa != placaAntes) {
        bool vale = true;
        for (uint8_t k = 0; k < nueva.n; ++k) {
            const CanalCfg& c = nueva.c[k];
            if (!pinLibre(c, nueva.c, nueva.n, nueva)) vale = false;
            if (c.fuente == F_GPS && !fuentes::pinDePlaca(nueva.gps.rx, nueva)) vale = false;
        }
        if (vale) { applied.add("datos.placa"); cambio = true; }
        else {
            nueva.placa = placaAntes;
            rechazo(rejected, "datos.placa", "pin");
        }
    }

    if (!cambio) return;
    xSemaphoreTake(g_mtx, portMAX_DELAY);
    g_cfg = nueva;
    guardar();
    xSemaphoreGive(g_mtx);
    if (g_cfg.modo != modoAntes || g_cfg.tunelBaudios != tunelAntes ||
        g_cfg.tunelDestino != destinoAntes) {
        aplicarModo();
    }
    // Configurar es estar trabajando en el nodo: la ventana vuelve a empezar
    aplicarDormido();
}

// Un ciclo del nodo dormido: espera a tener todas las lecturas (el GPS, hasta
// gps.esperaS), envia TODO de una vez y lo que no quepa en tramas MORE.
void servicioCiclo(uint32_t now) {
    const uint32_t desde = now - g_inicioCiclo;
    const uint32_t esperaGps = g_cfg.gps.esperaS * 1000UL;
    if (!g_gpsForzado && gps::fresco(now)) { g_gpsForzado = true; fuentes::muestrearYa(); }
    if (!g_enviadoCiclo) {
        bool listas = true;
        for (size_t i = 0; i < g_store.count(); ++i) {
            const ChannelState& s = g_store.at(i);
            if (!s.hasSample || (s.error == RD_NO_FIX && desde < esperaGps)) listas = false;
        }
        if (!listas && desde < esperaGps + 15000UL) return;
        enviar(now);
        g_enviadoCiclo = true;
        return;
    }
    if (g_hayMas && now - g_ultimoEnvio >= 1500) enviar(now);
}

} // namespace

namespace datanode {

void begin(bool cicloDormido) {
    g_ciclo  = cicloDormido;
    g_inicioCiclo = millis();
    g_mtx    = xSemaphoreCreateMutex();
    g_busMtx = xSemaphoreCreateMutex();
    g_cola = xQueueCreate(48, sizeof(Lectura));
    cargar();
    reconstruirAlmacen();
    recuperarAlarmas();
    // Un ciclo sin dormido configurado (se cambio en la ventana anterior y
    // el nodo no llego a reiniciar) se porta como un arranque normal.
    if (g_cfg.dormido.cicloS == 0) g_ciclo = false;
    aplicarDormido();
    xTaskCreatePinnedToCore(tareaBus, "modbus", 6144, nullptr, 1, nullptr, 0);
    if (Settings.initialized()) Mesh.setDataSink(onMeshData);
    Serial.printf("[datos] modo %s | %u canales configurados%s\n", modoTexto(g_cfg.modo),
                  g_cfg.n, g_cfg.n ? "" : " ('datos ayuda')");
    if (g_cfg.dormido.cicloS) {
        Serial.printf("[datos] nodo dormido: %s; duerme %lu s entre ciclos\n",
                      g_ciclo ? "ciclo de lectura" : "ventana de configuracion abierta",
                      (unsigned long)g_cfg.dormido.cicloS);
    }
    // El tunel arranca solo al encender: es la configuracion del poste, no
    // una prueba de banco que haya que repetir tras cada reinicio.
    if (g_cfg.modo == MODO_TUNEL) aplicarModo();
}

void setBateria(uint16_t mv, uint8_t pct) { fuentes::setBateria(mv, pct); }

uint32_t cicloDormidoS() { return g_cfg.dormido.cicloS; }

bool puedeDormir(uint32_t now) {
    if (!Settings.initialized() || g_cfg.dormido.cicloS == 0) return false;
    const bool nadaEnVuelo = !g_hayMas && Mesh.queueDepth() == 0 &&
                             (datosacuse::esperando() == 0 || now - g_ultimoEnvio >= ACUSE_ESPERA_MS);
    if (g_ciclo) {
        // Tope: un sensor que no contesta no puede dejar el collar despierto
        // hasta agotar la bateria.
        if (now - g_inicioCiclo >= g_cfg.gps.esperaS * 1000UL + 40000UL) return true;
        return g_store.count() == 0 || (g_enviadoCiclo && nadaEnVuelo);
    }
    if ((int32_t)(now - g_ventanaHasta) < 0) return false;
    return nadaEnVuelo || (int32_t)(now - g_ventanaHasta) >= 60000;
}

void antesDeDormir() {
    datosacuse::abandonarTodo(reMarcarAlarma);
    g_rtcN = 0;
    for (size_t i = 0; i < g_store.count() && g_rtcN < MAX_CANALES; ++i) {
        const ChannelState& s = g_store.at(i);
        g_rtcAl[g_rtcN++] = AlarmaRtc{ s.cfg.channel,
            (uint8_t)((s.inAlarm ? 1 : 0) | (s.alarmLow ? 2 : 0) | (s.alarmChanged ? 4 : 0)) };
    }
    g_rtcMagia = RTC_MAGIA;
}

void fillJson(JsonObject o) { fillJsonImpl(o); }
void fillLecturas(JsonObject o) { fillLecturasImpl(o); }
void applyJson(JsonObjectConst in, JsonArray applied, JsonArray rejected) {
    applyJsonImpl(in, applied, rejected);
}

void loop(uint32_t now) {
    servicioMonitor();
    serielora::servicio(now);
    if (Settings.initialized()) datosacuse::servicio(reMarcarAlarma);
    if (g_cfgAplicada != g_cfgVer) reconstruirAlmacen();

    Lectura l;
    while (g_cola && xQueueReceive(g_cola, &l, 0) == pdTRUE) {
        if (l.err) g_store.fail(l.canal, l.err, now);
        else       g_store.update(l.canal, l.raw, now);
    }
    fuentes::servicio(g_store, now);
    if (!Settings.initialized() || g_store.count() == 0) return;
    if (g_ciclo) { servicioCiclo(now); return; }

    // Lo critico sale en cuanto aparece (reintento cada segundo si el duty
    // lo retiene); lo demas espera al intervalo, o 4 s si se quedo algo fuera.
    const bool critica = Selector::pending(g_store, now, PRIO_CRITICAL);
    const uint32_t espera = g_hayMas ? REENVIO_MORE_MS : g_cfg.intervaloS * 1000UL;
    if ((critica && now - g_ultimoIntento >= 1000) || now - g_ultimoEnvio >= espera) {
        enviar(now);
    }
}

bool onMeshData(const MeshHeader& h, const uint8_t* p, const RxInfo& rx) {
    if (h.msgType == MSG_SERIAL || h.msgType == MSG_SERIAL_ACK) {
        serielora::recibir(h, p, rx);
        return false;
    }
    if (h.msgType == MSG_DATA_ACK) {
        datosacuse::acuse(h, p);
        return false;
    }
    // En un router: acusa si lleva FRAME_ID; un reintento ya recibido no se
    // vuelve a entregar ni a subir.
    if (datosacuse::recibirDatos(h, p)) return true;
    g_recibidas++;
    const size_t n = h.payloadLen;
    // Una linea JSON por trama, empezando por '{' para que el PC la separe
    // del resto del registro. Lleva el hex para que el PC decodifique por su
    // cuenta y compare con lo que ha decodificado este C++.
    Serial.printf("{\"datos\":1,\"de\":%u,\"seq\":%u,\"saltos\":%u,\"rssi\":%.1f,\"snr\":%.1f,"
                  "\"len\":%u,\"flags\":%u,\"hex\":\"",
                  h.originId, h.msgId, h.hopCount, rx.rssi, rx.snr, (unsigned)n, p[0]);
    for (size_t i = 0; i < n; ++i) Serial.printf("%02x", p[i]);
    Serial.print("\",\"items\":[");

    Item it[24];
    const int k = decodeItems(p + 1, n - 1, it, 24);
    for (int i = 0; i < k && i < 24; ++i) {
        if (i) Serial.print(',');
        if (it[i].type == VT_ERROR) {
            Serial.printf("{\"ch\":%u,\"tipo\":\"ERROR\",\"cod\":%lld}", it[i].channel,
                          (long long)it[i].raw);
        } else if (isComposite(it[i].type)) {
            // Estructura: raw sin signo, como lo decodifica el PC
            Serial.printf("{\"ch\":%u,\"tipo\":\"%s\",\"raw\":%llu}", it[i].channel,
                          typeInfo(it[i].type)->name, (unsigned long long)it[i].raw);
        } else {
            const TypeInfo* t = typeInfo(it[i].type);
            Serial.printf("{\"ch\":%u,\"tipo\":\"%s\",\"raw\":%lld,\"v\":%.4f,\"u\":\"%s\"}",
                          it[i].channel, t->name, (long long)it[i].raw,
                          toPhysical(it[i].type, it[i].raw), t->unit);
        }
    }
    Serial.printf("],\"ok\":%s}\n", k < 0 ? "false" : "true");
    return false;
}

void rs485Command(const char* args) {
    while (*args == ' ') args++;
    if (!strncmp(args, "escucha", 7)) {
        // rs485 escucha [baudios] [cruzado] [reenviar [destino]]
        const long b = atol(args + 7);
        const char* r = strstr(args, "reenviar");
        const long d = r ? atol(r + 8) : 0;
        g_monDestino = (d > 0 && d < 0xFFFF) ? (uint16_t)d : SERIE_DESTINO_ROUTER;
        arrancarMonitor(b > 0 ? (uint32_t)b : g_cfg.baudios, strstr(args, "cruzado") != nullptr,
                        strstr(args, "reenviar") != nullptr);
    } else if (!strcmp(args, "parar")) {
        pararMonitor();
    } else if (!strncmp(args, "perder ", 7)) {
        serielora::perder((uint8_t)atoi(args + 7));
    } else if (!strncmp(args, "enviar ", 7)) {
        // Texto con CR LF al final, como lo mandaria un equipo de consola
        char t[120];
        const size_t n = strnlen(args + 7, sizeof(t) - 3);
        memcpy(t, args + 7, n);
        t[n] = '\r'; t[n + 1] = '\n';
        enviarBus((const uint8_t*)t, n + 2);
    } else if (!strncmp(args, "hex ", 4)) {
        uint8_t d[60];
        size_t n = 0;
        for (const char* q = args + 4; *q && n < sizeof(d); ) {
            if (*q == ' ') { ++q; continue; }
            const int hi = hexNibble(q[0]), lo = q[1] ? hexNibble(q[1]) : -1;
            if (hi < 0 || lo < 0) {
                Serial.println("[rs485] hex: pares de digitos, p.ej. ff 01 00 08");
                return;
            }
            d[n++] = (uint8_t)(hi << 4 | lo);
            q += 2;
        }
        if (n) enviarBus(d, n);
    } else if (*args == 0) {
        serielora::estado();
        Serial.printf("[rs485] monitor %s a %lu | tramas=%lu bytes=%lu enviadas=%lu\n",
                      g_monitor ? "ACTIVO" : "parado",
                      (unsigned long)(g_monitor ? g_monBaud : g_cfg.baudios),
                      (unsigned long)g_monTramas, (unsigned long)g_monBytes,
                      (unsigned long)g_monEnviadas);
    } else {
        Serial.println("rs485 escucha [baudios] [cruzado] [reenviar [destino]] | parar | perder <%> | "
                       "enviar <texto> | hex <bytes> | rs485 (estado)");
    }
}

void command(const char* args) {
    while (*args == ' ') args++;
    char linea[128];
    strncpy(linea, args, sizeof(linea) - 1);
    linea[sizeof(linea) - 1] = 0;

    char* sv = nullptr;
    char* verbo = strtok_r(linea, " ", &sv);
    char* resto = verbo ? sv : nullptr;

    if (!verbo) { estado(); return; }
    if (!strcmp(verbo, "ayuda")) { ayuda(); return; }
    if (!strcmp(verbo, "prueba")) {
        const int f = selftest(logLinea) + gps::selftest(logLinea);
        Serial.printf("[datos] autoprueba completa: %d fallos\n", f);
        return;
    }
    if (!strcmp(verbo, "gps") && resto && resto[0] == '$') {
        // Una frase NMEA a mano: el banco sin receptor
        Serial.printf("[gps] frase %s\n", gps::alimentar(resto, millis()) ? "aceptada" : "rechazada");
        gps::estado(millis());
        return;
    }
    if (!strcmp(verbo, "gps") && (!resto || !*resto)) { gps::estado(millis()); return; }
    if (!strcmp(verbo, "perder") && resto) { datosacuse::perder((uint8_t)atoi(resto)); return; }
    if (!strcmp(verbo, "pines")) {
        JsonDocument doc;
        xSemaphoreTake(g_mtx, portMAX_DELAY);
        pinesAJson(g_cfg, doc.to<JsonObject>());
        xSemaphoreGive(g_mtx);
        Serial.print("[datos] pines libres ");
        serializeJson(doc, Serial);
        Serial.println();
        return;
    }

    xSemaphoreTake(g_mtx, portMAX_DELAY);
    bool cambio = false;
    if (!strcmp(verbo, "canal") && resto) {
        CanalCfg c;
        if (parsearCanal(resto, c)) {
            int8_t sitio = -1;
            for (uint8_t i = 0; i < g_cfg.n; ++i) if (g_cfg.c[i].canal == c.canal) sitio = (int8_t)i;
            if (sitio < 0 && g_cfg.n >= MAX_CANALES) {
                Serial.printf("[datos] maximo %u canales\n", MAX_CANALES);
            } else if (!pinLibre(c, g_cfg.c, g_cfg.n, g_cfg)) {
                Serial.printf("[datos] pin %u no disponible ('datos pines')\n", c.pin);
            } else {
                if (sitio < 0) sitio = (int8_t)g_cfg.n++;
                g_cfg.c[sitio] = c;
                cambio = true;
                imprimirCanal(c);
            }
        }
    } else if (!strcmp(verbo, "borrar") && resto) {
        if (!strcmp(resto, "todo")) { g_cfg.n = 0; cambio = true; }
        else {
            const int n = atoi(resto);
            for (uint8_t i = 0; i < g_cfg.n; ++i) {
                if (g_cfg.c[i].canal == n) {
                    g_cfg.c[i] = g_cfg.c[--g_cfg.n];
                    cambio = true;
                    break;
                }
            }
            if (!cambio) Serial.println("[datos] no existe ese canal");
        }
    } else if (!strcmp(verbo, "bus") && resto) {
        const long b = atol(resto);
        if (b == 1200 || b == 2400 || b == 4800 || b == 9600 || b == 19200 ||
            b == 38400 || b == 57600 || b == 115200) { g_cfg.baudios = (uint32_t)b; cambio = true; }
        else Serial.println("[datos] baudios: 1200..115200 estandar");
    } else if (!strcmp(verbo, "muestreo") && resto) {
        const long s = atol(resto);
        if (s >= 1 && s <= 3600) { g_cfg.muestreoS = (uint32_t)s; cambio = true; }
        else Serial.println("[datos] muestreo 1..3600 s");
    } else if (!strcmp(verbo, "intervalo") && resto) {
        const long s = atol(resto);
        if (s >= 5 && s <= 86400) { g_cfg.intervaloS = (uint32_t)s; cambio = true; }
        else Serial.println("[datos] intervalo 5..86400 s");
    } else if (!strcmp(verbo, "modo") && resto) {
        if (!strcmp(resto, "modbus")) { g_cfg.modo = MODO_MODBUS; cambio = true; }
        else if (!strcmp(resto, "tunel")) { g_cfg.modo = MODO_TUNEL; cambio = true; }
        else if (!strcmp(resto, "off")) { g_cfg.modo = MODO_OFF; cambio = true; }
        else Serial.println("[datos] modo: modbus | tunel | off");
    } else if (!strcmp(verbo, "tunel") && resto) {
        char* sv2 = nullptr;
        char* tb = strtok_r(resto, " ", &sv2);
        char* td = strtok_r(nullptr, " ", &sv2);
        const long b = tb ? atol(tb) : 0;
        const long d = td ? atol(td) : g_cfg.tunelDestino;
        if (baudiosValidos(b) && d >= 1 && d <= 0xFFFF) {
            g_cfg.tunelBaudios = (uint32_t)b;
            g_cfg.tunelDestino = (uint16_t)d;
            cambio = true;
        } else {
            Serial.println("[datos] tunel <baudios estandar> [destino 1..65535]");
        }
    } else if (!strcmp(verbo, "gps") && resto) {
        unsigned rx = 0, tx = 0, b = 0, e = g_cfg.gps.esperaS;
        if (sscanf(resto, "%u %u %u %u", &rx, &tx, &b, &e) >= 3 && rx != tx &&
            fuentes::pinDePlaca(rx, g_cfg) && fuentes::pinDePlaca(tx, g_cfg) && baudiosValidos(b) && e <= 600) {
            g_cfg.gps.rx = (uint8_t)rx; g_cfg.gps.tx = (uint8_t)tx;
            g_cfg.gps.baudios = b; g_cfg.gps.esperaS = (uint16_t)e;
            cambio = true;
        } else {
            Serial.println("[datos] gps <rx> <tx> <baudios> [espera 0..600 s]  ('datos pines')");
        }
    } else if (!strcmp(verbo, "placa") && resto) {
        uint8_t p;
        Config prueba = g_cfg;
        bool vale = fuentes::placaDeTexto(resto, p);
        if (vale) {
            prueba.placa = p;
            for (uint8_t k = 0; k < prueba.n; ++k) vale &= pinLibre(prueba.c[k], prueba.c, prueba.n, prueba);
        }
        if (vale) { g_cfg.placa = p; cambio = true; }
        else Serial.println("[datos] placa heltec | base_a (y que los canales de ahora quepan en ella)");
    } else if (!strcmp(verbo, "dormido") && resto) {
        unsigned ciclo = 0, ventana = g_cfg.dormido.ventanaS;
        const int n = sscanf(resto, "%u %u", &ciclo, &ventana);
        if (n >= 1 && (ciclo == 0 || (ciclo >= DORMIDO_MIN_S && ciclo <= 86400)) &&
            ventana >= 60 && ventana <= 3600 && !(ciclo && Settings.isRole(ROLE_ROUTER))) {
            g_cfg.dormido.cicloS = ciclo;
            g_cfg.dormido.ventanaS = ventana;
            cambio = true;
        } else {
            Serial.printf("[datos] dormido <0 | %lu..86400 s> [ventana 60..3600 s] (un router no duerme)\n",
                          (unsigned long)DORMIDO_MIN_S);
        }
    } else if (!strcmp(verbo, "presupuesto") && resto) {
        const long b = atol(resto);
        if (b >= 4 && b <= PAYLOAD_MAX) { g_cfg.presupuesto = (uint8_t)b; cambio = true; }
        else Serial.printf("[datos] presupuesto 4..%u B\n", PAYLOAD_MAX);
    } else {
        xSemaphoreGive(g_mtx);
        ayuda();
        return;
    }
    if (cambio) guardar();
    xSemaphoreGive(g_mtx);
    if (cambio) {
        Serial.println("[datos] guardado en NVS");
        if (!strcmp(verbo, "modo") || !strcmp(verbo, "tunel")) aplicarModo();
        aplicarDormido();
    }
}

} // namespace datanode
