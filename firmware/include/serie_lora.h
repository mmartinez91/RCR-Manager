#pragma once
#include <stdint.h>
#include <stddef.h>

struct MeshHeader;
struct RxInfo;

// =====================================================================
// Tunel serie por LoRa: tramas de un puerto serie del nodo (RS-485)
// llevadas tal cual por la malla, fragmentadas y con acuse de recibo.
//
// MSG_SERIAL, un fragmento:
//
//   [puerto 1B][seq 1B][indice<<4 | total 1B][destino 2B][datos <= 41 B]
//
// - seq numera las tramas por origen y puerto (vuelve a 0 tras 255).
// - total = fragmentos de la trama (1..SERIE_MAX_FRAG), indice = 0..total-1.
// - Todos los fragmentos menos el ultimo llevan exactamente
//   SERIE_DATOS_FRAG bytes: asi el receptor sabe donde va cada uno aunque
//   lleguen desordenados, que en una malla pasa.
// - destino: el UNICO nodo que recompone, entrega y acusa. Los demas solo
//   repiten. Sin esto, cada nodo de la malla acusaria cada trama.
//   SERIE_DESTINO_ROUTER = cualquier router.
//
// MSG_SERIAL_ACK, acuse selectivo del destino al origen:
//
//   [para 2B][puerto 1B][seq 1B][total 1B][mascara 1B]
//
// Fiabilidad:
// - El destino acusa al completar, al recibir el ULTIMO fragmento si
//   faltan otros (acuse parcial: el emisor reenvia solo lo que falta) y al
//   recibir otra vez un fragmento de una trama ya entregada (se perdio su
//   acuse): la vuelve a acusar sin entregarla dos veces.
// - Si el emisor no oye acuse en el plazo, reenvia solo el ultimo
//   fragmento como sondeo; el destino contesta con lo que tiene. Plazo x1,5
//   por intento, SERIE_MAX_INTENTOS como mucho, y despues se rinde
//   diciendolo.
// - Cada fragmento y cada acuse pasan por la guarda de duty cycle; los
//   fragmentos se espacian para que el repetidor no los pise (ver .cpp).
// =====================================================================

constexpr uint8_t  SERIE_PUERTO_RS485   = 1;
constexpr uint8_t  SERIE_CABECERA       = 5;
constexpr uint8_t  SERIE_DATOS_FRAG     = 41;   // 46 B de payload - 5 de cabecera
constexpr uint8_t  SERIE_MAX_FRAG       = 7;
constexpr uint16_t SERIE_MAX_TRAMA      = SERIE_DATOS_FRAG * SERIE_MAX_FRAG;   // 287
constexpr uint16_t SERIE_DESTINO_ROUTER = 0xFFFF;
constexpr uint8_t  SERIE_ACK_LEN        = 6;
constexpr uint32_t SERIE_PLAZO_MS       = 60000;  // recomposicion incompleta
constexpr uint32_t SERIE_ESPERA_ACUSE_MS = 4000;  // primer plazo, x1,5 por intento
constexpr uint8_t  SERIE_MAX_INTENTOS   = 5;

namespace serielora {

// Encola una trama para enviarla a destino. false (y lo dice por serie) si
// el nodo no tiene alta, si no cabe en SERIE_MAX_TRAMA, si el duty cycle no
// la admite entera o si ya hay demasiadas tramas esperando.
bool enviar(uint8_t puerto, uint16_t destino, const uint8_t* datos, size_t n);

// Suelta fragmentos, gestiona plazos de acuse y caduca recomposiciones.
// Llamar en cada vuelta del bucle.
void servicio(uint32_t nowMs);

// MSG_SERIAL o MSG_SERIAL_ACK recibido de la malla.
void recibir(const MeshHeader& hdr, const uint8_t* payload, const RxInfo& rx);

// Diagnostico de banco: descarta a proposito este porcentaje de lo que
// llega al tunel (fragmentos en el destino, acuses en el origen). No se
// guarda: al reiniciar vuelve a 0.
void perder(uint8_t porcentaje);

// Contadores, una linea por serie.
void estado();

} // namespace serielora
