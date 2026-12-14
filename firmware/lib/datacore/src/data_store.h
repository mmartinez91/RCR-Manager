#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// Almacen de canales: el ultimo valor conocido de cada magnitud, lo que se
// envio la ultima vez y si hay una regla de umbral disparada.
//
// No sabe de donde vienen los datos (Modbus, contacto seco, API de una
// camara) ni por donde se van (malla, LoRaWAN): las fuentes llaman a
// update()/fail() y el seleccionador decide que cabe en cada trama.
//
// Un canal no dice lo que significa el dato en el negocio. "Este contacto
// es una deteccion de fuego" lo pone la ficha del canal en la plataforma;
// aqui solo hay prioridades, y la prioridad la fija la configuracion, no
// el tipo de sensor: el mismo contacto seco es critico en una camara
// termica e informativo en la puerta de una caseta.
// =====================================================================

namespace datacore {

enum Priority : uint8_t {
    PRIO_INFO     = 0,   // presupuesto ordinario, sin reintentos
    PRIO_WARNING  = 1,   // presupuesto ordinario
    PRIO_CRITICAL = 2,   // puede usar la reserva de emergencias del duty
};

struct ChannelConfig {
    uint8_t  channel        = 0;    // 1..0xFE
    uint8_t  type           = 0;    // ValueType
    uint32_t reportPeriodMs = 0;    // reenviar aunque no cambie; 0 = nunca
    int64_t  deadbandRaw    = 0;    // cambio que fuerza envio; 0 = no
    Priority priority       = PRIO_INFO;

    // Umbrales en raw, con histeresis para no generar una alarma por cada
    // pico. La alarma sube el canal a alarmPriority mientras dura, y tanto
    // la entrada como la salida se envian aunque no hayan pasado deadband
    // ni periodo.
    bool     hasHigh        = false;
    int64_t  highRaw        = 0;
    bool     hasLow         = false;
    int64_t  lowRaw         = 0;
    int64_t  hystRaw        = 0;
    Priority alarmPriority  = PRIO_CRITICAL;
};

struct ChannelState {
    ChannelConfig cfg;

    bool     hasSample    = false;
    uint8_t  error        = 0;      // ErrorCode; 0 = la ultima lectura es valida
    int64_t  raw          = 0;
    uint32_t sampledAtMs  = 0;

    bool     everSent     = false;
    uint8_t  sentError    = 0;
    int64_t  sentRaw      = 0;
    uint32_t sentAtMs     = 0;

    bool     inAlarm      = false;
    bool     alarmLow     = false;  // la ultima alarma fue por el umbral bajo
    bool     alarmChanged = false;  // entrada o salida pendiente de enviar
};

class DataStore {
public:
    static constexpr size_t MAX_CHANNELS = 32;

    // false si el canal ya existe, el tipo es desconocido o no cabe.
    bool define(const ChannelConfig& cfg);

    // Lectura valida. Evalua los umbrales. false si el canal no existe.
    bool update(uint8_t channel, int64_t raw, uint32_t nowMs);

    // Lectura fallida: el canal pasa a ERROR con ese codigo. Conserva el
    // ultimo valor bueno, pero ya no se envia como si fuera actual.
    bool fail(uint8_t channel, uint8_t code, uint32_t nowMs);

    ChannelState*       find(uint8_t channel);
    size_t              count() const { return _n; }
    ChannelState&       at(size_t i) { return _ch[i]; }
    const ChannelState& at(size_t i) const { return _ch[i]; }

private:
    ChannelState _ch[MAX_CHANNELS];
    size_t       _n = 0;
};

} // namespace datacore
