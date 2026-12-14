#pragma once
#include <stdint.h>

// =====================================================================
// ACCESO REMOTO TEMPORIZADO
//
// Enciende una interfaz de configuracion (punto de acceso WiFi, WiFi
// cliente o BLE) durante un numero de minutos y la apaga sola. Tres vias
// piden lo mismo y pasan todas por aqui:
//
//   - el menu del nodo (pulsacion larga > Acceso remoto)
//   - la app, por el enlace de configuracion (act: "access")
//   - un comando por LoRa desde otro nodo (MSG_ACCESS)
//
// Por que temporizado y no un interruptor: un poste en el monte con el
// WiFi encendido es consumo permanente (unos 80 mA que la placa solar
// tiene que pagar) y una puerta abierta sin nadie vigilando. El caso de
// uso real es "voy a subir al collado, quiero poder configurar el nodo
// cuando llegue", y eso tiene principio y fin.
//
// Lo que NUNCA hace este modulo: escribir el modo temporal en NVS. Se
// aplica sobre la capa de override de SettingsStore precisamente para que
// un reinicio a mitad del plazo devuelva el nodo a su modo configurado.
// Un AP que sobrevive al reinicio se queda encendido para siempre.
// =====================================================================

// El espacio se llama remote y no access porque access() es una funcion de
// POSIX (<unistd.h>) y el conflicto no aparece hasta que algo del arbol
// incluye unistd, que es exactamente el tipo de error que cuesta media hora.
namespace remote {

enum Iface : uint8_t {
    IF_NONE = 0,
    IF_AP   = 1,   // punto de acceso propio del nodo
    IF_STA  = 2,   // se une a la red WiFi configurada
    IF_BLE  = 3,   // anuncio BLE
};

constexpr uint16_t MIN_MINUTES = 1;
constexpr uint16_t MAX_MINUTES = 60;

void begin();

// Concede acceso. who se usa solo para la traza: "menu", "app", "lora".
// Devuelve false si la interfaz o el plazo no son validos.
bool grant(uint8_t iface, uint16_t minutes, const char* who);

// Corta el acceso ya y devuelve el nodo a su modo configurado.
void revoke(const char* why);

// Expira el plazo. Llamar en cada vuelta del bucle.
void loop(uint32_t now);

uint8_t     active();                  // IF_NONE si no hay ninguno
uint32_t    leftS(uint32_t now);       // segundos restantes, 0 si no hay
const char* ifaceName(uint8_t iface);   // castellano, para OLED y consola
const char* ifaceId(uint8_t iface);     // "ap"/"sta"/"ble"/"", para el JSON

// Plazo elegido en el menu, que reutilizan las tres vias como valor por
// defecto cuando no se especifica otro.
uint16_t defaultMinutes();
void     setDefaultMinutes(uint16_t m);

} // namespace remote
