#include "mesh_node.h"
#include "mesh_radio.h"
#include "settings.h"
#include "remote_access.h"
#include <Arduino.h>
#include <Preferences.h>
#include <string.h>

MeshNode Mesh;

namespace {

// Ids reservados por escritura NVS: cada reinicio consume como mucho un
// bloque. Un msgId NUNCA se reutiliza, ni siquiera tras un reinicio, y eso
// se consigue reservando el bloque ANTES de consumirlo: al arrancar se
// ABANDONA el bloque en curso y se reserva uno nuevo, que se persiste antes
// de emitir nada.
//
// Antes no era asi y el fallo era grave: 'msglim' guardaba la base del
// bloque EN USO, no la del siguiente, asi que al arrancar el contador volvia
// a esa base y repetia hasta 31 msgId ya emitidos con el mismo epoch. Eso
// reutilizaba keystream de AES-CTR (el nonce es justo (originId, msgId,
// msgType, epoch)) y, mucho peor, hacia que una ALARMA DE INCENDIO emitida
// tras un reinicio fuese descartada como duplicada por toda la malla
// durante los 10 min de vida de la tabla de deduplicacion. Un brownout en
// un poste solar bastaba para dispararlo; un nodo en bucle de reinicio no
// conseguia emitir nunca.
//
// El precio son hasta 31 ids desperdiciados por reinicio (de 65520) y una
// escritura en NVS al arrancar. Barato para lo que compra.
constexpr uint16_t ID_BLOCK  = 32;
constexpr uint16_t ID_WRAP   = 0xFFF0;   // cerca de 65535: envolver
const char* const  NVS_NS    = "rcr";

Preferences nvs;

} // namespace

void MeshNode::loadCounters() {
    // El resultado de begin() y de los put* SI se comprueba. Toda la unicidad
    // del msgId -- y con ella la del nonce de AES-CTR, porque el nonce es
    // (originId, msgId, msgType, epoch) -- descansa en que estos contadores se
    // persistan de verdad. Si la particion NVS esta llena, corrupta o en solo
    // lectura, los put* devuelven 0, el limite reservado se queda solo en RAM
    // y al siguiente reinicio el nodo vuelve a msglim=1 y REPITE la serie de
    // msgId con el mismo epoch: keystream reutilizado. Fallaba en silencio,
    // que es la peor forma de fallar que tiene esto.
    if (!nvs.begin(NVS_NS, false)) {
        _idsUnsafe = true;
        Serial.println("[mesh] *** ERROR GRAVE: no se puede abrir el namespace "
                       "NVS de contadores. La unicidad de msgId NO esta "
                       "garantizada y el cifrado puede reutilizar keystream. "
                       "NO pongas este nodo en servicio. ***");
    }
    _msgIdLimit   = nvs.getUShort("msglim", 1);
    _eventIdLimit = nvs.getUShort("evtlim", 1);
    _epoch        = nvs.getUChar("epoch", 0);
    if (_msgIdLimit < 1 || _msgIdLimit >= ID_WRAP)   _msgIdLimit = 1;
    if (_eventIdLimit < 1 || _eventIdLimit >= ID_WRAP) _eventIdLimit = 1;

    // Se abandona el bloque en curso: no se sabe cuanto se consumio antes
    // del reinicio, asi que reutilizarlo es lo unico que no se puede hacer.
    reserveMsgBlock();
    reserveEventBlock();
}

// Reserva de bloque: persiste el limite nuevo ANTES de que se emita nada con
// el. Es el unico sitio donde se toca 'msglim'/'evtlim' y el epoch.
void MeshNode::reserveMsgBlock() {
    uint32_t next = (uint32_t)_msgIdLimit + ID_BLOCK;
    if (next >= ID_WRAP) {
        next = 1;
        _epoch = (uint8_t)(_epoch + 1);
        if (_epoch == 0) _epoch = 1;      // 0 queda para "nunca desbordo"
        if (nvs.putUChar("epoch", _epoch) == 0) markIdsUnsafe("epoch");
    }
    _msgIdLimit = (uint16_t)next;
    if (nvs.putUShort("msglim", _msgIdLimit) == 0) markIdsUnsafe("msglim");
    _msgId = _msgIdLimit;
}

// Se dice una sola vez por clave y se deja constancia en las estadisticas: un
// nodo que no puede persistir sus contadores tiene que ser visible desde la
// plataforma, no solo desde el puerto serie de alguien que sube al poste.
void MeshNode::markIdsUnsafe(const char* clave) {
    if (!_idsUnsafe) {
        Serial.printf("[mesh] *** ERROR GRAVE: no se pudo persistir '%s' en "
                      "NVS. La unicidad de msgId NO esta garantizada y el "
                      "cifrado puede reutilizar keystream tras un reinicio. "
                      "NO pongas este nodo en servicio. ***\n", clave);
    }
    _idsUnsafe = true;
    if (_stats.nvsWriteFails < 0xFFFFFFFF) _stats.nvsWriteFails++;
}

// El eventId no alimenta ningun nonce, asi que no lleva epoch. Pero se
// reserva igual, porque es la clave con la que la plataforma identifica una
// alerta: un eventId reciclado hacia que un incendio NUEVO se consolidase
// en la fila de una alerta vieja en lugar de crear una alerta nueva.
void MeshNode::reserveEventBlock() {
    uint32_t next = (uint32_t)_eventIdLimit + ID_BLOCK;
    if (next >= ID_WRAP) next = 1;
    _eventIdLimit = (uint16_t)next;
    if (nvs.putUShort("evtlim", _eventIdLimit) == 0) markIdsUnsafe("evtlim");
    _eventId = _eventIdLimit;
}

void MeshNode::begin() {
    loadCounters();
    _dedup.begin(MESH_DEDUP_LIFETIME_MS);
    _duty.begin(DUTY_CYCLE_PERCENT, DUTY_ROUTINE_PERCENT);
    _alarmMask = 0;
    _lastAckMs = 0;
    _stats  = {};
    _lastRx = {};
    memset(_txq, 0, sizeof(_txq));
    memset(_pending, 0, sizeof(_pending));
    Serial.printf("[mesh] nodo %s-%d  msgId=%u eventId=%u epoch=%u\n",
                  Settings.roleName(), Settings.v.nodeId, _msgId, _eventId, _epoch);
}

// ---------------------------------------------------------------------
// Contadores de ids (msgId con epoca para el nonce, eventId simple)
// ---------------------------------------------------------------------

// La comparacion va en 32 bits a proposito: con aritmetica de 16 bits, si
// _msgId envolvia por 0xFFFF la resta (_msgId - _msgIdLimit) daba un numero
// pequeno, el bloque parecia no estar agotado y se colaba un msgId 0.
uint16_t MeshNode::takeMsgId() {
    if (_msgId == 0xFFFF || (uint32_t)_msgId < (uint32_t)_msgIdLimit ||
        (uint32_t)_msgId - (uint32_t)_msgIdLimit >= ID_BLOCK) {
        reserveMsgBlock();
    }
    return _msgId++;
}

uint16_t MeshNode::takeEventId() {
    if (_eventId == 0xFFFF || (uint32_t)_eventId < (uint32_t)_eventIdLimit ||
        (uint32_t)_eventId - (uint32_t)_eventIdLimit >= ID_BLOCK) {
        reserveEventBlock();
    }
    return _eventId++;
}

// ---------------------------------------------------------------------
// Cola de transmision (unica vía de salida al aire)
// ---------------------------------------------------------------------

bool MeshNode::enqueue(const uint8_t* frameBuf, size_t len, uint32_t dueAt,
                       bool isRelay, uint16_t origin, uint16_t msgId,
                       uint8_t epoch, bool priority) {
    // Si la cola esta llena y lo que entra es una emergencia, se desaloja
    // la repeticion ordinaria mas lejana en el tiempo. Perder una
    // telemetria es aceptable; perder una alarma de incendio por falta de
    // un hueco en un array, no.
    TxSlot* victim = nullptr;
    bool    hasFree = false;
    for (auto& s : _txq) {
        if (!s.used) { hasFree = true; break; }
        if (!priority || s.priority) continue;
        if (victim == nullptr || (int32_t)(s.dueAt - victim->dueAt) > 0) victim = &s;
    }
    if (!hasFree && victim != nullptr) {
        victim->used = false;
        _stats.txDropped++;
        _stats.txEvicted++;
        Serial.println("[mesh] cola llena: desalojada una repeticion "
                       "ordinaria para meter una emergencia");
    }

    for (auto& s : _txq) {
        if (s.used) continue;
        memcpy(s.buf, frameBuf, len);
        s.len        = (uint8_t)len;
        s.dueAt      = dueAt;
        s.origin     = origin;
        s.msgId      = msgId;
        s.epoch      = epoch;
        s.lbtRetries = 0;
        s.txFails    = 0;
        s.isRelay    = isRelay;
        s.priority   = priority;
        s.used       = true;
        return true;
    }
    _stats.txDropped++;
    _stats.txDropQueue++;
    return false;
}

void MeshNode::cancelRelay(uint16_t origin, uint16_t msgId) {
    for (auto& s : _txq) {
        if (s.used && s.isRelay && s.origin == origin && s.msgId == msgId) {
            s.used = false;
        }
    }
}

uint16_t MeshNode::queueDepth() const {
    uint16_t n = 0;
    for (const auto& s : _txq) if (s.used) n++;
    return n;
}

// ---------------------------------------------------------------------
// Emision de mensajes propios
// ---------------------------------------------------------------------

bool MeshNode::emitOwn(uint8_t msgType, const void* payload, uint8_t payloadLen,
                       uint16_t* outMsgId, bool forcePriority) {
    // Un nodo sin inicializar no emite. La guarda va aqui, en el punto de
    // estrangulamiento, y no en cada llamante: con la radio apagada, los
    // comandos de consola y las acciones del menu confirmaban "PING enviado"
    // sobre un SX1262 que nunca se configuro, y de paso consumian msgId.
    if (!Settings.initialized()) return false;

    const uint16_t msgId = takeMsgId();
    if (outMsgId) *outMsgId = msgId;

    uint8_t buf[RCR_MAX_FRAME];
    const size_t len = frame::build(buf, sizeof(buf), msgType, myId(), msgId,
                                    _epoch, myNodeType(), Settings.v.ttl,
                                    payload, payloadLen);
    if (len == 0) {
        _stats.txDropped++;
        _stats.txDropBuild++;
        return false;
    }

    // Nos apuntamos nuestro propio mensaje: si un vecino nos lo devuelve
    // por eco, la deduplicacion lo descarta sin repetirlo otra vez.
    _dedup.remember(myId(), msgId, _epoch, millis());

    if (!enqueue(buf, len, millis(), false, myId(), msgId, _epoch,
                 isEmergency(msgType) || forcePriority))
        return false;
    _stats.generated++;
    return true;
}

uint16_t MeshNode::raiseAlarm(uint8_t cameraId, uint8_t alarmType,
                              uint16_t pixelX, uint16_t pixelY,
                              int16_t maxTempDeciC, uint8_t flags) {
    if (cameraId == 0 || cameraId > ALARM_PENDING_SLOTS) return 0;
    // Igual que emitOwn(): sin inicializar no hay alarma. Antes, un 'alarm'
    // por consola o la "Alarma simulada" del menu ponian _alarmMask en un
    // nodo virgen y la pagina ESTADO mostraba "ALARMA cam 1" sin que se
    // hubiera emitido nada, y solo se podia limpiar por el puerto serie.
    if (!Settings.initialized()) return 0;

    const uint16_t eventId = takeEventId();
    PendingAlarm& p = _pending[cameraId - 1];

    p.used    = true;
    p.msgType = MSG_FIRE_ALARM;
    p.payload.eventId      = eventId;
    p.payload.cameraId     = cameraId;
    p.payload.alarmType    = alarmType;
    p.payload.pixelX       = pixelX;
    p.payload.pixelY       = pixelY;
    p.payload.maxTempDeciC = maxTempDeciC;
    p.payload.batteryPct   = _batteryPct;
    p.payload.flags        = (uint8_t)(flags | ALARM_FLAG_ACTIVE);
    p.payload.attempt      = 0;

    // Cuanto aire legal queda. Las alarmas usan la reserva de emergencia,
    // pero nunca se marcan ni se emiten por encima del limite total.
    const uint32_t nowMs = millis();
    p.payload.dutyRemainingS = _duty.remainingSeconds(nowMs);
    p.attempts = 1;
    p.nextAt   = millis() + ALARM_RETRY_BASE_MS;

    _alarmMask |= (uint8_t)(1u << (cameraId - 1));

    // Si la cola de TX esta llena, el reintento lo reemite igualmente.
    emitOwn(MSG_FIRE_ALARM, &p.payload, sizeof(p.payload));
    return eventId;
}

bool MeshNode::sendAlarmClear(uint8_t cameraId, uint16_t eventId) {
    if (cameraId == 0 || cameraId > ALARM_PENDING_SLOTS || eventId == 0) return false;

    PendingAlarm& p = _pending[cameraId - 1];
    const uint8_t prevType = p.payload.alarmType;

    p.used    = true;
    p.msgType = MSG_ALARM_CLEAR;
    p.payload.eventId      = eventId;
    p.payload.cameraId     = cameraId;
    p.payload.alarmType    = prevType;
    p.payload.pixelX       = 0;
    p.payload.pixelY       = 0;
    p.payload.maxTempDeciC = 0;
    p.payload.batteryPct   = _batteryPct;
    p.payload.flags        = 0;   // sin ACTIVE: es un rearme
    p.payload.attempt      = 0;
    p.payload.dutyRemainingS = _duty.remainingSeconds(millis());
    p.attempts = 1;
    p.nextAt   = millis() + ALARM_RETRY_BASE_MS;

    _alarmMask &= (uint8_t)~(1u << (cameraId - 1));
    return emitOwn(MSG_ALARM_CLEAR, &p.payload, sizeof(p.payload));
}

// Segundo mensaje del mismo evento, ya con el pixel real de la camara.
// La alarma NUNCA espera a esto: sale por el contacto seco en milisegundos
// y el refinamiento llega detras, cuando la camara ha contestado.
bool MeshNode::enrichAlarm(uint8_t cameraId, uint16_t eventId,
                           uint16_t pixelX, uint16_t pixelY, int16_t maxTempDeciC) {
    if (cameraId == 0 || cameraId > ALARM_PENDING_SLOTS || eventId == 0) return false;

    PendingAlarm& p = _pending[cameraId - 1];
    // Solo refinamos el evento en curso de esa camara. Si ya llego el ACK,
    // p.used sera false: aun asi mandamos el refinamiento (una sola vez),
    // porque la posicion del foco es justo lo que la central necesita.
    if (p.msgType != MSG_FIRE_ALARM || p.payload.eventId != eventId) return false;

    p.payload.pixelX       = pixelX;
    p.payload.pixelY       = pixelY;
    p.payload.maxTempDeciC = maxTempDeciC;
    p.payload.batteryPct   = _batteryPct;
    p.payload.flags       |= ALARM_FLAG_ENRICHED;
    p.payload.flags       &= (uint8_t)~ALARM_FLAG_CAM_OFFLINE;
    p.payload.dutyRemainingS = _duty.remainingSeconds(millis());

    Serial.printf("[mesh] evento %u refinado: pixel (%u,%u) %.1f C\n",
                  eventId, pixelX, pixelY, maxTempDeciC / 10.0f);

    return emitOwn(MSG_FIRE_ALARM, &p.payload, sizeof(p.payload));
}

// Simetrico a enrichAlarm: la camara NO ha contestado. Sin esto,
// ALARM_FLAG_CAM_OFFLINE estaba definido pero nadie lo ponia nunca -- el
// unico uso en todo el arbol era enrichAlarm limpiandolo -- asi que la
// central no podia distinguir "el pixel todavia viene en camino" de "la
// camara no responde y no va a venir". Son dos decisiones distintas para
// quien esta al otro lado: esperar, o mandar a alguien a mirar.
bool MeshNode::markCameraOffline(uint8_t cameraId, uint16_t eventId) {
    if (cameraId == 0 || cameraId > ALARM_PENDING_SLOTS || eventId == 0) return false;

    PendingAlarm& p = _pending[cameraId - 1];
    if (p.msgType != MSG_FIRE_ALARM || p.payload.eventId != eventId) return false;

    // El pixel se queda como estaba (0,0 del contacto seco): no se inventa
    // nada, solo se dice que no habra refinamiento. La plataforma sigue con
    // su estimacion por eje optico, que es la unica que hay.
    p.payload.flags         |= ALARM_FLAG_CAM_OFFLINE;
    p.payload.batteryPct     = _batteryPct;
    p.payload.dutyRemainingS = _duty.remainingSeconds(millis());

    Serial.printf("[mesh] evento %u: camara %u sin respuesta, marcado offline\n",
                  eventId, cameraId);

    return emitOwn(MSG_FIRE_ALARM, &p.payload, sizeof(p.payload));
}

bool MeshNode::sendData(const uint8_t* payload, uint8_t len, bool critical) {
    if (payload == nullptr || len < 1) return false;
    return emitOwn(MSG_DATA, payload, len, nullptr, critical);
}

bool MeshNode::sendSerial(const uint8_t* payload, uint8_t len) {
    if (payload == nullptr || len < 6) return false;
    return emitOwn(MSG_SERIAL, payload, len);
}

bool MeshNode::sendDataAck(const uint8_t* payload, uint8_t len) {
    if (payload == nullptr || len < 4) return false;
    return emitOwn(MSG_DATA_ACK, payload, len, nullptr, true);
}

bool MeshNode::sendSerialAck(const uint8_t* payload, uint8_t len) {
    if (payload == nullptr || len < 6) return false;
    return emitOwn(MSG_SERIAL_ACK, payload, len);
}

bool MeshNode::soloParaMi(const MeshHeader& hdr, const uint8_t* payload) const {
    if (!payload) return false;
    // MSG_SERIAL: destino en los bytes 3-4. MSG_SERIAL_ACK: "para" en 0-1.
    // 0xFFFF ("cualquier router") no es solo para mi: se repite.
    if (hdr.msgType == MSG_SERIAL && hdr.payloadLen >= 6) {
        return (uint16_t)(payload[3] | (payload[4] << 8)) == myId();
    }
    if ((hdr.msgType == MSG_SERIAL_ACK && hdr.payloadLen >= 6) ||
        (hdr.msgType == MSG_DATA_ACK && hdr.payloadLen >= 4)) {
        return (uint16_t)(payload[0] | (payload[1] << 8)) == myId();
    }
    return false;
}

bool MeshNode::relayPriority(const MeshHeader& hdr, const uint8_t* payload) {
    if (isEmergency(hdr.msgType) || hdr.msgType == MSG_DATA_ACK) return true;
    // 0x02 = datacore::FRAME_FLAG_CRITICAL (lib/datacore/src/selector.h)
    return hdr.msgType == MSG_DATA && payload && hdr.payloadLen >= 1 &&
           (payload[0] & 0x02u) != 0;
}

bool MeshNode::sendTelemetry(const TelemetryPayload& t) {
    return emitOwn(MSG_TELEMETRY, &t, sizeof(t));
}

bool MeshNode::sendHello(bool requestReply) {
    HelloPayload h{};
    const uint32_t now = millis();
    h.flags = requestReply ? HELLO_FLAG_REQUEST : 0;

    // Los 4 vecinos con mejor RSSI, por seleccion directa sobre los slots
    int8_t chosen[4] = { -1, -1, -1, -1 };
    for (uint8_t k = 0; k < 4; ++k) {
        int8_t best = -1;
        for (uint8_t i = 0; i < MESH_NEIGHBOR_SLOTS; ++i) {
            if (!neighborAlive(i, now)) continue;
            bool taken = false;
            for (uint8_t j = 0; j < k; ++j) if (chosen[j] == (int8_t)i) taken = true;
            if (taken) continue;
            if (best < 0 || _neighbors[i].rssi > _neighbors[best].rssi) best = (int8_t)i;
        }
        if (best < 0) break;
        chosen[k] = best;
        h.heard[k]     = _neighbors[best].nodeId;
        h.heardRssi[k] = (int8_t)_neighbors[best].rssi;
        h.heardCount++;
    }

    h.batteryPct = _batteryPct;
    h.uptimeMin  = (uint16_t)(now / 60000UL);

    // TTL 1 y, ademas, el receptor tiene prohibido repetirlo por tipo
    const uint32_t counter = takeMsgId();
    uint8_t buf[RCR_MAX_FRAME];
    const size_t len = frame::build(buf, sizeof(buf), MSG_HELLO, myId(),
                                    (uint16_t)counter, _epoch, myNodeType(),
                                    HELLO_TTL, &h, sizeof(h));
    if (len == 0) { _stats.txDropped++; _stats.txDropBuild++; return false; }

    // No se apunta en la tabla de deduplicacion: nadie repite un HELLO, asi
    // que no puede volver como eco y no hay nada que deduplicar. Gastar un
    // hueco de la tabla cada 30 s seria justo el problema que se acaba de
    // evitar en la recepcion.
    if (!enqueue(buf, len, now, false, myId(), (uint16_t)counter, _epoch, false))
        return false;
    _stats.generated++;
    return true;
}

bool MeshNode::sendAccessCmd(uint16_t targetId, uint8_t iface, uint8_t minutes) {
    // Difusion prohibida: abriria el WiFi de todos los nodos a la vez
    if (targetId == RCR_ID_BROADCAST || targetId == 0) return false;
    if (targetId == myId()) return false;      // para uno mismo esta el menu
    if (minutes > 60) minutes = 60;

    AccessCmdPayload p{};
    p.targetId = targetId;
    p.iface    = iface;
    p.minutes  = minutes;
    Serial.printf("[acceso] pidiendo al nodo %u que abra %s %u min\n",
                  targetId, remote::ifaceName(iface), minutes);
    return emitOwn(MSG_ACCESS, &p, sizeof(p));
}

bool MeshNode::sendPing() {
    PingPayload p;
    p.nonce      = (uint16_t)random(1, 0x7FFF);
    p.txPowerDbm = (int8_t)LORA_TX_POWER_DBM;
    return emitOwn(MSG_PING, &p, sizeof(p));
}

void MeshNode::sendCloudAck(uint16_t ackOrigin, uint16_t ackEventId, uint8_t status) {
    CloudAckPayload a;
    a.ackOriginId = ackOrigin;
    a.ackEventId  = ackEventId;
    a.gatewayId   = myId();
    a.status      = status;
    emitOwn(MSG_CLOUD_ACK, &a, sizeof(a));
}

// ---------------------------------------------------------------------
// Tabla de vecinos de radio
// ---------------------------------------------------------------------
void MeshNode::noteNeighbor(const MeshHeader& hdr, const RxInfo& rx, uint32_t now,
                            bool mayAllocate) {
    const uint16_t via = hdr.lastRelay;
    if (via == 0 || via == myId()) return;

    Neighbor* slot = nullptr;
    Neighbor* oldest = nullptr;
    bool existente = false;

    for (auto& n : _neighbors) {
        if (n.valid && n.nodeId == via) { slot = &n; existente = true; break; }
        if (!n.valid) { if (!slot) slot = &n; continue; }
        if (oldest == nullptr || (int32_t)(n.lastSeenMs - oldest->lastSeenMs) < 0) oldest = &n;
    }

    // Un duplicado refresca lo que ya conocemos, pero NO crea ni desaloja
    // nada. lastRelay va fuera del MIC, asi que reenviar una trama valida
    // cambiando ese campo no cuesta la clave de malla: haciendolo antes de la
    // deduplicacion se podian inventar vecinos y, con la tabla llena, echar a
    // los de verdad. El valor de cobertura que se persigue -- rssi y "cuantas
    // veces le he oido" de un vecino conocido -- se conserva entero.
    if (!existente && !mayAllocate) return;

    // Tabla llena de vecinos distintos: se sacrifica el mas antiguo
    if (slot == nullptr) slot = oldest;
    if (slot == nullptr) return;

    if (!slot->valid || slot->nodeId != via) {
        *slot = Neighbor{};
        slot->nodeId = via;
    }
    slot->lastOrigin = hdr.originId;
    slot->rssi       = rx.rssi;
    slot->snr        = rx.snr;
    if (rx.rssi > slot->bestRssi)  slot->bestRssi  = rx.rssi;
    if (rx.rssi < slot->worstRssi) slot->worstRssi = rx.rssi;
    // nodeType solo es fiable si el vecino es tambien el origen
    if (hdr.originId == via) slot->nodeType = hdr.nodeType;
    slot->hops       = hdr.hopCount;
    slot->lastSeenMs = now;
    slot->valid      = true;
    if (slot->heard < 0xFFFF) slot->heard++;
}

// ---------------------------------------------------------------------
// Frescura general: ventana anti-reenvio por origen
//
// Se aplica a TODOS los tipos de mensaje, no solo a MSG_ACCESS. La
// deduplicacion caduca a los MESH_DEDUP_LIFETIME_MS y a partir de ahi una
// grabacion del aire volvia a colar: el MIC de una grabacion es valido, asi
// que la autenticacion no distingue "autentico" de "autentico y de hace tres
// dias".
//
// Ventana deslizante al estilo IPsec, no monotonia estricta: en una malla por
// inundacion la misma trama llega por varios caminos con jitter distinto y el
// reordenamiento es lo normal, asi que exigir "mayor que el ultimo" tiraria
// tramas legitimas.
// ---------------------------------------------------------------------
bool MeshNode::freshOk(uint16_t origin, uint8_t epoch, uint16_t msgId,
                       uint32_t now) {
    FreshSeq* slot   = nullptr;
    FreshSeq* libre  = nullptr;
    FreshSeq* viejo  = nullptr;

    for (auto& f : _fresh) {
        if (f.used && f.origin == origin) { slot = &f; break; }
        if (!f.used) { if (!libre) libre = &f; continue; }
        if (viejo == nullptr || (int32_t)(f.lastMs - viejo->lastMs) < 0) viejo = &f;
    }

    auto anclar = [&](FreshSeq& f) {
        f.origin = origin;
        f.epoch  = epoch;
        f.maxId  = msgId;
        f.window = 0;
        f.lastMs = now;
        f.used   = true;
    };

    if (slot == nullptr) {
        // Primer mensaje de este origen. Se ancla y se acepta: no hay contra
        // que comparar. Desalojar el mas antiguo no es un vector de ataque
        // porque originId va cubierto por el MIC y no se puede inventar.
        FreshSeq* destino = libre ? libre : viejo;
        if (destino == nullptr) return true;      // no deberia pasar
        if (!libre) {
            Serial.printf("[mesh] tabla de frescura llena: se desaloja el nodo "
                          "%u para anclar el %u\n", destino->origin, origin);
        }
        anclar(*destino);
        return true;
    }

    // Valvula de seguridad: tras un silencio largo se vuelve a anclar. Sin
    // esto, un nodo al que se le borra la NVS entera (un chip erase reinicia
    // msglim y epoch) quedaria MUDO para sus vecinos de forma permanente.
    if ((uint32_t)(now - slot->lastMs) > FRESH_ANCHOR_TTL_MS) {
        Serial.printf("[mesh] nodo %u: %lu min en silencio, se reancla la "
                      "ventana de frescura\n", origin,
                      (unsigned long)((now - slot->lastMs) / 60000UL));
        anclar(*slot);
        return true;
    }

    // El epoch es un contador CIRCULAR de 8 bits: la resta con signo trata
    // bien la vuelta 255 -> 1, que con un entero plano habria parecido un
    // salto atras de 16 millones y habria silenciado al nodo para siempre.
    const int8_t de = (int8_t)(uint8_t)(epoch - slot->epoch);
    if (de > 0) {                 // epoch nuevo: se reancla dentro de el
        anclar(*slot);
        return true;
    }
    if (de < 0) {                 // epoch viejo: reenvio
        _stats.rxStale++;
        return false;
    }

    // Mismo epoch. Dentro de un epoch el msgId es monotono (el desbordamiento
    // es justo lo que sube el epoch), asi que se comparan sin mas.
    if (msgId > slot->maxId) {
        const uint16_t avance = (uint16_t)(msgId - slot->maxId);
        if (avance >= FRESH_WINDOW) {
            slot->window = 0;
        } else {
            slot->window <<= avance;
            slot->window |= (uint32_t)1u << (avance - 1);  // el antiguo maximo
        }
        slot->maxId  = msgId;
        slot->lastMs = now;
        return true;
    }
    if (msgId == slot->maxId) { _stats.rxStale++; return false; }

    const uint16_t atras = (uint16_t)(slot->maxId - msgId);
    if (atras > FRESH_WINDOW) { _stats.rxStale++; return false; }  // demasiado vieja
    const uint32_t bit = (uint32_t)1u << (atras - 1);
    if (slot->window & bit)   { _stats.rxStale++; return false; }  // ya vista
    slot->window |= bit;
    slot->lastMs  = now;
    return true;
}

// El comando de acceso solo se acepta si su (epoch, msgId) es MAYOR que el
// ultimo aceptado de ese mismo origen. Se mantiene ADEMAS de freshOk() a
// proposito: para abrir una interfaz de configuracion, monotonia estricta es
// mas fuerte que una ventana de 32, y los comandos de acceso son escasos y
// secuenciales, asi que no necesitan tolerar reordenamiento.
bool MeshNode::accessSeqOk(uint16_t origin, uint8_t epoch, uint16_t msgId) {
    const uint32_t seq = ((uint32_t)epoch << 16) | msgId;
    AccessSeq* slot = nullptr;
    AccessSeq* free_ = nullptr;
    for (auto& a : _accessSeq) {
        if (a.used && a.origin == origin) { slot = &a; break; }
        if (!a.used && free_ == nullptr) free_ = &a;
    }
    if (slot == nullptr) {
        // Primer comando de este origen desde el arranque: se acepta y se
        // ancla. Un reinicio del receptor reabre esta ventana, pero exige
        // que el atacante provoque el reinicio, que ya es otro nivel.
        //
        // Con la tabla LLENA se DESCARTA, no se desaloja. Antes se machacaba
        // el slot 0 ("slot = free_ ? free_ : &_accessSeq[0]") y se aceptaba la
        // trama sin comparar secuencia: bastaba con inundar desde origenes
        // inventados para tirar el ancla de un nodo legitimo y volver a poder
        // reproducirle comandos de acceso grabados. Negar es lo correcto aqui:
        // MSG_ACCESS abre interfaces de configuracion, no salva vidas.
        if (free_ == nullptr) {
            Serial.printf("[acceso] comando del nodo %u DESCARTADO: tabla "
                          "anti-reenvio llena\n", origin);
            return false;
        }
        slot = free_;
        slot->origin = origin;
        slot->seq    = seq;
        slot->used   = true;
        return true;
    }
    if (seq <= slot->seq) return false;    // reenvio o trama vieja
    slot->seq = seq;
    return true;
}

void MeshNode::noteEcho(uint16_t via) {
    const int8_t i = neighborFind(via);
    if (i >= 0 && _neighbors[i].echo < 0xFFFF) _neighbors[i].echo++;
}

int8_t MeshNode::neighborFind(uint16_t nodeId) const {
    for (uint8_t i = 0; i < MESH_NEIGHBOR_SLOTS; ++i) {
        if (_neighbors[i].valid && _neighbors[i].nodeId == nodeId) return (int8_t)i;
    }
    return -1;
}

void MeshNode::pushRxHistory(const MeshHeader& hdr, const RxInfo& rx) {
    RxEntry& e = _rxRing[_rxHead];
    e.origin  = hdr.originId;
    e.relay   = hdr.lastRelay;
    e.rssi    = rx.rssi;
    e.snr     = rx.snr;
    e.hops    = hdr.hopCount;
    e.msgType = hdr.msgType;
    e.atMs    = rx.rxTimeMs;
    _rxHead = (uint8_t)((_rxHead + 1) % MESH_RX_HISTORY);
    if (_rxCount < MESH_RX_HISTORY) _rxCount++;
}

const RxEntry& MeshNode::rxHistory(uint8_t age) const {
    // age 0 = la mas reciente
    const uint8_t n = MESH_RX_HISTORY;
    const uint8_t i = (uint8_t)((_rxHead + n - 1 - (age % n)) % n);
    return _rxRing[i];
}

PendingView MeshNode::pendingSlot(uint8_t idx) const {
    PendingView v;
    if (idx >= ALARM_PENDING_SLOTS) return v;
    const PendingAlarm& p = _pending[idx];
    v.used     = p.used;
    v.eventId  = p.payload.eventId;
    v.nextAt   = p.nextAt;
    v.attempts = p.attempts;
    v.msgType  = p.msgType;
    return v;
}

bool MeshNode::neighborAlive(uint8_t idx, uint32_t nowMs) const {
    if (idx >= MESH_NEIGHBOR_SLOTS) return false;
    const Neighbor& n = _neighbors[idx];
    return n.valid && (uint32_t)(nowMs - n.lastSeenMs) <= MESH_NEIGHBOR_LIFETIME_MS;
}

uint8_t MeshNode::neighborsHearingMe(uint32_t nowMs) const {
    uint8_t c = 0;
    for (uint8_t i = 0; i < MESH_NEIGHBOR_SLOTS; ++i) {
        if (neighborAlive(i, nowMs) && _neighbors[i].theyHearMe) c++;
    }
    return c;
}

uint8_t MeshNode::neighborCount(uint32_t nowMs) const {
    uint8_t c = 0;
    for (uint8_t i = 0; i < MESH_NEIGHBOR_SLOTS; ++i) if (neighborAlive(i, nowMs)) c++;
    return c;
}

void MeshNode::dumpNeighbors(void (*printer)(const char*)) const {
    const uint32_t now = millis();
    char line[128];
    for (uint8_t i = 0; i < MESH_NEIGHBOR_SLOTS; ++i) {
        const Neighbor& n = _neighbors[i];
        if (!n.valid) continue;
        char rev[24];
        if (n.theyHearMe) snprintf(rev, sizeof(rev), "me oye a %d", (int)n.reverseRssi);
        else              snprintf(rev, sizeof(rev), "NO consta que me oiga");
        snprintf(line, sizeof(line),
                 "  nodo %-3u  yo %4d (mej %4d peor %4d)  %s  oidos %u  "
                 "hace %lu s%s",
                 n.nodeId, (int)n.rssi, (int)n.bestRssi, (int)n.worstRssi, rev,
                 n.heard, (unsigned long)((now - n.lastSeenMs) / 1000UL),
                 neighborAlive(i, now) ? "" : "  [CAIDO]");
        printer(line);
    }
}

uint8_t MeshNode::pendingAlarms() const {
    uint8_t n = 0;
    for (const auto& p : _pending) if (p.used) n++;
    return n;
}

// ---------------------------------------------------------------------
// Bucle principal: recepcion + cola de TX + reintentos
// ---------------------------------------------------------------------

void MeshNode::loop() {
    uint8_t buf[RCR_MAX_FRAME];
    size_t len = 0;
    RxInfo rx{};

    if (Radio.poll(buf, sizeof(buf), len, rx)) {
        MeshHeader hdr;
        uint8_t payload[RCR_MAX_FRAME];
        if (frame::parse(buf, len, hdr, payload, sizeof(payload))) {
            handleFrame(buf, hdr, payload, rx);
        } else {
            _stats.rxForeign++;   // ruido, otra red o MIC invalido
        }
    }

    const uint32_t now = millis();
    // Respuesta pendiente a una peticion de presentacion
    if (_helloReplyAt != 0 && (int32_t)(now - _helloReplyAt) >= 0) {
        _helloReplyAt = 0;
        sendHello(false);          // sin peticion: no se responde a una respuesta
    }

    serviceTxQueue(now);
    serviceRetries(now);
}

void MeshNode::handleFrame(const uint8_t* raw, const MeshHeader& hdr,
                           const uint8_t* payload, const RxInfo& rx) {
    const uint32_t now = millis();

    // 1. HELLO: se atiende ANTES de la deduplicacion y no entra en la
    //    tabla. Es de un solo salto y nunca se repite, asi que no necesita
    //    deduplicacion para evitar bucles; y si entrara, con 6 nodos serian
    //    ~120 mensajes cada 10 min contra una tabla de 64 entradas: iria
    //    desalojando alarmas y telemetria todavia vigentes, con lo que la
    //    malla volveria a repetir tramas que ya habia repetido.
    if (hdr.msgType == MSG_HELLO) {
        // El HELLO no entra en la tabla de deduplicacion -- por buenas
        // razones, ver arriba -- asi que su UNICA defensa contra el reenvio es
        // la ventana de frescura. Sin ella, un HELLO con peticion grabado del
        // aire se podia reproducir indefinidamente y obligaba a la malla a
        // presentarse una y otra vez, gastando presupuesto de duty cycle.
        // El bit de peticion no se puede fabricar (va en el payload cifrado y
        // cubierto por el MIC), pero SI se puede grabar y repetir.
        if (hdr.originId != myId() &&
            !freshOk(hdr.originId, hdr.epoch, hdr.msgId, now)) {
            return;
        }
        // Calidad del enlace: aqui si puede crear ranura, la trama es nueva.
        noteNeighbor(hdr, rx, now, true);
        _stats.rxValid++;
        pushRxHistory(hdr, rx);
        if (payload && frame::payloadLenOk(hdr.msgType, hdr.payloadLen)) {
            HelloPayload h;
            memcpy(&h, payload, sizeof(h));

            // Nos piden que nos presentemos. Se contesta con retardo
            // aleatorio para que varios vecinos no colisionen todos a la
            // vez, y con un limite de cadencia para que nadie pueda
            // convertir esto en una tormenta pidiendo sin parar.
            if ((h.flags & HELLO_FLAG_REQUEST) &&
                (_lastHelloReply == 0 ||
                 (uint32_t)(now - _lastHelloReply) > 5000UL)) {
                _lastHelloReply = now;
                _helloReplyAt   = now + (uint32_t)random(150, 900);
                Serial.printf("[mesh] el nodo %u pide presentacion: "
                              "contesto en breve\n", hdr.originId);
            }
            // Si aparecemos en SU lista de vecinos, el enlace esta
            // confirmado en los dos sentidos y sabemos con que nivel nos oye.
            const int8_t slot = neighborFind(hdr.lastRelay);
            if (slot >= 0) {
                const uint8_t n = (h.heardCount > 4) ? 4 : h.heardCount;
                for (uint8_t i = 0; i < n; ++i) {
                    if (h.heard[i] == myId()) {
                        _neighbors[slot].theyHearMe  = true;
                        _neighbors[slot].reverseRssi = h.heardRssi[i];
                        break;
                    }
                }
            }
        }
        return;   // un HELLO no se repite jamas
    }

    // 2. Deduplicacion: el corazon del flooding controlado
    const DedupResult d = _dedup.observe(hdr.originId, hdr.msgId, hdr.epoch, now);

    // Calidad del enlace directo. Va DESPUES de la deduplicacion: un duplicado
    // sigue siendo informacion de cobertura de primera y refresca al vecino,
    // pero no puede crear una ranura nueva ni desalojar a nadie. Antes corria
    // antes de la dedup y con lastRelay fuera del MIC eso permitia inyectar
    // vecinos fantasma reenviando tramas validas, sin tener la clave.
    noteNeighbor(hdr, rx, now, d.isNew);

    if (!d.isNew) {
        // Nuestro propio mensaje repetido por un vecino: es la unica prueba
        // de que la red nos OYE. Nuestros msgId estan en la tabla (los mete
        // emitOwn con _dedup.remember), asi que un eco siempre entra por
        // aqui como duplicado. Antes moria en dupDropped y se perdia.
        if (hdr.originId == myId() && hdr.lastRelay != myId()) {
            _stats.echoHeard++;
            noteEcho(hdr.lastRelay);
        }
        _stats.dupDropped++;
        return;
    }

    // 3. FRESCURA. La deduplicacion solo recuerda MESH_DEDUP_LIFETIME_MS;
    //    pasado ese plazo, una trama grabada del aire volvia a entrar como
    //    nueva y con MIC valido, indefinidamente. Esto es lo que distingue
    //    "autentica" de "autentica y reciente".
    //
    //    No se aplica a nuestro propio origen: eso es un conflicto de ID y se
    //    diagnostica unas lineas mas abajo, sin actuar sobre el payload.
    if (hdr.originId != myId() &&
        !freshOk(hdr.originId, hdr.epoch, hdr.msgId, now)) {
        return;
    }

    _stats.rxValid++;
    pushRxHistory(hdr, rx);

    // Un ID repetido en dos nodos rompe la deduplicacion de forma sutil y
    // dificil de diagnosticar: mensajes ajenos que parecen propios, ecos
    // que se descartan, alarmas que se pierden. Con 6 nodos flasheados a
    // mano es un error muy facil de cometer, asi que se grita.
    // Nuestros mensajes propios siempre estan en la tabla, asi que si uno
    // con nuestro origen llega como NUEVO, hay otro nodo con nuestro ID.
    if (hdr.originId == myId()) {
        _stats.idConflicts++;
        Serial.printf("[mesh] *** CONFLICTO DE ID: otro nodo emite como %u "
                      "(msgId=%u, via %u) ***\n",
                      hdr.originId, hdr.msgId, hdr.lastRelay);
        return;   // no se repite: no propagamos la confusion
    }

    uint16_t eventId = 0;
    if ((hdr.msgType == MSG_FIRE_ALARM || hdr.msgType == MSG_ALARM_CLEAR) &&
        payload && frame::payloadLenOk(hdr.msgType, hdr.payloadLen)) {
        eventId = ((const FireAlarmPayload*)payload)->eventId;
    }
    _lastRx = { true, hdr.originId, hdr.msgId, eventId, hdr.msgType,
                hdr.hopCount, hdr.lastRelay, rx.rssi, rx.snr, now };

    // Datos genericos: se entregan al nodo de datos local (que los vuelca por
    // serie) y despues siguen el camino normal: uplink si somos router y
    // repeticion.
    bool noSubir = false;
    if ((hdr.msgType == MSG_DATA || hdr.msgType == MSG_SERIAL ||
         hdr.msgType == MSG_SERIAL_ACK || hdr.msgType == MSG_DATA_ACK) && _dataSink && payload &&
        frame::payloadLenOk(hdr.msgType, hdr.payloadLen)) {
        noSubir = _dataSink(hdr, payload, rx);
    }

    // Comando de acceso remoto. Se REPITE igual que cualquier otra trama
    // (tiene que llegar a su destinatario, que puede estar a varios saltos),
    // pero solo lo OBEDECE el nodo al que va dirigido.
    if (hdr.msgType == MSG_ACCESS && payload &&
        frame::payloadLenOk(hdr.msgType, hdr.payloadLen)) {
        AccessCmdPayload ac;
        memcpy(&ac, payload, sizeof(ac));
        if (ac.targetId == myId()) {
            if (!accessSeqOk(hdr.originId, hdr.epoch, hdr.msgId)) {
                Serial.printf("[acceso] comando del nodo %u DESCARTADO: "
                              "secuencia repetida o vieja (posible reenvio)\n",
                              hdr.originId);
            } else if (ac.minutes == 0) {
                remote::revoke("orden por LoRa");
            } else if (remote::grant(ac.iface, ac.minutes, "lora")) {
                Serial.printf("[acceso] concedido por orden del nodo %u\n",
                              hdr.originId);
            }
        }
    }

    // 2. ACK de nube dirigido a mi: resuelvo la alarma pendiente. El ACK
    //    ya ha llegado a su destino, no se propaga mas alla.
    if (hdr.msgType == MSG_CLOUD_ACK && payload &&
        frame::payloadLenOk(hdr.msgType, hdr.payloadLen)) {
        const CloudAckPayload& ack = *(const CloudAckPayload*)payload;
        if (ack.ackOriginId == myId()) {
            for (auto& p : _pending) {
                if (p.used && p.payload.eventId == ack.ackEventId) {
                    p.used = false;
                    _stats.alarmsAcked++;
                    _lastAckMs = now;
                    Serial.printf("[mesh] ACK de nube: evento %u (via router %u)\n",
                                  ack.ackEventId, ack.gatewayId);
                }
            }
            return;
        }
    }

    // 3. Nodo frontera: subir a Internet ANTES de decidir si se repite.
    //    Un mensaje con TTL agotado que llega a un router aun sirve.
    // Los fragmentos y acuses del tunel serie NO se suben: el router que es su
    // destino los recompone y sube la trama entera (serie_lora.cpp). Subirlos
    // sueltos obligaba a la plataforma a recomponer, y con dos routers a
    // recomponer mezclando fragmentos de ambos.
    // Tampoco los acuses de datos, ni los reintentos de un MSG_DATA que el
    // router ya subio (noSubir, ver datos_acuse.h).
    if (myNodeType() == NODE_TYPE_ROUTER && !noSubir &&
        hdr.msgType != MSG_SERIAL && hdr.msgType != MSG_SERIAL_ACK &&
        hdr.msgType != MSG_DATA_ACK) {
        if (_uplink) {
            const uint8_t status = _uplink(hdr, payload, rx);
            if (status == 0) {
                _stats.uplinked++;
                if (ROUTER_SENDS_CLOUD_ACK && payload &&
                    (hdr.msgType == MSG_FIRE_ALARM || hdr.msgType == MSG_ALARM_CLEAR) &&
                    frame::payloadLenOk(hdr.msgType, hdr.payloadLen)) {
                    sendCloudAck(hdr.originId,
                                 ((const FireAlarmPayload*)payload)->eventId, 0);
                }
            }
        }
    }

    // 4. Control de vida para la REPETICION (no para el uplink)
    if (hdr.ttl == 0) {
        _stats.ttlExpired++;
        return;
    }
    if (myNodeType() == NODE_TYPE_ROUTER && !ROUTER_RELAYS_MESH) return;
    if (_noRelay) return;
    if (soloParaMi(hdr, payload)) return;

    // 5. Flooding: programar la repeticion con jitter anticolision
    scheduleRelay(raw, hdr, relayPriority(hdr, payload));
}

void MeshNode::scheduleRelay(const uint8_t* raw, const MeshHeader& hdr, bool priority) {
    uint8_t buf[RCR_MAX_FRAME];
    const size_t len = sizeof(MeshHeader) + hdr.payloadLen + RCR_MIC_LEN;
    if (len > sizeof(buf)) return;

    memcpy(buf, raw, len);
    frame::prepareRelay(buf, myId());   // ttl--, hopCount++, lastRelay = yo

    const uint32_t jit = random(MESH_RELAY_JITTER_MIN_MS, MESH_RELAY_JITTER_MAX_MS + 1);
    // El epoch del ORIGEN, no el nuestro: la clave de deduplicacion tiene que
    // ser la del mensaje que repetimos, o la supresion gossip no lo encuentra.
    enqueue(buf, len, millis() + jit, true, hdr.originId, hdr.msgId, hdr.epoch,
            priority);
}

// ---------------------------------------------------------------------
// Vaciado de la cola de TX
// ---------------------------------------------------------------------

void MeshNode::serviceTxQueue(uint32_t now) {
    if (Radio.txBusy()) return;   // solo una transmision en el aire a la vez

    for (auto& slot : _txq) {
        if (!slot.used) continue;
        if ((int32_t)(now - slot.dueAt) < 0) continue;

        // Supresion gossip: si varios vecinos ya repitieron este mensaje
        // mientras esperabamos nuestro jitter, nuestra repeticion sobra.
        if (slot.isRelay &&
            _dedup.seenCount(slot.origin, slot.msgId, slot.epoch, now) >=
                MESH_RELAY_SUPPRESS_COUNT + 1) {
            slot.used = false;
            _stats.relaySuppressed++;
            continue;
        }

        const uint32_t air = DutyCycleGuard::airtimeMs(slot.len);
        if (slot.priority) {
            if (!_duty.allows(air, now)) {
                // El limite legal es absoluto. Conservamos la emergencia en
                // cola y la reintentamos cuando expire el aire mas antiguo.
                const uint32_t wait = _duty.nextAllowedInMs(air, now);
                if (wait == UINT32_MAX) {
                    slot.used = false;
                    _stats.txDropped++;
                    _stats.txDropDuty++;
                    _duty.countBlocked();
                } else {
                    slot.dueAt = now + wait;
                }
                continue;
            }
        } else if (!_duty.allowsRoutine(air, now)) {
            // Telemetria, salud, bateria y ping no consumen la reserva de
            // emergencia. Se descartan y se regeneraran en su siguiente ciclo.
            slot.used = false;
            _stats.txDropped++;
            _stats.txDropDuty++;
            _duty.countBlocked();
            continue;
        }

        if (Settings.v.useLbt) {
            if (Radio.channelBusy()) {
                if (++slot.lbtRetries >= MESH_LBT_MAX_RETRIES) {
                    // Agotados los reintentos se emite IGUALMENTE, sea o no
                    // emergencia. Descartar aqui convertia un canal ocupado
                    // (o un CAD averiado) en un nodo mudo, que es un fallo
                    // mucho peor que una colision.
                    _stats.txDropLbt++;   // se cuenta, pero no se descarta
                } else {
                    slot.dueAt = now + random(MESH_RELAY_JITTER_MIN_MS * 2,
                                              MESH_RELAY_JITTER_MAX_MS * 2);
                    continue;
                }
            }
        }

        if (!Radio.startTx(slot.buf, slot.len)) {
            // Antes esto era un "continue" a secas: si startTx fallaba
            // siempre (radio caida), la trama se quedaba en la cola PARA
            // SIEMPRE, reintentandose en cada vuelta, bloqueando el hueco y
            // sin dejar rastro. Ahora se reintenta un numero acotado de
            // veces y se descarta contandolo.
            if (++slot.txFails >= 5) {
                slot.used = false;
                _stats.txDropped++;
                _stats.txDropRadio++;
                Serial.printf("[mesh] trama descartada: la radio no acepta "
                              "transmitir (msgId=%u)\n", slot.msgId);
            } else {
                slot.dueAt = now + 50;
            }
            continue;
        }

        _duty.record(air, now);
        Radio.txAirMs += air;   // acumulado desde el arranque (el campo estaba muerto)
        if (slot.isRelay) _stats.relayed++;
        slot.used = false;
        break;   // el aire es nuestro hasta que termine la TX
    }
}

// ---------------------------------------------------------------------
// Reintentos de alarmas propias hasta el ACK de un router
// ---------------------------------------------------------------------

void MeshNode::serviceRetries(uint32_t now) {
    for (auto& p : _pending) {
        if (!p.used || p.attempts >= ALARM_MAX_ATTEMPTS) continue;
        if ((int32_t)(now - p.nextAt) < 0) continue;

        // Cada reintento viaja con un msgId NUEVO (si no, la deduplicacion
        // de los vecinos lo tiraria) pero con el MISMO eventId, que es la
        // clave con la que deduplica la plataforma.
        p.payload.attempt++;
        p.payload.dutyRemainingS = _duty.remainingSeconds(now);
        emitOwn(p.msgType, &p.payload, sizeof(p.payload));
        _stats.alarmRetries++;
        p.attempts++;
        p.nextAt = now + (uint32_t)ALARM_RETRY_BASE_MS * p.attempts;
    }
}
