#include "value_types.h"
#include <math.h>

namespace datacore {

namespace {

// Espejo exacto en tools/banco/banco.py (TIPOS). Si cambias algo aqui,
// cambialo alli en el mismo commit.
const TypeInfo TABLE[] = {
    { VT_ERROR,         1, false, 1.0,   "ERROR",         ""      },
    { VT_DIGITAL_IN,    1, false, 1.0,   "DIGITAL_IN",    ""      },
    { VT_DIGITAL_OUT,   1, false, 1.0,   "DIGITAL_OUT",   ""      },
    { VT_COUNTER,       4, false, 1.0,   "COUNTER",       ""      },
    { VT_TEMPERATURE,   2, true,  0.1,   "TEMPERATURE",   "C"     },
    { VT_HUMIDITY,      1, false, 0.5,   "HUMIDITY",      "%"     },
    { VT_PRESSURE,      2, false, 0.1,   "PRESSURE",      "hPa"   },
    { VT_ILLUMINANCE,   2, false, 1.0,   "ILLUMINANCE",   "lx"    },
    { VT_VOLTAGE,       2, false, 1.0,   "VOLTAGE",       "mV"    },
    { VT_CURRENT,       2, true,  1.0,   "CURRENT",       "mA"    },
    { VT_SOIL_MOISTURE, 2, false, 0.1,   "SOIL_MOISTURE", "%VWC"  },
    { VT_CONDUCTIVITY,  2, false, 1.0,   "CONDUCTIVITY",  "uS/cm" },
    { VT_PH,            2, false, 0.01,  "PH",            "pH"    },
    { VT_LEVEL,         2, false, 1.0,   "LEVEL",         "mm"    },
    { VT_PERCENT,       1, false, 1.0,   "PERCENT",       "%"     },
    { VT_ALTITUDE,      2, true,  1.0,   "ALTITUDE",      "m"     },
    { VT_SPEED,         2, false, 0.1,   "SPEED",         "km/h"  },
    { VT_DISTANCE,      4, false, 1.0,   "DISTANCE",      "m"     },
    { VT_RAW_I16,       2, true,  1.0,   "RAW_I16",       ""      },
    { VT_RAW_I32,       4, true,  1.0,   "RAW_I32",       ""      },
    { VT_ALARM_STATE,   1, false, 1.0,   "ALARM_STATE",   ""      },
    { VT_FRAME_ID,      2, false, 1.0,   "FRAME_ID",      ""      },
    { VT_POSITION,      8, false, 1.0,   "POSITION",      ""      },
    { VT_THERMAL_SPOT,  6, false, 1.0,   "THERMAL_SPOT",  ""      },
};

} // namespace

const TypeInfo* typeInfo(uint8_t code) {
    for (const TypeInfo& t : TABLE) {
        if (t.code == code) return &t;
    }
    return nullptr;
}

uint8_t itemSize(uint8_t code) {
    const TypeInfo* t = typeInfo(code);
    return t ? (uint8_t)(2 + t->size) : 0;
}

bool rawFits(uint8_t code, int64_t raw) {
    const TypeInfo* t = typeInfo(code);
    if (!t) return false;
    // Un compuesto de 8 bytes ocupa todo el int64: cualquier patron vale, y
    // 1 << 64 no esta definido.
    if (t->size >= 8) return true;
    const unsigned bits = 8u * t->size;
    if (t->isSigned) {
        const int64_t lim = (int64_t)1 << (bits - 1);
        return raw >= -lim && raw < lim;
    }
    return raw >= 0 && raw < ((int64_t)1 << bits);
}

bool toRaw(uint8_t code, double physical, int64_t& raw) {
    const TypeInfo* t = typeInfo(code);
    // Un compuesto no es un numero: se empaqueta con pack*(), no se escala.
    if (!t || isComposite(code) || !isfinite(physical)) return false;
    const double r = physical / t->scale;
    // Fuera de int64 llround no esta definido; el tipo mas ancho es de 32 bits.
    if (r > 4.0e9 || r < -4.0e9) return false;
    const int64_t v = (int64_t)llround(r);
    if (!rawFits(code, v)) return false;
    raw = v;
    return true;
}

double toPhysical(uint8_t code, int64_t raw) {
    const TypeInfo* t = typeInfo(code);
    return t ? (double)raw * t->scale : (double)raw;
}

int64_t packPosition(int32_t latE7, int32_t lonE7) {
    return (int64_t)(((uint64_t)(uint32_t)lonE7 << 32) | (uint32_t)latE7);
}

void unpackPosition(int64_t raw, int32_t& latE7, int32_t& lonE7) {
    const uint64_t u = (uint64_t)raw;
    latE7 = (int32_t)(uint32_t)(u & 0xFFFFFFFFu);
    lonE7 = (int32_t)(uint32_t)(u >> 32);
}

int64_t packThermalSpot(uint16_t x, uint16_t y, int16_t tDeci) {
    return (int64_t)((uint64_t)x | ((uint64_t)y << 16) | ((uint64_t)(uint16_t)tDeci << 32));
}

void unpackThermalSpot(int64_t raw, uint16_t& x, uint16_t& y, int16_t& tDeci) {
    const uint64_t u = (uint64_t)raw;
    x = (uint16_t)(u & 0xFFFF);
    y = (uint16_t)((u >> 16) & 0xFFFF);
    tDeci = (int16_t)(uint16_t)((u >> 32) & 0xFFFF);
}

} // namespace datacore
