#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// Control de duty cycle (ETSI EN 300 220)
//
// En una mesh por inundacion los nodos intermedios transmiten trafico
// ajeno, asi que el limite legal se agota mucho antes que en LoRaWAN.
// Este modulo lleva la cuenta del tiempo en el aire en una ventana
// deslizante de 60 minutos y bloquea la transmision cuando toca.
//
// Hay dos techos: el trafico ordinario se detiene antes para reservar aire a
// alarmas y ACK, y el techo legal absoluto no se rebasa nunca. Si una alarma
// llega con el presupuesto total agotado permanece en cola hasta que expire
// aire de la ventana deslizante.
// =====================================================================

class DutyCycleGuard {
public:
    void begin(float legalPercent, float routinePercent);

    // Tiempo en el aire de una trama LoRa con los parametros de config.h
    static uint32_t airtimeMs(size_t frameLen);

    bool allows(uint32_t airtimeMs_, uint32_t nowMs) const;
    bool allowsRoutine(uint32_t airtimeMs_, uint32_t nowMs) const;
    uint32_t nextAllowedInMs(uint32_t airtimeMs_, uint32_t nowMs) const;
    void record(uint32_t airtimeMs_, uint32_t nowMs);

    uint32_t usedMsLastHour(uint32_t nowMs) const;
    uint32_t budgetMs() const { return _budgetMs; }

    // Aire que queda en la ventana de una hora. Viaja en cada alarma y en
    // cada telemetria para que la central sepa cuanto puede hablar el nodo.
    uint32_t remainingMs(uint32_t nowMs) const;
    uint16_t remainingSeconds(uint32_t nowMs) const;
    uint16_t usedPermille(uint32_t nowMs) const;  // 25 = 2.5 %
    uint32_t blockedCount() const { return _blocked; }
    void     countBlocked() { _blocked++; }

private:
    struct Bucket { uint32_t minuteIdx; uint32_t airMs; };

    Bucket   _buckets[60] = {};
    uint32_t _budgetMs  = 36000;   // se sobrescribe en begin(percent)
    uint32_t _routineBudgetMs = 28800;
    uint32_t _blocked   = 0;
};
