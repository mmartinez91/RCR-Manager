#include "data_store.h"
#include "value_types.h"

namespace datacore {

bool DataStore::define(const ChannelConfig& cfg) {
    if (_n >= MAX_CHANNELS) return false;
    if (cfg.channel == 0 || cfg.channel == 0xFF) return false;
    if (cfg.type == VT_ERROR || !typeInfo(cfg.type)) return false;
    if (find(cfg.channel)) return false;
    _ch[_n] = ChannelState{};
    _ch[_n].cfg = cfg;
    // Un compuesto (posicion, foco) no es un numero: comparar su raw con un
    // umbral o una banda muerta daria alarmas sin sentido. Sale por periodo.
    if (isComposite(cfg.type)) {
        _ch[_n].cfg.hasHigh = _ch[_n].cfg.hasLow = false;
        _ch[_n].cfg.deadbandRaw = 0;
    }
    ++_n;
    return true;
}

ChannelState* DataStore::find(uint8_t channel) {
    for (size_t i = 0; i < _n; ++i) {
        if (_ch[i].cfg.channel == channel) return &_ch[i];
    }
    return nullptr;
}

bool DataStore::update(uint8_t channel, int64_t raw, uint32_t nowMs) {
    ChannelState* s = find(channel);
    if (!s) return false;
    s->hasSample   = true;
    s->error       = RD_NONE;
    s->raw         = raw;
    s->sampledAtMs = nowMs;

    const ChannelConfig& c = s->cfg;
    if (!c.hasHigh && !c.hasLow) return true;

    // Entrada estricta, salida con histeresis. Sin la histeresis, una
    // temperatura que oscila alrededor del umbral emitiria una alarma y un
    // rearme por cada muestra, y las alarmas son lo que mas aire gasta.
    bool alarm = s->inAlarm;
    if (!s->inAlarm) {
        if (c.hasHigh && raw > c.highRaw)     { alarm = true; s->alarmLow = false; }
        else if (c.hasLow && raw < c.lowRaw)  { alarm = true; s->alarmLow = true; }
    } else {
        const bool clearHigh = !c.hasHigh || raw < c.highRaw - c.hystRaw;
        const bool clearLow  = !c.hasLow  || raw > c.lowRaw + c.hystRaw;
        if (clearHigh && clearLow) alarm = false;
    }
    if (alarm != s->inAlarm) {
        s->inAlarm      = alarm;
        s->alarmChanged = true;
    }
    return true;
}

bool DataStore::fail(uint8_t channel, uint8_t code, uint32_t nowMs) {
    ChannelState* s = find(channel);
    if (!s) return false;
    s->hasSample   = true;
    s->error       = code ? code : (uint8_t)RD_BAD_REPLY;
    s->sampledAtMs = nowMs;
    return true;
}

} // namespace datacore
