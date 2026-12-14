#pragma once
#include <stdint.h>

// =====================================================================
// TRANSPORTE BLE DEL ENLACE DE CONFIGURACION
//
// El segundo camino hacia el mismo motor de config_link.cpp, que es
// agnostico del transporte. Aqui solo se traen y se llevan lineas JSON.
//
// Contrato con la app (docs/config-link.md):
//
//   servicio        f1a70000-0000-1000-8000-00805f9b0001
//     RX  (write)   f1a70000-0000-1000-8000-00805f9b0002   escribe la app
//     TX  (notify)  f1a70000-0000-1000-8000-00805f9b0003   notifica el nodo
//   nombre          RCR-<nombre del nodo>
//   trama           una linea JSON terminada en '\n'
//   troceado        MTU - 3, y tiene que funcionar con MTU 23 (20 utiles)
//   anuncio         6 bytes de fabricante: id (2, LE), rol, version de
//                   protocolo, bateria %, banderas
//
// TRES DECISIONES QUE NO SON OBVIAS
//
// 1. El callback de escritura de BLE corre en la tarea de la pila Bluedroid,
//    NO en el bucle principal. Por eso aqui solo ACUMULA bytes: procesar la
//    peticion ahi llamaria al motor RPC -y con el a NVS, a los ajustes y al
//    guardado- desde otra tarea, compitiendo con el bucle. Todo el trabajo
//    de verdad se hace en loop(), en el mismo hilo que el HTTP.
//
// 2. La respuesta tambien se envia a trozos DESDE loop(), unos pocos por
//    vuelta. Con MTU 23 una respuesta de get:all son doscientos trozos: si
//    se enviaran de golpe con esperas entre medias, el bucle -y con el la
//    malla y los reintentos de alarma- quedaria parado mas de un segundo.
//
// 3. Al apagar se usa BLEDevice::deinit(FALSE), nunca true. Con true, la
//    libreria llama a esp_bt_controller_mem_release() y NO baja su bandera
//    'initialized', asi que init() vuelve mas tarde y sale de inmediato: el
//    BLE se queda muerto hasta el siguiente reinicio mientras la bandera
//    dice que esta vivo. Verificado en BLEDevice.cpp:649 del framework
//    2.0.17. Como aqui el BLE se abre por ventanas de minutos y se cierra,
//    ese detalle es la diferencia entre funcionar y no volver a anunciar.
//
// El enlace va CIFRADO: LE Secure Connections con passkey (MITM) y vinculo.
// El nodo ensena en su pantalla un PIN aleatorio de 6 cifras en cada
// emparejamiento y el movil lo pide al tecnico; RX, TX y su CCCD exigen enlace
// cifrado y autenticado, y no se admite emparejamiento legacy. Antes iba en
// claro y por el pasaba el alta con la frase de la malla (ALT-02 de la
// auditoria del 2026-10-20). La autenticacion del contrato, reto/respuesta con
// la configKey, sigue igual encima: ver docs/config-link.md 4.8.
// =====================================================================

namespace blelink {

// Arranca o para el anuncio segun Settings.effectiveBleOn(), atiende la
// conexion y bombea la respuesta. batteryPct va al anuncio para que la app
// pueda pintar la lista de nodos antes de conectarse.
void loop(uint32_t now, uint8_t batteryPct);

bool     running();        // la pila esta levantada y anunciando
bool     connected();      // hay un movil conectado
uint32_t requests();       // peticiones atendidas desde el arranque
uint16_t mtu();            // MTU negociado (23 si no se ha negociado)

// Estado para la pantalla SISTEMA y para 'status' por consola
const char* stateText();

} // namespace blelink
