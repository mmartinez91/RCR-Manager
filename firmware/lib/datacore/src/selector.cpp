#include "selector.h"
#include "tlv.h"
#include "value_types.h"

namespace datacore {

namespace {

int64_t absDiff(int64_t a, int64_t b) { return a > b ? a - b : b - a; }

struct Candidate {
    uint8_t  idx;
    uint8_t  prio;
    uint8_t  reason;
    uint32_t age;
};

// a va antes que b
bool before(const Candidate& a, const Candidate& b) {
    if (a.prio != b.prio) return a.prio > b.prio;
    if (a.reason != b.reason) return a.reason > b.reason;
    return a.age > b.age;
}

size_t encodeState(const ChannelState& s, uint8_t* out, size_t cap) {
    if (s.error) return encodeItem(out, cap, s.cfg.channel, VT_ERROR, s.error);
    if (!s.alarmChanged) return encodeItem(out, cap, s.cfg.channel, s.cfg.type, s.raw);

    // Entrada o salida de alarma: el valor que la provoca y el ALARM_STATE,
    // juntos o ninguno. Un evento sin su dato, o un dato que deberia haber
    // abierto un evento y no lo abre, son peores que esperar a la siguiente.
    const size_t need = itemSize(s.cfg.type) + itemSize(VT_ALARM_STATE);
    if (need > cap) return 0;
    const size_t a = encodeItem(out, cap, s.cfg.channel, s.cfg.type, s.raw);
    if (a == 0) return 0;
    const uint8_t prio = (uint8_t)(s.cfg.alarmPriority & 0x03);
    const uint8_t estado = (uint8_t)((s.inAlarm ? ALARM_STATE_ACTIVE : 0) |
                                     (s.alarmLow ? ALARM_STATE_LOW : 0) | (prio << 2));
    const size_t b = encodeItem(out + a, cap - a, s.cfg.channel, VT_ALARM_STATE, estado);
    return b ? a + b : 0;
}

} // namespace

Priority Selector::priority(const ChannelState& s) {
    if (s.inAlarm || s.alarmChanged) {
        return s.cfg.alarmPriority > s.cfg.priority ? s.cfg.alarmPriority : s.cfg.priority;
    }
    return s.cfg.priority;
}

Reason Selector::reason(const ChannelState& s, uint32_t nowMs) {
    if (!s.hasSample) return REASON_NONE;

    const bool periodDue = s.cfg.reportPeriodMs != 0 &&
                           (uint32_t)(nowMs - s.sentAtMs) >= s.cfg.reportPeriodMs;

    if (s.error) {
        // Un error se cuenta una vez y despues se recuerda con el periodo:
        // un sensor muerto no debe ocupar todas las tramas.
        if (!s.everSent || s.sentError != s.error) return REASON_ERROR;
        return periodDue ? REASON_PERIOD : REASON_NONE;
    }
    if (s.alarmChanged) return REASON_ALARM;
    // Primer valor, o el canal vuelve de un error
    if (!s.everSent || s.sentError != 0) return REASON_CHANGE;
    if (s.cfg.deadbandRaw > 0 && absDiff(s.raw, s.sentRaw) >= s.cfg.deadbandRaw) {
        return REASON_CHANGE;
    }
    return periodDue ? REASON_PERIOD : REASON_NONE;
}

Selection Selector::build(const DataStore& store, uint8_t* out, size_t budget,
                          uint32_t nowMs) {
    Selection sel;
    if (budget < 1 + 3) return sel;   // cabecera + el elemento mas pequeno

    Candidate cand[DataStore::MAX_CHANNELS];
    size_t n = 0;
    for (size_t i = 0; i < store.count(); ++i) {
        const ChannelState& s = store.at(i);
        const Reason r = reason(s, nowMs);
        if (r == REASON_NONE) continue;
        Candidate c;
        c.idx    = (uint8_t)i;
        c.prio   = priority(s);
        c.reason = r;
        c.age    = s.everSent ? (uint32_t)(nowMs - s.sentAtMs) : UINT32_MAX;
        // Insercion ordenada: son 32 como mucho
        size_t j = n++;
        while (j > 0 && before(c, cand[j - 1])) { cand[j] = cand[j - 1]; --j; }
        cand[j] = c;
    }
    if (n == 0) return sel;

    size_t pos = 1;
    for (size_t k = 0; k < n; ++k) {
        const ChannelState& s = store.at(cand[k].idx);
        const size_t w = encodeState(s, out + pos, budget - pos);
        if (w == 0) { sel.left++; continue; }   // no cabe: puede caber el siguiente
        pos += w;
        sel.chosen[sel.items++] = cand[k].idx;
        if (cand[k].prio > sel.maxPriority) sel.maxPriority = cand[k].prio;
        if (cand[k].reason == REASON_ALARM) sel.flags |= FRAME_FLAG_ALARM;
    }
    if (sel.items == 0) return Selection{};

    if (sel.left) sel.flags |= FRAME_FLAG_MORE;
    if (sel.maxPriority >= PRIO_CRITICAL) sel.flags |= FRAME_FLAG_CRITICAL;
    out[0]  = sel.flags;
    sel.len = pos;
    return sel;
}

void Selector::commit(DataStore& store, const Selection& sel, uint32_t nowMs) {
    for (uint8_t k = 0; k < sel.items; ++k) {
        ChannelState& s = store.at(sel.chosen[k]);
        s.everSent     = true;
        s.sentAtMs     = nowMs;
        s.sentError    = s.error;
        if (!s.error) s.sentRaw = s.raw;
        s.alarmChanged = false;
    }
}

bool Selector::pending(const DataStore& store, uint32_t nowMs, Priority minPrio) {
    for (size_t i = 0; i < store.count(); ++i) {
        const ChannelState& s = store.at(i);
        if (priority(s) >= minPrio && reason(s, nowMs) != REASON_NONE) return true;
    }
    return false;
}

} // namespace datacore
