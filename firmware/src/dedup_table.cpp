#include "dedup_table.h"
#include <Arduino.h>
#include "config.h"
#include <string.h>
#include <stdio.h>

static_assert(MESH_DEDUP_ENTRIES <= 64, "Ajusta el array _entries si subes MESH_DEDUP_ENTRIES");

void DedupTable::begin(uint32_t lifetimeMs) {
    memset(_entries, 0, sizeof(_entries));
    _writeIdx   = 0;
    _lifetimeMs = lifetimeMs;
    _dropped    = 0;
}

size_t DedupTable::capacity() const { return MESH_DEDUP_ENTRIES; }

DedupTable::Entry* DedupTable::find(uint16_t originId, uint16_t msgId,
                                    uint8_t epoch, uint32_t nowMs) {
    for (size_t i = 0; i < MESH_DEDUP_ENTRIES; ++i) {
        Entry& e = _entries[i];
        if (e.valid && e.originId == originId && e.msgId == msgId &&
            e.epoch == epoch && !expired(e, nowMs)) {
            return &e;
        }
    }
    return nullptr;
}

const DedupTable::Entry* DedupTable::find(uint16_t originId, uint16_t msgId,
                                          uint8_t epoch, uint32_t nowMs) const {
    for (size_t i = 0; i < MESH_DEDUP_ENTRIES; ++i) {
        const Entry& e = _entries[i];
        if (e.valid && e.originId == originId && e.msgId == msgId &&
            e.epoch == epoch && !expired(e, nowMs)) {
            return &e;
        }
    }
    return nullptr;
}

DedupResult DedupTable::observe(uint16_t originId, uint16_t msgId,
                                uint8_t epoch, uint32_t nowMs) {
    Entry* hit = find(originId, msgId, epoch, nowMs);
    if (hit) {
        if (hit->count < 255) hit->count++;
        hit->lastSeenMs = nowMs;
        _dropped++;
        return { false, hit->count };
    }

    // Nuevo: entra por la posicion de escritura circular, machacando la
    // entrada mas antigua cuando la tabla se llena.
    Entry& slot = _entries[_writeIdx];
    _writeIdx = (_writeIdx + 1) % MESH_DEDUP_ENTRIES;
    slot.originId   = originId;
    slot.msgId      = msgId;
    slot.epoch      = epoch;
    slot.lastSeenMs = nowMs;
    slot.count      = 1;
    slot.valid      = true;
    return { true, 1 };
}

void DedupTable::remember(uint16_t originId, uint16_t msgId, uint8_t epoch,
                          uint32_t nowMs) {
    if (find(originId, msgId, epoch, nowMs)) return;
    observe(originId, msgId, epoch, nowMs);
    if (_dropped) _dropped--;   // registrar lo propio no es un descarte
}

uint8_t DedupTable::seenCount(uint16_t originId, uint16_t msgId, uint8_t epoch,
                              uint32_t nowMs) const {
    const Entry* e = find(originId, msgId, epoch, nowMs);
    return e ? e->count : 0;
}

size_t DedupTable::used(uint32_t nowMs) const {
    size_t n = 0;
    for (size_t i = 0; i < MESH_DEDUP_ENTRIES; ++i) {
        if (_entries[i].valid && !expired(_entries[i], nowMs)) n++;
    }
    return n;
}

void DedupTable::dump(void (*printer)(const char*)) const {
    char line[80];
    for (size_t i = 0; i < MESH_DEDUP_ENTRIES; ++i) {
        const Entry& e = _entries[i];
        if (!e.valid) continue;
        snprintf(line, sizeof(line),
                 "  [%02u] origen=%u msgId=%u ep=%u visto=%u hace=%lu ms",
                 (unsigned)i, e.originId, e.msgId, e.epoch, e.count,
                 (unsigned long)(millis() - e.lastSeenMs));
        printer(line);
    }
}
