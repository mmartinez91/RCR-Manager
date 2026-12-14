#include "placa_base.h"

#include <Arduino.h>
#include <Wire.h>

namespace {

constexpr uint8_t ADDR_EXP = 0x20;   // TCA9554, A2..A0 a masa
constexpr uint8_t ADDR_ADS = 0x48;   // ADS1115, ADDR a masa

constexpr uint8_t EXP_IN  = 0x00;
constexpr uint8_t EXP_OUT = 0x01;
constexpr uint8_t EXP_CFG = 0x03;    // 1 = entrada

bool    g_abierto = false;
bool    g_exp = false, g_ads = false;
uint8_t g_salida = 0x00;             // sombra del registro de salida
uint8_t g_cfg = 0xFF;                // al encender, todo entradas

bool escribir8(uint8_t addr, uint8_t reg, uint8_t v) {
    Wire1.beginTransmission(addr);
    Wire1.write(reg);
    Wire1.write(v);
    return Wire1.endTransmission() == 0;
}

bool leer8(uint8_t addr, uint8_t reg, uint8_t& v) {
    Wire1.beginTransmission(addr);
    Wire1.write(reg);
    if (Wire1.endTransmission(false) != 0) return false;
    if (Wire1.requestFrom(addr, (uint8_t)1) != 1) return false;
    v = (uint8_t)Wire1.read();
    return true;
}

bool escribir16(uint8_t addr, uint8_t reg, uint16_t v) {
    Wire1.beginTransmission(addr);
    Wire1.write(reg);
    Wire1.write((uint8_t)(v >> 8));
    Wire1.write((uint8_t)v);
    return Wire1.endTransmission() == 0;
}

bool leer16(uint8_t addr, uint8_t reg, uint16_t& v) {
    Wire1.beginTransmission(addr);
    Wire1.write(reg);
    if (Wire1.endTransmission(false) != 0) return false;
    if (Wire1.requestFrom(addr, (uint8_t)2) != 2) return false;
    v = (uint16_t)(Wire1.read() << 8);
    v |= (uint16_t)Wire1.read();
    return true;
}

bool contesta(uint8_t addr) {
    Wire1.beginTransmission(addr);
    return Wire1.endTransmission() == 0;
}

} // namespace

namespace placabase {

void begin() {
    if (!g_abierto) {
        Wire1.begin(PIN_SDA, PIN_SCL, 100000);
        Wire1.setTimeOut(20);
        g_abierto = true;
    }
    g_exp = contesta(ADDR_EXP);
    g_ads = contesta(ADDR_ADS);
    // Se parte del estado real del expansor: si el modem ya lo esta usando,
    // no se le apaga la fuente al configurar un rele.
    uint8_t v;
    if (g_exp && leer8(ADDR_EXP, EXP_OUT, v)) g_salida = v;
    if (g_exp && leer8(ADDR_EXP, EXP_CFG, v)) g_cfg = v;
    Serial.printf("[placa] I2C SDA=%u SCL=%u: TCA9554 %s, ADS1115 %s\n", PIN_SDA, PIN_SCL,
                  g_exp ? "ok" : "NO CONTESTA", g_ads ? "ok" : "NO CONTESTA");
}

bool hayExpansor() { return g_exp; }
bool hayAds() { return g_ads; }

bool expSalidas(uint8_t mascara) {
    if (!g_exp) return false;
    mascara &= (uint8_t)~EXP_RESERVADOS;
    // Los bits propios: salida si estan en la mascara, entrada si no. Los del
    // modem se quedan como esten.
    const uint8_t cfg = (uint8_t)((g_cfg & EXP_RESERVADOS) | (~mascara & ~EXP_RESERVADOS));
    // Reposo (0) en las salidas nuevas ANTES de activarlas
    g_salida &= (uint8_t)(~mascara | EXP_RESERVADOS);
    if (!escribir8(ADDR_EXP, EXP_OUT, g_salida) || !escribir8(ADDR_EXP, EXP_CFG, cfg)) return false;
    g_cfg = cfg;
    return true;
}

bool expEscribir(uint8_t bit, bool nivel) {
    if (!g_exp || bit > 7 || ((EXP_RESERVADOS >> bit) & 1)) return false;
    const uint8_t nueva = nivel ? (uint8_t)(g_salida | (1u << bit)) : (uint8_t)(g_salida & ~(1u << bit));
    if (nueva == g_salida) return true;
    if (!escribir8(ADDR_EXP, EXP_OUT, nueva)) return false;
    g_salida = nueva;
    return true;
}

bool expLeer(uint8_t bit, bool& nivel) {
    uint8_t v;
    if (!g_exp || bit > 7 || !leer8(ADDR_EXP, EXP_IN, v)) return false;
    nivel = (v >> bit) & 1;
    return true;
}

bool adsLeerMv(uint8_t ain, float& mv) {
    if (!g_ads || ain > 3) return false;
    // OS=1 (arranca) · MUX=1xx (AINx contra masa) · PGA=001 (+-4,096 V)
    // · MODE=1 (una conversion) · DR=100 (128 muestras/s) · comparador fuera
    const uint16_t cfg = (uint16_t)(0x8000 | ((4u + ain) << 12) | (1u << 9) | (1u << 8) |
                                    (4u << 5) | 0x0003);
    if (!escribir16(ADDR_ADS, 0x01, cfg)) return false;
    const uint32_t t0 = millis();
    uint16_t st = 0;
    do {
        delay(2);
        if (!leer16(ADDR_ADS, 0x01, st)) return false;
    } while (!(st & 0x8000) && millis() - t0 < 30);
    if (!(st & 0x8000)) return false;
    uint16_t raw;
    if (!leer16(ADDR_ADS, 0x00, raw)) return false;
    mv = (int16_t)raw * 0.125f;      // 4096 mV / 32768
    return true;
}

} // namespace placabase
