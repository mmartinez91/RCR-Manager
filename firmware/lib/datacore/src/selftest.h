#pragma once

// =====================================================================
// Autoprueba del nucleo de datos, ejecutable en la propia placa.
//
// No hay compilador de PC en el entorno del taller, asi que la prueba de
// la codificacion y del seleccionador corre en el ESP32 (comando
// "datos prueba" de la consola). Es codigo sin Arduino: si algun dia hay entorno
// nativo, se llama igual desde un test de PlatformIO.
// =====================================================================

namespace datacore {

// log recibe una linea por comprobacion. Devuelve el numero de fallos.
int selftest(void (*log)(const char* line));

} // namespace datacore
