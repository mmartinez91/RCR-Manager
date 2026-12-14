#!/usr/bin/env python3
"""
Fase 1 del banco: probar el enlace RS-485 PC -> Heltec, sin LoRa.

    PC --USB-RS485== A/B ==TTL-RS485-- Heltec --USB-- PC
       (este script envia)                (este script lee lo recibido)

El PC hace de camara: envia tramas por el adaptador USB-RS485. La Heltec,
con el firmware de siempre en modo monitor ('rs485 escucha'), vuelca cada
trama que recibe por su USB, y este script compara byte a byte lo enviado
con lo recibido.

Fase 2 (--receptor): la Heltec A reenvia cada trama por LoRa (MSG_SERIAL)
y la que se compara es la que vuelca la Heltec B:

    PC --RS-485--> Heltec A ~~LoRa~~> Heltec B --USB--> PC

Uso:
    python rs485_prueba.py --puertos
    python rs485_prueba.py --rs485 COM5 --heltec COM7
    python rs485_prueba.py --rs485 COM5 --heltec COM7 --reverso
    python rs485_prueba.py --rs485 COM5                  (solo envia; mira el monitor a mano)
    python rs485_prueba.py --rs485 COM4 --heltec COM3 --receptor COM5   (fase 2)

Tramas que simulan la camara (--modo, por defecto mixto):
    texto    linea ASCII con evento, temperatura y pixel (formato INVENTADO:
             el modelo de camara no esta decidido)
    pelco    Pelco-D de 7 bytes, lo que suele hablar el RS-485 de una camara
    binario  32 bytes con todos los patrones de bits y CRC: delata baudios o
             polaridad mal antes que el texto
    largo    43 a 256 B, por los bordes de la fragmentacion LoRa (fase 2)

--reverso prueba ademas el sentido contrario (Heltec -> PC), que es el que
ejercita el pin DE del modulo TTL-RS485.

Tecla q para salir (Windows). Requiere pyserial.
"""
import argparse
import collections
import math
import random
import re
import sys
import threading
import time

try:
    import msvcrt
except ImportError:  # pragma: no cover
    msvcrt = None

PLAZO_S = 3.0   # una trama no vista en este tiempo se da por perdida
RX_RE = re.compile(r"\[rs485\] RX n=(\d+) hex=([0-9a-f]*)")
LORA_RE = re.compile(r"\[rs485\] LORA de=(\d+) puerto=\d+ saltos=(\d+) rssi=(-?[\d.]+) "
                     r"snr=(-?[\d.]+) n=\d+ hex=([0-9a-f]*)")
FRAGS_RE = re.compile(r" frags=(\d+)")
ACUSADA_RE = re.compile(r"LORA acusada seq=\d+ frags=(\d+) emitidos=(\d+) intentos=(\d+)")


def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc


# ---------------------------------------------------------------------
# Tramas de la "camara"
# ---------------------------------------------------------------------
def trama_texto(seq):
    alarma = (seq // 5) % 2 == 1
    t = 87.5 if alarma else 24 + 3 * math.sin(seq / 4)
    x, y = (220 + seq % 7, 170 - seq % 5) if alarma else (0, 0)
    # <= 45 B: es lo que cabe en una trama LoRa sin fragmentar (fase 2)
    return (f"C1;SEQ={seq % 1000};EVT={'ALARMA' if alarma else 'NORMAL'};"
            f"T={t:.1f};X={x};Y={y}\r\n").encode()


def trama_pelco(seq):
    # FF dir cmd1 cmd2 dato1 dato2 suma(bytes 1..5) mod 256
    cmds = [(0x00, 0x04), (0x00, 0x02), (0x00, 0x08), (0x00, 0x10), (0x00, 0x00)]
    c1, c2 = cmds[seq % len(cmds)]
    cuerpo = bytes([0x01, c1, c2, seq & 0xFF, 0x20])
    return b"\xff" + cuerpo + bytes([sum(cuerpo) & 0xFF])


def trama_binaria(seq):
    cuerpo = seq.to_bytes(2, "big") + bytes([0x00, 0xFF, 0x55, 0xAA, 0x0F, 0xF0, 0x80, 0x01])
    cuerpo += bytes((seq * 7 + i * 31) & 0xFF for i in range(20))
    return cuerpo + crc16(cuerpo).to_bytes(2, "little")


# Largos que pasan justo por los bordes de la fragmentacion (43 B por
# fragmento en serie_lora.h) y por el maximo del monitor (256 B).
LARGOS = [43, 44, 86, 87, 129, 130, 172, 200, 215, 256, 60, 150]


def trama_larga(seq):
    """Informe largo de una camara: varias zonas de termometria (formato INVENTADO)."""
    n = LARGOS[seq % len(LARGOS)]
    txt = f"C1;SEQ={seq};LEN={n};"
    z = 0
    while len(txt) < n:
        txt += f"Z{z}=T{20 + (seq + z) % 70}.{z % 10},X{(seq * 13 + z * 41) % 640},Y{(z * 29) % 512};"
        z += 1
    return (txt[:n - 2] + "\r\n").encode()


MODOS = {"texto": [trama_texto], "pelco": [trama_pelco], "binario": [trama_binaria],
         "largo": [trama_larga],
         "mixto": [trama_texto, trama_pelco, trama_binaria, trama_larga]}


# ---------------------------------------------------------------------
class Prueba:
    def __init__(self, log):
        self.log = log
        self.lock = threading.Lock()
        self.pendientes = []   # (seq, bytes, t_envio)
        self.enviadas = self.ok = self.diferentes = self.perdidas = self.extra = 0
        self.rev_pend = {}     # texto -> t
        self.rev_ok = self.rev_perdidas = 0
        self.rx_pc = bytearray()
        self.radio = []        # (rssi, snr, saltos) de cada trama recibida por LoRa
        self.frags = collections.Counter()   # tramas recibidas por numero de fragmentos
        # Lo que cuenta la Heltec A del acuse
        self.acusadas = self.sin_acuse = self.reenvios = 0
        self.intentos = collections.Counter()
        self.fase = 1

    def enviada(self, seq, datos):
        with self.lock:
            self.pendientes.append((seq, datos, time.monotonic()))
            self.enviadas += 1

    def recibida(self, datos: bytes):
        ahora = time.monotonic()
        with self.lock:
            for i, (seq, d, t) in enumerate(self.pendientes):
                if d == datos:
                    del self.pendientes[i]
                    self.ok += 1
                    self.log(f"OK        #{seq} {len(datos)} B en {1000 * (ahora - t):.0f} ms")
                    return
            if not self.pendientes:
                self.extra += 1
                self.log(f"INESPERADA {len(datos)} B sin nada enviado: {datos[:24].hex()}"
                         " (ruido en el bus, o eco de un modulo automatico)")
                return
            # Se compara con la mas antigua pendiente: es la que deberia haber llegado
            seq, d, _ = self.pendientes.pop(0)
            self.diferentes += 1
            self.log(f"DIFERENTE #{seq}: enviada {len(d)} B, recibida {len(datos)} B")
            self.log(f"   enviada : {d[:32].hex(' ')}")
            self.log(f"   recibida: {datos[:32].hex(' ')}")
            self.log("   " + diagnostico(d, datos))

    def caducar(self):
        ahora = time.monotonic()
        with self.lock:
            vivas = []
            for seq, d, t in self.pendientes:
                if ahora - t > PLAZO_S:
                    self.perdidas += 1
                    self.log(f"PERDIDA   #{seq} ({len(d)} B): la Heltec no ha volcado nada")
                else:
                    vivas.append((seq, d, t))
            self.pendientes = vivas
            for txt, t in list(self.rev_pend.items()):
                if ahora - t > PLAZO_S:
                    del self.rev_pend[txt]
                    self.rev_perdidas += 1
                    self.log(f"REVERSO PERDIDO '{txt}': el PC no lo ha recibido "
                             "(pin DE, o TX/RX de la Heltec)")

    def resumen(self):
        print(f"\n=== resumen fase {self.fase} ===")
        tramo = "PC -> Heltec" if self.fase == 1 else "PC -> A ~LoRa~> B"
        print(f"{tramo}: enviadas {self.enviadas}  ok {self.ok}  diferentes {self.diferentes}  "
              f"perdidas {self.perdidas}  inesperadas {self.extra}")
        if self.radio:
            rssi = [r for r, _, _ in self.radio]
            snr = [s for _, s, _ in self.radio]
            print(f"radio: RSSI {min(rssi):.0f}..{max(rssi):.0f} dBm  SNR {min(snr):.1f}..{max(snr):.1f} dB"
                  f"  saltos {sorted(set(h for _, _, h in self.radio))}")
        if self.frags:
            print("fragmentos por trama: " + ", ".join(f"{k}: {v}" for k, v in sorted(self.frags.items())))
        if self.acusadas or self.sin_acuse:
            print(f"acuse en A: acusadas {self.acusadas}  sin acuse {self.sin_acuse}  "
                  f"fragmentos reenviados {self.reenvios}  intentos por trama "
                  + ", ".join(f"{k}: {v}" for k, v in sorted(self.intentos.items())))
        if self.extra and self.fase == 2:
            print("OJO: 'inesperadas' en fase 2 = tramas que B entrego dos veces")
        if self.rev_ok or self.rev_perdidas or self.rev_pend:
            print(f"Heltec -> PC: ok {self.rev_ok}  perdidas {self.rev_perdidas}")
        if self.enviadas and self.ok == self.enviadas and not self.diferentes:
            print("Enlace RS-485 correcto: se puede pasar a la fase 2 (LoRa)." if self.fase == 1
                  else "Enlace RS-485 + LoRa correcto de punta a punta.")


def diagnostico(env: bytes, rec: bytes) -> str:
    if not rec:
        return "vacia"
    iguales = sum(1 for a, b in zip(env, rec) if a == b)
    if iguales == 0:
        return ("ningun byte coincide: baudios distintos, o A/B cruzados "
                "(prueba a intercambiar A y B)")
    if len(rec) < len(env) and env.startswith(rec):
        return "llega cortada: la Heltec trocea por silencio; repite, o sube --cada"
    if len(rec) > len(env) and rec.startswith(env):
        return "llegan dos tramas juntas: sube --cada"
    return f"{iguales}/{min(len(env), len(rec))} bytes coinciden: ruido o masa sin unir (GND comun)"


# ---------------------------------------------------------------------
def leer_heltec(p, prueba, parar, todo, log, cuenta_rx=True, nombre="heltec"):
    while not parar.is_set():
        linea = p.readline().decode("utf-8", "replace").rstrip()
        if not linea:
            continue
        m = RX_RE.search(linea)
        if m and cuenta_rx:
            prueba.recibida(bytes.fromhex(m.group(2)))
            continue
        a = ACUSADA_RE.search(linea)
        if a:
            frags, emitidos, intentos = (int(x) for x in a.groups())
            with prueba.lock:
                prueba.acusadas += 1
                prueba.reenvios += emitidos - frags
                prueba.intentos[intentos] += 1
        elif "SIN ACUSE" in linea:
            with prueba.lock:
                prueba.sin_acuse += 1
        elif todo or linea.startswith("[rs485]") or linea.startswith("[cli]"):
            if m:
                continue   # en fase 2 el RX local de A no se cuenta ni se repite
            log(f"  {nombre} | {linea}")


def leer_receptor(p, prueba, parar, todo, log):
    """Fase 2: lo que la Heltec B recibe por LoRa."""
    while not parar.is_set():
        linea = p.readline().decode("utf-8", "replace").rstrip()
        if not linea:
            continue
        m = LORA_RE.search(linea)
        if m:
            prueba.radio.append((float(m.group(3)), float(m.group(4)), int(m.group(2))))
            f = FRAGS_RE.search(linea)
            if f:
                prueba.frags[int(f.group(1))] += 1
            prueba.recibida(bytes.fromhex(m.group(5)))
        elif ("LORA incompleta" in linea or "malformado" in linea or "perdida simulada" in linea
              or "retenido" in linea):
            log(f"  B | {linea}")
        elif todo or linea.startswith("[cli]") or "ENROLADO" in linea:
            log(f"  B | {linea}")


def leer_bus(p, prueba, parar, log):
    """Lo que llega al PC por el RS-485 (solo con --reverso)."""
    while not parar.is_set():
        d = p.read(256)
        if not d:
            continue
        with prueba.lock:
            prueba.rx_pc += d
            while b"\r\n" in prueba.rx_pc:
                linea, _, resto = prueba.rx_pc.partition(b"\r\n")
                prueba.rx_pc = bytearray(resto)
                txt = linea.decode("ascii", "replace")
                if txt in prueba.rev_pend:
                    t = prueba.rev_pend.pop(txt)
                    prueba.rev_ok += 1
                    log(f"REVERSO OK '{txt}' en {1000 * (time.monotonic() - t):.0f} ms")
                elif txt:
                    log(f"bus -> PC: '{txt}'")


def abrir_heltec(serial, puerto):
    # Sin tocar DTR/RTS: en la Heltec V3 esas lineas reinician la placa o la
    # dejan en modo de grabacion.
    p = serial.Serial()
    p.port, p.baudrate, p.timeout = puerto, 115200, 0.3
    p.dtr = False
    p.rts = False
    p.open()
    return p


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--rs485", help="puerto del adaptador USB-RS485 (hace de camara)")
    ap.add_argument("--heltec", help="puerto USB de la Heltec (para comprobar)")
    ap.add_argument("--baudios", type=int, default=9600)
    ap.add_argument("--modo", choices=sorted(MODOS), default="mixto")
    ap.add_argument("--cada", type=float, default=1.0, help="segundos entre tramas")
    ap.add_argument("--n", type=int, default=0, help="numero de tramas (0 = sin fin)")
    ap.add_argument("--reverso", action="store_true", help="probar tambien Heltec -> PC")
    ap.add_argument("--receptor", help="fase 2: puerto USB de la Heltec B que recibe por LoRa")
    ap.add_argument("--destino", type=int, default=2, help="fase 2: id de nodo de la Heltec B (alta)")
    ap.add_argument("--perder", type=int, default=0,
                    help="fase 2: %% de fragmentos que B descarta a proposito (prueba el acuse)")
    ap.add_argument("--perder-acuses", type=int, default=0,
                    help="fase 2: %% de acuses que A descarta a proposito")
    ap.add_argument("--todo", action="store_true", help="mostrar todo el registro de la Heltec")
    ap.add_argument("--cruzado", action="store_true",
                    help="la Heltec intercambia RX/TX por software (diagnostico de cableado)")
    ap.add_argument("--puertos", action="store_true")
    a = ap.parse_args()

    import serial
    from serial.tools import list_ports

    if a.puertos or not a.rs485:
        for p in list_ports.comports():
            print(f"{p.device:8} {p.description}")
        if not a.puertos:
            print("\nfalta --rs485 (ver --help)")
        return

    lock = threading.Lock()

    def log(t):
        with lock:
            print(time.strftime("%H:%M:%S"), t, flush=True)

    prueba = Prueba(log)
    parar = threading.Event()
    bus = serial.Serial(a.rs485, a.baudios, timeout=0.05)
    log(f"PC -> bus por {a.rs485} a {a.baudios} 8N1, modo {a.modo}, una trama cada {a.cada:g} s")

    global PLAZO_S
    fase2 = bool(a.receptor)
    if fase2:
        if not a.heltec:
            sys.exit("--receptor necesita tambien --heltec (la Heltec A, la del RS-485)")
        prueba.fase = 2
        PLAZO_S = 60.0  # fragmentos a ~1,3 s + hasta 5 plazos de acuse (4, 6, 9, 13,5 s)
        rec = abrir_heltec(serial, a.receptor)
        threading.Thread(target=leer_receptor, args=(rec, prueba, parar, a.todo, log),
                         daemon=True).start()
        log(f"Heltec B (receptor LoRa) en {a.receptor}")
        time.sleep(0.5)
        rec.write(f"rs485 perder {a.perder}\n".encode())

    hel = None
    if a.heltec:
        hel = abrir_heltec(serial, a.heltec)
        threading.Thread(target=leer_heltec,
                         args=(hel, prueba, parar, a.todo, log, not fase2, "A" if fase2 else "heltec"),
                         daemon=True).start()
        time.sleep(0.5)
        orden = (f"rs485 escucha {a.baudios}" + (" cruzado" if a.cruzado else "")
                 + (f" reenviar {a.destino}" if fase2 else ""))
        hel.write((orden + "\n").encode())
        if fase2:
            time.sleep(0.3)
            hel.write(f"rs485 perder {a.perder_acuses}\n".encode())
        log(f"Heltec en {a.heltec}: pedido '{orden}'")
        time.sleep(1.0)
    else:
        log("sin --heltec: abre el monitor de la Heltec, escribe 'rs485 escucha' y mira las lineas RX")
    if a.reverso:
        if not hel:
            log("--reverso necesita --heltec: se ignora")
        else:
            threading.Thread(target=leer_bus, args=(bus, prueba, parar, log), daemon=True).start()

    seq = 0
    proxima = time.monotonic()
    try:
        while a.n == 0 or seq < a.n:
            if msvcrt and msvcrt.kbhit() and msvcrt.getwch().lower() == "q":
                break
            ahora = time.monotonic()
            if ahora >= proxima:
                proxima = ahora + a.cada
                gen = MODOS[a.modo][seq % len(MODOS[a.modo])]
                datos = gen(seq)
                bus.write(datos)
                bus.flush()
                prueba.enviada(seq, datos)
                vista = datos.decode("ascii", "replace").strip() if gen is trama_texto else datos.hex(" ")
                log(f"enviada  #{seq} {len(datos)} B: {vista[:70]}")
                if a.reverso and hel and seq % 3 == 2:
                    # A mitad de intervalo, para no pisar la trama del PC en el bus
                    time.sleep(a.cada / 2)
                    txt = f"PING-{seq}-{random.randint(100, 999)}"
                    with prueba.lock:
                        prueba.rev_pend[txt] = time.monotonic()
                    hel.write(f"rs485 enviar {txt}\n".encode())
                seq += 1
            prueba.caducar()
            time.sleep(0.02)
        # Ultimas respuestas: hasta que no quede nada pendiente o venza el plazo
        fin = time.monotonic() + PLAZO_S
        while time.monotonic() < fin:
            with prueba.lock:
                quedan = len(prueba.pendientes) + len(prueba.rev_pend)
            if not quedan:
                time.sleep(3)   # por si B entrega algo dos veces
                break
            time.sleep(0.2)
        prueba.caducar()
    except KeyboardInterrupt:
        pass
    parar.set()
    if hel:
        hel.write(b"rs485 perder 0\n")
        hel.write(b"rs485 parar\n")
    if a.receptor:
        rec.write(b"rs485 perder 0\n")
    prueba.resumen()


if __name__ == "__main__":
    main()
