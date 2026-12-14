#!/usr/bin/env python3
"""
Banco de taller: simulador Modbus RTU + comprobador de punta a punta, con el
firmware de siempre (entorno fabrica) en las dos placas.

    PC --USB-RS485== A/B ==TTL-RS485-- Heltec de campo ~~LoRa (MSG_DATA)~~> Heltec repetidor --USB-- PC

El PC hace de sensor (esclavo Modbus 1, registros de entrada 0..12) y a la
vez lee lo que el receptor saca por serie. Cada valor recibido se compara
con lo que el simulador sirvio en los ultimos minutos, y el payload en hex
se decodifica aqui por separado para comprobar que el decodificador de
Python y el de C++ leen lo mismo.

Uso:
    python banco.py --config                         comandos para configurar el nodo de campo
    python banco.py --puertos                        lista los puertos COM
    python banco.py --rs485 COM5                     solo simulador
    python banco.py --rs485 COM5 --receptor COM7     simulador + comprobacion
    python banco.py --autoprueba                     pruebas sin hardware

Teclas mientras corre (Windows): f = el sensor deja de contestar / vuelve,
p = pico de temperatura de 30 s (dispara la alarma critica), e = resumen,
q = salir.

Requiere pyserial (pip install pyserial).
"""
import argparse
import collections
import json
import math
import random
import sys
import threading
import time

try:
    import msvcrt  # teclado sin bloqueo en Windows
except ImportError:  # pragma: no cover
    msvcrt = None

# ---------------------------------------------------------------------
# Tabla de tipos: espejo EXACTO de lib/datacore/src/value_types.cpp
# codigo: (nombre, bytes, con_signo, escala, unidad)
# ---------------------------------------------------------------------
TIPOS = {
    0x00: ("ERROR", 1, False, 1.0, ""),
    0x01: ("DIGITAL_IN", 1, False, 1.0, ""),
    0x02: ("DIGITAL_OUT", 1, False, 1.0, ""),
    0x03: ("COUNTER", 4, False, 1.0, ""),
    0x10: ("TEMPERATURE", 2, True, 0.1, "C"),
    0x11: ("HUMIDITY", 1, False, 0.5, "%"),
    0x12: ("PRESSURE", 2, False, 0.1, "hPa"),
    0x13: ("ILLUMINANCE", 2, False, 1.0, "lx"),
    0x14: ("VOLTAGE", 2, False, 1.0, "mV"),
    0x15: ("CURRENT", 2, True, 1.0, "mA"),
    0x16: ("SOIL_MOISTURE", 2, False, 0.1, "%VWC"),
    0x17: ("CONDUCTIVITY", 2, False, 1.0, "uS/cm"),
    0x18: ("PH", 2, False, 0.01, "pH"),
    0x19: ("LEVEL", 2, False, 1.0, "mm"),
    0x20: ("RAW_I16", 2, True, 1.0, ""),
    0x21: ("RAW_I32", 4, True, 1.0, ""),
    0x30: ("ALARM_STATE", 1, False, 1.0, ""),
    0x31: ("FRAME_ID", 2, False, 1.0, ""),
    0x1A: ("PERCENT", 1, False, 1.0, "%"),
    0x1B: ("ALTITUDE", 2, True, 1.0, "m"),
    0x1C: ("SPEED", 2, False, 0.1, "km/h"),
    0x1D: ("DISTANCE", 4, False, 1.0, "m"),
    0x40: ("POSITION", 8, False, 1.0, ""),
    0x41: ("THERMAL_SPOT", 6, False, 1.0, ""),
}

ERRORES = {1: "sin respuesta", 2: "CRC", 3: "respuesta rara", 4: "fuera de rango"}

# ---------------------------------------------------------------------
# Mapa de canales del banco. Es la UNICA fuente: --config imprime los
# comandos "datos canal ..." que lo cargan en el nodo de campo.
# canal: (registro, n_registros, con_signo, escala_registro, tipo)
# ---------------------------------------------------------------------
CANALES = {
    1: (0, 1, True, 0.1, 0x10),
    2: (1, 1, False, 0.1, 0x11),
    3: (2, 2, False, 1.0, 0x03),
    4: (4, 1, False, 1.0, 0x01),
    5: (5, 1, False, 0.1, 0x12),
    6: (6, 1, False, 0.1, 0x16),
    7: (7, 1, False, 1.0, 0x17),
    8: (8, 1, False, 0.01, 0x18),
    9: (9, 1, False, 1.0, 0x19),
    10: (10, 1, True, 1.0, 0x20),
    11: (11, 1, False, 1.0, 0x13),
    12: (12, 1, False, 1.0, 0x14),
}
N_REGISTROS = 13

# Resto de cada canal en el nodo: periodo (s), banda muerta y umbral.
# canal: (alias, per, db, extra)
REGLAS = {
    1: ("temp", 60, 0.5, "alto=30 hist=1 alarma=critica"),
    2: ("hum", 60, 2, ""),
    3: ("cont", 120, 0, ""),
    4: ("din", 300, 1, "prio=aviso"),
    5: ("pres", 300, 1, ""),
    6: ("suelo", 300, 1, ""),
    7: ("ec", 300, 50, ""),
    8: ("ph", 300, 0.1, ""),
    9: ("nivel", 120, 20, "bajo=200 hist=20 alarma=aviso"),
    10: ("raw16", 600, 0, ""),
    11: ("lux", 300, 100, ""),
    12: ("mv", 600, 50, ""),
}


def comandos_config():
    out = ["datos borrar todo", "datos bus 9600", "datos muestreo 5", "datos intervalo 20"]
    for canal, (reg, n, signo, escala, _tipo) in CANALES.items():
        alias, per, db, extra = REGLAS[canal]
        origen = f"1:4:{reg}" + (":2" if n == 2 else "")
        partes = [f"datos canal {canal} {alias} {origen}"]
        if signo:
            partes.append("s")
        partes += [f"x={escala:g}", f"per={per}", f"db={db:g}"]
        if extra:
            partes.append(extra)
        out.append(" ".join(partes))
    return out
VENTANA_S = 180  # cuanto atras se busca el valor servido


def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc


def decodificar(payload: bytes):
    """[flags][canal][tipo][valor]... -> (flags, [(canal, tipo, raw)]). None si mal formada."""
    if not payload:
        return None
    flags, pos, items = payload[0], 1, []
    while pos < len(payload):
        if len(payload) - pos < 2:
            return None
        canal, tipo = payload[pos], payload[pos + 1]
        if tipo not in TIPOS:
            return None
        _, n, signo, _, _ = TIPOS[tipo]
        if len(payload) - pos < 2 + n:
            return None
        raw = int.from_bytes(payload[pos + 2:pos + 2 + n], "little", signed=signo)
        items.append((canal, tipo, raw))
        pos += 2 + n
    return flags, items


# ---------------------------------------------------------------------
# Simulador del sensor
# ---------------------------------------------------------------------
class Sensor:
    def __init__(self):
        self.t0 = time.monotonic()
        self.contador = 65_500  # cruza 65535 en pocos minutos: prueba la palabra alta
        self.ultimo = self.t0
        self.fallo = False
        self.pico_hasta = 0.0
        self.historia = collections.deque()  # (t, {canal: valor fisico})
        self.peticiones = 0
        self.lock = threading.Lock()

    def registros(self):
        ahora = time.monotonic()
        t = ahora - self.t0
        self.contador = (self.contador + int((ahora - self.ultimo) * random.randint(0, 6))) & 0xFFFFFFFF
        self.ultimo = ahora
        s = lambda periodo: math.sin(2 * math.pi * t / periodo)  # noqa: E731

        temp = 22 + 4 * s(120)
        if ahora < self.pico_hasta:
            temp = 34.0
        regs = [
            round(temp * 10) & 0xFFFF,
            round((55 + 10 * s(180)) * 10),
            (self.contador >> 16) & 0xFFFF,
            self.contador & 0xFFFF,
            int(t // 45) % 2,
            round((1013.2 + 2 * s(600)) * 10),
            round((30 + 5 * s(400)) * 10),
            round(1200 + 100 * s(240)),
            round((6.8 + 0.3 * s(300)) * 100),
            round(600 + 450 * s(300)),  # baja de 200 mm: alarma de nivel
            round(-1234 + 100 * s(90)) & 0xFFFF,
            round(20000 + 15000 * s(200)),
            round(3700 + 400 * s(500)),
        ]
        with self.lock:
            self.historia.append((ahora, fisicos(regs)))
            while self.historia and self.historia[0][0] < ahora - VENTANA_S:
                self.historia.popleft()
        return regs

    def responder(self, req: bytes):
        """Peticion de 8 bytes ya con CRC valido -> respuesta, o None si no es para nosotros."""
        esclavo, fn = req[0], req[1]
        if esclavo != 1:
            return None
        if fn not in (3, 4):
            return excepcion(esclavo, fn, 1)
        inicio = (req[2] << 8) | req[3]
        cuantos = (req[4] << 8) | req[5]
        if cuantos == 0 or inicio + cuantos > N_REGISTROS:
            return excepcion(esclavo, fn, 2)
        regs = self.registros()[inicio:inicio + cuantos]
        cuerpo = bytes([esclavo, fn, 2 * cuantos]) + b"".join(r.to_bytes(2, "big") for r in regs)
        return cuerpo + crc16(cuerpo).to_bytes(2, "little")

    def valores_recientes(self, canal):
        with self.lock:
            return [v[canal] for _, v in self.historia if canal in v]

    def fallo_reciente(self):
        with self.lock:
            return self.fallo or any(not v for _, v in self.historia)


def excepcion(esclavo, fn, codigo):
    cuerpo = bytes([esclavo, fn | 0x80, codigo])
    return cuerpo + crc16(cuerpo).to_bytes(2, "little")


def fisicos(regs):
    out = {}
    for canal, (reg, n, signo, escala, _) in CANALES.items():
        if n == 2:
            v = (regs[reg] << 16) | regs[reg + 1]
        else:
            v = regs[reg]
            if signo and v & 0x8000:
                v -= 0x10000
        out[canal] = v * escala
    return out


def servir(puerto, sensor, parar, log):
    buf = bytearray()
    while not parar.is_set():
        dato = puerto.read(64)
        if not dato:
            buf.clear()  # silencio: lo que hubiera era una trama incompleta
            continue
        buf += dato
        while len(buf) >= 8:
            req = bytes(buf[:8])
            if crc16(req[:6]) != int.from_bytes(req[6:8], "little"):
                del buf[0]  # resincronizar byte a byte
                continue
            del buf[:8]
            sensor.peticiones += 1
            if sensor.fallo:
                with sensor.lock:
                    sensor.historia.append((time.monotonic(), {}))
                log(f"[sim] peticion {sensor.peticiones} ignorada (modo fallo)")
                continue
            resp = sensor.responder(req)
            if resp:
                puerto.write(resp)
                log(f"[sim] peticion {sensor.peticiones}: fn {req[1]} regs "
                    f"{(req[2] << 8) | req[3]}+{(req[4] << 8) | req[5]} servida")


# ---------------------------------------------------------------------
# Comprobador
# ---------------------------------------------------------------------
class Marcador:
    def __init__(self):
        self.tramas = self.elementos = self.ok = self.dif = self.errores = 0
        self.desacuerdos = 0
        self.por_canal = collections.Counter()
        self.origenes = collections.Counter()


def describir_alarma(raw):
    prio = ("info", "aviso", "critica", "?")[(raw >> 2) & 0x03]
    return (f"ALARMA {'ENTRA' if raw & 0x01 else 'sale'} "
            f"({'umbral bajo' if raw & 0x02 else 'umbral alto'}, {prio})")


def comprobar_linea(linea, sensor, m: Marcador, log):
    try:
        trama = json.loads(linea)
    except json.JSONDecodeError:
        log(f"[rx] linea JSON rota: {linea[:80]}")
        return
    if "datos" not in trama:
        return
    m.tramas += 1
    seq = trama.get("seq")
    m.origenes[trama.get("de")] += 1

    propio = decodificar(bytes.fromhex(trama.get("hex", "")))
    dispositivo = [(i["ch"], next(k for k, v in TIPOS.items() if v[0] == i["tipo"]),
                    i.get("raw", i.get("cod"))) for i in trama.get("items", [])]
    if propio is None or propio[1] != dispositivo:
        m.desacuerdos += 1
        log(f"[rx] seq {seq}: DESACUERDO entre el decodificador C++ y el de Python")
        log(f"     C++: {dispositivo}\n     Py : {propio}")

    flags = trama.get("flags", 0)
    marcas = "".join(n for b, n in ((1, " +MAS"), (2, " CRITICA"), (4, " ALARMA")) if flags & b)
    partes = []
    for canal, tipo, raw in (propio[1] if propio else []):
        m.elementos += 1
        m.por_canal[canal] += 1
        nombre, _, _, escala, unidad = TIPOS[tipo]
        if tipo == 0x40:
            lat = int.from_bytes((raw & 0xFFFFFFFF).to_bytes(4, "little"), "little", signed=True)
            lon = int.from_bytes(((raw >> 32) & 0xFFFFFFFF).to_bytes(4, "little"), "little", signed=True)
            partes.append(f"c{canal}=pos({lat / 1e7:.7f}, {lon / 1e7:.7f})")
            continue
        if tipo == 0x41:
            t = int.from_bytes(((raw >> 32) & 0xFFFF).to_bytes(2, "little"), "little", signed=True)
            partes.append(f"c{canal}=foco(x={raw & 0xFFFF}, y={(raw >> 16) & 0xFFFF}, {t / 10:.1f} C)")
            continue
        if tipo == 0x31:
            # Identificador de trama para el acuse: no es una medida
            partes.append(f"id={raw}")
            continue
        if tipo == 0x30:
            # Cambio de alarma del canal: no es una medida que comparar
            partes.append(f"c{canal}=" + describir_alarma(raw))
            continue
        if tipo == 0:
            m.errores += 1
            esperado = sensor.fallo_reciente() if sensor else True
            partes.append(f"c{canal}=ERROR({ERRORES.get(raw, hex(raw))})" + ("" if esperado else "?"))
            continue
        v = raw * escala
        if sensor is None:
            partes.append(f"c{canal}={v:g}{unidad}")
            continue
        candidatos = sensor.valores_recientes(canal)
        tolerancia = escala / 2 + 1e-6
        if any(abs(v - c) <= tolerancia for c in candidatos):
            m.ok += 1
            partes.append(f"c{canal}={v:g}{unidad} ok")
        else:
            m.dif += 1
            cerca = min(candidatos, key=lambda c: abs(v - c)) if candidatos else None
            partes.append(f"c{canal}={v:g}{unidad} DIFERENTE (sim mas cercano: {cerca})")
    log(f"[rx] nodo {trama.get('de')} seq {seq} saltos {trama.get('saltos')} "
        f"rssi {trama.get('rssi')} snr {trama.get('snr')} "
        f"{trama.get('len')} B{marcas}: " + ", ".join(partes))


VERBOSO_RECEPTOR = False


def leer_receptor(puerto, sensor, m, parar, log):
    while not parar.is_set():
        linea = puerto.readline().decode("utf-8", "replace").strip()
        if not linea:
            continue
        if linea.startswith("{"):
            comprobar_linea(linea, sensor, m, log)
        elif VERBOSO_RECEPTOR or linea.startswith("[datos]"):
            log(f"[receptor] {linea}")


def resumen(m: Marcador, sensor):
    print("\n=== resumen ===")
    if sensor:
        print(f"peticiones Modbus servidas: {sensor.peticiones}")
    # No se cuentan huecos de seq: el msgId es comun a todas las tramas del
    # nodo (HELLO, telemetria, datos), asi que los saltos son normales. Las
    # tramas enviadas las cuenta el propio nodo de campo ('datos').
    print(f"tramas de datos recibidas: {m.tramas}  por origen: {dict(m.origenes)}")
    print(f"elementos: {m.elementos}  coinciden: {m.ok}  diferentes: {m.dif}  errores: {m.errores}")
    print(f"desacuerdos C++/Python: {m.desacuerdos}")
    if m.por_canal:
        print("elementos por canal: " + ", ".join(f"c{c}:{n}" for c, n in sorted(m.por_canal.items())))


# ---------------------------------------------------------------------
# Autoprueba sin hardware
# ---------------------------------------------------------------------
def autoprueba():
    fallos = 0

    def check(ok, que):
        nonlocal fallos
        print(("ok    " if ok else "FALLO ") + que)
        fallos += 0 if ok else 1

    # Vector conocido de CRC Modbus: 01 03 00 00 00 01 -> 84 0A
    check(crc16(bytes([1, 3, 0, 0, 0, 1])).to_bytes(2, "little") == bytes([0x84, 0x0A]), "CRC Modbus")

    s = Sensor()
    req = bytes([1, 4, 0, 0, 0, N_REGISTROS])
    req += crc16(req).to_bytes(2, "little")
    r = s.responder(req)
    check(r is not None and len(r) == 5 + 2 * N_REGISTROS, "respuesta de 13 registros")
    check(crc16(r[:-2]) == int.from_bytes(r[-2:], "little"), "CRC de la respuesta")
    malo = bytes([1, 4, 0, 10, 0, 10])
    r = s.responder(malo + crc16(malo).to_bytes(2, "little"))
    check(r[1] == 0x84 and r[2] == 2, "excepcion 2 si se sale del mapa")
    otro = bytes([7, 4, 0, 0, 0, 1])
    check(s.responder(otro + crc16(otro).to_bytes(2, "little")) is None, "no contesta a otro esclavo")

    # Mismos vectores que la autoprueba de C++ (lib/datacore/src/selftest.cpp)
    p = bytes([0x00,
               1, 0x10]) + (-125).to_bytes(2, "little", signed=True) + bytes([
               2, 0x03]) + (4_000_000_000).to_bytes(4, "little") + bytes([
               3, 0x00, 1,
               4, 0x21]) + (-2_147_483_648).to_bytes(4, "little", signed=True)
    d = decodificar(p)
    check(d == (0, [(1, 0x10, -125), (2, 0x03, 4_000_000_000), (3, 0x00, 1), (4, 0x21, -2_147_483_648)]),
          "decodificacion de los vectores de C++")
    check(decodificar(p[:-1]) is None, "trama truncada rechazada")
    check(decodificar(bytes([0, 1, 0x7F, 0])) is None, "tipo desconocido rechazado")

    regs = [0] * N_REGISTROS
    regs[0], regs[2], regs[3], regs[10] = 0xFF83, 0x0001, 0x0002, 0xFB2E  # -12,5 C; 65538; -1234
    f = fisicos(regs)
    check(abs(f[1] + 12.5) < 1e-9 and f[3] == 65538 and f[10] == -1234, "registros con signo y de 32 bits")
    check(all(len(c) < 120 for c in comandos_config()), "los comandos caben en la consola del nodo (128)")

    print(f"autoprueba: {fallos} fallos")
    return fallos


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--rs485", help="puerto del adaptador USB-RS485 (hace de sensor)")
    ap.add_argument("--receptor", help="puerto serie del Heltec receptor")
    ap.add_argument("--baudios", type=int, default=9600, help="velocidad del bus RS-485")
    ap.add_argument("--silencioso", action="store_true", help="no mostrar cada peticion Modbus")
    ap.add_argument("--todo", action="store_true", help="mostrar todo el registro del receptor")
    ap.add_argument("--pico-a", type=float, default=0,
                    help="lanzar el pico de temperatura a los S segundos (sin teclado)")
    ap.add_argument("--duracion", type=float, default=0, help="terminar a los S segundos")
    ap.add_argument("--config", action="store_true", help="imprimir los comandos del nodo de campo")
    ap.add_argument("--puertos", action="store_true", help="listar puertos y salir")
    ap.add_argument("--autoprueba", action="store_true", help="pruebas sin hardware")
    a = ap.parse_args()

    if a.autoprueba:
        sys.exit(1 if autoprueba() else 0)
    if a.config:
        print("\n".join(comandos_config()))
        return
    global VERBOSO_RECEPTOR
    VERBOSO_RECEPTOR = a.todo

    import serial  # pyserial
    from serial.tools import list_ports

    if a.puertos or not (a.rs485 or a.receptor):
        for p in list_ports.comports():
            print(f"{p.device:8} {p.description}")
        if not a.puertos:
            print("\nindica --rs485 y/o --receptor (ver --help)")
        return

    parar = threading.Event()
    lock = threading.Lock()

    def log(texto):
        with lock:
            print(time.strftime("%H:%M:%S"), texto, flush=True)

    sensor = Sensor() if a.rs485 else None
    m = Marcador()
    hilos = []
    if a.rs485:
        prs = serial.Serial(a.rs485, a.baudios, timeout=0.02)
        quiet = (lambda _t: None) if a.silencioso else log
        hilos.append(threading.Thread(target=servir, args=(prs, sensor, parar, quiet), daemon=True))
        log(f"simulador Modbus en {a.rs485} a {a.baudios} 8N1, esclavo 1, registros 0..{N_REGISTROS - 1}")
    if a.receptor:
        # Sin tocar DTR/RTS: en la Heltec V3 esas lineas la REINICIAN, y el
        # receptor se perdia lo que llegase durante el arranque.
        prx = serial.Serial()
        prx.port, prx.baudrate, prx.timeout = a.receptor, 115200, 0.5
        prx.dtr = False
        prx.rts = False
        prx.open()
        hilos.append(threading.Thread(target=leer_receptor, args=(prx, sensor, m, parar, log), daemon=True))
        log(f"leyendo el receptor en {a.receptor}")
    for h in hilos:
        h.start()
    log("teclas: f fallo del sensor | p pico de temperatura | e resumen | q salir")

    t0 = time.monotonic()
    pico_hecho = False
    try:
        while True:
            transcurrido = time.monotonic() - t0
            if sensor and a.pico_a and not pico_hecho and transcurrido >= a.pico_a:
                pico_hecho = True
                sensor.pico_hasta = time.monotonic() + 30
                log("pico de temperatura: 34 C durante 30 s (umbral del canal 1: 30 C)")
            if a.duracion and transcurrido >= a.duracion:
                break
            if msvcrt and msvcrt.kbhit():
                k = msvcrt.getwch().lower()
                if k == "q":
                    break
                if k == "f" and sensor:
                    sensor.fallo = not sensor.fallo
                    log(f"sensor {'SIN RESPUESTA' if sensor.fallo else 'contestando'}")
                if k == "p" and sensor:
                    sensor.pico_hasta = time.monotonic() + 30
                    log("pico de temperatura: 34 C durante 30 s (umbral del canal 1: 30 C)")
                if k == "e":
                    resumen(m, sensor)
            time.sleep(0.05)
    except KeyboardInterrupt:
        pass
    parar.set()
    resumen(m, sensor)


if __name__ == "__main__":
    main()
