#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// Codificacion de elementos: [canal 1B][tipo 1B][valor segun tipo]
//
// Autodescriptiva a proposito: cada valor dice de que canal es y de que
// tipo, asi que si la ficha del nodo y la de la plataforma no coinciden el
// dato no se etiqueta mal en silencio. Cuesta 2 bytes por valor.
//
// Little-endian, como el resto de la trama. Es independiente del
// transporte: la misma secuencia de bytes vale para la malla RCR, para
// LoRaWAN o para un puerto serie.
// =====================================================================

namespace datacore {

struct Item {
    uint8_t channel;
    uint8_t type;
    int64_t raw;
};

// Escribe un elemento. Devuelve los bytes escritos, o 0 si no cabe, si el
// tipo es desconocido o si raw no entra en el tipo.
size_t encodeItem(uint8_t* out, size_t cap, uint8_t channel, uint8_t type,
                  int64_t raw);

// Recorre una secuencia de elementos. Devuelve cuantos ha leido, o -1 si
// esta mal formada: tipo desconocido (no se puede saber cuanto saltar) o
// elemento truncado. Si hay mas elementos que maxItems, cuenta todos pero
// solo rellena los primeros maxItems.
int decodeItems(const uint8_t* in, size_t len, Item* items, size_t maxItems);

} // namespace datacore
