#pragma once
#include <stdint.h>
#include <ArduinoJson.h>
#include "datos_cfg.h"
#include "data_store.h"

// =====================================================================
// Fuentes locales del nodo de datos: lo que se lee sin el bus RS-485.
//
//   din      entrada digital con antirrebote (contacto seco, alarma de camara)
//   dout     salida o rele; regla local: sigue la alarma de otro canal
//   pulsos   contador por interrupcion (pluviometro, caudalimetro)
//   adc      lazo 4-20 mA con resistencia de medida, o tension con divisor
//   sistema  bateria, temperatura del chip, tiempo encendido
//
// Todo corre en el bucle principal: son lecturas de microsegundos, no hay
// nada que esperar como con un esclavo Modbus. El contrato de campos y
// pines esta en docs/datos-genericos.md.
// =====================================================================

namespace fuentes {

// Configura pines e interrupciones para los canales locales de cfg. Se
// llama cada vez que cambia la configuracion, desde el bucle principal.
// Un contador de pulsos que sigue (mismo canal y pin) conserva su cuenta.
void configurar(const datos::Config& cfg);

// Lee lo que toque y lo deja en el almacen. Cada 20 ms las entradas y
// salidas digitales; cada muestreoS lo demas.
void servicio(datacore::DataStore& st, uint32_t nowMs);

// Adelanta la siguiente lectura a ahora: el nodo dormido no espera al
// siguiente muestreo cuando llega el fix.
void muestrearYa();

// La bateria la mide main.cpp (el divisor de la placa se comparte con la
// telemetria); aqui solo se copia para los canales 'sistema'.
void setBateria(uint16_t mv, uint8_t pct);

// Pines que admite una fuente con esta configuracion: fuera los de la placa,
// los de arranque, las camaras cableadas y la UART del GPS si hay canales GPS.
bool pinPermitido(uint8_t fuente, uint8_t pin, const datos::Config& cfg);
void pinesPermitidos(uint8_t fuente, const datos::Config& cfg, JsonArray out);
bool usaPin(uint8_t fuente);
// Pin digital de la placa libre de camaras: lo que admite la UART del GPS.
// En la placa base, ninguno.
bool pinDePlaca(long pin, const datos::Config& cfg);

const char* placaTexto(uint8_t placa);
bool        placaDeTexto(const char* s, uint8_t& placa);

const char* fuenteTexto(uint8_t f);
bool        fuenteDeTexto(const char* s, uint8_t& f);
const char* magnitudTexto(uint8_t m);
// Solo magnitudes de esa fuente (sistema o gps)
bool        magnitudDeTexto(const char* s, uint8_t fuente, uint8_t& m);
// El tipo de valor que da una magnitud: un canal 'sistema' o 'gps' no elige
// tipo, lo fija la magnitud.
uint8_t     tipoDeMagnitud(uint8_t m);

} // namespace fuentes
