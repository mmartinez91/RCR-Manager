#include "duty_cycle.h"
#include "config.h"
#include <math.h>
#include <string.h>

void DutyCycleGuard::begin(float legalPercent, float routinePercent) {
    memset(_buckets, 0, sizeof(_buckets));
    _budgetMs  = (uint32_t)(3600000.0f * legalPercent / 100.0f);
    _routineBudgetMs = (uint32_t)(3600000.0f * routinePercent / 100.0f);
    _blocked   = 0;
}

uint32_t DutyCycleGuard::remainingMs(uint32_t nowMs) const {
    const uint32_t used = usedMsLastHour(nowMs);
    return (used >= _budgetMs) ? 0 : (_budgetMs - used);
}

uint16_t DutyCycleGuard::remainingSeconds(uint32_t nowMs) const {
    const uint32_t rem = remainingMs(nowMs) / 1000UL;
    return (rem > 65535UL) ? 65535 : (uint16_t)rem;
}

// Formula de airtime del datasheet de Semtech (SX1276 sec. 4.1.1.7,
// identica para el SX1262).
uint32_t DutyCycleGuard::airtimeMs(size_t frameLen) {
    const double bwHz = (double)LORA_BW_KHZ * 1000.0;
    const int    sf   = LORA_SF;
    const int    cr   = LORA_CR - 4;            // 5..8 -> 1..4
    // Low Data Rate Optimization depende de la duracion de simbolo, no solo
    // del SF. La formula sigue siendo correcta si cambia el perfil radio.
    const int    de   = (pow(2.0, sf) / bwHz >= 0.016) ? 1 : 0;
    const int    ih   = 0;                      // cabecera explicita
    const int    crcOn = 1;                     // el SX1262 la pone por defecto

    const double tSym = pow(2.0, sf) / bwHz;                  // s
    const double tPreamble = (LORA_PREAMBLE_LEN + 4.25) * tSym;

    double num = 8.0 * (double)frameLen - 4.0 * sf + 28.0 + 16.0 * crcOn - 20.0 * ih;
    double den = 4.0 * (sf - 2 * de);
    double nPayload = 8.0 + ceil(num / den) * (cr + 4);
    if (nPayload < 8.0) nPayload = 8.0;

    const double tPayload = nPayload * tSym;
    return (uint32_t)ceil((tPreamble + tPayload) * 1000.0);
}

uint32_t DutyCycleGuard::usedMsLastHour(uint32_t nowMs) const {
    const uint32_t nowMin = nowMs / 60000UL;
    uint32_t total = 0;
    for (size_t i = 0; i < 60; ++i) {
        if (_buckets[i].airMs == 0) continue;
        // Ventana deslizante de 60 minutos, segura ante el wrap de millis()
        if ((uint32_t)(nowMin - _buckets[i].minuteIdx) < 60UL) {
            total += _buckets[i].airMs;
        }
    }
    return total;
}

bool DutyCycleGuard::allows(uint32_t airtimeMs_, uint32_t nowMs) const {
    return (usedMsLastHour(nowMs) + airtimeMs_) <= _budgetMs;
}

bool DutyCycleGuard::allowsRoutine(uint32_t airtimeMs_, uint32_t nowMs) const {
    return (usedMsLastHour(nowMs) + airtimeMs_) <= _routineBudgetMs;
}

uint32_t DutyCycleGuard::nextAllowedInMs(uint32_t airtimeMs_, uint32_t nowMs) const {
    if (allows(airtimeMs_, nowMs)) return 0;
    if (airtimeMs_ > _budgetMs) return UINT32_MAX;

    uint32_t need = usedMsLastHour(nowMs) + airtimeMs_ - _budgetMs;
    const uint32_t nowMin = nowMs / 60000UL;
    const uint32_t intoMinute = nowMs % 60000UL;
    uint32_t released = 0;

    // Los cubos mas antiguos expiran antes. La resolucion de un minuto es
    // conservadora: nunca autoriza antes de que salga todo el cubo.
    for (int age = 59; age >= 0; --age) {
        for (size_t i = 0; i < 60; ++i) {
            const Bucket& b = _buckets[i];
            if (b.airMs == 0 || (uint32_t)(nowMin - b.minuteIdx) != (uint32_t)age)
                continue;
            released += b.airMs;
            if (released >= need) {
                const uint32_t minutes = (uint32_t)(60 - age);
                const uint32_t wait = minutes * 60000UL - intoMinute;
                return wait < 1000UL ? 1000UL : wait;
            }
        }
    }
    return 60000UL;
}

void DutyCycleGuard::record(uint32_t airtimeMs_, uint32_t nowMs) {
    const uint32_t nowMin = nowMs / 60000UL;
    Bucket& b = _buckets[nowMin % 60];
    if (b.minuteIdx != nowMin) {   // el hueco pertenecia a hace una hora
        b.minuteIdx = nowMin;
        b.airMs     = 0;
    }
    b.airMs += airtimeMs_;
}

uint16_t DutyCycleGuard::usedPermille(uint32_t nowMs) const {
    const uint32_t used = usedMsLastHour(nowMs);
    return (uint16_t)((used * 1000UL) / 3600000UL);
}
