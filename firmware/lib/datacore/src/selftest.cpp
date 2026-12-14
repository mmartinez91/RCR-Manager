#include "selftest.h"
#include "selector.h"
#include "tlv.h"
#include "value_types.h"
#include <stdio.h>
#include <string.h>

namespace datacore {

namespace {

int  g_fail = 0;
void (*g_log)(const char*) = nullptr;

void check(bool ok, const char* what) {
    char line[96];
    snprintf(line, sizeof(line), "%s  %s", ok ? "ok  " : "FALLO", what);
    if (g_log) g_log(line);
    if (!ok) ++g_fail;
}

ChannelConfig cfg(uint8_t ch, uint8_t type, uint32_t periodMs, int64_t deadband) {
    ChannelConfig c;
    c.channel        = ch;
    c.type           = type;
    c.reportPeriodMs = periodMs;
    c.deadbandRaw    = deadband;
    return c;
}

} // namespace

int selftest(void (*log)(const char* line)) {
    g_fail = 0;
    g_log  = log;

    // --- Codificacion ida y vuelta, con signo y en los extremos -------
    {
        uint8_t buf[32];
        size_t p = 0;
        p += encodeItem(buf + p, sizeof(buf) - p, 1, VT_TEMPERATURE, -125);
        p += encodeItem(buf + p, sizeof(buf) - p, 2, VT_COUNTER, 4000000000LL);
        p += encodeItem(buf + p, sizeof(buf) - p, 3, VT_ERROR, RD_TIMEOUT);
        p += encodeItem(buf + p, sizeof(buf) - p, 4, VT_RAW_I32, -2147483648LL);
        check(p == 4 + 6 + 3 + 6, "tamanos de elemento");

        Item it[4];
        const int n = decodeItems(buf, p, it, 4);
        check(n == 4, "se leen los cuatro elementos");
        check(it[0].channel == 1 && it[0].raw == -125, "temperatura negativa");
        check(it[1].raw == 4000000000LL, "contador de 32 bits sin signo");
        check(it[2].type == VT_ERROR && it[2].raw == RD_TIMEOUT, "elemento de error");
        check(it[3].raw == -2147483648LL, "minimo de RAW_I32");
        check(decodeItems(buf, p - 1, it, 4) == -1, "trama truncada rechazada");

        uint8_t bad[3] = { 1, 0x7F, 0 };
        check(decodeItems(bad, sizeof(bad), it, 4) == -1, "tipo desconocido rechazado");
    }

    // --- Tipos compuestos (v3): posicion y foco termico ----------------
    {
        uint8_t buf[24];
        const int64_t pos = packPosition(384612345, -7012345);   // Agost, aprox.
        const int64_t foco = packThermalSpot(320, 255, -125);
        size_t p = 0;
        p += encodeItem(buf + p, sizeof(buf) - p, 1, VT_POSITION, pos);
        p += encodeItem(buf + p, sizeof(buf) - p, 2, VT_THERMAL_SPOT, foco);
        check(p == 10 + 8, "posicion 10 B y foco 8 B");
        Item it[2];
        check(decodeItems(buf, p, it, 2) == 2, "se leen los dos compuestos");
        int32_t la = 0, lo = 0;
        unpackPosition(it[0].raw, la, lo);
        check(la == 384612345 && lo == -7012345, "posicion ida y vuelta, longitud negativa");
        uint16_t x = 0, y = 0;
        int16_t tc = 0;
        unpackThermalSpot(it[1].raw, x, y, tc);
        check(x == 320 && y == 255 && tc == -125, "foco termico ida y vuelta");
        int64_t r = 0;
        check(!toRaw(VT_POSITION, 1.0, r), "un compuesto no se escala con toRaw");
        check(toRaw(VT_DISTANCE, 2500.4, r) && r == 2500, "distancia en metros");
        check(toRaw(VT_SPEED, 12.34, r) && r == 123, "velocidad en 0,1 km/h");
    }

    // --- Rangos: lo que no cabe no se satura en silencio ---------------
    {
        int64_t raw = 0;
        check(toRaw(VT_TEMPERATURE, 21.44, raw) && raw == 214, "21,44 C -> 214");
        check(toRaw(VT_HUMIDITY, 63.2, raw) && raw == 126, "63,2 % -> 126 (pasos de 0,5)");
        check(!toRaw(VT_HUMIDITY, 130.0, raw), "humedad fuera de rango");
        check(!toRaw(VT_LEVEL, -1.0, raw), "nivel negativo en tipo sin signo");
        uint8_t buf[8];
        check(encodeItem(buf, sizeof(buf), 1, VT_HUMIDITY, 300) == 0, "encode rechaza fuera de rango");
    }

    // --- Seleccion por presupuesto ------------------------------------
    {
        DataStore st;
        st.define(cfg(1, VT_TEMPERATURE, 60000, 5));   // 4 B
        st.define(cfg(2, VT_HUMIDITY,    60000, 4));   // 3 B
        st.define(cfg(3, VT_COUNTER,     60000, 0));   // 6 B
        st.update(1, 214, 0);
        st.update(2, 120, 0);
        st.update(3, 1000, 0);

        uint8_t out[64];
        Selection s = Selector::build(st, out, 64, 1000);
        check(s.items == 3 && s.left == 0 && s.len == 1 + 4 + 3 + 6, "todo cabe con 64 B");
        check((out[0] & FRAME_FLAG_MORE) == 0, "sin MORE si cabe todo");

        // Con 9 B (cabecera + 8) caben la de 4 y la de 3; el contador se queda
        s = Selector::build(st, out, 9, 1000);
        check(s.items == 2 && s.left == 1, "con 9 B salen dos y queda uno");
        check((out[0] & FRAME_FLAG_MORE) != 0, "MORE cuando queda algo");
        Selector::commit(st, s, 1000);
        s = Selector::build(st, out, 9, 2000);
        check(s.items == 1 && st.at(s.chosen[0]).cfg.channel == 3,
              "la trama siguiente lleva lo que no cupo");
        Selector::commit(st, s, 2000);

        // Nada nuevo: no hay trama
        s = Selector::build(st, out, 64, 3000);
        check(s.len == 0, "sin cambios ni periodo no se envia nada");

        // Cambio por debajo de la banda muerta: no; por encima: si
        st.update(1, 217, 4000);
        check(Selector::build(st, out, 64, 4000).len == 0, "cambio menor que la banda muerta");
        st.update(1, 220, 5000);
        s = Selector::build(st, out, 64, 5000);
        check(s.items == 1 && st.at(s.chosen[0]).cfg.channel == 1, "cambio mayor que la banda muerta");
        Selector::commit(st, s, 5000);

        // Periodo vencido: canal 2 (enviado a 1000) y 3 (a 2000), no el 1
        // (reenviado a 5000 por el cambio)
        s = Selector::build(st, out, 64, 62000);
        check(s.items == 2, "periodo vencido reenvia solo lo que toca");
    }

    // --- Umbral con histeresis y prioridad ----------------------------
    {
        DataStore st;
        ChannelConfig a = cfg(1, VT_TEMPERATURE, 600000, 0);
        a.hasHigh = true; a.highRaw = 300; a.hystRaw = 10;
        st.define(a);
        st.define(cfg(2, VT_COUNTER, 600000, 0));   // 6 B, informativo
        st.update(1, 250, 0);
        st.update(2, 7, 0);
        uint8_t out[64];
        Selector::commit(st, Selector::build(st, out, 64, 0), 0);

        st.update(1, 305, 1000);
        check(st.at(0).inAlarm, "supera el umbral: alarma");
        check(Selector::pending(st, 1000, PRIO_CRITICAL), "la alarma queda pendiente como critica");
        st.update(2, 8, 1000);
        st.at(1).cfg.deadbandRaw = 1;
        // Con 1+4 B cabe el valor pero no su ALARM_STATE, y el contador
        // pendiente ocupa 6 B: no sale nada, y la alarma no sale a medias.
        check(Selector::build(st, out, 1 + 4, 1000).len == 0,
              "una alarma no sale sin su ALARM_STATE");
        // Presupuesto justo para valor + estado (4 + 3): gana la alarma
        Selection s = Selector::build(st, out, 1 + 4 + 3, 1000);
        check(s.items == 1 && st.at(s.chosen[0]).cfg.channel == 1, "la alarma gana el hueco");
        check((out[0] & FRAME_FLAG_CRITICAL) && (out[0] & FRAME_FLAG_ALARM), "flags critico y alarma");
        Item it[3];
        check(decodeItems(out + 1, s.len - 1, it, 3) == 2 && it[1].channel == 1 &&
              it[1].type == VT_ALARM_STATE &&
              it[1].raw == (ALARM_STATE_ACTIVE | (PRIO_CRITICAL << 2)),
              "ALARM_STATE: canal 1, entra, umbral alto, critica");
        Selector::commit(st, s, 1000);

        st.update(1, 295, 2000);
        check(st.at(0).inAlarm, "dentro de la histeresis sigue en alarma");
        st.update(1, 289, 3000);
        check(!st.at(0).inAlarm && st.at(0).alarmChanged, "sale de la alarma bajo umbral - histeresis");
        s = Selector::build(st, out, 64, 3000);
        Item sal[4];
        const int ns = decodeItems(out + 1, s.len - 1, sal, 4);
        bool salida = false;
        for (int k = 0; k < ns; ++k) {
            if (sal[k].channel == 1 && sal[k].type == VT_ALARM_STATE)
                salida = (sal[k].raw & ALARM_STATE_ACTIVE) == 0;
        }
        check(salida, "la salida de la alarma lleva ALARM_STATE con bit 0 a 0");
    }

    // --- Umbral bajo -----------------------------------------------------
    {
        DataStore st;
        ChannelConfig c = cfg(9, VT_LEVEL, 600000, 0);
        c.hasLow = true; c.lowRaw = 200; c.hystRaw = 20; c.alarmPriority = PRIO_WARNING;
        st.define(c);
        st.update(9, 500, 0);
        uint8_t out[16];
        Selector::commit(st, Selector::build(st, out, 16, 0), 0);
        st.update(9, 150, 1000);
        Selection s = Selector::build(st, out, 16, 1000);
        Item it[2];
        check(decodeItems(out + 1, s.len - 1, it, 2) == 2 && it[1].type == VT_ALARM_STATE &&
              it[1].raw == (ALARM_STATE_ACTIVE | ALARM_STATE_LOW | (PRIO_WARNING << 2)),
              "ALARM_STATE: umbral bajo, aviso");
    }

    // --- Errores --------------------------------------------------------
    {
        DataStore st;
        st.define(cfg(1, VT_TEMPERATURE, 60000, 5));
        st.update(1, 200, 0);
        uint8_t out[16];
        Selector::commit(st, Selector::build(st, out, 16, 0), 0);
        st.fail(1, RD_TIMEOUT, 1000);
        Selection s = Selector::build(st, out, 16, 1000);
        Item it[2];
        check(s.items == 1 && decodeItems(out + 1, s.len - 1, it, 2) == 1 &&
              it[0].type == VT_ERROR && it[0].raw == RD_TIMEOUT,
              "un fallo de lectura viaja como ERROR, no como 0");
        Selector::commit(st, s, 1000);
        check(Selector::build(st, out, 16, 2000).len == 0, "el mismo error no se repite antes del periodo");
        st.update(1, 200, 3000);
        check(Selector::build(st, out, 16, 3000).items == 1, "la recuperacion se envia aunque el valor no cambie");
    }

    char line[48];
    snprintf(line, sizeof(line), "autoprueba: %d fallos", g_fail);
    if (g_log) g_log(line);
    return g_fail;
}

} // namespace datacore
