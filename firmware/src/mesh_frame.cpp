#include "mesh_frame.h"
#include "mesh_crypto.h"
#include <string.h>

namespace {

constexpr size_t HDR_LEN     = sizeof(MeshHeader);
constexpr size_t MAX_PAYLOAD = RCR_MAX_FRAME - HDR_LEN - RCR_MIC_LEN;

// Offsets de los campos mutables dentro del buffer en crudo
constexpr size_t OFF_TTL        = 3;
constexpr size_t OFF_HOPS       = 4;
constexpr size_t OFF_LAST_RELAY = 5;

// Nonce del CTR, unico por (origen, msgId, tipo, epoch). La unicidad
// descansa ENTERAMENTE en que msgId no se repita nunca, y eso lo garantiza
// MeshNode::reserveMsgBlock(), que reserva y persiste un bloque de ids
// nuevo ANTES de consumirlo (tambien al arrancar). Si alguien cambia esa
// logica para "ahorrar escrituras en NVS" reutilizando el bloque en curso
// tras un reinicio, rompe el cifrado aqui sin tocar este fichero: fue
// exactamente el fallo que tuvo este proyecto.
void buildNonce(const MeshHeader& h, uint8_t nonce[16]) {
    memset(nonce, 0, 16);
    nonce[0] = RCR_MAGIC;
    nonce[1] = h.version;
    nonce[2] = (uint8_t)(h.originId & 0xFF);
    nonce[3] = (uint8_t)(h.originId >> 8);
    nonce[4] = (uint8_t)(h.msgId & 0xFF);
    nonce[5] = (uint8_t)(h.msgId >> 8);
    nonce[6] = h.msgType;
    nonce[7] = h.epoch;
    // nonce[15] lo usa ctrCrypt como contador de bloque
}

// Bytes que cubre el MIC: campos inmutables + payload cifrado.
// TTL, hopCount y lastRelay quedan fuera porque cambian en cada salto.
size_t buildCanonical(const MeshHeader& h, const uint8_t* cipher,
                      uint8_t* out, size_t outCap) {
    const size_t need = 9 + h.payloadLen;
    if (need > outCap) return 0;
    out[0] = h.version;
    out[1] = h.msgType;
    out[2] = h.nodeType;
    out[3] = h.payloadLen;
    out[4] = (uint8_t)(h.originId & 0xFF);
    out[5] = (uint8_t)(h.originId >> 8);
    out[6] = (uint8_t)(h.msgId & 0xFF);
    out[7] = (uint8_t)(h.msgId >> 8);
    out[8] = h.epoch;
    if (h.payloadLen) memcpy(out + 9, cipher, h.payloadLen);
    return need;
}

} // namespace

namespace {
uint32_t g_versionMismatch = 0;
}

namespace frame {

uint8_t expectedPayloadLen(uint8_t msgType) {
    switch (msgType) {
        case MSG_FIRE_ALARM:
        case MSG_ALARM_CLEAR: return (uint8_t)sizeof(FireAlarmPayload);
        case MSG_TELEMETRY:   return (uint8_t)sizeof(TelemetryPayload);
        case MSG_CLOUD_ACK:   return (uint8_t)sizeof(CloudAckPayload);
        case MSG_PING:        return (uint8_t)sizeof(PingPayload);
        case MSG_HELLO:       return (uint8_t)sizeof(HelloPayload);
        case MSG_ACCESS:      return (uint8_t)sizeof(AccessCmdPayload);
        case MSG_DATA:        return 1;   // al menos el byte de flags
        case MSG_SERIAL:      return 6;   // cabecera de 5 + al menos un byte
        case MSG_SERIAL_ACK:  return 6;
        case MSG_DATA_ACK:    return 4;
        default:              return 0;
    }
}

bool payloadLenOk(uint8_t msgType, uint8_t payloadLen) {
    const uint8_t need = expectedPayloadLen(msgType);
    return need != 0 && payloadLen >= need;
}

uint32_t versionMismatches() { return g_versionMismatch; }

size_t build(uint8_t* out, size_t outCap,
             uint8_t msgType, uint16_t originId, uint16_t msgId, uint8_t epoch,
             uint8_t nodeType, uint8_t ttl,
             const void* payload, uint8_t payloadLen) {

    const size_t total = HDR_LEN + payloadLen + RCR_MIC_LEN;
    if (payloadLen > MAX_PAYLOAD || total > outCap) return 0;

    MeshHeader h;
    h.magic      = RCR_MAGIC;
    h.version    = RCR_VERSION;
    h.msgType    = msgType;
    h.ttl        = ttl;
    h.hopCount   = 0;
    h.lastRelay  = originId;   // el origen cuenta como primer emisor
    h.originId   = originId;
    h.msgId      = msgId;
    h.epoch      = epoch;
    h.nodeType   = nodeType;
    h.payloadLen = payloadLen;

    memcpy(out, &h, HDR_LEN);
    if (payloadLen && payload) memcpy(out + HDR_LEN, payload, payloadLen);

    uint8_t nonce[16];
    buildNonce(h, nonce);
    mesh_crypto::ctrCrypt(out + HDR_LEN, payloadLen, nonce);

    uint8_t canon[9 + MAX_PAYLOAD];
    const size_t canonLen = buildCanonical(h, out + HDR_LEN, canon, sizeof(canon));
    if (canonLen == 0) return 0;

    uint8_t mac[16];
    mesh_crypto::cmac(canon, canonLen, mac);
    memcpy(out + HDR_LEN + payloadLen, mac, RCR_MIC_LEN);

    return total;
}

bool parse(const uint8_t* in, size_t inLen,
           MeshHeader& hdr, uint8_t* payloadOut, size_t payloadCap) {

    if (inLen < HDR_LEN + RCR_MIC_LEN) return false;

    memcpy(&hdr, in, HDR_LEN);

    if (hdr.magic != RCR_MAGIC) return false;          // trafico ajeno
    if (hdr.version != RCR_VERSION) {
        // Magic correcto pero version distinta: es un nodo RCR con otro
        // firmware, no ruido. Se cuenta aparte para poder detectarlo.
        g_versionMismatch++;
        return false;
    }
    if (hdr.payloadLen > MAX_PAYLOAD) return false;
    if (inLen != HDR_LEN + hdr.payloadLen + RCR_MIC_LEN) return false;
    if (hdr.payloadLen > payloadCap) return false;

    const uint8_t* cipher = in + HDR_LEN;

    // 1. Verificar autenticidad ANTES de descifrar nada
    uint8_t canon[9 + MAX_PAYLOAD];
    const size_t canonLen = buildCanonical(hdr, cipher, canon, sizeof(canon));
    if (canonLen == 0) return false;

    uint8_t mac[16];
    mesh_crypto::cmac(canon, canonLen, mac);
    if (!mesh_crypto::constantTimeEqual(mac, cipher + hdr.payloadLen, RCR_MIC_LEN)) {
        return false;  // MIC invalido: ruido, otra red o intento de inyeccion
    }

    // 2. Descifrar
    if (hdr.payloadLen) {
        memcpy(payloadOut, cipher, hdr.payloadLen);
        uint8_t nonce[16];
        buildNonce(hdr, nonce);
        mesh_crypto::ctrCrypt(payloadOut, hdr.payloadLen, nonce);
    }

    return true;
}

void prepareRelay(uint8_t* buf, uint16_t myId) {
    if (buf[OFF_TTL] > 0) buf[OFF_TTL]--;
    if (buf[OFF_HOPS] < 255) buf[OFF_HOPS]++;
    buf[OFF_LAST_RELAY]     = (uint8_t)(myId & 0xFF);
    buf[OFF_LAST_RELAY + 1] = (uint8_t)(myId >> 8);
}

const char* msgTypeName(uint8_t msgType) {
    switch (msgType) {
        case MSG_FIRE_ALARM:  return "ALARMA";
        case MSG_ALARM_CLEAR: return "REARME";
        case MSG_TELEMETRY:   return "TELEM";
        case MSG_CLOUD_ACK:   return "ACK";
        case MSG_PING:        return "PING";
        case MSG_HELLO:       return "HOLA";
        case MSG_ACCESS:      return "ACCESO";
        case MSG_DATA:        return "DATOS";
        case MSG_SERIAL:      return "SERIE";
        case MSG_SERIAL_ACK:  return "ACUSE-S";
        case MSG_DATA_ACK:    return "ACUSE-D";
        default:              return "???";
    }
}

} // namespace frame
