#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// Tabla de deduplicacion - el corazon del flooding controlado
//
// Buffer circular en RAM con los ultimos N mensajes vistos. La clave es
// la terna (originId, msgId, epoch): usar solo msgId provocaria colisiones
// entre nodos distintos, y con 6 nodos hoy y cientos en RCR manana eso
// seria una alarma perdida.
//
// El epoch forma parte de la clave, y no es adorno: es EXACTAMENTE la misma
// identidad que alimenta el nonce del cifrado (mesh_frame.cpp buildNonce),
// asi que la tabla no puede considerar duplicados dos mensajes que el
// cifrado considera distintos. Va cubierto por el MIC
// (buildCanonical lo incluye), asi que nadie puede voltearlo desde el aire
// para saltarse la deduplicacion y provocar una tormenta de repeticiones.
// No cuesta memoria: Entry pasa de 10 a 11 bytes utiles y sigue alineando
// a 12.
//
// Lo que el epoch NO cubre, aunque aqui se afirmaba lo contrario: la perdida
// de 'msglim'. reserveMsgBlock() (mesh_node.cpp) solo incrementa el epoch
// cuando el contador DESBORDA, asi que si msglim se corrompe y vuelve a 1, el
// epoch sigue valiendo lo mismo y la terna (originId, msgId, epoch) se repite
// igual. Contra eso lo que protege es que msglim se reserve por bloques y se
// persista antes de usarse, no el epoch.
//
// Ademas de "visto / no visto", cuenta CUANTAS veces hemos oido cada
// mensaje. Ese contador alimenta la supresion de repeticiones: si tres
// vecinos ya lo han repetido, nuestra repeticion no aporta cobertura,
// solo ocupa el aire.
// =====================================================================

struct DedupResult {
    bool    isNew;      // false = duplicado, hay que descartarlo
    uint8_t seenCount;  // veces que hemos oido este mensaje (incluida esta)
};

class DedupTable {
public:
    void begin(uint32_t lifetimeMs);

    // Registra una recepcion y dice si el mensaje es nuevo.
    DedupResult observe(uint16_t originId, uint16_t msgId, uint8_t epoch,
                        uint32_t nowMs);

    // Registra un mensaje propio para no repetirlo si un vecino nos lo
    // devuelve por eco.
    void remember(uint16_t originId, uint16_t msgId, uint8_t epoch,
                  uint32_t nowMs);

    uint8_t seenCount(uint16_t originId, uint16_t msgId, uint8_t epoch,
                      uint32_t nowMs) const;

    uint32_t duplicatesDropped() const { return _dropped; }
    size_t   used(uint32_t nowMs) const;
    size_t   capacity() const;

    // Volcado por serie para depurar en campo
    void dump(void (*printer)(const char*)) const;

private:
    struct Entry {
        uint16_t originId;
        uint16_t msgId;
        uint32_t lastSeenMs;
        uint8_t  count;
        uint8_t  epoch;
        bool     valid;
    };

    // Comparaciones seguras frente al desbordamiento de millis() a los
    // 49.7 dias: el nodo tiene que aguantar meses en el monte.
    bool expired(const Entry& e, uint32_t nowMs) const {
        return (uint32_t)(nowMs - e.lastSeenMs) > _lifetimeMs;
    }

    Entry*   find(uint16_t originId, uint16_t msgId, uint8_t epoch,
                  uint32_t nowMs);
    const Entry* find(uint16_t originId, uint16_t msgId, uint8_t epoch,
                      uint32_t nowMs) const;

    Entry    _entries[64];
    size_t   _writeIdx   = 0;
    uint32_t _lifetimeMs = 600000UL;
    uint32_t _dropped    = 0;
};
