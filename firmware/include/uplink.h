#pragma once
#include <stdint.h>
#include <stddef.h>
#include "config.h"
#include "mesh_frame.h"

// =====================================================================
// Salida a Internet de los nodos-router (ROLE_ROUTER)
//
// Reempaqueta las tramas RCR ya autenticadas y descifradas en el JSON
// del contrato docs/platform-api.md y lo entrega por HTTP POST a
// /api/ingest por HTTPS validando una CA provisionada. MQTT sin TLS queda
// deliberadamente ausente del firmware distribuible.
//
// Si no hay red, los mensajes se encolan (UPLINK_QUEUE_SLOTS) y se
// reintentan con backoff. Las alarmas no pueden perderse: si la cola
// esta llena, una alarma expulsa la telemetria mas antigua.
//
// El publish() de una trama BLOQUEA el bucle principal. El tope real es la
// suma de tres temporizadores distintos: conexion TCP (uplinkTimeoutMs, 2,5 s
// por defecto) + handshake TLS (TLS_HANDSHAKE_S, 5 s) + espera de respuesta
// (uplinkTimeoutMs). O sea ~10 s en el peor caso, no los "~6 s" que decia
// este comentario. El handshake hay que acotarlo aparte a proposito: no lo
// cubre ninguno de los dos timeouts de HTTPClient y su defecto son 120 s.
// Es una concesion deliberada de la PoC: el router es el sumidero de la
// red y la redundancia de routers cubre las tramas que se pierdan.
// =====================================================================

class UplinkManager {
public:
    void begin();
    void loop();

    // 0 = publicado ahora en la nube, 1 = solo encolado (sin ACK LoRa).
    uint8_t publish(const MeshHeader& hdr, const uint8_t* payload, const RxInfo& rx);

    // Para mensajes propios del router que no viajan por la mesh
    // (su telemetria): misma envoltura, hopCount 0.
    uint8_t publishDirect(uint8_t msgType, const void* payload, uint8_t payloadLen,
                          uint16_t msgId, uint8_t nodeType);

    // Trama del tunel serie YA RECOMPUESTA por este router (serie_lora.cpp).
    // hdr y rx son los del ultimo fragmento. Se sube como msgType 9 con
    // payload {puerto, seq, frags, n, hex}: la plataforma recibe la trama
    // entera, nunca fragmentos.
    uint8_t publishSerial(const MeshHeader& hdr, const RxInfo& rx, uint8_t puerto,
                          uint8_t seq, uint8_t frags, const uint8_t* datos, size_t n);

    bool     online() const;
    uint8_t  queueDepth() const;
    uint32_t delivered() const { return _delivered; }
    uint32_t dropped() const   { return _dropped; }
    // Descartados por no caber en UPLINK_PAYLOAD_MAX. Se separa de dropped()
    // a proposito: "no cabe" es un defecto de firmware que hay que arreglar,
    // no una condicion de operacion como "la cola esta llena".
    uint32_t tooBig() const    { return _tooBig; }
    // Rechazados por la plataforma con un 4xx permanente: el envio salio, la
    // linea funciono y el servidor dijo que no. Se separa de dropped() y de
    // tooBig() porque apunta a otra cosa -- token mal provisionado, URL
    // equivocada o contrato roto -- y porque es el contador que delata que
    // los datos se estan yendo a la basura con la red perfectamente sana.
    uint32_t rejected() const  { return _rejected; }
    void     status(char* out, size_t cap) const;

    // Estado numerico de la red. status() devuelve texto para la consola,
    // pero la pantalla necesita cifras, y en un router en el monte la mitad
    // de las averias son de WiFi: nivel de senal, IP y reconexiones.
    // --- salida redundante -------------------------------------------
    // 0 = perfil principal, 1 = respaldo. La V3 tiene UNA radio WiFi: la
    // redundancia es por conmutacion, no simultanea, y el elemento sigue en
    // la cola mientras el enlace nuevo se levanta (3-8 s tipicos). Ninguna
    // alarma se pierde por conmutar.
    uint8_t     activeLink() const { return _link; }
    const char* linkName() const;
    uint32_t    linkOk(uint8_t l) const { return (l < 2) ? _linkOk[l] : 0; }
    uint32_t    linkFail(uint8_t l) const { return (l < 2) ? _linkFail[l] : 0; }
    uint32_t    linkSwitches() const { return _linkSwitches; }

    int8_t      wifiRssi() const;
    const char* ip() const;
    uint16_t    reconnects() const { return _reconnects; }
    uint32_t    offlineMs(uint32_t nowMs) const;

    // Antiguedad del elemento mas viejo de la cola: distingue "cola con
    // telemetria reciente" de "alarma retenida hace media hora".
    uint32_t    oldestQueuedMs(uint32_t nowMs) const;

private:
    struct Slot {
        char     json[UPLINK_PAYLOAD_MAX];
        uint16_t len;
        uint8_t  msgType;
        uint32_t queuedAt = 0;
        bool     used = false;
    };

    // Resultado de un intento de entrega. La distincion no es cosmetica:
    // reintentar indefinidamente un rechazo permanente bloquea la cabeza de
    // la cola y con ella todo lo que venga detras.
    enum class Delivery : uint8_t { Ok, Retry, Rejected };

    bool push(const char* json, size_t len, uint8_t msgType);
    Delivery deliverNow(const char* json, size_t len, uint8_t msgType);
    // Codigo HTTP de la respuesta; 0 si no se ha llegado a intentar (falta
    // URL, falta CA o el reloj aun no permite validar el certificado) y
    // negativo si el transporte fallo antes de haber respuesta.
    int tryHttp(const char* json, size_t len);

    Slot     _q[UPLINK_QUEUE_SLOTS] = {};
    uint32_t _delivered  = 0;
    uint32_t _dropped    = 0;
    uint32_t _tooBig     = 0;
    uint32_t _rejected   = 0;
    uint32_t _nextFlush  = 0;
    uint8_t  _link         = 0;   // perfil en uso
    // Dos relojes distintos que antes compartian un campo, y de ahi salian
    // dos fallos: _linkSince se refresca con CADA entrega correcta ("ultima
    // senal de vida"), asi que mientras el respaldo funcionaba nunca cumplia
    // los 10 minutos y el nodo no volvia jamas al principal. _switchedAt solo
    // se escribe al conmutar, que es lo que de verdad hace falta para medir
    // "cuanto llevo en este perfil".
    uint32_t _linkSince    = 0;   // ultima senal de vida del perfil en uso
    uint32_t _switchedAt   = 0;   // instante de la ultima conmutacion
    uint32_t _linkOk[2]    = {0, 0};
    uint32_t _linkFail[2]  = {0, 0};
    uint32_t _linkSwitches = 0;

    void switchLink(const char* why);
    uint16_t _reconnects = 0;
    uint32_t _onlineSince = 0;
    uint32_t _offlineSince = 0;
    // Un router que nunca ha logrado asociarse no lleva "0 ms sin red": lleva
    // sin red desde que arranco. Y su primera asociacion no es una
    // RE-conexion, asi que no debe contar como tal.
    bool     _everOnline = false;
    mutable char _ipBuf[16] = {0};
};

extern UplinkManager Uplink;
