#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// Seguridad de la red RCR
//
// Amenaza real: cualquiera con un modulo LoRa de 15 EUR puede escuchar
// la banda y emitir en ella. Sin autenticacion, un bromista puede
// inyectar "incendio en el nodo 3" y movilizar a los bomberos.
//
//   - Confidencialidad: AES-128-CTR sobre el payload.
//   - Autenticidad:     AES-CMAC truncado a 4 bytes sobre los campos
//                       inmutables + el payload cifrado.
//   - Anti-replay:      el nonce del CTR incluye msgId, que es un
//                       contador persistido en NVS, y la tabla de
//                       deduplicacion rechaza los reenvios.
//
// El CMAC se implementa a mano sobre AES-ECB (RFC 4493) para no depender
// de MBEDTLS_CMAC_C, que no esta garantizado en todas las builds de IDF.
// =====================================================================

namespace mesh_crypto {

// key: 16 bytes compartidos por todos los nodos de la red.
void begin(const uint8_t key[16]);

// Cifra/descifra en sitio (CTR es simetrico).
void ctrCrypt(uint8_t* data, size_t len, const uint8_t nonce[16]);

// MIC de 16 bytes (el protocolo usa solo los primeros RCR_MIC_LEN).
void cmac(const uint8_t* data, size_t len, uint8_t out[16]);

// CMAC con una clave distinta de la de malla. Lo necesita el enlace de
// configuracion con el movil: su clave se DERIVA de la de malla, de forma
// que comprometer un telefono exponga la configuracion de sus nodos pero
// nunca la capacidad de inyectar alarmas falsas en la red.
void cmacWithKey(const uint8_t key[16], const uint8_t* data, size_t len,
                 uint8_t out[16]);

// Comparacion en tiempo constante para verificar el MIC.
bool constantTimeEqual(const uint8_t* a, const uint8_t* b, size_t len);

} // namespace mesh_crypto
