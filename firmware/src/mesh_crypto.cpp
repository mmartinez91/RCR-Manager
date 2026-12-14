#include "mesh_crypto.h"
#include <string.h>
#include <mbedtls/aes.h>

namespace {

mbedtls_aes_context g_aes;
bool g_ready = false;

inline void aesBlock(const uint8_t in[16], uint8_t out[16]) {
    if (!g_ready) { memset(out, 0, 16); return; }
    mbedtls_aes_crypt_ecb(&g_aes, MBEDTLS_AES_ENCRYPT, in, out);
}

} // namespace

namespace {
void shiftLeftOne(const uint8_t in[16], uint8_t out[16]) {
    uint8_t carry = 0;
    for (int i = 15; i >= 0; --i) {
        uint8_t next = (in[i] & 0x80u) ? 1u : 0u;
        out[i] = (uint8_t)((in[i] << 1) | carry);
        carry = next;
    }
}

// Subclaves K1/K2 del CMAC (RFC 4493 seccion 2.3)
void subkeys(uint8_t k1[16], uint8_t k2[16]) {
    static const uint8_t zero[16] = {0};
    uint8_t l[16];
    aesBlock(zero, l);

    shiftLeftOne(l, k1);
    if (l[0] & 0x80u) k1[15] ^= 0x87u;

    shiftLeftOne(k1, k2);
    if (k1[0] & 0x80u) k2[15] ^= 0x87u;
}

} // namespace

namespace mesh_crypto {

void begin(const uint8_t key[16]) {
    mbedtls_aes_init(&g_aes);
    if (mbedtls_aes_setkey_enc(&g_aes, key, 128) == 0) {
        g_ready = true;
    }
}

void ctrCrypt(uint8_t* data, size_t len, const uint8_t nonce[16]) {
    uint8_t counter[16];
    uint8_t keystream[16];
    memcpy(counter, nonce, 16);

    size_t done = 0;
    uint8_t block = 0;
    while (done < len) {
        counter[15] = block++;              // El payload nunca pasa de 16 bloques
        aesBlock(counter, keystream);
        size_t chunk = len - done;
        if (chunk > 16) chunk = 16;
        for (size_t i = 0; i < chunk; ++i) {
            data[done + i] ^= keystream[i];
        }
        done += chunk;
    }
}

// Version con clave explicita: monta un contexto AES aparte para no pisar
// el de la clave de malla, que esta en uso por el hilo de radio.
void cmacWithKey(const uint8_t key[16], const uint8_t* data, size_t len,
                 uint8_t out[16]) {
    // Defensa en profundidad: mbedtls_aes_setkey_enc() COPIA 16 bytes desde
    // key, asi que un nullptr aqui no devuelve error, tumba el nodo leyendo
    // la direccion 0. Con clave nula no hay CMAC posible; el llamante debe
    // tratar un MAC de ceros como "no calculable" y no como un valor valido.
    if (key == nullptr) {
        memset(out, 0, 16);
        return;
    }

    mbedtls_aes_context ctx;
    mbedtls_aes_init(&ctx);
    if (mbedtls_aes_setkey_enc(&ctx, key, 128) != 0) {
        memset(out, 0, 16);
        mbedtls_aes_free(&ctx);
        return;
    }

    auto block = [&ctx](const uint8_t in[16], uint8_t o[16]) {
        mbedtls_aes_crypt_ecb(&ctx, MBEDTLS_AES_ENCRYPT, in, o);
    };

    // Subclaves K1/K2 (RFC 4493 seccion 2.3)
    static const uint8_t zero[16] = {0};
    uint8_t l[16], k1[16], k2[16];
    block(zero, l);
    shiftLeftOne(l, k1);
    if (l[0] & 0x80u) k1[15] ^= 0x87u;
    shiftLeftOne(k1, k2);
    if (k1[0] & 0x80u) k2[15] ^= 0x87u;

    const size_t nBlocks = (len == 0) ? 1 : ((len + 15) / 16);
    const bool complete  = (len != 0) && (len % 16 == 0);

    uint8_t x[16] = {0};
    uint8_t y[16];
    for (size_t b = 0; b + 1 < nBlocks; ++b) {
        for (size_t i = 0; i < 16; ++i) y[i] = x[i] ^ data[b * 16 + i];
        block(y, x);
    }

    uint8_t last[16];
    const size_t offset = (nBlocks - 1) * 16;
    if (complete) {
        memcpy(last, data + offset, 16);
        for (size_t i = 0; i < 16; ++i) last[i] ^= k1[i];
    } else {
        const size_t rest = len - offset;
        memset(last, 0, 16);
        if (rest) memcpy(last, data + offset, rest);
        last[rest] = 0x80u;
        for (size_t i = 0; i < 16; ++i) last[i] ^= k2[i];
    }
    for (size_t i = 0; i < 16; ++i) y[i] = last[i] ^ x[i];
    block(y, out);

    mbedtls_aes_free(&ctx);
}

void cmac(const uint8_t* data, size_t len, uint8_t out[16]) {
    uint8_t k1[16], k2[16];
    subkeys(k1, k2);

    const size_t nBlocks = (len == 0) ? 1 : ((len + 15) / 16);
    const bool complete  = (len != 0) && (len % 16 == 0);

    uint8_t x[16] = {0};
    uint8_t y[16];

    // Todos los bloques menos el ultimo
    for (size_t b = 0; b + 1 < nBlocks; ++b) {
        for (size_t i = 0; i < 16; ++i) y[i] = x[i] ^ data[b * 16 + i];
        aesBlock(y, x);
    }

    // Ultimo bloque: con o sin padding 10^i
    uint8_t last[16];
    const size_t offset = (nBlocks - 1) * 16;
    if (complete) {
        memcpy(last, data + offset, 16);
        for (size_t i = 0; i < 16; ++i) last[i] ^= k1[i];
    } else {
        const size_t rest = len - offset;
        memset(last, 0, 16);
        if (rest) memcpy(last, data + offset, rest);
        last[rest] = 0x80u;
        for (size_t i = 0; i < 16; ++i) last[i] ^= k2[i];
    }

    for (size_t i = 0; i < 16; ++i) y[i] = last[i] ^ x[i];
    aesBlock(y, out);
}

bool constantTimeEqual(const uint8_t* a, const uint8_t* b, size_t len) {
    uint8_t diff = 0;
    for (size_t i = 0; i < len; ++i) diff |= (uint8_t)(a[i] ^ b[i]);
    return diff == 0;
}

} // namespace mesh_crypto
