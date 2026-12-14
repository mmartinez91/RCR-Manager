#pragma once
#include <stdint.h>
#include <stddef.h>
#include "mesh_frame.h"

// =====================================================================
// Capa fisica: SX1262 sobre RadioLib
//
// Recepcion por interrupcion hardware (DIO1) y transmision NO bloqueante
// (startTransmit + finishTransmit desde el loop). Ni la RX ni la TX
// detienen nunca el procesador: el nodo puede estar repitiendo una trama
// mientras vigila los relés de las camaras.
// =====================================================================

class MeshRadio {
public:
    bool begin();

    // Llamar en cada iteracion del loop. Atiende el evento de radio
    // pendiente (fin de TX o trama recibida). Devuelve true si ha dejado
    // una trama nueva en buf.
    bool poll(uint8_t* buf, size_t bufCap, size_t& outLen, RxInfo& info);

    // Arranca una transmision. Devuelve false si la radio esta ocupada.
    bool startTx(const uint8_t* data, size_t len);

    bool txBusy() const { return _txInProgress; }

    // Escucha antes de transmitir (CAD). true = canal ocupado.
    bool channelBusy();

    void sleep();
    void resumeRx();

    // Potencia en caliente, desde el menu de configuracion. No cambia nada
    // que afecte a la interoperabilidad: el resto de la malla sigue
    // entendiendo a este nodo, solo lo oira mas cerca o mas lejos.
    bool setTxPower(int8_t dBm);

    // ---------------------------------------------------------------
    // Vigilancia de la radio. Llamar en cada iteracion del loop.
    //
    // Cubre los dos fallos que dejan un nodo inutil sin avisar:
    //
    //  1. TX colgada: si la interrupcion de "transmision terminada" no
    //     llega (IRQ perdida, SPI que se desincroniza), _txInProgress se
    //     queda en true PARA SIEMPRE y el nodo no vuelve a transmitir
    //     nunca. Se detecta por tiempo y se fuerza la salida.
    //
    //  2. RX sorda: si el SX1262 sale del modo recepcion y no se rearma,
    //     el nodo sigue vivo, con su OLED y su telemetria, pero no oye a
    //     nadie. Como todos los nodos mandan telemetria cada 5 min, un
    //     silencio total prolongado es sintoma, no normalidad: primero se
    //     rearma la escucha y, si persiste, se reinicia el chip.
    // ---------------------------------------------------------------
    void health(uint32_t nowMs);

    uint32_t lastRxMs() const { return _lastRxMs; }
    uint32_t txTimeouts    = 0;
    uint32_t cadErrors     = 0;   // fallos del CAD: se emite de todas formas
    uint32_t lbtSlow       = 0;   // veces que el CAD bloqueo el bucle mas de
                                  // LBT_MAX_BLOCK_MS. A las 3 se apaga el LBT
                                  // solo: RadioLib espera dentro del driver y
                                  // no se le puede poner plazo desde fuera
    uint32_t rxArmFails    = 0;   // startReceive() que fallo: sin esto, una
                                  // sola llamada fallida dejaba el nodo sordo
                                  // hasta que el vigilante lo rearmaba
    uint32_t irqMismatch   = 0;   // flancos de DIO1 que no eran lo esperado:
                                  // si sube mucho, hay trafico denso (normal)
                                  // o algo raro en la radio (no tanto)
    uint32_t rxRearms      = 0;
    uint32_t radioReinits  = 0;

    // --- Estadisticas de campo ---
    uint32_t txCount   = 0;
    uint32_t rxCount   = 0;
    uint32_t rxErrors  = 0;   // CRC invalido o trama corrupta
    uint32_t txAirMs   = 0;
    float    lastRssi  = 0;
    float    lastSnr   = 0;

private:
    bool reinit();

    volatile bool _txInProgress = false;
    bool     _ready      = false;
    uint32_t _txStartMs  = 0;
    uint32_t _txExpectMs = 0;
    uint32_t _lastRxMs   = 0;
    uint32_t _lastRearmMs = 0;
};

extern MeshRadio Radio;
