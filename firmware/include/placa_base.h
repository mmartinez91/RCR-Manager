#pragma once
#include <stdint.h>

// =====================================================================
// Placa base rev. A para la Heltec V3 (docs/hardware/placa-base-heltec.md)
//
// La placa gasta los GPIO libres en Ethernet (W5500) y modem (A7670E), asi
// que las salidas de rele y las entradas analogicas cuelgan de un bus I2C
// propio en GPIO 19/20, aparte del de la pantalla:
//   0x20 TCA9554  P0 rele (activo alto) · P1 alimentacion del modem
//                 · P2 STATUS del modem · P3-P7 libres
//   0x48 ADS1115  AIN0 4-20 mA (shunt 150 ohm) · AIN1 bateria · AIN2 solar
//                 · AIN3 0-30 V; las tres de tension con divisor x11
//
// En la configuracion de canales estos puntos son "pines virtuales", para
// que la app los trate igual que un GPIO: 100+n = P<n> del TCA9554 y
// 200+n = AIN<n> del ADS1115. P1 y P2 son del modem y no se ofrecen.
// =====================================================================

namespace placabase {

constexpr uint8_t PIN_SDA = 19;
constexpr uint8_t PIN_SCL = 20;
constexpr uint8_t VPIN_EXP = 100;    // 100..107
constexpr uint8_t VPIN_ADS = 200;    // 200..203
constexpr uint8_t EXP_RESERVADOS = 0x06;   // P1 y P2: el modem

inline bool esExpansor(uint8_t pin) { return pin >= VPIN_EXP && pin < VPIN_EXP + 8; }
inline bool esAds(uint8_t pin)      { return pin >= VPIN_ADS && pin < VPIN_ADS + 4; }

// Abre el bus y mira que chips contestan. Se puede llamar mas de una vez.
void begin();
bool hayExpansor();
bool hayAds();

// Pone como salida los bits de la mascara (el resto, entradas). No toca
// P1/P2 aunque vengan en la mascara: son del modem.
bool expSalidas(uint8_t mascara);
bool expEscribir(uint8_t bit, bool nivel);
// Nivel real del pin (el registro de entrada lee tambien las salidas)
bool expLeer(uint8_t bit, bool& nivel);

// Conversion unica, +-4,096 V: mV en la entrada del ADS (tras el divisor).
// Bloquea ~9 ms.
bool adsLeerMv(uint8_t ain, float& mv);

} // namespace placabase
