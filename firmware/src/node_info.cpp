#include "node_info.h"
#include <Arduino.h>
#include <Preferences.h>
#include <string.h>

NodeInfoStore NodeInfo;

namespace {
Preferences infoNvs;

// Copia acotada con recorte de espacios por los extremos. Un nombre que
// llega como " Collado " y se guarda asi acaba mostrandose descuadrado en el
// OLED y comparandose mal en la plataforma.
bool copyTrimmed(char* dst, size_t cap, const char* src) {
    if (src == nullptr) return false;
    while (*src == ' ') src++;
    size_t n = strlen(src);
    while (n > 0 && src[n - 1] == ' ') n--;
    if (n >= cap) return false;
    memcpy(dst, src, n);
    dst[n] = 0;
    return true;
}
} // namespace

// CRC-16/CCITT-FALSE. Sirve para distinguir un blob bueno de una escritura a
// medias (corte de alimentacion en pleno guardado, que en un poste solar es
// un escenario real, no teorico).
uint16_t rcrCrc16(const uint8_t* data, size_t len) {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; ++i) {
        crc ^= (uint16_t)data[i] << 8;
        for (uint8_t b = 0; b < 8; ++b) {
            crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021)
                                 : (uint16_t)(crc << 1);
        }
    }
    return crc;
}

void NodeInfoStore::resetDefaults() {
    memset(&site, 0, sizeof(site));
    site.fixSource = FIX_NONE;
    site.hAccM     = 255;          // "no me creas": no hay dato de precision
    site.towerCm   = 800;          // 8 m es el poste tipico de la PoC

    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) {
        memset(&cam[i], 0, sizeof(cam[i]));
        // Reparto en cruz: es lo que hace un poste de 4 camaras buscando
        // 360 grados, y da un punto de partida razonable para que el tecnico
        // solo tenga que corregir.
        cam[i].azimuthCdeg = (uint16_t)((i * 9000) % 36000);
        cam[i].tiltCdeg    = 400;   // 4 grados de depresion
        cam[i].fovHCdeg    = 4500;  // 45 grados: optica tipica de una termica
        cam[i].fovVCdeg    = 3700;
        cam[i].resX        = THERMAL_WIDTH;
        cam[i].resY        = THERMAL_HEIGHT;
        cam[i].calibVersion = 1;
        cam[i].calibratedAt = 0;
        cam[i].label[0]     = 0;
    }
    _dirty = true;
}

void NodeInfoStore::begin() {
    resetDefaults();
    infoNvs.begin("rcrinfo", false);

    NodeInfoBlob blob{};
    const size_t got = infoNvs.getBytes("info", &blob, sizeof(blob));

    if (got != sizeof(blob)) {
        Serial.println("[ficha] sin ficha de instalacion guardada: valores neutros");
        Serial.println("[ficha] el nodo NO tiene posicion. La plataforma no podra");
        Serial.println("[ficha] estimar donde esta el fuego que vea este poste.");
        _dirty = false;
        return;
    }
    if (blob.magic != NODE_INFO_MAGIC) {
        Serial.println("[ficha] blob ajeno en NVS (magic no coincide): ignorado");
        _dirty = false;
        return;
    }
    if (blob.version != NODE_INFO_VERSION) {
        Serial.printf("[ficha] ficha de version %u, este firmware usa la %u: "
                      "ignorada\n", blob.version, NODE_INFO_VERSION);
        _dirty = false;
        return;
    }

    // El CRC cubre todo el blob menos el propio campo crc
    NodeInfoBlob check = blob;
    check.crc = 0;
    const uint16_t calc = rcrCrc16((const uint8_t*)&check, sizeof(check));
    if (calc != blob.crc) {
        Serial.printf("[ficha] CRC no cuadra (esperado %04X, leido %04X): la "
                      "escritura anterior quedo a medias, se ignora\n",
                      calc, blob.crc);
        _dirty = false;
        return;
    }

    site = blob.site;
    // Cierre explicito en NUL. El CRC ya garantiza que el blob no esta
    // corrompido por azar, pero quien pueda escribir la particion NVS (acceso
    // fisico con esptool) puede darle un CRC bueno y dejar las cadenas sin
    // terminar; a partir de ahi cualquier printf lee fuera del array. Son
    // tres lineas y eliminan la clase entera.
    site.name[sizeof(site.name) - 1]   = 0;
    site.notes[sizeof(site.notes) - 1] = 0;
    memcpy(cam, blob.cam, sizeof(cam));
    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) {
        cam[i].label[sizeof(cam[i].label) - 1] = 0;
    }
    _dirty = false;

    if (hasFix()) {
        Serial.printf("[ficha] %s  %.6f, %.6f  alt %d m  torre %.1f m  fix=%u\n",
                      site.name[0] ? site.name : "(sin nombre)",
                      lat(), lon(), site.altM, site.towerCm / 100.0,
                      site.fixSource);
    } else {
        Serial.println("[ficha] cargada, pero SIN POSICION: usa la app movil");
    }
}

bool NodeInfoStore::save() {
    NodeInfoBlob blob{};
    blob.magic   = NODE_INFO_MAGIC;
    blob.version = NODE_INFO_VERSION;
    blob.reserved = 0;
    blob.crc     = 0;
    blob.site    = site;
    memcpy(blob.cam, cam, sizeof(blob.cam));
    blob.crc = rcrCrc16((const uint8_t*)&blob, sizeof(blob));

    const size_t written = infoNvs.putBytes("info", &blob, sizeof(blob));
    if (written != sizeof(blob)) {
        // Se informa hacia arriba a proposito: un "guardado" que no guardo es
        // el peor resultado posible para un tecnico que ya se ha bajado del
        // poste.
        Serial.printf("[ficha] ERROR al guardar: escritos %u de %u bytes\n",
                      (unsigned)written, (unsigned)sizeof(blob));
        return false;
    }
    _dirty = false;
    Serial.println("[ficha] guardada en NVS");
    return true;
}

bool NodeInfoStore::setPosition(int32_t latE7, int32_t lonE7, int16_t altM,
                                uint16_t towerCm, uint8_t fixSource,
                                uint8_t hAccM, uint32_t epoch) {
    // Validacion ANTES de tocar la copia en RAM: una posicion imposible no
    // debe existir ni temporalmente, porque el movil puede desconectarse
    // justo despues y dejarla ahi.
    if (!latOk(latE7) || !lonOk(lonE7)) return false;
    if (altM < -500 || altM > 5000) return false;
    if (towerCm > 10000) return false;              // 100 m de torre
    if (fixSource > FIX_AVERAGED) return false;

    site.latE7     = latE7;
    site.lonE7     = lonE7;
    site.altM      = altM;
    site.towerCm   = towerCm;
    site.fixSource = fixSource;
    site.hAccM     = hAccM;
    site.setAtEpoch = epoch;
    markDirty();
    return true;
}

bool NodeInfoStore::setCalib(uint8_t camId, uint16_t azCdeg, int16_t tiltCdeg,
                             uint16_t fovHCdeg, uint16_t fovVCdeg,
                             uint16_t resX, uint16_t resY, uint32_t epoch) {
    if (!camIdOk(camId)) return false;
    if (azCdeg > 35999) return false;
    if (tiltCdeg < -9000 || tiltCdeg > 9000) return false;
    if (fovHCdeg < 10 || fovHCdeg > 18000) return false;
    if (fovVCdeg < 10 || fovVCdeg > 18000) return false;
    if (resX == 0 || resX > 4096 || resY == 0 || resY > 4096) return false;

    CamCalib& c = cam[camId - 1];
    c.azimuthCdeg = azCdeg;
    c.tiltCdeg    = tiltCdeg;
    c.fovHCdeg    = fovHCdeg;
    c.fovVCdeg    = fovVCdeg;
    c.resX        = resX;
    c.resY        = resY;
    // La version sube sola: es un dato de auditoria, no algo que deba teclear
    // nadie. Permite saber si una alerta historica sigue siendo comparable.
    if (c.calibVersion < 0xFFFF) c.calibVersion++;
    c.calibratedAt = epoch;
    markDirty();
    return true;
}

bool NodeInfoStore::setName(const char* s) {
    if (!copyTrimmed(site.name, sizeof(site.name), s)) return false;
    markDirty();
    return true;
}

bool NodeInfoStore::setNotes(const char* s) {
    if (!copyTrimmed(site.notes, sizeof(site.notes), s)) return false;
    markDirty();
    return true;
}

bool NodeInfoStore::setCamLabel(uint8_t camId, const char* s) {
    if (!camIdOk(camId)) return false;
    if (!copyTrimmed(cam[camId - 1].label, sizeof(cam[camId - 1].label), s)) {
        return false;
    }
    markDirty();
    return true;
}

void NodeInfoStore::dump() const {
    Serial.println("=== FICHA DE INSTALACION ===");
    if (hasFix()) {
        Serial.printf("  posicion   %.7f, %.7f  (fix=%u, +-%u m)\n",
                      lat(), lon(), site.fixSource, site.hAccM);
    } else {
        Serial.println("  posicion   SIN FIJAR  <-- la plataforma no puede");
        Serial.println("             estimar la posicion del fuego sin esto");
    }
    Serial.printf("  altitud    %d m   torre %.2f m\n", site.altM,
                  site.towerCm / 100.0);
    Serial.printf("  nombre     %s\n", site.name[0] ? site.name : "(sin nombre)");
    Serial.printf("  notas      %s\n", site.notes[0] ? site.notes : "(sin notas)");
    Serial.printf("  fijada en  epoch %lu\n", (unsigned long)site.setAtEpoch);
    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) {
        const CamCalib& c = cam[i];
        Serial.printf("  cam%u  az %.2f  tilt %.2f  fov %.2f x %.2f  %ux%u  "
                      "calib v%u  %s\n",
                      i + 1, c.azimuthCdeg / 100.0, c.tiltCdeg / 100.0,
                      c.fovHCdeg / 100.0, c.fovVCdeg / 100.0, c.resX, c.resY,
                      c.calibVersion, c.label[0] ? c.label : "");
    }
    Serial.printf("  sin guardar: %s\n", _dirty ? "SI" : "no");
}
