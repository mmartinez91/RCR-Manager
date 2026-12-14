#pragma once
#include <stdint.h>
#include <stddef.h>

struct MeshHeader;

// =====================================================================
// Acuse de recibo de los MSG_DATA que importan
//
// Una trama con algo critico o con un cambio de alarma (flags CRITICAL o
// ALARM) no puede perderse en silencio: si se pierde la entrada de una
// alarma, la plataforma no abre el evento hasta que llega la salida. Esas
// tramas llevan, justo detras del byte de flags, un elemento
//
//   [canal 0][VT_FRAME_ID 0x31][id 2B]
//
// y el emisor las reenvia hasta que un router las acusa:
//
//   MSG_DATA_ACK: [para 2B][id 2B]
//
// Cada reintento reenvia EXACTAMENTE los mismos bytes de payload; solo
// cambia el msgId de la malla, que no puede repetirse porque es parte del
// nonce de AES-CTR. Por eso la deduplicacion es por (nodo, FRAME_ID), nunca
// por msgId: el router reconoce el reintento, lo vuelve a acusar y no lo
// sube otra vez; la plataforma puede hacer lo mismo.
//
// Reintento: plazo de 4 s, x1,5 por intento, 5 intentos. Si se agotan, los
// canales cuya alarma iba en la trama se vuelven a marcar como pendientes:
// la trama siguiente lleva su estado ACTUAL con un FRAME_ID nuevo. El
// estado final siempre acaba llegando, aunque la transicion intermedia se
// pierda.
//
// El acuse significa "ha llegado a un router", igual que en el tunel serie:
// sin Internet, la trama espera en la cola offline del uplink.
// =====================================================================

namespace datosacuse {

// Bytes del elemento FRAME_ID: [canal 0][0x31][id 2B]
constexpr uint8_t ITEM_FRAME_ID_LEN = 4;

// La trama con estos flags necesita acuse?
bool necesita(uint8_t flags);

// Siguiente FRAME_ID de este nodo. Empieza en un valor aleatorio en cada
// arranque para no reutilizar ids recientes tras un reinicio.
uint16_t nuevoId();

// Una trama ya emitida que espera acuse. payload es el MSG_DATA completo,
// FRAME_ID incluido. canalesAlarma: canales cuyo cambio de alarma viaja en
// ella, para volver a marcarlos si se abandona.
void registrar(uint16_t id, const uint8_t* payload, uint8_t len, bool critica,
               const uint8_t* canalesAlarma, uint8_t nCanales);

// Reintentos y plazos. reMarcar(canal) se llama por cada canal de alarma de
// una trama abandonada.
void servicio(void (*reMarcar)(uint8_t canal));

// Tramas propias esperando acuse
uint8_t esperando();

// Deja de esperar todas (el nodo se va a dormir): sus canales de alarma
// vuelven a quedar pendientes, igual que si se agotaran los intentos.
void abandonarTodo(void (*reMarcar)(uint8_t canal));

// MSG_DATA_ACK recibido de la malla.
void acuse(const MeshHeader& hdr, const uint8_t* payload);

// En un router: MSG_DATA recibido. Acusa si lleva FRAME_ID. Devuelve true si
// es un reintento de una trama ya recibida: no hay que entregarla ni subirla
// otra vez.
bool recibirDatos(const MeshHeader& hdr, const uint8_t* payload);

// Diagnostico de banco: % de MSG_DATA (en el router) y de acuses (en el
// emisor) descartados a proposito. Se borra al reiniciar.
void perder(uint8_t porcentaje);

void estado();

} // namespace datosacuse
