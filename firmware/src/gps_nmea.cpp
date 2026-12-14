#include "gps_nmea.h"

#include <Arduino.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

namespace {

// Un fix de hace mas de esto ya no es "donde esta": el receptor se ha
// callado o ha perdido el cielo y aun no lo ha dicho.
constexpr uint32_t FIX_MAX_EDAD_MS = 10000;

gps::Fix g_fix;
bool     g_activo = false;
char     g_linea[100];
size_t   g_n = 0;
bool     g_descartando = false;   // linea demasiado larga: hasta el siguiente '\n'

int hex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

// Campo n (0 = el tipo de frase) de una frase ya sin '$' ni suma. Los
// campos vacios cuentan: "a,,c" tiene el 1 vacio.
bool campo(const char* s, int n, char* out, size_t cap) {
    for (int k = 0; k < n; ++k) {
        s = strchr(s, ',');
        if (!s) return false;
        ++s;
    }
    size_t i = 0;
    while (s[i] && s[i] != ',' && i + 1 < cap) { out[i] = s[i]; ++i; }
    out[i] = 0;
    return true;
}

// "ddmm.mmmm" + hemisferio -> 1e-7 grados. false si esta vacio.
bool coord(const char* v, const char* hemi, int32_t& e7) {
    if (!v[0] || !hemi[0]) return false;
    const double x = strtod(v, nullptr);
    const double grados = floor(x / 100.0);
    double d = grados + (x - grados * 100.0) / 60.0;
    if (hemi[0] == 'S' || hemi[0] == 'W') d = -d;
    e7 = (int32_t)llround(d * 1e7);
    return true;
}

} // namespace

namespace gps {

void begin(const datos::GpsCfg& cfg) {
    if (g_activo) Serial2.end();
    Serial2.setRxBufferSize(512);
    Serial2.begin(cfg.baudios, SERIAL_8N1, cfg.rx, cfg.tx);
    g_activo = true;
    g_n = 0;
    Serial.printf("[gps] UART %lu 8N1 RX=GPIO%u TX=GPIO%u\n", (unsigned long)cfg.baudios,
                  cfg.rx, cfg.tx);
}

void end() {
    if (!g_activo) return;
    Serial2.end();
    g_activo = false;
    g_fix.valido = false;
}

bool activo() { return g_activo; }

void servicio(uint32_t now) {
    if (!g_activo) return;
    while (Serial2.available()) {
        const char c = (char)Serial2.read();
        if (c == '\n' || c == '\r') {
            if (g_n && !g_descartando) { g_linea[g_n] = 0; alimentar(g_linea, now); }
            g_n = 0;
            g_descartando = false;
        } else if (g_n + 1 < sizeof(g_linea)) {
            g_linea[g_n++] = c;
        } else {
            g_descartando = true;
        }
    }
}

bool alimentar(const char* frase, uint32_t now) {
    // $<cuerpo>*hh: la suma es el XOR de lo que va entre '$' y '*'
    if (frase[0] != '$') { g_fix.malas++; return false; }
    const char* ast = strchr(frase, '*');
    if (!ast || hex(ast[1]) < 0 || hex(ast[2]) < 0) { g_fix.malas++; return false; }
    uint8_t suma = 0;
    for (const char* p = frase + 1; p < ast; ++p) suma ^= (uint8_t)*p;
    if (suma != (uint8_t)(hex(ast[1]) << 4 | hex(ast[2]))) { g_fix.malas++; return false; }

    char cuerpo[96];
    const size_t largo = (size_t)(ast - frase - 1);
    if (largo >= sizeof(cuerpo)) { g_fix.malas++; return false; }
    memcpy(cuerpo, frase + 1, largo);
    cuerpo[largo] = 0;

    char tipo[8], a[16], b[4], c[16], d[4], e[16];
    if (!campo(cuerpo, 0, tipo, sizeof(tipo)) || strlen(tipo) != 5) { g_fix.malas++; return false; }
    const char* t = tipo + 2;   // sin la constelacion (GP, GN, GL, GA...)

    if (!strcmp(t, "GGA")) {
        // GGA,hora,lat,N,lon,E,calidad,sats,hdop,alt,M,...
        char q[4], sats[4], alt[12];
        if (!campo(cuerpo, 2, a, sizeof(a)) || !campo(cuerpo, 3, b, sizeof(b)) ||
            !campo(cuerpo, 4, c, sizeof(c)) || !campo(cuerpo, 5, d, sizeof(d)) ||
            !campo(cuerpo, 6, q, sizeof(q)) || !campo(cuerpo, 7, sats, sizeof(sats)) ||
            !campo(cuerpo, 9, alt, sizeof(alt))) { g_fix.malas++; return false; }
        g_fix.frases++;
        g_fix.sats = (uint8_t)atoi(sats);
        int32_t la, lo;
        if (atoi(q) < 1 || !coord(a, b, la) || !coord(c, d, lo)) { g_fix.valido = false; return true; }
        g_fix.latE7 = la; g_fix.lonE7 = lo;
        if (alt[0]) g_fix.altM = (int32_t)lround(strtod(alt, nullptr));
        g_fix.valido = true;
        g_fix.ms = now;
        return true;
    }
    if (!strcmp(t, "RMC")) {
        // RMC,hora,estado,lat,N,lon,E,nudos,rumbo,fecha,...
        char st[4];
        if (!campo(cuerpo, 2, st, sizeof(st)) || !campo(cuerpo, 3, a, sizeof(a)) ||
            !campo(cuerpo, 4, b, sizeof(b)) || !campo(cuerpo, 5, c, sizeof(c)) ||
            !campo(cuerpo, 6, d, sizeof(d)) || !campo(cuerpo, 7, e, sizeof(e))) {
            g_fix.malas++;
            return false;
        }
        g_fix.frases++;
        int32_t la, lo;
        if (st[0] != 'A' || !coord(a, b, la) || !coord(c, d, lo)) { g_fix.valido = false; return true; }
        g_fix.latE7 = la; g_fix.lonE7 = lo;
        g_fix.velKmh = e[0] ? (float)(strtod(e, nullptr) * 1.852) : 0.0f;
        g_fix.valido = true;
        g_fix.ms = now;
        return true;
    }
    return false;   // otra frase (GSV, VTG...): bien formada, pero no se usa
}

const Fix& ultimo() { return g_fix; }

bool fresco(uint32_t now) {
    return g_fix.valido && now - g_fix.ms <= FIX_MAX_EDAD_MS;
}

double distanciaM(int32_t lat1E7, int32_t lon1E7, int32_t lat2E7, int32_t lon2E7) {
    const double R = 6371000.0;
    const double k = M_PI / 180.0 / 1e7;
    const double f1 = lat1E7 * k, f2 = lat2E7 * k;
    const double df = (lat2E7 - (double)lat1E7) * k;
    const double dl = (lon2E7 - (double)lon1E7) * k;
    const double h = sin(df / 2) * sin(df / 2) + cos(f1) * cos(f2) * sin(dl / 2) * sin(dl / 2);
    return 2 * R * asin(sqrt(h < 1 ? h : 1));
}

void estado(uint32_t now) {
    Serial.printf("[gps] %s | frases=%lu malas=%lu sats=%u", g_activo ? "UART abierta" : "UART cerrada",
                  (unsigned long)g_fix.frases, (unsigned long)g_fix.malas, g_fix.sats);
    if (g_fix.valido) {
        Serial.printf(" | fix %.7f, %.7f alt=%ld m vel=%.1f km/h hace %lu s%s\n",
                      g_fix.latE7 / 1e7, g_fix.lonE7 / 1e7, (long)g_fix.altM, g_fix.velKmh,
                      (unsigned long)((now - g_fix.ms) / 1000), fresco(now) ? "" : " (VIEJO)");
    } else {
        Serial.println(" | sin fix");
    }
}

int selftest(void (*log)(const char*)) {
    int fallos = 0;
    auto check = [&](bool ok, const char* que) {
        char l[96];
        snprintf(l, sizeof(l), "%s  gps: %s", ok ? "ok  " : "FALLO", que);
        log(l);
        if (!ok) ++fallos;
    };
    const Fix guardado = g_fix;
    g_fix = Fix{};
    // Frases de ejemplo con su suma calculada; 38 27.6741 N = 38,46123500
    check(alimentar("$GPGGA,120000.00,3827.6741,N,00042.0741,W,1,08,0.9,452.3,M,49.0,M,,*7F", 1000),
          "GGA valida");
    check(g_fix.valido && g_fix.latE7 == 384612350 && g_fix.lonE7 == -7012350,
          "GGA: lat N y lon W (negativa)");
    check(g_fix.sats == 8 && g_fix.altM == 452, "GGA: satelites y altitud");
    check(alimentar("$GNRMC,120001.00,A,3827.6741,N,00042.0741,W,5.40,90.0,271026,,,A*56", 2000),
          "RMC valida con prefijo GN");
    check(fabsf(g_fix.velKmh - 10.0f) < 0.01f, "RMC: 5,4 nudos = 10,0 km/h");
    check(!alimentar("$GPGGA,120000.00,3827.6741,N,00042.0741,W,1,08,0.9,452.3,M,49.0,M,,*7E", 3000),
          "suma de control mal: se descarta");
    check(g_fix.malas == 1 && g_fix.ms == 2000, "la frase mala no toca el fix");
    check(alimentar("$GPGGA,120002.00,,,,,0,03,,,M,,M,,*4A", 4000) && !g_fix.valido &&
          g_fix.sats == 3, "GGA sin fix: no valido, satelites si");
    check(!fresco(4000), "sin fix no es fresco");
    // Geovalla: 0,01 grados de latitud son ~1112 m
    const double dm = distanciaM(384612350, -7012350, 384712350, -7012350);
    check(fabs(dm - 1111.9) < 1.0, "distancia 0,01 grados de latitud = 1112 m");
    g_fix = guardado;
    return fallos;
}

} // namespace gps
