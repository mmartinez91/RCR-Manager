#pragma once
#include <stdint.h>
#include "config.h"
#include "mesh_frame.h"
#include "serie_lora.h"

// =====================================================================
// Configuracion del nodo de datos tal como se graba en NVS (namespace
// "datos"). La comparten data_node.cpp (consola, enlace, Modbus) y
// fuentes_locales.cpp (pines, ADC, pulsos, sistema).
//
// Es un blob binario: cambiar un campo cambia el tamano, y el tamano es lo
// que distingue una version de otra al cargar. Por eso las disposiciones
// antiguas se quedan aqui, tal cual, aunque ya no se escriban.
// =====================================================================

namespace datos {

// v3: fuente por canal (docs/datos-genericos.md) y GPS y nodo dormido.
constexpr uint8_t CFG_VERSION = 3;
constexpr uint8_t MAX_CANALES = 16;
constexpr uint8_t PAYLOAD_MAX = RCR_MAX_FRAME - sizeof(MeshHeader) - RCR_MIC_LEN;  // 46

// El puerto RS-485 es UNO: o la Heltec es maestro Modbus y lee sus canales,
// o escucha a un equipo (la camara) y reenvia sus tramas por el tunel. No las
// dos cosas a la vez, y por eso es un modo y no dos interruptores que puedan
// contradecirse. Las fuentes locales (pines, sistema, GPS) no usan el puerto
// y funcionan en cualquier modo.
enum ModoPuerto : uint8_t { MODO_OFF = 0, MODO_MODBUS = 1, MODO_TUNEL = 2 };

// De donde sale el valor de un canal. MODBUS es 0 para que un canal migrado
// de la v2 (todo ceros en los campos nuevos) siga siendo lo que era.
enum Fuente : uint8_t {
    F_MODBUS = 0, F_DIN = 1, F_DOUT = 2, F_PULSOS = 3, F_ADC = 4, F_SISTEMA = 5, F_GPS = 6,
};

// Que lee un canal 'sistema' o 'gps'
enum Magnitud : uint8_t {
    M_NINGUNA = 0,
    M_BATERIA_MV = 1, M_BATERIA_PCT = 2, M_TEMP_INTERNA = 3, M_UPTIME = 4,
    M_POSICION = 16, M_ALTITUD = 17, M_VELOCIDAD = 18, M_SATELITES = 19, M_DISTANCIA = 20,
};

// Donde esta montada la Heltec: decide que pines quedan libres.
//   HELTEC  la placa suelta, con los GPIO libres a mano
//   BASE_A  placa base rev. A: W5500 y modem gastan los GPIO; salidas y ADC
//           van por el I2C de la placa (placa_base.h)
enum Placa : uint8_t { PLACA_HELTEC = 0, PLACA_BASE_A = 1 };

// Bits de CanalCfg::opc
constexpr uint8_t OPC_PULLUP   = 0x01;
constexpr uint8_t OPC_INVERTIR = 0x02;

// Canal de la v1 y la v2, tal cual estaba grabado. Solo para migrar.
struct CanalCfgV2 {
    uint8_t  canal;
    uint8_t  tipo;
    uint8_t  esclavo;
    uint8_t  fn;
    uint16_t reg;
    uint8_t  nRegs;
    uint8_t  conSigno;
    float    escala;
    uint32_t periodoS;
    float    banda;
    char     umbral;
    float    limite;
    float    hist;
    uint8_t  prio;
    uint8_t  prioAlarma;
};

struct CanalCfg {
    uint8_t  canal;
    uint8_t  tipo;
    // Modbus
    uint8_t  esclavo;
    uint8_t  fn;
    uint16_t reg;
    uint8_t  nRegs;       // 1, o 2 = 32 bits con la palabra alta primero
    uint8_t  conSigno;
    // Modbus: fisico = registro * escala. Pulsos: fisico por pulso.
    // ADC sin shunt: fisico por mV en el pin.
    float    escala;
    uint32_t periodoS;
    float    banda;       // fisico; 0 = solo por periodo
    char     umbral;      // 'H', 'L' o 0
    float    limite;
    float    hist;
    uint8_t  prio;
    uint8_t  prioAlarma;
    // v3
    uint8_t  fuente;      // Fuente
    uint8_t  pin;         // din, dout, pulsos, adc
    uint8_t  opc;         // OPC_*
    uint8_t  sigue;       // dout: canal cuya alarma sigue; 0 = ninguno
    uint8_t  magnitud;    // sistema, gps
    float    shunt;       // adc: ohmios; 0 = modo tension
    float    a4, a20;     // adc con shunt: fisico a 4 y a 20 mA
    int32_t  baseLatE7;   // gps distancia: punto de referencia
    int32_t  baseLonE7;
};

struct GpsCfg {
    uint8_t  rx      = 47;
    uint8_t  tx      = 48;
    uint32_t baudios = 9600;
    uint16_t esperaS = 60;
};

struct DormidoCfg {
    uint32_t cicloS   = 0;     // 0 = siempre despierto
    uint32_t ventanaS = 600;
};

// Disposicion de la v1. Solo para migrar.
struct ConfigV1 {
    uint8_t    version;
    uint32_t   baudios;
    uint32_t   muestreoS;
    uint32_t   intervaloS;
    uint8_t    presupuesto;
    uint8_t    n;
    CanalCfgV2 c[MAX_CANALES];
};

// Disposicion de la v2. Solo para migrar.
struct ConfigV2 {
    uint8_t    version;
    uint32_t   baudios;
    uint32_t   muestreoS;
    uint32_t   intervaloS;
    uint8_t    presupuesto;
    uint8_t    n;
    CanalCfgV2 c[MAX_CANALES];
    uint8_t    modo;
    uint32_t   tunelBaudios;
    uint16_t   tunelDestino;
};

struct Config {
    uint8_t  version     = CFG_VERSION;
    uint32_t baudios     = 9600;
    uint32_t muestreoS   = 5;
    uint32_t intervaloS  = 60;
    uint8_t  presupuesto = PAYLOAD_MAX;
    uint8_t  n           = 0;
    CanalCfg c[MAX_CANALES] = {};
    // v2. Por defecto MODBUS: es lo que hacia la v1 en cuanto habia canales.
    uint8_t  modo        = MODO_MODBUS;
    uint32_t tunelBaudios = 9600;
    uint16_t tunelDestino = SERIE_DESTINO_ROUTER;
    // v3
    GpsCfg     gps;
    DormidoCfg dormido;
    uint8_t    placa = PLACA_HELTEC;
};

// Un canal de la v2 en la v3: Modbus, con los campos nuevos a cero.
inline CanalCfg migrarCanal(const CanalCfgV2& v) {
    CanalCfg c = {};
    c.canal = v.canal;       c.tipo = v.tipo;
    c.esclavo = v.esclavo;   c.fn = v.fn;         c.reg = v.reg;
    c.nRegs = v.nRegs;       c.conSigno = v.conSigno;
    c.escala = v.escala;     c.periodoS = v.periodoS;
    c.banda = v.banda;       c.umbral = v.umbral;
    c.limite = v.limite;     c.hist = v.hist;
    c.prio = v.prio;         c.prioAlarma = v.prioAlarma;
    c.fuente = F_MODBUS;
    return c;
}

inline bool hayGps(const Config& c) {
    for (uint8_t i = 0; i < c.n; ++i) if (c.c[i].fuente == F_GPS) return true;
    return false;
}

} // namespace datos
