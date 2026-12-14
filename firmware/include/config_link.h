#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// ENLACE DE CONFIGURACION CON EL MOVIL
//
// Implementa el lado del nodo del contrato de docs/config-link.md. Es
// deliberadamente AGNOSTICO DEL TRANSPORTE: recibe una peticion JSON y
// devuelve una respuesta JSON. Quien la trae (BLE o HTTP) es problema del
// transporte, no de aqui.
//
// Esa separacion importa: el mismo motor sirve para los dos caminos, y una
// diferencia de comportamiento entre BLE y WiFi seria imposible de
// diagnosticar en campo.
//
// Seguridad, en resumen (el detalle esta en docs/config-link.md seccion 4):
//
//   - La clave de la malla NUNCA se envia al movil. Se deriva una clave por
//     nodo: configKey = CMAC(claveMalla, "RCR-CFG" || nodeId).
//     Comprometer un telefono expone la configuracion de sus nodos, no la
//     capacidad de inyectar alarmas falsas en la red.
//   - El movil demuestra que la tiene firmando un reto de 8 bytes nuevo en
//     cada conexion. La clave no viaja.
//   - Cinco intentos fallidos bloquean el enlace 300 s: no para impedir
//     adivinar (con 8 bytes es inviable), sino para que nadie deje un movil
//     intentandolo toda la noche y agote la bateria del poste.
// =====================================================================

namespace cfglink {

enum Transport : uint8_t { VIA_BLE = 0, VIA_HTTP = 1 };

// Limites del contrato
// 4 KiB permiten provisionar una CA PEM de hasta 2 KiB sin abrir cargas
// arbitrariamente grandes en BLE/HTTP.
constexpr size_t REQ_MAX  = 4096;
constexpr size_t RESP_MAX = 4096;

// Deriva configKey y deja el codigo de emparejamiento listo. Debe llamarse
// DESPUES de Settings.begin() (necesita el nodeId) y de mesh_crypto::begin().
void begin();

// Codigo de emparejamiento en el formato del contrato:
// "1A2B-3C4D-5E6F-7081-92A3-B4C5-D6E7-F809"
const char* pairingCode();

// Codigo de emparejamiento que TENDRIA el nodo con otra clave de malla. Lo
// necesita la operacion que cambia de red: hay que poder devolver el codigo
// nuevo ANTES de reiniciar, porque si nadie lo guarda el nodo queda
// inaccesible desde la app (solo por serie o reflasheando).
void codeFor(const uint8_t meshKey[16], uint16_t nodeId, char out[40]);

// Las dos mitades del codigo, para poder mostrarlo en el OLED en dos lineas
const char* pairingCodeHalf(uint8_t half);

// Procesa una peticion. Devuelve la longitud escrita en out (nunca supera
// outCap - 1, y siempre deja out terminado en cero).
//
// sessionHex: token que trae el transporte (cabecera X-RCR-Session en HTTP,
// nullptr en BLE, donde la sesion va ligada a la conexion).
size_t handle(const char* req, size_t reqLen, char* out, size_t outCap,
              uint8_t transport, const char* sessionHex);

// Caducidad de sesion y apagado automatico del AP
void loop(uint32_t now);

// El transporte BLE avisa al desconectarse: la sesion muere con la conexion.
void dropSession();

// Y, ademas, avisa de CADA cambio de conexion (conectar y desconectar). Esto
// es una defensa estructural, no una comodidad: si el transporte se olvidara
// de llamar a dropSession(), la sesion del tecnico que se marcho seguiria
// valida y el siguiente movil que conectara por BLE entraria autenticado sin
// presentar ninguna prueba. Atando la sesion al numero de conexion, una
// conexion nueva invalida la anterior aunque nadie haga nada.
void bleConnectionChanged();

bool     sessionActive();

// El contrato exige que la respuesta a act:reboot salga ANTES del reinicio.
// El motor solo lo marca; quien reinicia es el transporte, cuando ya ha
// entregado la respuesta.
bool     consumeRebootRequest();
uint32_t apOffInS(uint32_t now);   // 0 = el AP no esta en cuenta atras

} // namespace cfglink
