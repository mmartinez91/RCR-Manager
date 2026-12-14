#pragma once
#include <stdint.h>
#include <stddef.h>

class HardwareSerial;

// =====================================================================
// Maestro Modbus RTU sobre RS-485 (funciones 3 y 4, lectura de registros)
//
// Vale para los dos tipos de modulo TTL-RS485:
//   - con pin DE/RE (MAX485): se pone DE en alto para transmitir y se baja
//     al terminar de vaciar la UART. Si se baja antes, el ultimo byte se
//     corta y el esclavo descarta la peticion por CRC.
//   - con cambio de sentido automatico: el pin DE no esta conectado y no
//     estorba. Algunos devuelven el eco de lo transmitido; se reconoce y se
//     descarta antes de leer la respuesta.
// =====================================================================

class ModbusRtuMaster {
public:
    void begin(HardwareSerial& port, uint32_t baud, int8_t rxPin, int8_t txPin,
               int8_t dePin);

    // Lee count registros de 16 bits (fn 3 = holding, 4 = input).
    // Devuelve datacore::ErrorCode: 0 si ha ido bien.
    uint8_t read(uint8_t slave, uint8_t fn, uint16_t reg, uint16_t count,
                 uint16_t* out);

    uint32_t okCount()   const { return _ok; }
    uint32_t failCount() const { return _fail; }
    uint8_t  lastError() const { return _lastErr; }

    static uint16_t crc16(const uint8_t* data, size_t len);

private:
    uint8_t finish(uint8_t err);

    HardwareSerial* _port = nullptr;
    int8_t   _de       = -1;
    uint32_t _charUs   = 1042;   // 10 bits a 9600 baudios
    uint32_t _ok       = 0;
    uint32_t _fail     = 0;
    uint8_t  _lastErr  = 0;
};
