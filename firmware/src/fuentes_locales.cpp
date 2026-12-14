#include "fuentes_locales.h"
#include "board_pins.h"
#include "gps_nmea.h"
#include "placa_base.h"
#include "settings.h"
#include "value_types.h"

#include <Arduino.h>
#include <string.h>
#include <strings.h>

using namespace datacore;
using namespace datos;

namespace {

// ---------------------------------------------------------------------
// Pines, por placa
//
// Heltec WiFi LoRa 32 V3 suelta (ESP32-S3FN8). Fuera de las listas:
//   0 boton PRG · 1 bateria · 6 7 42 RS-485 · 8-14 radio · 17 18 21 pantalla
//   19 20 USB · 26-32 flash · 35 LED · 36 Vext · 37 control del divisor
//   43 44 UART del USB · 45 46 arranque
// El ADC solo en el ADC1 (GPIO 1-10): el ADC2 deja de leer con el WiFi
// encendido, y el nodo enciende el WiFi para configurarse.
// ---------------------------------------------------------------------
const uint8_t PINES_DIGITALES[] = { 2, 3, 4, 5, 33, 34, 38, 39, 40, 41, 47, 48 };
const uint8_t PINES_ADC[]       = { 2, 3, 4, 5 };

// Placa base rev. A: los GPIO libres son del W5500 y del modem. Quedan las
// cuatro entradas optoacopladas (2-5) para din y pulsos, y el I2C de la
// placa para salidas y analogicas (pines virtuales, placa_base.h).
const uint8_t BASE_A_ENTRADAS[] = { 2, 3, 4, 5 };
const uint8_t BASE_A_SALIDAS[]  = { 100, 103, 104, 105, 106, 107 };   // P0 rele, P3-P7
const uint8_t BASE_A_ADC[]      = { 200, 201, 202, 203 };

struct Lista { const uint8_t* p; uint8_t n; };

template <size_t N> Lista lista(const uint8_t (&a)[N]) { return Lista{ a, (uint8_t)N }; }

Lista candidatos(uint8_t fuente, uint8_t placa) {
    if (placa == PLACA_BASE_A) {
        if (fuente == F_ADC)  return lista(BASE_A_ADC);
        if (fuente == F_DOUT) return lista(BASE_A_SALIDAS);
        return lista(BASE_A_ENTRADAS);
    }
    if (fuente == F_ADC) return lista(PINES_ADC);
    return lista(PINES_DIGITALES);
}

constexpr uint32_t TICK_MS        = 20;
constexpr uint8_t  REBOTE_TICKS   = 100 / TICK_MS;   // 100 ms estable
constexpr uint32_t REBOTE_PULSO_US = 5000;           // contactos reed

struct Pulsos {
    volatile uint32_t cuenta;
    volatile uint32_t ultimoUs;
};

struct Estado {
    bool     hay;          // ya se ha dado un valor al almacen
    bool     estable;      // din: valor tras el antirrebote; dout: ultimo informado
    uint8_t  rebote;
};

CanalCfg g_l[MAX_CANALES];
Estado   g_e[MAX_CANALES];
Pulsos   g_p[MAX_CANALES];
uint8_t  g_n = 0;
uint32_t g_muestreoMs = 5000;
uint32_t g_proxTick = 0, g_proxMuestra = 0;
uint16_t g_batMv = 0;
uint8_t  g_batPct = 0;

void IRAM_ATTR isrPulso(void* arg) {
    Pulsos* p = (Pulsos*)arg;
    const uint32_t t = micros();
    // Se cuenta el primer flanco y se ignoran los rebotes que lo siguen
    if (t - p->ultimoUs >= REBOTE_PULSO_US) {
        p->cuenta = p->cuenta + 1;
        p->ultimoUs = t;
    }
}

bool esCamara(uint8_t pin) {
    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) if (CAMERA_PINS[i] == pin) return true;
    return false;
}

// Devuelve un pin que deja de usarse a como lo deja main.cpp al arrancar
void liberar(const CanalCfg& c) {
    if (!fuentes::usaPin(c.fuente)) return;
    if (placabase::esExpansor(c.pin) || placabase::esAds(c.pin)) return;   // los resetea configurar
    if (c.fuente == F_PULSOS) detachInterrupt(digitalPinToInterrupt(c.pin));
    pinMode(c.pin, esCamara(c.pin) ? INPUT_PULLUP : INPUT);
}

// Nivel del pin -> valor logico. Con pull-up el contacto va a masa, asi que
// cerrado es nivel bajo; sin pull-up es una senal de tension y activo es
// nivel alto. 'invertir' da la vuelta a cualquiera de los dos.
bool logico(const CanalCfg& c, int nivel) {
    const bool activo = (c.opc & OPC_PULLUP) ? nivel == LOW : nivel == HIGH;
    return activo != ((c.opc & OPC_INVERTIR) != 0);
}

void dar(DataStore& st, uint8_t canal, uint8_t tipo, double fisico, uint32_t now) {
    int64_t raw = 0;
    if (toRaw(tipo, fisico, raw)) st.update(canal, raw, now);
    else                          st.fail(canal, RD_OUT_OF_RANGE, now);
}

void leerAdc(DataStore& st, const CanalCfg& c, uint32_t now) {
    float mv = 0;
    if (placabase::esAds(c.pin)) {
        // El ADS1115 ya filtra: una conversion de 16 bits basta
        if (!placabase::adsLeerMv(c.pin - placabase::VPIN_ADS, mv)) {
            st.fail(c.canal, RD_TIMEOUT, now);
            return;
        }
    } else {
        uint32_t suma = 0;
        for (uint8_t k = 0; k < 8; ++k) {
            suma += analogReadMilliVolts(c.pin);
            delayMicroseconds(100);
        }
        mv = suma / 8.0f;
    }
    if (c.shunt > 0) {
        const float ma = mv / c.shunt;
        // Por debajo de 3,6 mA no hay lazo: cable cortado o sensor sin
        // alimentar. Un 0 aqui seria "deposito vacio", que es otra cosa.
        if (ma < 3.6f) { st.fail(c.canal, RD_OPEN_LOOP, now); return; }
        dar(st, c.canal, c.tipo, c.a4 + (ma - 4.0f) * (c.a20 - c.a4) / 16.0f, now);
    } else {
        dar(st, c.canal, c.tipo, mv * c.escala, now);
    }
}

void leerSistema(DataStore& st, const CanalCfg& c, uint32_t now) {
    switch (c.magnitud) {
        case M_BATERIA_MV:
            if (g_batMv) dar(st, c.canal, c.tipo, g_batMv, now);
            break;
        case M_BATERIA_PCT:
            if (g_batMv) dar(st, c.canal, c.tipo, g_batPct, now);
            break;
        case M_TEMP_INTERNA: dar(st, c.canal, c.tipo, temperatureRead(), now); break;
        case M_UPTIME:       dar(st, c.canal, c.tipo, now / 60000UL, now); break;
        default: break;
    }
}

// Todos los canales GPS comparten el receptor: sin fix reciente, todos
// envian el error 6 en vez de la ultima posicion conocida.
void leerGps(DataStore& st, const CanalCfg& c, uint32_t now) {
    if (!gps::fresco(now)) { st.fail(c.canal, RD_NO_FIX, now); return; }
    const gps::Fix& f = gps::ultimo();
    switch (c.magnitud) {
        case M_POSICION:  st.update(c.canal, packPosition(f.latE7, f.lonE7), now); break;
        case M_ALTITUD:   dar(st, c.canal, c.tipo, f.altM, now); break;
        case M_VELOCIDAD: dar(st, c.canal, c.tipo, f.velKmh, now); break;
        case M_SATELITES: dar(st, c.canal, c.tipo, f.sats, now); break;
        case M_DISTANCIA:
            dar(st, c.canal, c.tipo, gps::distanciaM(c.baseLatE7, c.baseLonE7, f.latE7, f.lonE7), now);
            break;
        default: break;
    }
}

} // namespace

namespace fuentes {

bool usaPin(uint8_t f) {
    return f == F_DIN || f == F_DOUT || f == F_PULSOS || f == F_ADC;
}

void configurar(const Config& cfg) {
    // Cuentas de pulsos que siguen: mismo canal en el mismo pin
    uint32_t cuentaPrev[MAX_CANALES] = {};
    CanalCfg prev[MAX_CANALES];
    const uint8_t nPrev = g_n;
    for (uint8_t i = 0; i < nPrev; ++i) {
        prev[i] = g_l[i];
        cuentaPrev[i] = g_p[i].cuenta;
        liberar(g_l[i]);
    }

    g_n = 0;
    uint8_t salidasExp = 0;
    bool usaI2c = false;
    for (uint8_t i = 0; i < cfg.n; ++i) {
        const CanalCfg& c = cfg.c[i];
        if (c.fuente == F_MODBUS) continue;
        // La configuracion ya viene validada, pero un pin fuera de la lista
        // no se toca nunca: podria ser la radio.
        if (usaPin(c.fuente) && !pinPermitido(c.fuente, c.pin, cfg)) {
            Serial.printf("[fuentes] canal %u: pin %u no permitido, ignorado\n", c.canal, c.pin);
            continue;
        }
        const uint8_t k = g_n++;
        g_l[k] = c;
        g_e[k] = Estado{};
        g_p[k].cuenta = 0;
        g_p[k].ultimoUs = micros() - REBOTE_PULSO_US;
        for (uint8_t j = 0; j < nPrev; ++j) {
            if (prev[j].fuente == F_PULSOS && c.fuente == F_PULSOS &&
                prev[j].canal == c.canal && prev[j].pin == c.pin) g_p[k].cuenta = cuentaPrev[j];
        }

        switch (c.fuente) {
            case F_DIN:
                pinMode(c.pin, (c.opc & OPC_PULLUP) ? INPUT_PULLUP : INPUT);
                break;
            case F_PULSOS:
                pinMode(c.pin, (c.opc & OPC_PULLUP) ? INPUT_PULLUP : INPUT);
                attachInterruptArg(digitalPinToInterrupt(c.pin), isrPulso, &g_p[k], FALLING);
                break;
            case F_DOUT:
                if (placabase::esExpansor(c.pin)) {
                    salidasExp |= (uint8_t)(1u << (c.pin - placabase::VPIN_EXP));
                    usaI2c = true;
                    break;
                }
                // Reposo ANTES de pasar a salida: que el rele no de un golpe
                digitalWrite(c.pin, (c.opc & OPC_INVERTIR) ? HIGH : LOW);
                pinMode(c.pin, OUTPUT);   // en el ESP32, OUTPUT deja leer el nivel real
                break;
            case F_ADC:
                if (placabase::esAds(c.pin)) { usaI2c = true; break; }
                analogSetPinAttenuation(c.pin, ADC_11db);   // hasta ~3,1 V
                break;
            default: break;
        }
    }
    // El I2C de la placa base: solo si algun canal lo usa. Las salidas que
    // dejan de usarse vuelven a ser entradas (en reposo por su pull-down).
    if (usaI2c || cfg.placa == PLACA_BASE_A) {
        placabase::begin();
        if (placabase::hayExpansor()) placabase::expSalidas(salidasExp);
    }
    // La UART del GPS solo se abre si algun canal la usa
    if (hayGps(cfg)) gps::begin(cfg.gps);
    else             gps::end();
    g_muestreoMs = (cfg.muestreoS ? cfg.muestreoS : 5) * 1000UL;
    g_proxMuestra = millis();   // la primera lectura, ya
}

void servicio(DataStore& st, uint32_t now) {
    gps::servicio(now);
    if (g_n == 0 || (int32_t)(now - g_proxTick) < 0) return;
    g_proxTick = now + TICK_MS;
    const bool muestra = (int32_t)(now - g_proxMuestra) >= 0;
    if (muestra) g_proxMuestra = now + g_muestreoMs;

    for (uint8_t i = 0; i < g_n; ++i) {
        const CanalCfg& c = g_l[i];
        Estado& e = g_e[i];
        switch (c.fuente) {
            case F_DIN: {
                const bool v = logico(c, digitalRead(c.pin));
                bool cambio = false;
                if (!e.hay) { e.estable = v; cambio = true; }
                else if (v != e.estable) {
                    if (++e.rebote >= REBOTE_TICKS) { e.estable = v; e.rebote = 0; cambio = true; }
                } else {
                    e.rebote = 0;
                }
                if (cambio || muestra) { st.update(c.canal, e.estable ? 1 : 0, now); e.hay = true; }
                break;
            }
            case F_DOUT: {
                // Regla local: activa mientras el canal seguido este en
                // alarma. Sin lectura de ese canal, en reposo.
                const ChannelState* s = c.sigue ? st.find(c.sigue) : nullptr;
                const bool quiere = s && s->hasSample && !s->error && s->inAlarm;
                const bool alto = quiere != ((c.opc & OPC_INVERTIR) != 0);
                bool nivelReal;
                if (placabase::esExpansor(c.pin)) {
                    const uint8_t bit = c.pin - placabase::VPIN_EXP;
                    if (!placabase::expEscribir(bit, alto) || !placabase::expLeer(bit, nivelReal)) {
                        if (muestra || !e.hay) { st.fail(c.canal, RD_TIMEOUT, now); e.hay = true; }
                        break;
                    }
                } else {
                    if ((digitalRead(c.pin) == HIGH) != alto) digitalWrite(c.pin, alto ? HIGH : LOW);
                    nivelReal = digitalRead(c.pin) == HIGH;
                }
                // Se informa del nivel REAL del pin, no del que se ha pedido
                const bool real = nivelReal != ((c.opc & OPC_INVERTIR) != 0);
                if (!e.hay || real != e.estable || muestra) {
                    st.update(c.canal, real ? 1 : 0, now);
                    e.estable = real;
                    e.hay = true;
                }
                break;
            }
            case F_PULSOS:
                if (muestra) dar(st, c.canal, c.tipo, (double)g_p[i].cuenta * c.escala, now);
                break;
            case F_ADC:
                if (muestra) leerAdc(st, c, now);
                break;
            case F_SISTEMA:
                if (muestra) leerSistema(st, c, now);
                break;
            case F_GPS:
                if (muestra) leerGps(st, c, now);
                break;
            default: break;
        }
    }
}

void muestrearYa() {
    g_proxMuestra = millis();
    g_proxTick = g_proxMuestra;
}

void setBateria(uint16_t mv, uint8_t pct) {
    g_batMv = mv;
    g_batPct = pct;
}

bool pinDePlaca(long pin, const Config& cfg) {
    // En la placa base no queda ningun GPIO para una UART: el GPS es del collar
    if (cfg.placa != PLACA_HELTEC) return false;
    for (uint8_t p : PINES_DIGITALES) {
        if (p != pin) continue;
        for (uint8_t i = 0; i < Settings.camCount() && i < CAMERA_COUNT; ++i)
            if (CAMERA_PINS[i] == pin) return false;
        return true;
    }
    return false;
}

bool pinPermitido(uint8_t fuente, uint8_t pin, const Config& cfg) {
    if (!usaPin(fuente)) return false;
    const Lista l = candidatos(fuente, cfg.placa);
    bool enLista = false;
    for (uint8_t i = 0; i < l.n; ++i) enLista |= l.p[i] == pin;
    if (!enLista) return false;
    // Camaras cableadas en este poste: CAMERA_PINS[0..n-1]
    for (uint8_t i = 0; i < Settings.camCount() && i < CAMERA_COUNT; ++i) {
        if (CAMERA_PINS[i] == pin) return false;
    }
    if (hayGps(cfg) && (pin == cfg.gps.rx || pin == cfg.gps.tx)) return false;
    return true;
}

void pinesPermitidos(uint8_t fuente, const Config& cfg, JsonArray out) {
    const Lista l = candidatos(fuente, cfg.placa);
    for (uint8_t i = 0; i < l.n; ++i) if (pinPermitido(fuente, l.p[i], cfg)) out.add(l.p[i]);
}

const char* placaTexto(uint8_t p) { return p == PLACA_BASE_A ? "base_a" : "heltec"; }

bool placaDeTexto(const char* s, uint8_t& p) {
    if (!strcasecmp(s, "heltec")) { p = PLACA_HELTEC; return true; }
    if (!strcasecmp(s, "base_a")) { p = PLACA_BASE_A; return true; }
    return false;
}

struct Nombre { const char* txt; uint8_t v; };
const Nombre FUENTES[] = {
    { "modbus", F_MODBUS }, { "din", F_DIN }, { "dout", F_DOUT }, { "pulsos", F_PULSOS },
    { "adc", F_ADC }, { "sistema", F_SISTEMA }, { "gps", F_GPS },
};
const Nombre MAGNITUDES[] = {
    { "bateria_mv", M_BATERIA_MV }, { "bateria_pct", M_BATERIA_PCT },
    { "temp_interna", M_TEMP_INTERNA }, { "uptime", M_UPTIME },
    { "posicion", M_POSICION }, { "altitud", M_ALTITUD }, { "velocidad", M_VELOCIDAD },
    { "satelites", M_SATELITES }, { "distancia", M_DISTANCIA },
};

const char* fuenteTexto(uint8_t f) {
    for (const Nombre& n : FUENTES) if (n.v == f) return n.txt;
    return "?";
}

bool fuenteDeTexto(const char* s, uint8_t& f) {
    for (const Nombre& n : FUENTES) if (!strcasecmp(s, n.txt)) { f = n.v; return true; }
    return false;
}

const char* magnitudTexto(uint8_t m) {
    for (const Nombre& n : MAGNITUDES) if (n.v == m) return n.txt;
    return "?";
}

bool magnitudDeTexto(const char* s, uint8_t fuente, uint8_t& m) {
    for (const Nombre& n : MAGNITUDES) {
        if (strcasecmp(s, n.txt)) continue;
        const bool deGps = n.v >= M_POSICION;
        if ((fuente == F_GPS) != deGps) return false;
        m = n.v;
        return true;
    }
    return false;
}

uint8_t tipoDeMagnitud(uint8_t m) {
    switch (m) {
        case M_BATERIA_MV:   return VT_VOLTAGE;
        case M_BATERIA_PCT:  return VT_PERCENT;
        case M_TEMP_INTERNA: return VT_TEMPERATURE;
        case M_UPTIME:       return VT_COUNTER;
        case M_POSICION:     return VT_POSITION;
        case M_ALTITUD:      return VT_ALTITUDE;
        case M_VELOCIDAD:    return VT_SPEED;
        case M_SATELITES:    return VT_COUNTER;
        case M_DISTANCIA:    return VT_DISTANCE;
        default:             return 0;
    }
}

} // namespace fuentes
