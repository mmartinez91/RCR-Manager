#!/usr/bin/env python3
"""
Prueba de alcance LoRa entre dos Heltec con el firmware de siempre.

    PC --USB-- Heltec A (fija)  ~~ LoRa ~~  Heltec B (se aleja, con bateria)

La A pide presentacion ('hola') cada pocos segundos. La B, sin PC, contesta
sola con su HELLO, que lleva el RSSI al que ella oye a la A. Asi cada sondeo
mide el enlace en LOS DOS sentidos:

    A oye a B  -> RSSI con el que la A recibe la respuesta de la B
    B oye a A  -> RSSI que la B declara en su HELLO

Mientras corre, escribe una etiqueta y pulsa Enter para marcar donde esta la
B ("50m", "planta 1", "tras el muro"...). q + Enter para terminar. Al final
saca un resumen por etiqueta y guarda todo en CSV.

Uso:
    python alcance.py --puerto COM3 --vecino 2
    python alcance.py --puerto COM3 --vecino 2 --duracion 30     (sin teclado)

Requiere pyserial.
"""
import argparse
import csv
import re
import statistics
import sys
import threading
import time

try:
    import msvcrt
except ImportError:  # pragma: no cover
    msvcrt = None

# "  nodo 2    yo  -23 (mej  -23 peor  -23)  me oye a -23  oidos 1  hace 1 s"
VECINO_RE = re.compile(r"nodo (\d+)\s+yo\s+(-?\d+).*?(?:me oye a (-?\d+)|NO consta).*?hace (\d+) s")
FRESCO_S = 4   # una entrada de la tabla de vecinos mas vieja no es de este sondeo


def abrir(serial, puerto):
    # Sin DTR/RTS: en la Heltec V3 reinician la placa
    p = serial.Serial()
    p.port, p.baudrate, p.timeout = puerto, 115200, 0.2
    p.dtr = False
    p.rts = False
    p.open()
    return p


def sondear(p, vecino):
    """Un 'hola' y su informe. Devuelve (a_oye_b, b_oye_a) o None si no contesta."""
    p.reset_input_buffer()
    p.write(b"hola\n")
    fin = time.monotonic() + 3.5
    texto = b""
    while time.monotonic() < fin:
        texto += p.read(4096)
    for linea in texto.decode("utf-8", "replace").splitlines():
        m = VECINO_RE.search(linea)
        if m and int(m.group(1)) == vecino and int(m.group(4)) <= FRESCO_S:
            b_oye_a = int(m.group(3)) if m.group(3) else None
            return int(m.group(2)), b_oye_a
    return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--puerto", required=True, help="puerto USB de la Heltec fija (A)")
    ap.add_argument("--vecino", type=int, default=2, help="id de nodo de la Heltec que se aleja (B)")
    ap.add_argument("--cada", type=float, default=6.0, help="segundos entre sondeos (minimo 5)")
    ap.add_argument("--csv", default="alcance.csv", help="fichero de salida")
    ap.add_argument("--duracion", type=float, default=0, help="terminar a los S segundos")
    a = ap.parse_args()
    # La B solo contesta a una peticion de presentacion cada 5 s
    a.cada = max(a.cada, 5.5)

    import serial

    p = abrir(serial, a.puerto)
    time.sleep(0.5)
    etiqueta = ["mesa"]
    filas = []
    buf = []
    parar = threading.Event()

    print(f"Sondeando al nodo {a.vecino} cada {a.cada:g} s desde {a.puerto}.")
    print("Escribe donde esta la B y pulsa Enter para marcar el punto; q + Enter para terminar.")
    print(f"punto actual: {etiqueta[0]}")

    t0 = time.monotonic()
    proximo = 0.0
    try:
        while not parar.is_set():
            if msvcrt:
                while msvcrt.kbhit():
                    c = msvcrt.getwch()
                    if c in "\r\n":
                        texto = "".join(buf).strip()
                        buf.clear()
                        if texto.lower() == "q":
                            parar.set()
                        elif texto:
                            etiqueta[0] = texto
                            print(f"\n--- punto: {texto} ---")
                    elif c == "\b":
                        if buf:
                            buf.pop()
                    else:
                        buf.append(c)
            ahora = time.monotonic()
            if a.duracion and ahora - t0 >= a.duracion:
                break
            if ahora >= proximo:
                proximo = ahora + a.cada
                r = sondear(p, a.vecino)
                hora = time.strftime("%H:%M:%S")
                if r:
                    a_oye_b, b_oye_a = r
                    txt_b = f"{b_oye_a} dBm" if b_oye_a is not None else "?"
                    print(f"{hora} [{etiqueta[0]}] A oye a B: {a_oye_b} dBm | B oye a A: {txt_b}")
                    filas.append((hora, etiqueta[0], 1, a_oye_b, b_oye_a))
                else:
                    print(f"{hora} [{etiqueta[0]}] SIN RESPUESTA")
                    filas.append((hora, etiqueta[0], 0, None, None))
            time.sleep(0.05)
    except KeyboardInterrupt:
        pass
    p.close()

    with open(a.csv, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["hora", "punto", "responde", "a_oye_b_dbm", "b_oye_a_dbm"])
        w.writerows(filas)

    print("\n=== resumen por punto ===")
    print(f"{'punto':<20} {'sondeos':>7} {'responde':>9} {'A oye a B':>12} {'B oye a A':>12}")
    vistos = []
    for f_ in filas:
        if f_[1] not in vistos:
            vistos.append(f_[1])
    for punto in vistos:
        fs = [f_ for f_ in filas if f_[1] == punto]
        ok = [f_ for f_ in fs if f_[2]]
        ab = [f_[3] for f_ in ok]
        ba = [f_[4] for f_ in ok if f_[4] is not None]
        med = lambda xs: f"{statistics.median(xs):.0f} dBm" if xs else "-"  # noqa: E731
        print(f"{punto:<20} {len(fs):>7} {100 * len(ok) / len(fs):>8.0f}% {med(ab):>12} {med(ba):>12}")
    print(f"\nguardado en {a.csv}")
    print("Referencia SF9/125 kHz: sensibilidad del SX1262 ~ -129 dBm; por debajo de "
          "~-120 dBm el enlace ya es marginal.")


if __name__ == "__main__":
    sys.exit(main())
