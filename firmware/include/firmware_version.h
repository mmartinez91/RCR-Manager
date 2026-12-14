#pragma once

// Identidad del software entregado. Se mantiene en un unico punto para que
// la app, la consola y el manifiesto del flasher puedan registrar exactamente
// que version hay instalada.
//
// Version X.Y.Z.compilacion, beta mientras X sea 0:
//   - X (aqui, 0.Y): sube con funcionalidad nueva o cuando cambia el contrato
//     con la app o la plataforma (tipos de trama, campos del enlace).
//   - Z: arreglos que no cambian el contrato.
//   - compilacion: numero de commits del repo, lo pone tools/version.py en
//     include/firmware_build.h antes de cada build. "-local" detras = binario
//     con cambios sin commitear: no es una version oficial.
// Solo se edita RCR_FW_VERSION_BASE; el numero completo es RCR_FW_VERSION.
#define RCR_FW_VERSION_BASE   "0.5.0"

#if __has_include("firmware_build.h")
#include "firmware_build.h"
#else
// Compilado sin el script de version (fuera de PlatformIO): se dice.
#define RCR_FW_BUILD          0
#define RCR_FW_COMMIT         "desconocido"
#define RCR_FW_VERSION        RCR_FW_VERSION_BASE ".0-sinbuild"
#endif

#define RCR_FW_UPDATE_CHANNEL "usb-flasher"
#define RCR_FW_OTA_ENABLED    0

static_assert(RCR_FW_OTA_ENABLED == 0,
              "Las actualizaciones OTA/FUOTA estan prohibidas en este producto");
