#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// CameraLink - enriquecimiento de la alarma con el pixel real del foco
//
// El contacto seco de la camara da UN BIT: "hay fuego". No dice donde.
// Para estimar la posicion del foco hace falta el pixel caliente dentro
// de la matriz termica, y eso solo lo da la propia camara por su API.
//
// Arquitectura (importa el orden):
//
//   1. Salta el relé            -> alarma LoRa inmediata (pixel 0,0)
//   2. En paralelo, este modulo -> GET ISAPI a la camara (HTTP Digest)
//   3. Llega la respuesta       -> Mesh.enrichAlarm() con el pixel real
//
// La alarma de emergencia NUNCA espera a la red IP. Si la camara no
// contesta, el aviso ya salio y la plataforma estima la direccion con el
// eje optico de la camara (incertidumbre +-FOV/2). Si contesta, la
// plataforma refina el mismo evento con el pixel exacto.
//
// El HTTP vive en una tarea de FreeRTOS anclada al nucleo 0: el bucle
// principal (radio LoRa) corre en el nucleo 1 y no se bloquea nunca.
// =====================================================================

struct CameraReading {
    uint8_t  cameraId     = 0;
    uint16_t eventId      = 0;
    uint16_t pixelX       = 0;
    uint16_t pixelY       = 0;
    int16_t  maxTempDeciC = 0;
    uint16_t latencyMs    = 0;
    bool     ok           = false;   // false = la camara no contesto o no se pudo parsear
    // "He podido leer el pixel" es distinto de ok. Una respuesta con
    // temperatura y sin coordenadas es valida y deja pixelX/Y en (0,0): sin
    // este campo, ese (0,0) inventado viajaba marcado como MEDIDO y la
    // plataforma lo usaba para sobreescribir una estimacion mejor.
    bool     hasPixel     = false;
};

class CameraLink {
public:
    void begin();

    // Encola una consulta. No bloquea: devuelve false solo si la cola
    // esta llena o la camara no esta configurada.
    bool request(uint8_t cameraId, uint16_t eventId);

    // Recoge un resultado ya listo. Llamar desde loop().
    bool poll(CameraReading& out);

    // NO existe una consulta sincrona. La habia -- probe() -- y era un
    // agujero: hacia el GET HTTP en el hilo del llamante, y sus llamantes
    // (consola serie y act:probeCamera de la app) corren en loop(), o sea en
    // el mismo nucleo que el bucle de radio. Con una camara muda paraba la
    // malla varios segundos por intento, sin recibir, sin repetir y sin
    // atender alarmas de los vecinos. Se ha borrado a proposito, y no solo
    // dejado sin usar, para que no vuelva a aparecer un llamante.
    // Todo diagnostico pasa por request() y se recoge con poll().

    bool     configured(uint8_t cameraId) const;
    bool     online() const { return _online; }
    uint32_t okCount() const { return _ok; }
    uint32_t failCount() const { return _fail; }
    uint8_t  onlineMask() const { return _onlineMask; }
    // Camaras que YA se han consultado alguna vez. Hace falta para no
    // publicar "caida" una camara sana a la que todavia nadie ha preguntado:
    // solo se consulta al saltar una alarma o desde el menu, asi que un nodo
    // recien arrancado tiene onlineMask() a 0 y la plataforma lo leia como
    // "las cuatro camaras sin conexion".
    uint8_t  probedMask() const { return _probedMask; }
    // Camaras con IP configurada. Es lo que se presume en linea mientras no
    // se hayan sondeado.
    uint8_t  configuredMask() const;
    void     status(char* out, size_t cap) const;

private:
    friend void cameraLinkTask(void*);

    bool     _online     = false;
    uint8_t  _onlineMask = 0;
    uint8_t  _probedMask = 0;
    uint32_t _ok         = 0;
    uint32_t _fail       = 0;
};

extern CameraLink Camera;
