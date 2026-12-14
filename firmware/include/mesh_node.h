#pragma once
#include <stdint.h>
#include "config.h"
#include "mesh_frame.h"
#include "dedup_table.h"
#include "duty_cycle.h"
#include "settings.h"

// =====================================================================
// Motor del protocolo RCR
//
// Todo lo que hace un nodo de la red, sea camara, repetidor o router:
//   - genera mensajes propios con msgId persistente
//   - deduplica, decrementa TTL y repite lo ajeno (flooding controlado)
//   - respeta el duty cycle y hace LBT antes de emitir
//   - reintenta sus propias alarmas hasta recibir el ACK de un router
//   - entrega a Internet lo que reciba, si es un nodo frontera
//
// Ninguna operacion bloquea: la cola de TX programa cada envio con un
// instante objetivo (jitter incluido) y el loop la va vaciando.
// =====================================================================

// Devuelve 0 si el dato quedo publicado en la nube, 1 si solo se encolo
// localmente por falta de red. Solo se ACKea el caso 0.
typedef uint8_t (*UplinkFn)(const MeshHeader& hdr, const uint8_t* payload, const RxInfo& rx);
// Recibe cada MSG_DATA, MSG_SERIAL o acuse nuevo y autenticado, de cualquier
// origen (ver DataNode). Devuelve true si la trama ya esta atendida y un
// router NO debe subirla (un reintento de un MSG_DATA ya subido).
typedef bool (*DataSinkFn)(const MeshHeader& hdr, const uint8_t* payload, const RxInfo& rx);

struct MeshStats {
    uint32_t rxValid        = 0;  // tramas RCR autenticadas
    uint32_t rxForeign      = 0;  // ruido, otra red o MIC invalido
    uint32_t dupDropped     = 0;
    uint32_t relayed        = 0;
    uint32_t relaySuppressed= 0;  // canceladas porque ya repitieron otros
    uint32_t ttlExpired     = 0;
    uint32_t generated      = 0;  // mensajes propios
    uint32_t alarmsAcked    = 0;
    uint32_t alarmRetries   = 0;
    uint32_t uplinked       = 0;
    // Suma de txDropQueue + txDropDuty + txDropBuild + txDropRadio +
    // txEvicted. NO incluye txDropLbt: esa trama se emite igualmente tras
    // agotar los reintentos de escucha, asi que no es un descarte.
    uint32_t txDropped      = 0;
    // Un solo contador tapaba cuatro averias con cuatro soluciones distintas
    uint32_t txDropQueue    = 0;  // cola de TX llena: la red esta saturada
    uint32_t txDropDuty     = 0;  // sin presupuesto ordinario/total
    uint32_t txDropLbt      = 0;  // canal ocupado tras agotar los reintentos
    uint32_t txDropBuild    = 0;  // frame::build() sin sitio: error de programa
    uint32_t txDropRadio    = 0;  // la radio no acepta transmitir
    uint32_t txEvicted      = 0;  // relay desalojado para meter una emergencia
    uint32_t dutyOverrides  = 0;  // legado: siempre 0 en firmware conforme
    uint32_t idConflicts    = 0;  // otro nodo emitiendo con NUESTRO NODE_ID
    // Escrituras fallidas de los contadores anti-reuso en NVS. Cualquier
    // valor distinto de 0 significa que este nodo no puede garantizar la
    // unicidad de sus msgId y no debe estar en servicio.
    uint32_t nvsWriteFails  = 0;
    // Tramas autenticas pero VIEJAS: MIC valido y fuera de la ventana de
    // frescura de su origen. Es el contador de reenvios; si sube en campo sin
    // que nadie este haciendo pruebas, alguien esta reproduciendo trafico.
    uint32_t rxStale        = 0;
    // Ecos de mensajes propios oidos de vuelta. Es el UNICO dato que
    // demuestra que la red nos oye: se puede tener RSSI excelente de
    // entrada y estar aislado de salida sin que nada lo delate hasta que
    // falla el ACK de una alarma real.
    uint32_t echoHeard      = 0;
};

// Enlace de radio directo. La clave es lastRelay, NO originId: un vecino
// es quien hemos demodulado nosotros, este o no el mensaje originado en el.
// Esto es lo que importa para decidir donde poner un poste.
struct Neighbor {
    uint16_t nodeId     = 0;   // quien emitio la senal que hemos oido
    uint16_t lastOrigin = 0;   // origen del ultimo mensaje que nos trajo
    float    rssi       = 0;   // del ultimo paquete oido
    float    snr        = 0;
    float    bestRssi   = -200;// mejor de la ventana
    float    worstRssi  = 200; // peor de la ventana. Con mejor+peor se distingue
                               // un enlace que se degrado de uno que oscila de
                               // uno que nunca fue bueno: es lo que decide donde
                               // se pone un poste.
    uint16_t heard      = 0;   // paquetes oidos de este vecino
    uint16_t echo       = 0;   // mensajes MIOS que este vecino ha repetido:
                               // prueba de que el enlace funciona de SALIDA
    bool     theyHearMe = false;// nos hemos visto en SU lista de vecinos
    int8_t   reverseRssi= 0;   // con que RSSI dice el vecino que nos oye.
                               // Un enlace puede ser bueno de ida y malo de
                               // vuelta (antenas, obstaculos, potencia): sin
                               // esto no hay forma de saberlo.
    uint8_t  nodeType   = 0;
    uint8_t  hops       = 0;   // saltos que llevaba el ultimo mensaje
    uint32_t lastSeenMs = 0;
    bool     valid      = false;
};

// Vista de solo lectura de una alarma pendiente de ACK. Sin esto la
// pantalla dice "pendientes 2" y no CUAL esta atascada ni cuando reintenta.
struct PendingView {
    uint16_t eventId  = 0;
    uint32_t nextAt   = 0;
    uint8_t  attempts = 0;
    uint8_t  msgType  = 0;
    bool     used     = false;
};

// Una recepcion del historial. El anillo permite dibujar la evolucion del
// RSSI durante una caminata de cobertura, que es justo lo que no se puede
// ver con un unico valor instantaneo.
struct RxEntry {
    uint16_t origin   = 0;
    uint16_t relay    = 0;
    float    rssi     = 0;
    float    snr      = 0;
    uint8_t  hops     = 0;
    uint8_t  msgType  = 0;
    uint32_t atMs     = 0;
};

struct LastRx {
    bool     valid    = false;
    uint16_t originId = 0;
    uint16_t msgId    = 0;
    uint16_t eventId  = 0;
    uint8_t  msgType  = 0;
    uint8_t  hops     = 0;
    uint16_t lastRelay= 0;
    float    rssi     = 0;
    float    snr      = 0;
    uint32_t atMs     = 0;
};

class MeshNode {
public:
    void begin();
    void loop();

    // --- Generacion de mensajes propios ---
    // Devuelve el eventId asignado, o 0 si no se pudo encolar.
    uint16_t raiseAlarm(uint8_t cameraId, uint8_t alarmType,
                        uint16_t pixelX, uint16_t pixelY,
                        int16_t maxTempDeciC, uint8_t flags);
    bool sendAlarmClear(uint8_t cameraId, uint16_t eventId);

    // Refina una alarma ya emitida con el pixel y la temperatura reales
    // leidos de la camara (ISAPI/RS-485). Viaja con el MISMO eventId y el
    // flag ALARM_FLAG_ENRICHED: la plataforma actualiza el evento en vez
    // de crear otro. Los reintentos pendientes pasan a llevar el dato bueno.
    bool enrichAlarm(uint8_t cameraId, uint16_t eventId,
                     uint16_t pixelX, uint16_t pixelY, int16_t maxTempDeciC);
    // El contrario: la camara no ha contestado. Reemite el MISMO evento con
    // ALARM_FLAG_CAM_OFFLINE para que la central sepa que no va a llegar
    // ningun refinamiento, en vez de esperarlo indefinidamente.
    bool markCameraOffline(uint8_t cameraId, uint16_t eventId);
    bool sendTelemetry(const TelemetryPayload& t);
    bool sendPing();

    // Anuncio de vecindad. Un solo salto, nunca se repite: ver MSG_HELLO en
    // mesh_frame.h. Es lo que permite que dos nodos se vean en segundos en
    // lugar de esperar al siguiente latido de telemetria.
    //
    // requestReply = true pide a los vecinos que contesten en el momento:
    // es el "conectar este nodo a la red" de puesta en marcha.
    bool sendHello(bool requestReply = false);

    // Ordena a OTRO nodo abrir (o cerrar) su interfaz de configuracion.
    // targetId no puede ser difusion: ver el porque en mesh_frame.h.
    bool sendAccessCmd(uint16_t targetId, uint8_t iface, uint8_t minutes);

    // Cuantos vecinos han confirmado que nos oyen (aparecemos en su HELLO)
    uint8_t neighborsHearingMe(uint32_t nowMs) const;

    // Un nodo dormido (el collar) no repite: duerme entre ciclos, asi que no
    // puede ser el repetidor de nadie. Por defecto se repite.
    void setRelay(bool on) { _noRelay = !on; }

    void setUplink(UplinkFn fn) { _uplink = fn; }
    void setDataSink(DataSinkFn fn) { _dataSink = fn; }

    // Trama de datos genericos ya codificada por el seleccionador de
    // lib/datacore. critical = puede usar la reserva de emergencias del duty
    // cycle; si no, solo el presupuesto ordinario.
    bool sendData(const uint8_t* payload, uint8_t len, bool critical);

    // Un fragmento del tunel serie (serie_lora.h). Trafico ordinario: no usa
    // la reserva de emergencias.
    bool sendSerial(const uint8_t* payload, uint8_t len);
    bool sendSerialAck(const uint8_t* payload, uint8_t len);
    // Acuse de un MSG_DATA (datos_acuse.h). Prioritario, como MSG_CLOUD_ACK:
    // perderlo cuesta un reintento entero del origen.
    bool sendDataAck(const uint8_t* payload, uint8_t len);

    // Estado que el main comparte con el motor (bateria para los payloads)
    void    setBattery(uint8_t pct) { _batteryPct = pct; }
    uint8_t alarmMask() const { return _alarmMask; }

    // --- Estado para la OLED, la consola y la telemetria ---
    const MeshStats& stats() const { return _stats; }
    // true si algun contador anti-reuso no se ha podido persistir. Un nodo
    // asi no garantiza la unicidad de sus msgId y no debe estar en servicio.
    bool idsUnsafe() const { return _idsUnsafe; }
    const LastRx&    lastRx() const { return _lastRx; }
    DedupTable&      dedup() { return _dedup; }
    DutyCycleGuard&  duty()  { return _duty; }
    uint8_t          pendingAlarms() const;

    // --- Vecinos de radio (para la OLED y la consola) ---
    // Se actualiza con TODA trama valida, duplicados incluidos: oir el
    // mismo mensaje repetido por otro vecino es justo la informacion que
    // interesa para saber quien nos cubre.
    uint8_t         neighborCount(uint32_t nowMs) const;
    const Neighbor& neighborSlot(uint8_t idx) const { return _neighbors[idx]; }
    static constexpr uint8_t neighborSlots() { return MESH_NEIGHBOR_SLOTS; }
    bool            neighborAlive(uint8_t idx, uint32_t nowMs) const;
    int8_t          neighborFind(uint16_t nodeId) const;
    void            dumpNeighbors(void (*printer)(const char*)) const;
    uint32_t         lastAckMs() const { return _lastAckMs; }
    uint16_t         queueDepth() const;
    // OJO: nextMsgId() solo MIRA, no consume. Sirve para diagnostico.
    // Quien vaya a EMITIR algo con un msgId tiene que llamar a reserveMsgId(),
    // o publicara con el id que consumira la siguiente trama de malla.
    uint16_t         nextMsgId() const { return _msgId; }
    uint16_t         reserveMsgId() { return takeMsgId(); }
    uint8_t          epoch() const { return _epoch; }

    // Alarmas pendientes de ACK, slot a slot
    PendingView      pendingSlot(uint8_t idx) const;

    // Historial de recepciones, 0 = la mas reciente
    uint8_t          rxHistoryCount() const { return _rxCount; }
    const RxEntry&   rxHistory(uint8_t age) const;
    static constexpr uint8_t rxHistorySlots() { return MESH_RX_HISTORY; }

    // Trafico que la red considera emergencia: se emite siempre. El ACK
    // entra porque es lo que corta los reintentos del origen; perderlo
    // cuesta mucho mas aire que emitirlo.
    static constexpr bool isEmergency(uint8_t msgType) {
        return msgType == MSG_FIRE_ALARM || msgType == MSG_CLOUD_ACK;
    }

    // Identidad y rol salen de NVS: el mismo binario ejecuta los tres roles.
    uint16_t myId() const { return Settings.v.nodeId; }
    uint8_t  myNodeType() const { return Settings.role(); }

private:
    struct TxSlot {
        uint8_t  buf[RCR_MAX_FRAME];
        uint8_t  len;
        uint32_t dueAt;
        uint16_t origin;
        uint16_t msgId;
        uint8_t  epoch;        // parte de la clave de deduplicacion
        uint8_t  lbtRetries;
        uint8_t  txFails;      // intentos fallidos de entregar a la radio
        bool     used;
        bool     isRelay;
        bool     priority;   // emergencia: ni el duty cycle ni el LBT la callan
    };

    struct PendingAlarm {
        FireAlarmPayload payload;
        uint32_t nextAt;
        uint8_t  attempts;
        uint8_t  msgType;   // MSG_FIRE_ALARM o MSG_ALARM_CLEAR
        bool     used;
    };

    // raw: trama completa tal como llego del aire (se relaya modificando
    // solo los campos mutables, sin volver a cifrar ni recalcular el MIC).
    void handleFrame(const uint8_t* raw, const MeshHeader& hdr,
                     const uint8_t* payload, const RxInfo& rx);
    // mayAllocate: solo una trama NUEVA puede crear o desalojar una ranura de
    // vecino. Un duplicado refresca la calidad de enlace de un vecino que ya
    // conocemos, pero no puede inventarse uno: lastRelay va FUERA del MIC, asi
    // que cualquiera puede reenviar una trama valida cambiando ese campo, y
    // haciendolo antes de la deduplicacion se podian inyectar vecinos fantasma
    // -- y desalojar a los de verdad -- sin tener la clave de malla.
    void noteNeighbor(const MeshHeader& hdr, const RxInfo& rx, uint32_t now,
                      bool mayAllocate);
    void noteEcho(uint16_t via);
    bool accessSeqOk(uint16_t origin, uint8_t epoch, uint16_t msgId);

    // Control de FRESCURA general, para todos los tipos de mensaje.
    //
    // La deduplicacion solo cubre lo visto en los ultimos
    // MESH_DEDUP_LIFETIME_MS: pasado ese plazo, una trama grabada del aire se
    // aceptaba otra vez como autentica, indefinidamente. El MIC no ayuda aqui,
    // porque una grabacion lleva un MIC perfectamente valido.
    //
    // Ventana deslizante por origen, al estilo de la anti-reenvio de IPsec: se
    // guarda el msgId mas alto aceptado de su epoch y un mapa de bits de los
    // 32 anteriores. Hace falta la ventana y no un simple "mayor que el
    // ultimo": en una malla por inundacion la misma trama llega por varios
    // caminos y el reordenamiento es normal, asi que exigir monotonia estricta
    // tiraria tramas legitimas.
    bool freshOk(uint16_t origin, uint8_t epoch, uint16_t msgId, uint32_t now);
    void pushRxHistory(const MeshHeader& hdr, const RxInfo& rx);
    void serviceTxQueue(uint32_t now);
    void serviceRetries(uint32_t now);
    void scheduleRelay(const uint8_t* raw, const MeshHeader& hdr, bool priority);
    void loadCounters();

    // Reservan un bloque NUEVO de ids y lo persisten ANTES de consumirlo.
    // Se llaman al arrancar y al agotar el bloque en curso.
    void reserveMsgBlock();
    void reserveEventBlock();

    // Se pone si alguna escritura de los contadores en NVS falla. Es un flag
    // propio y pegajoso: una vez que no se ha podido persistir un limite, no
    // hay forma de volver a garantizar la unicidad hasta reiniciar con una
    // NVS sana.
    void markIdsUnsafe(const char* clave);
    bool _idsUnsafe = false;
    bool _noRelay   = false;

    bool enqueue(const uint8_t* frameBuf, size_t len, uint32_t dueAt,
                 bool isRelay, uint16_t origin, uint16_t msgId, uint8_t epoch,
                 bool priority);
    void cancelRelay(uint16_t origin, uint16_t msgId);

    bool emitOwn(uint8_t msgType, const void* payload, uint8_t payloadLen,
                 uint16_t* outMsgId = nullptr, bool forcePriority = false);
    // Prioridad de una trama ajena al repetirla: por tipo, y en MSG_DATA por
    // el flag CRITICAL del payload (que el repetidor ya ha descifrado).
    static bool relayPriority(const MeshHeader& hdr, const uint8_t* payload);
    // Trama del tunel serie dirigida SOLO a este nodo: se consume y no se
    // repite. Repetirla gastaba aire del destino y pisaba el fragmento
    // siguiente del origen.
    bool soloParaMi(const MeshHeader& hdr, const uint8_t* payload) const;
    void sendCloudAck(uint16_t ackOrigin, uint16_t ackEventId, uint8_t status);

    uint16_t takeMsgId();
    uint16_t takeEventId();

    DedupTable     _dedup;
    DutyCycleGuard _duty;
    TxSlot         _txq[MESH_TX_QUEUE_SLOTS] = {};
    PendingAlarm   _pending[ALARM_PENDING_SLOTS] = {};
    MeshStats      _stats;
    LastRx         _lastRx;
    Neighbor       _neighbors[MESH_NEIGHBOR_SLOTS];
    RxEntry        _rxRing[MESH_RX_HISTORY];
    uint8_t        _rxHead  = 0;
    uint8_t        _rxCount = 0;

    // Ultimo comando de acceso aceptado por origen, como contador monotono
    // de 24 bits (epoch<<16 | msgId). Es la defensa contra reenvio: la tabla
    // de deduplicacion solo recuerda 10 minutos.
    struct AccessSeq { uint16_t origin; uint32_t seq; bool used; };
    // 8 y no 4: ahora que la tabla llena DESCARTA en lugar de desalojar, su
    // tamano decide cuantos origenes legitimos caben antes de empezar a negar
    // comandos de acceso. El despliegue objetivo son 6 nodos, asi que 8 cubre
    // la red entera. Son 8 bytes por entrada: +32 bytes de RAM.
    AccessSeq      _accessSeq[8] = {};

    // Ventana anti-reenvio general. El epoch se compara como contador
    // CIRCULAR con aritmetica de 8 bits con signo, no como parte de un entero
    // plano: cuando da la vuelta (255 -> 1) un entero plano daria un salto
    // hacia atras enorme y los vecinos silenciarian a ese nodo para siempre.
    //
    // Los origenes no se pueden inventar -- originId va cubierto por el MIC --
    // asi que esta tabla solo la pueden llenar nodos que existen o existieron
    // de verdad. Por eso 16 ranuras sobran para la red objetivo y por eso el
    // desalojo del mas antiguo no es un vector de ataque.
    struct FreshSeq {
        uint16_t origin = 0;
        uint8_t  epoch  = 0;
        uint16_t maxId  = 0;
        uint32_t window = 0;    // bit k-1 = "visto maxId - k"
        uint32_t lastMs = 0;
        bool     used   = false;
    };
    static constexpr uint8_t  FRESH_SLOTS  = 16;
    static constexpr uint8_t  FRESH_WINDOW = 32;   // bits utiles de 'window'
    // Tras este silencio se vuelve a anclar el origen. Es la valvula que evita
    // dejar mudo para siempre a un nodo cuya NVS se ha borrado del todo (un
    // chip erase reinicia msglim y epoch). La telemetria va como maximo cada
    // 5 min, asi que un nodo vivo nunca cumple este plazo.
    static constexpr uint32_t FRESH_ANCHOR_TTL_MS = 30UL * 60UL * 1000UL;
    FreshSeq       _fresh[FRESH_SLOTS] = {};

    UplinkFn       _uplink    = nullptr;
    DataSinkFn     _dataSink  = nullptr;
    uint32_t       _lastAckMs = 0;
    uint32_t       _helloReplyAt   = 0;  // respuesta a un HELLO con peticion
    uint32_t       _lastHelloReply = 0;  // limite de cadencia de respuestas
    uint8_t        _alarmMask = 0;   // bit i = camara i+1 en alarma ahora mismo
    uint8_t        _batteryPct = 100;

    // Contadores reservados por bloques en NVS: sobreviven a los
    // reinicios sin castigar la flash en cada mensaje.
    uint16_t _msgId        = 1;
    uint16_t _msgIdLimit   = 1;
    uint8_t  _epoch        = 0;
    uint16_t _eventId      = 1;
    uint16_t _eventIdLimit = 1;
};

extern MeshNode Mesh;
