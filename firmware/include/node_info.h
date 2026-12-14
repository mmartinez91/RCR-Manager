#pragma once
#include <stdint.h>
#include <stddef.h>
#include "config.h"

// =====================================================================
// FICHA DE INSTALACION DEL NODO
//
// Todo lo que describe DONDE esta el nodo y COMO mira cada camara. Hasta
// ahora esto vivia solo en la base de datos de la plataforma (tablas
// nodes y cameras), con dos consecuencias molestas en campo:
//
//   1. El que conoce el dato (el tecnico subido al poste, con el movil y
//      la brujula en la mano) no era el que lo escribia (alguien en la
//      oficina, horas despues, de memoria).
//   2. Si un poste se mueve 40 m, la posicion del fuego que calcula la
//      plataforma se desplaza en la misma medida y nadie se entera: el
//      dato sigue existiendo, solo que es mentira.
//
// Con la ficha en la flash del nodo, el dato viaja con el hierro. Si hay
// que resembrar la plataforma, se lee de los nodos.
//
// NO viaja por LoRa. A proposito: meterla en la telemetria costaria
// airtime cada cinco minutos para un dato que cambia una vez en la vida
// del poste, y obligaria a subir RCR_VERSION (y por tanto a reflashear
// los seis nodos). La sube el movil a la plataforma por HTTP cuando
// tiene cobertura; ver docs/config-link.md.
//
// Unidades enteras a proposito: en NVS no se guardan floats. Grados en
// 1e-7 (la resolucion clasica del GPS, ~1.1 cm) y angulos en centesimas
// de grado. Asi la ficha es comparable byte a byte entre firmwares.
// =====================================================================

#define NODE_INFO_MAGIC   0x52434653u   // "RCFS"
#define NODE_INFO_VERSION 1

// --- Como se obtuvo la posicion --------------------------------------
// La plataforma necesita saber si puede fiarse: un punto marcado a dedo
// sobre un mapa y un promediado de GPS de 5 minutos no son el mismo dato.
enum FixSource : uint8_t {
    FIX_NONE      = 0,   // sin posicion
    FIX_MANUAL    = 1,   // teclado: lat/lon copiadas de un mapa
    FIX_PHONE_GPS = 2,   // GPS del movil, lectura suelta
    FIX_AVERAGED  = 3,   // GPS del movil promediado (la app lo indica)
};

struct __attribute__((packed)) SiteInfo {
    int32_t  latE7;        // grados x 1e7. (0,0) = sin posicion
    int32_t  lonE7;
    int16_t  altM;         // altitud del terreno en el poste (m sobre el mar)
    uint16_t towerCm;      // altura de la camara sobre el suelo (cm)
    uint8_t  fixSource;    // FixSource
    uint8_t  hAccM;        // precision horizontal declarada (m, 255 = peor)
    uint32_t setAtEpoch;   // cuando se fijo. Lo pone el movil: el nodo no
                           // tiene reloj y no tiene por que tenerlo.
    char     name[25];     // "Collado Alto" - lo que el operador reconoce
    char     notes[49];    // "acceso por pista forestal, llave en caseta"
};

struct __attribute__((packed)) CamCalib {
    uint16_t azimuthCdeg;  // rumbo del centro de imagen, 0..35999 (0 = N)
    int16_t  tiltCdeg;     // depresion bajo el horizonte (+ = mira abajo)
    uint16_t fovHCdeg;     // campo de vision horizontal
    uint16_t fovVCdeg;
    uint16_t resX;         // resolucion del sensor termico
    uint16_t resY;
    uint16_t calibVersion; // SUBE cada vez que se recoloca la camara. Es lo
                           // que permite saber si una alerta historica sigue
                           // siendo comparable (ver docs/platform-api.md).
    uint32_t calibratedAt; // epoch de la ultima calibracion
    char     label[17];    // "sur - barranco"
};

// Cabecera del blob que va a NVS. Sirve para dos cosas: rechazar un blob
// de otra version del firmware, y detectar una escritura a medias.
struct __attribute__((packed)) NodeInfoBlob {
    uint32_t magic;
    uint8_t  version;
    uint8_t  reserved;
    uint16_t crc;          // CRC-16/CCITT del resto del blob
    SiteInfo site;
    CamCalib cam[CAMERA_COUNT];
};

class NodeInfoStore {
public:
    SiteInfo site{};
    CamCalib cam[CAMERA_COUNT]{};

    // Carga de NVS. Si no hay nada o el blob no valida, deja valores
    // neutros (sin posicion, calibracion con los FOV tipicos de una
    // termica de 640x512) y lo dice por el puerto serie.
    void begin();

    // Persiste. Devuelve false si NVS falla, que es un dato que el movil
    // tiene que ver: "guardado" sin guardar es el peor de los mundos.
    bool save();

    bool dirty() const { return _dirty; }
    void markDirty() { _dirty = true; }

    bool hasFix() const { return site.latE7 != 0 || site.lonE7 != 0; }

    // --- validacion --------------------------------------------------
    // Se aplica ANTES de tocar la copia en RAM: una posicion imposible no
    // debe poder entrar ni siquiera de forma temporal, porque el movil
    // puede desconectarse justo despues y dejarla ahi.
    static bool latOk(int32_t e7) { return e7 >= -900000000 && e7 <= 900000000; }
    static bool lonOk(int32_t e7) { return e7 >= -1800000000 && e7 <= 1800000000; }
    static bool camIdOk(uint8_t camId) { return camId >= 1 && camId <= CAMERA_COUNT; }

    // Escribe la posicion validando. Devuelve false y no toca nada si
    // algo no encaja.
    bool setPosition(int32_t latE7, int32_t lonE7, int16_t altM,
                     uint16_t towerCm, uint8_t fixSource, uint8_t hAccM,
                     uint32_t epoch);

    // Escribe la calibracion de una camara. Sube calibVersion sola: es un
    // dato de auditoria, no algo que deba teclear nadie.
    bool setCalib(uint8_t camId, uint16_t azCdeg, int16_t tiltCdeg,
                  uint16_t fovHCdeg, uint16_t fovVCdeg,
                  uint16_t resX, uint16_t resY, uint32_t epoch);

    bool setName(const char* s);
    bool setNotes(const char* s);
    bool setCamLabel(uint8_t camId, const char* s);

    void resetDefaults();
    void dump() const;

    // Ayudas para formatear en JSON y en el OLED sin arrastrar floats por
    // toda la base de codigo.
    double lat() const { return site.latE7 / 1e7; }
    double lon() const { return site.lonE7 / 1e7; }

private:
    bool _dirty = false;
};

extern NodeInfoStore NodeInfo;

uint16_t rcrCrc16(const uint8_t* data, size_t len);
