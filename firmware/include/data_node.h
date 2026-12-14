#pragma once
#include <stdint.h>
#include <stddef.h>
#include <ArduinoJson.h>

struct MeshHeader;
struct RxInfo;

// =====================================================================
// Nodo de datos: la arquitectura generica (lib/datacore) dentro del
// firmware de siempre.
//
//   fuentes (Modbus RTU por RS-485; pines, ADC, pulsos y sistema en
//   fuentes_locales.h) -> almacen de canales -> seleccionador
//   -> MSG_DATA por la malla
//
// Y al reves: todo MSG_DATA que llega por la malla se vuelca por serie como
// una linea JSON, para comprobarlo desde el PC (tools/banco/banco.py).
//
// Los canales se configuran por consola ("datos canal ...") y viven en NVS,
// en su propio namespace. Lo que significa cada canal en el negocio
// ("este contacto es una deteccion de fuego") no esta aqui: es la ficha
// del canal en la plataforma.
//
// La lectura del bus va en una tarea de FreeRTOS en el nucleo 0, igual que
// la API de la camara: el bucle principal (radio) no espera nunca a un
// esclavo Modbus que tarda o que no contesta.
// =====================================================================

namespace datanode {

// Carga la configuracion de NVS y arranca la tarea de lectura. Si el nodo
// esta en servicio, se engancha a la malla para recibir MSG_DATA.
// cicloDormido: el nodo ha despertado de un ciclo de deep sleep (no del
// boton ni de un encendido): lee, envia y vuelve a dormir.
void begin(bool cicloDormido = false);

// Nodo dormido (el collar, datos.dormido): 0 = siempre despierto.
uint32_t cicloDormidoS();
// Ya puede dormir: en un ciclo, lecturas enviadas y acuse recibido o
// vencido (10 s); tras la ventana de configuracion, sin nada en vuelo.
bool puedeDormir(uint32_t nowMs);
// Lo que debe sobrevivir al deep sleep (estado de alarma por canal). Las
// tramas que esperaban acuse se abandonan y sus alarmas quedan pendientes.
void antesDeDormir();

// Aplica las lecturas que haya dejado la tarea y decide si toca enviar.
void loop(uint32_t nowMs);

// Ultima medida de la bateria de la placa, para los canales 'sistema'.
void setBateria(uint16_t mv, uint8_t pct);

// Consola: todo lo que va detras de "datos".
void command(const char* args);

// Consola: todo lo que va detras de "rs485". Monitor del bus (vuelca cada
// trama recibida en hex y texto) y envio manual. Funciona tambien en un nodo
// sin inicializar: es la primera prueba del cableado.
void rs485Command(const char* args);

// Enlace de configuracion con el movil (docs/config-link.md, seccion datos):
//   fillJson     -> get "datos": modo del puerto, bus, tunel y canales
//   fillLecturas -> get "lecturas": valores en vivo y contadores del bus
//   applyJson    -> set "datos": cada campo aplicado o rechazado con su ruta
void fillJson(JsonObject o);
void fillLecturas(JsonObject o);
void applyJson(JsonObjectConst in, JsonArray applied, JsonArray rejected);

// Receptor de MSG_DATA de la malla (Mesh.setDataSink).
// Devuelve true si un router no debe subirla (reintento ya subido).
bool onMeshData(const MeshHeader& hdr, const uint8_t* payload, const RxInfo& rx);

} // namespace datanode
