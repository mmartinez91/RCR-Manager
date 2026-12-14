#pragma once
#include <stdint.h>
#include "datos_cfg.h"

// =====================================================================
// Receptor GPS por UART (NMEA 0183) para los canales de fuente 'gps'.
//
// Se entienden GGA (fix, satelites, altitud) y RMC (estado, velocidad), con
// cualquier prefijo de constelacion (GP, GN, GL...). Una frase con la suma
// de control mal se descarta entera: una posicion corrupta es peor que
// ninguna. La UART es Serial2, en los pines de datos.gps; solo se abre si
// hay algun canal GPS.
// =====================================================================

namespace gps {

struct Fix {
    bool     valido   = false;   // la ultima frase decia que hay fix
    int32_t  latE7    = 0;
    int32_t  lonE7    = 0;
    int32_t  altM     = 0;
    float    velKmh   = 0;
    uint8_t  sats     = 0;
    uint32_t ms       = 0;       // millis() de la ultima frase con fix
    uint32_t frases   = 0;       // validas, con o sin fix
    uint32_t malas    = 0;       // suma de control o formato
};

void begin(const datos::GpsCfg& cfg);
void end();
bool activo();

// Drena la UART y procesa las frases completas
void servicio(uint32_t nowMs);

// Procesa una frase NMEA ("$GPGGA,...*hh"). true si era valida y entendida.
// La usa la UART y la consola ('datos gps <frase>'), para probar en banco
// sin un receptor.
bool alimentar(const char* frase, uint32_t nowMs);

const Fix& ultimo();
// Hay fix y es reciente
bool fresco(uint32_t nowMs);

// Distancia en metros entre dos puntos (haversine)
double distanciaM(int32_t lat1E7, int32_t lon1E7, int32_t lat2E7, int32_t lon2E7);

void estado(uint32_t nowMs);
int  selftest(void (*log)(const char* linea));

} // namespace gps
