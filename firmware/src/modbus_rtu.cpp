#include "modbus_rtu.h"
#include "value_types.h"
#include <Arduino.h>
#include <string.h>

using datacore::RD_NONE;
using datacore::RD_TIMEOUT;
using datacore::RD_CRC;
using datacore::RD_BAD_REPLY;
using datacore::RD_EXCEPTION;

namespace {
constexpr size_t   MAX_REGS        = 60;   // 5 + 2*60 + 2 bytes de respuesta
constexpr uint32_t REPLY_TIMEOUT_MS = 300;
}

uint16_t ModbusRtuMaster::crc16(const uint8_t* data, size_t len) {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; ++i) {
        crc ^= data[i];
        for (uint8_t b = 0; b < 8; ++b) {
            crc = (crc & 1) ? (uint16_t)((crc >> 1) ^ 0xA001) : (uint16_t)(crc >> 1);
        }
    }
    return crc;
}

void ModbusRtuMaster::begin(HardwareSerial& port, uint32_t baud, int8_t rxPin,
                            int8_t txPin, int8_t dePin) {
    _port = &port;
    _de   = dePin;
    _charUs = (uint32_t)(11000000UL / baud) + 1;   // 8N1 = 10 bits; margen de 1
    if (_de >= 0) {
        pinMode(_de, OUTPUT);
        digitalWrite(_de, LOW);   // escuchando
    }
    port.begin(baud, SERIAL_8N1, rxPin, txPin);
}

uint8_t ModbusRtuMaster::finish(uint8_t err) {
    _lastErr = err;
    if (err == RD_NONE) _ok++; else _fail++;
    return err;
}

uint8_t ModbusRtuMaster::read(uint8_t slave, uint8_t fn, uint16_t reg,
                              uint16_t count, uint16_t* out) {
    if (!_port || count == 0 || count > MAX_REGS || (fn != 3 && fn != 4)) {
        return finish(RD_BAD_REPLY);
    }

    uint8_t req[8] = { slave, fn, (uint8_t)(reg >> 8), (uint8_t)reg,
                       (uint8_t)(count >> 8), (uint8_t)count, 0, 0 };
    const uint16_t c = crc16(req, 6);
    req[6] = (uint8_t)c;
    req[7] = (uint8_t)(c >> 8);

    // Restos de una respuesta tardia anterior: si no se tiran, se leerian
    // como el principio de esta.
    while (_port->available()) _port->read();

    if (_de >= 0) digitalWrite(_de, HIGH);
    _port->write(req, sizeof(req));
    _port->flush();                       // espera a que salga el ultimo bit
    if (_de >= 0) digitalWrite(_de, LOW);

    const size_t expect = 5u + 2u * count;
    uint8_t  buf[5 + 2 * MAX_REGS + 8];
    size_t   n = 0;
    bool     echoChecked = false;
    uint32_t deadline = millis() + REPLY_TIMEOUT_MS;
    uint32_t lastByteUs = 0;

    while ((int32_t)(millis() - deadline) < 0) {
        if (_port->available()) {
            if (n < sizeof(buf)) buf[n++] = (uint8_t)_port->read();
            else _port->read();
            lastByteUs = micros();
            // Eco del propio transmisor (modulos de sentido automatico)
            if (!echoChecked && n == sizeof(req)) {
                echoChecked = true;
                if (memcmp(buf, req, sizeof(req)) == 0) n = 0;
            }
            continue;
        }
        if (n == 0) { delay(1); continue; }
        // Fin de trama RTU: 3,5 caracteres de silencio
        if (micros() - lastByteUs > _charUs * 4) {
            if (n >= 5 && (buf[1] & 0x80)) break;   // excepcion
            if (n >= expect) break;
        }
    }

    if (n == 0) return finish(RD_TIMEOUT);
    if (n < 5) return finish(RD_BAD_REPLY);

    // Excepcion Modbus: [slave][fn|0x80][codigo][crc]
    if (buf[1] == (uint8_t)(fn | 0x80)) {
        if (crc16(buf, 3) != (uint16_t)(buf[3] | (buf[4] << 8))) return finish(RD_CRC);
        return finish((uint8_t)(RD_EXCEPTION | (buf[2] & 0x7F)));
    }
    if (n < expect) return finish(RD_BAD_REPLY);
    if (crc16(buf, expect - 2) != (uint16_t)(buf[expect - 2] | (buf[expect - 1] << 8))) {
        return finish(RD_CRC);
    }
    if (buf[0] != slave || buf[1] != fn || buf[2] != 2 * count) {
        return finish(RD_BAD_REPLY);
    }
    for (uint16_t i = 0; i < count; ++i) {
        out[i] = (uint16_t)((buf[3 + 2 * i] << 8) | buf[4 + 2 * i]);
    }
    return finish(RD_NONE);
}
