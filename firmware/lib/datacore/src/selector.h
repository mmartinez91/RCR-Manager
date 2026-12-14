#pragma once
#include <stdint.h>
#include <stddef.h>
#include "data_store.h"

// =====================================================================
// Seleccionador: decide QUE datos van en una trama a partir del espacio
// que hay.
//
// El presupuesto lo pone el transporte, no este modulo: 46 bytes en la
// malla RCR, 51 en LoRaWAN EU868 a DR0, 222 a DR5. El mismo almacen de
// canales sirve para cualquiera de ellos; con menos espacio simplemente
// salen menos elementos por trama y el resto espera a la siguiente.
//
// Orden de preferencia:
//   1. prioridad efectiva (una alarma activa sube el canal)
//   2. motivo: entrada/salida de alarma > error nuevo > cambio > periodo
//   3. antiguedad del ultimo envio de ese canal
// y se rellena con avaricia: si un elemento no cabe se prueba el
// siguiente, que puede ser mas pequeno.
//
// Formato del payload que produce:
//   [flags 1B][elemento][elemento]...
// =====================================================================

namespace datacore {

// Flags del primer byte del payload
constexpr uint8_t FRAME_FLAG_MORE     = 0x01;  // quedan pendientes que no cupieron
constexpr uint8_t FRAME_FLAG_CRITICAL = 0x02;  // lleva al menos un elemento critico
constexpr uint8_t FRAME_FLAG_ALARM    = 0x04;  // lleva una entrada o salida de alarma

enum Reason : uint8_t {
    REASON_NONE   = 0,
    REASON_PERIOD = 1,
    REASON_CHANGE = 2,
    REASON_ERROR  = 3,
    REASON_ALARM  = 4,
};

struct Selection {
    size_t  len         = 0;   // bytes escritos, cabecera incluida; 0 = nada que enviar
    uint8_t items       = 0;
    uint8_t left        = 0;   // pendientes que se quedan fuera
    uint8_t maxPriority = 0;
    uint8_t flags       = 0;
    uint8_t chosen[DataStore::MAX_CHANNELS] = {};  // indices en el almacen
};

class Selector {
public:
    // Por que tiene que salir este canal ahora (REASON_NONE = no toca).
    static Reason reason(const ChannelState& s, uint32_t nowMs);

    // Prioridad con la que saldria, contando la alarma.
    static Priority priority(const ChannelState& s);

    // Rellena out con lo mas importante que quepa en budget bytes.
    static Selection build(const DataStore& store, uint8_t* out, size_t budget,
                           uint32_t nowMs);

    // Marca como enviados los elementos de sel. Llamar SOLO si la trama ha
    // salido: si el duty cycle o la radio la frenan, lo pendiente sigue
    // pendiente y entra en la siguiente.
    static void commit(DataStore& store, const Selection& sel, uint32_t nowMs);

    // Hay algo pendiente con al menos esta prioridad?
    static bool pending(const DataStore& store, uint32_t nowMs, Priority minPrio);
};

} // namespace datacore
