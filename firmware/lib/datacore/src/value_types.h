#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// Tipos de valor del nucleo de datos
//
// El codigo de tipo viaja en cada elemento de la trama, junto al canal.
// Por eso la tabla solo puede CRECER: cambiar la escala o el tamano de un
// codigo existente haria que un receptor viejo leyera mal los bytes de uno
// nuevo sin ningun error a la vista. Un tipo nuevo se anade primero en el
// decodificador (plataforma, tools/banco/banco.py) y despues en los nodos.
//
// "raw" es siempre un entero en las unidades del tipo (decimas de grado,
// medios puntos de humedad...). Va en int64_t para que un COUNTER de 32
// bits sin signo quepa sin trucos.
// =====================================================================

namespace datacore {

enum ValueType : uint8_t {
    VT_ERROR         = 0x00,  // el canal no se ha podido leer; valor = codigo
    VT_DIGITAL_IN    = 0x01,
    VT_DIGITAL_OUT   = 0x02,
    VT_COUNTER       = 0x03,
    VT_TEMPERATURE   = 0x10,
    VT_HUMIDITY      = 0x11,
    VT_PRESSURE      = 0x12,
    VT_ILLUMINANCE   = 0x13,
    VT_VOLTAGE       = 0x14,
    VT_CURRENT       = 0x15,
    VT_SOIL_MOISTURE = 0x16,
    VT_CONDUCTIVITY  = 0x17,
    VT_PH            = 0x18,
    VT_LEVEL         = 0x19,
    VT_PERCENT       = 0x1A,  // 1 %: bateria, ocupacion
    VT_ALTITUDE      = 0x1B,  // 1 m, con signo
    VT_SPEED         = 0x1C,  // 0,1 km/h
    VT_DISTANCE      = 0x1D,  // 1 m: distancia a un punto (geovalla)
    VT_RAW_I16       = 0x20,  // sin tipo estandar: unidad y escala en la ficha
    VT_RAW_I32       = 0x21,
    // Cambio de estado de alarma de UN canal. Viaja siempre en la misma
    // trama que el valor del canal que lo provoca. 1 byte:
    //   bit 0     1 = entra en alarma, 0 = sale
    //   bit 1     0 = umbral alto, 1 = umbral bajo
    //   bits 2-3  prioridad de la alarma (Priority: 0 info, 1 aviso, 2 critica)
    // Existe porque FRAME_FLAG_ALARM es de trama entera: con varios canales
    // en la trama, la plataforma no sabia cual habia cruzado el umbral.
    VT_ALARM_STATE   = 0x30,
    // Identificador de trama para el acuse de recibo (include/datos_acuse.h).
    // Va en el canal 0, que no es un canal de datos, justo detras del byte de
    // flags. Se conserva entre reintentos: la deduplicacion es por
    // (nodo, FRAME_ID), nunca por msgId.
    VT_FRAME_ID      = 0x31,
    // Tipos COMPUESTOS (0x40-0x4F): el valor es una estructura little endian,
    // no un numero escalado. No admiten umbral ni banda muerta. Se empaquetan
    // y desempaquetan con las funciones de abajo; raw los lleva tal cual.
    VT_POSITION      = 0x40,  // int32 lat, int32 lon en 1e-7 grados (WGS84)
    VT_THERMAL_SPOT  = 0x41,  // uint16 x, uint16 y (pixel), int16 t (0,1 C)
};

// Tipo compuesto: estructura en vez de numero escalado.
inline bool isComposite(uint8_t code) { return code >= 0x40 && code <= 0x4F; }

constexpr uint8_t ALARM_STATE_ACTIVE = 0x01;
constexpr uint8_t ALARM_STATE_LOW    = 0x02;

// Codigos de error que viajan en un elemento VT_ERROR. Un valor 0 y un
// sensor que no contesta son cosas distintas, y antes no se distinguian.
enum ErrorCode : uint8_t {
    RD_NONE         = 0,
    RD_TIMEOUT      = 1,    // el periferico no contesta
    RD_CRC          = 2,    // respuesta corrupta
    RD_BAD_REPLY    = 3,    // respuesta con forma inesperada
    RD_OUT_OF_RANGE = 4,    // la lectura no cabe en el tipo del canal
    RD_OPEN_LOOP    = 5,    // lazo 4-20 mA abierto (< 3,6 mA): cable o sensor
    RD_NO_FIX       = 6,    // GPS sin posicion valida
    RD_EXCEPTION    = 0x80, // | codigo de excepcion Modbus
};

struct TypeInfo {
    uint8_t     code;
    uint8_t     size;      // bytes del valor
    bool        isSigned;
    double      scale;     // valor fisico = raw * scale
    const char* name;
    const char* unit;
};

// nullptr si el codigo no esta en la tabla.
const TypeInfo* typeInfo(uint8_t code);

// Bytes de un elemento completo: canal + tipo + valor. 0 si desconocido.
uint8_t itemSize(uint8_t code);

// Rango de raw que admite el tipo.
bool rawFits(uint8_t code, int64_t raw);

// Valor fisico -> raw redondeado. false si no cabe en el tipo: se
// convierte en RD_OUT_OF_RANGE, no se satura en silencio.
bool toRaw(uint8_t code, double physical, int64_t& raw);

double toPhysical(uint8_t code, int64_t raw);

// Empaquetado de los tipos compuestos en raw (little endian, como en la trama).
int64_t packPosition(int32_t latE7, int32_t lonE7);
void    unpackPosition(int64_t raw, int32_t& latE7, int32_t& lonE7);
int64_t packThermalSpot(uint16_t x, uint16_t y, int16_t tDeci);
void    unpackThermalSpot(int64_t raw, uint16_t& x, uint16_t& y, int16_t& tDeci);

} // namespace datacore
