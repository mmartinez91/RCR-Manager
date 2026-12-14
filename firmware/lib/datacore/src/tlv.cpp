#include "tlv.h"
#include "value_types.h"

namespace datacore {

size_t encodeItem(uint8_t* out, size_t cap, uint8_t channel, uint8_t type,
                  int64_t raw) {
    const TypeInfo* t = typeInfo(type);
    if (!t || !rawFits(type, raw)) return 0;
    const size_t need = 2u + t->size;
    if (need > cap) return 0;

    out[0] = channel;
    out[1] = type;
    // Complemento a dos truncado al tamano del tipo: vale igual para
    // signo y sin signo porque rawFits ya ha comprobado el rango.
    const uint64_t u = (uint64_t)raw;
    for (uint8_t i = 0; i < t->size; ++i) {
        out[2 + i] = (uint8_t)(u >> (8u * i));
    }
    return need;
}

int decodeItems(const uint8_t* in, size_t len, Item* items, size_t maxItems) {
    size_t pos = 0;
    int n = 0;
    while (pos < len) {
        if (len - pos < 2) return -1;
        const uint8_t ch   = in[pos];
        const uint8_t type = in[pos + 1];
        const TypeInfo* t = typeInfo(type);
        if (!t) return -1;
        if (len - pos < 2u + t->size) return -1;

        uint64_t u = 0;
        for (uint8_t i = 0; i < t->size; ++i) {
            u |= (uint64_t)in[pos + 2 + i] << (8u * i);
        }
        int64_t raw = (int64_t)u;
        if (t->isSigned) {
            const unsigned bits = 8u * t->size;
            if (u & ((uint64_t)1 << (bits - 1))) raw -= (int64_t)1 << bits;
        }

        if ((size_t)n < maxItems && items) {
            items[n].channel = ch;
            items[n].type    = type;
            items[n].raw     = raw;
        }
        ++n;
        pos += 2u + t->size;
    }
    return n;
}

} // namespace datacore
