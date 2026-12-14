#pragma once
#include <stdint.h>

// =====================================================================
// Transporte HTTP del enlace de configuracion con el movil.
//
// Levanta un servidor en el puerto 80 cuando hay red (LAN en modo cliente o
// el AP propio del nodo) y lo tira cuando no la hay. Publica mDNS para que
// la app encuentre el nodo sin teclear una IP.
//
// Rutas (ver docs/config-link.md seccion 2.3):
//   POST /rpc   todo el protocolo JSON
//   GET  /      pagina minima informativa
//
// No hay /ota: la actualizacion de firmware se hace exclusivamente por USB
// desde el flasher local. BLE, WiFi y LoRa no aceptan imagenes ejecutables.
// =====================================================================

namespace cfghttp {

void loop(uint32_t now);
bool running();
uint32_t requests();

} // namespace cfghttp
