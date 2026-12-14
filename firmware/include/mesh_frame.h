#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// PROTOCOLO RCR v1 - formato de trama
//
// Todo viaja como bytes crudos (structs packed, little-endian). Nunca
// como String: cada byte cuesta airtime y bateria.
//
//   +--------------------+-------------------------+---------+
//   | MeshHeader (14 B)  | Payload cifrado (N B)   | MIC 4 B |
//   +--------------------+-------------------------+---------+
//
// El header viaja EN CLARO (los nodos intermedios necesitan leer TTL y
// MsgID sin conocer la clave de aplicacion). El payload va cifrado con
// AES-128-CTR y toda la trama va autenticada con un MIC AES-CMAC
// truncado a 4 bytes: sin la clave no se puede inyectar una falsa
// alarma de incendio en la red.
//
// El MIC NO cubre ttl / hopCount / lastRelay porque cambian en cada
// salto. Si cubriera esos campos, cada repetidor tendria que recalcular
// el MIC y un atacante sin clave podria falsificar igualmente el resto.
// =====================================================================

#define RCR_MAGIC        0xA7u
// v2: FireAlarmPayload y TelemetryPayload crecieron con dutyRemainingS.
// Se sube la version a proposito: un nodo con firmware v1 rechazara estas
// tramas en lugar de malinterpretar los bytes. TODOS los nodos de una red
// tienen que llevar la misma version.
// v3: TelemetryPayload lleva accessState. Sin ese byte, un nodo con la
// interfaz de configuracion abierta se ve en la plataforma EXACTAMENTE igual
// que uno sano, y un ataque por reenvio del comando de acceso seria
// silencioso. Un dato de seguridad que solo existe en el puerto serie de un
// poste no existe.
#define RCR_VERSION      0x03u
#define RCR_MAX_FRAME    64
#define RCR_MIC_LEN      4
#define RCR_ID_BROADCAST 0xFFFFu

// --- Tipos de mensaje -------------------------------------------------
enum MsgType : uint8_t {
    MSG_FIRE_ALARM   = 1,  // Alarma de incendio de una camara termica
    MSG_ALARM_CLEAR  = 2,  // La camara ha rearmado (relé abierto)
    MSG_TELEMETRY    = 3,  // Latido periodico: bateria, estado, enlaces
    MSG_CLOUD_ACK    = 4,  // Un router confirma que el evento llego a Internet
    MSG_PING         = 5,  // Prueba de cobertura en campo
    MSG_HELLO        = 6,  // Descubrimiento de vecindad, UN SOLO SALTO
    MSG_ACCESS       = 7,  // Abrir/cerrar acceso de configuracion en un nodo
    // Datos genericos de canales (lib/datacore): [flags][canal][tipo][valor]...
    // No cambia RCR_VERSION: no altera ningun payload existente, y un nodo
    // v3 anterior lo repite como cualquier tipo que no conoce.
    MSG_DATA         = 8,
    // Trama transparente de un puerto serie del nodo (RS-485), fragmentada:
    // [puerto][seq][indice<<4|total][datos]. Ver include/serie_lora.h.
    // Para equipos cuyo protocolo aun no tiene driver (la camara): se
    // transporta tal cual y se interpreta en destino. Mismo razonamiento que
    // MSG_DATA para no subir RCR_VERSION.
    MSG_SERIAL       = 9,
    // Acuse selectivo de MSG_SERIAL, del destino al origen:
    // [para 2B][puerto][seq][total][mascara]. Ver include/serie_lora.h.
    MSG_SERIAL_ACK   = 10,
    // Acuse de un MSG_DATA con FRAME_ID, del router al origen:
    // [para 2B][FRAME_ID 2B]. Ver include/datos_acuse.h.
    MSG_DATA_ACK     = 11,
};

// --- Tipo de nodo (coincide con ROLE_* de config.h) -------------------
enum NodeType : uint8_t {
    NODE_TYPE_CAMERA   = 0,
    NODE_TYPE_REPEATER = 1,
    NODE_TYPE_ROUTER   = 2,
};

// --- Motivo de la alarma ---------------------------------------------
enum AlarmType : uint8_t {
    ALARM_FIRE       = 1,  // Deteccion de fuego por IA de la camara
    ALARM_TEMP_HIGH  = 2,  // Umbral de temperatura superado
    ALARM_TAMPER     = 3,  // Sabotaje / perdida de camara
    ALARM_TEST       = 4,  // Disparada a mano (boton PRG o consola serie)
};

// --- Flags del payload de alarma -------------------------------------
#define ALARM_FLAG_ACTIVE      0x01u  // 1 = alarma activa, 0 = ya rearmada
#define ALARM_FLAG_CAM_OFFLINE 0x02u  // La camara no responde
#define ALARM_FLAG_LOW_BATT    0x04u
#define ALARM_FLAG_SIMULATED   0x08u  // Evento de prueba: la plataforma NO avisa a emergencias
#define ALARM_FLAG_DUTY_OVERRIDE 0x10u // reservado para diagnostico de firmware legado
#define ALARM_FLAG_ENRICHED    0x20u  // pixelX/Y y temperatura vienen de la camara
                                      // (ISAPI/RS-485), no del simple contacto seco

// =====================================================================
// Cabecera
// =====================================================================
struct __attribute__((packed)) MeshHeader {
    uint8_t  magic;      // RCR_MAGIC: descarta trafico ajeno antes de gastar CPU
    uint8_t  version;    // RCR_VERSION
    uint8_t  msgType;    // MsgType
    uint8_t  ttl;        // [mutable] saltos restantes
    uint8_t  hopCount;   // [mutable] saltos recorridos (diagnostico de ruta)
    uint16_t lastRelay;  // [mutable] ultimo nodo que lo repitio
    uint16_t originId;   // Nodo que genero el mensaje
    uint16_t msgId;      // Contador por nodo, reservado en bloques persistidos
                         // ANTES de usarse: no se repite ni tras un reinicio
    uint8_t  epoch;      // Se incrementa cada vez que msgId desborda. La terna
                         // (originId, msgId, epoch) es a la vez la clave de
                         // deduplicacion y la base del nonce de AES-CTR, y va
                         // cubierta por el MIC (ver buildCanonical).
    uint8_t  nodeType;   // NodeType del origen
    uint8_t  payloadLen;
};
static_assert(sizeof(MeshHeader) == 14, "MeshHeader debe ocupar 14 bytes");

// =====================================================================
// Payloads
// =====================================================================

// MSG_FIRE_ALARM / MSG_ALARM_CLEAR
struct __attribute__((packed)) FireAlarmPayload {
    uint16_t eventId;      // Identifica el EVENTO fisico. Se mantiene entre
                           // reintentos (que si cambian de msgId) y es la
                           // clave con la que deduplica la plataforma
                           // cuando los dos routers suben lo mismo.
    uint8_t  cameraId;     // 1..CAMERA_COUNT (que camara del poste)
    uint8_t  alarmType;    // AlarmType
    uint16_t pixelX;       // Coordenada del foco en la matriz termica
    uint16_t pixelY;
    int16_t  maxTempDeciC; // Temperatura maxima en decimas de grado (875 = 87.5 C)
    uint8_t  batteryPct;
    uint8_t  flags;        // ALARM_FLAG_*
    uint8_t  attempt;      // 0 = primer envio, 1..N = reintentos sin ACK
    uint16_t dutyRemainingS;// Segundos de aire que le quedan al nodo en la
                           // ventana de una hora. 0 = la alarma queda en cola.
};
static_assert(sizeof(FireAlarmPayload) == 15, "FireAlarmPayload debe ocupar 15 bytes");

// MSG_TELEMETRY
struct __attribute__((packed)) TelemetryPayload {
    uint8_t  batteryPct;
    uint16_t batteryMv;
    uint8_t  cameraOnlineMask; // bit0 = camara 1 presente
    uint8_t  cameraAlarmMask;  // bit0 = camara 1 en alarma ahora mismo
    int8_t   lastRssiDbm;      // Calidad del ultimo vecino oido
    uint16_t uptimeMin;
    uint16_t rxCount;          // Tramas validas recibidas (se satura en 65535)
    uint8_t  dutyPermille;     // Uso del duty cycle x10 (25 = 2.5%)
    uint8_t  resetReason;      // esp_reset_reason(): detecta cuelgues en campo
    uint16_t dutyRemainingS;   // Aire restante en la ventana de una hora.
                               // La central lo vigila: un nodo a 0 solo podra
                               // emitir emergencias, no salud ni bateria.
    // Interfaz de configuracion abierta, empaquetada en un byte:
    //   bits 0-1  interfaz (0 ninguna, 1 AP, 2 WiFi cliente, 3 BLE)
    //   bits 2-7  minutos restantes, 0..63
    // La central debe alarmar si un nodo declara acceso abierto sin una
    // intervencion programada: es la unica forma de detectar que alguien ha
    // abierto la puerta de un poste desde el aire.
    uint8_t  accessState;
};
static_assert(sizeof(TelemetryPayload) == 15, "TelemetryPayload debe ocupar 15 bytes");

// MSG_CLOUD_ACK
struct __attribute__((packed)) CloudAckPayload {
    uint16_t ackOriginId;  // Nodo cuyo evento se confirma
    uint16_t ackEventId;
    uint16_t gatewayId;    // Router que lo subio (1 o 2: sirve de traza)
    uint8_t  status;       // 0 = OK en la nube, 1 = encolado sin red
};
static_assert(sizeof(CloudAckPayload) == 7, "CloudAckPayload debe ocupar 7 bytes");

// MSG_HELLO - descubrimiento de vecinos
//
// Por que existe: la tabla de vecinos solo se llena cuando llega una trama,
// y el unico trafico periodico era la telemetria cada 5 minutos. Un nodo
// recien encendido tardaba hasta 5 min en enterarse de con quien habla.
//
// Por que NO se repite: un HELLO describe VECINDAD DIRECTA. Si se propagara
// por la malla, ademas de ser mentira (un nodo a tres saltos no es vecino),
// con 6 nodos costaria 2.5% de duty cycle en lugar de 0.4%.
//
// Ademas resuelve algo que ninguna otra trama resuelve: cada nodo publica a
// QUIEN oye y con que RSSI. Cuando recibes un HELLO y te ves en su lista,
// sabes que ese vecino TE OYE, y con que nivel. Enlace confirmado en los dos
// sentidos, que es lo que de verdad decide si un poste esta bien puesto.
// Flags del HELLO
// REQUEST: "contestame ahora". Sirve para el caso real de llevar un nodo
// nuevo al monte: emites uno, los vecinos que te oyen responden con su
// propio HELLO en menos de un segundo, y como en ese HELLO va TU id con el
// RSSI al que te reciben, en el acto sabes quien te oye y con que nivel.
// Sin esto habria que esperar hasta 30 s al turno de cada vecino.
#define HELLO_FLAG_REQUEST  0x01u

struct __attribute__((packed)) HelloPayload {
    uint8_t  flags;          // HELLO_FLAG_*
    uint8_t  heardCount;     // vecinos que oigo ahora mismo
    uint16_t heard[4];        // los 4 mejores por RSSI (0 = hueco vacio)
    int8_t   heardRssi[4];    // con que RSSI oigo a cada uno
    uint8_t  batteryPct;
    uint16_t uptimeMin;
};
static_assert(sizeof(HelloPayload) == 17, "HelloPayload debe ocupar 17 bytes");

// MSG_ACCESS - abrir la interfaz de configuracion de UN nodo
//
// Para que existe: llegar al pie del poste y tener ya el punto de acceso
// levantado, en lugar de subir a pulsar un boton. Se emite desde otro nodo de
// la malla (o desde la app a traves de el).
//
// Tres decisiones de seguridad, y sus motivos:
//
//  - NO admite difusion. targetId 0xFFFF se rechaza. Un comando de difusion
//    encenderia el WiFi de los seis nodos a la vez: seis veces ~80 mA que
//    pagan las placas solares, y seis puertas abiertas, por una sola trama.
//
//  - Va autenticado por el MIC de la trama, igual que una alarma. Quien
//    tiene la clave de malla ya podia inyectar incendios falsos, asi que
//    esto NO le da una capacidad nueva... con una excepcion que si es nueva:
//    abrir un AP cuya clave conoce. Por eso el plazo es corto y acotado.
//
//  - Defensa contra reenvio: el receptor exige que (epoch, msgId) del emisor
//    sea MAYOR que el ultimo aceptado de ese origen. La tabla de
//    deduplicacion solo cubre 10 minutos; pasado ese rato, una trama grabada
//    del aire volveria a abrir el acceso cuando el atacante quisiera.
struct __attribute__((packed)) AccessCmdPayload {
    uint16_t targetId;   // a quien va dirigido. 0xFFFF prohibido
    uint8_t  iface;      // 1 punto de acceso, 2 WiFi cliente, 3 BLE
    uint8_t  minutes;    // 1..60. 0 = cerrar el acceso ya
};
static_assert(sizeof(AccessCmdPayload) == 4, "AccessCmdPayload debe ocupar 4 bytes");

// MSG_PING
struct __attribute__((packed)) PingPayload {
    uint16_t nonce;
    int8_t   txPowerDbm;
};
static_assert(sizeof(PingPayload) == 3, "PingPayload debe ocupar 3 bytes");

// =====================================================================
// Metadatos de recepcion (no viajan por radio)
// =====================================================================
struct RxInfo {
    float    rssi;
    float    snr;
    uint32_t rxTimeMs;
};

// =====================================================================
// Serializacion
// =====================================================================
namespace frame {

// Monta una trama completa: header + payload cifrado + MIC.
// Devuelve la longitud total escrita en out, o 0 si no cabe.
size_t build(uint8_t* out, size_t outCap,
             uint8_t msgType, uint16_t originId, uint16_t msgId, uint8_t epoch,
             uint8_t nodeType, uint8_t ttl,
             const void* payload, uint8_t payloadLen);

// Valida magic, version, longitud y MIC, y descifra el payload.
// payloadOut debe tener sitio para al menos hdr.payloadLen bytes.
bool parse(const uint8_t* in, size_t inLen,
           MeshHeader& hdr, uint8_t* payloadOut, size_t payloadCap);

// Reescribe los campos mutables de una trama ya montada, para repetirla
// sin volver a cifrar ni recalcular el MIC.
void prepareRelay(uint8_t* buf, uint16_t myId);

const char* msgTypeName(uint8_t msgType);

// Longitud de payload que esperamos para cada tipo conocido. 0 = tipo
// desconocido (una version futura): la trama se repite igual, pero no se
// intenta interpretar su contenido.
uint8_t expectedPayloadLen(uint8_t msgType);

// Comprueba que el payload da para leer la estructura del tipo. Se admite
// MAS largo de lo esperado (una version futura solo puede anadir campos al
// final), nunca mas corto.
bool payloadLenOk(uint8_t msgType, uint8_t payloadLen);

// Tramas con NUESTRO magic y otra version de protocolo.
//
// NO estan autenticadas: se cuentan ANTES de comprobar el MIC, asi que
// cualquiera con un transmisor en la banda puede inflar este contador sin
// tener la clave de malla. Es una PISTA de que hay firmware mezclado en la
// red, no una prueba: confirmalo comparando la version en la pantalla de los
// nodos. El comentario anterior decia "tramas autenticas", y no lo son.
uint32_t versionMismatches();

} // namespace frame
