#!/usr/bin/env python3
"""
Cliente del enlace de configuracion por BLE, para el banco: habla con el nodo
EXACTAMENTE como la app Android (docs/config-link.md), desde el PC.

Sirve para probar el firmware sin movil, y en particular la seccion "datos"
(canales Modbus y modo del puerto RS-485) que configura la app.

    python cfglink.py --serie COM3 get datos
    python cfglink.py --serie COM3 get lecturas
    python cfglink.py --serie COM3 set datos.json
    python cfglink.py --serie COM3 prueba          prueba completa de la seccion datos

--serie: el puerto USB de la placa. Por el se le pide que abra su BLE durante
10 minutos ('abrir aqui ble 10') y se lee su codigo de emparejamiento
('movil'), que es la clave de configuracion. Sin --serie hay que dar
--codigo y --nombre (el del anuncio BLE, p. ej. RCR-CAM1).

El BLE del nodo exige vinculo LE Secure Connections con PIN (docs/config-link.md
4.8): la primera vez que el PC se conecta a una placa, el nodo genera un PIN de
6 cifras y lo ensena en su pantalla. Con --serie se lee del puerto ('[ble] PIN
de vinculacion'); sin --serie se pide por teclado. Despues Windows guarda el
vinculo. Si la placa se ha reflasheado borrando la NVS, el vinculo viejo ya no
vale: --olvidar lo quita y empareja de nuevo.

Requiere bleak, cryptography y pyserial.
"""
import argparse
import asyncio
import json
import re
import sys
import time

SERVICIO = "f1a70000-0000-1000-8000-00805f9b0001"
RX = "f1a70000-0000-1000-8000-00805f9b0002"   # movil -> nodo (write)
TX = "f1a70000-0000-1000-8000-00805f9b0003"   # nodo -> movil (notify)


def cmac(clave: bytes, msg: bytes) -> bytes:
    from cryptography.hazmat.primitives import cmac as _cmac
    from cryptography.hazmat.primitives.ciphers import algorithms
    c = _cmac.CMAC(algorithms.AES(clave))
    c.update(msg)
    return c.finalize()


def por_serie(puerto, virgen=False):
    """Abre el BLE del nodo y lee su codigo y su nombre por el puerto serie.

    virgen=True: la placa no tiene codigo de emparejamiento (solo el de alta,
    que el firmware imprime al arrancar y ensena en la OLED); devuelve None
    como codigo y solo sirve para abrir el BLE y saber el nombre."""
    import serial
    p = serial.Serial()
    p.port, p.baudrate, p.timeout = puerto, 115200, 0.3
    p.dtr = False
    p.rts = False
    p.open()
    time.sleep(0.3)
    p.reset_input_buffer()

    def orden(cmd, espera=1.5):
        p.write((cmd + "\n").encode())
        t, out = time.time(), b""
        while time.time() - t < espera:
            out += p.read(4096)
        return out.decode("utf-8", "replace")

    estado = orden("status", 1.0)
    orden("abrir aqui ble 10", 1.5)
    movil = orden("movil", 1.5)
    p.close()
    n = re.search(r"\[cli\]\s+([A-Z/]+)-(\d+)\s+\|", estado)
    # El anuncio BLE es RCR- + displayName, que por defecto es ROL-ID (RCR-CAM-1)
    nombre = f"RCR-{n.group(1)}-{n.group(2)}" if n else None
    if virgen:
        return None, nombre
    m = re.search(r"codigo:\s*([0-9A-F]{4}(?:-[0-9A-F]{4}){7})", movil)
    if not m:
        sys.exit("no he podido leer el codigo de emparejamiento por " + puerto + ":\n" + movil)
    return m.group(1), nombre


class Nodo:
    def __init__(self, cliente, mtu):
        self.c = cliente
        self.trozo = max(20, mtu - 3)
        self.buf = bytearray()
        self.cola = asyncio.Queue()
        self.rid = 0

    def _notif(self, _h, data: bytearray):
        self.buf += data
        while b"\n" in self.buf:
            linea, _, resto = self.buf.partition(b"\n")
            self.buf = bytearray(resto)
            self.cola.put_nowait(linea.decode("utf-8", "replace"))

    async def rpc(self, req: dict, espera=8.0) -> dict:
        self.rid += 1
        req = {"rid": self.rid, **req}
        datos = (json.dumps(req, separators=(",", ":")) + "\n").encode()
        # Una escritura con respuesta por trozo: lanzar varias seguidas pierde
        # las ultimas (lo mismo que le pasaba a la app, ver su README).
        for i in range(0, len(datos), self.trozo):
            await self.c.write_gatt_char(RX, datos[i:i + self.trozo], response=True)
        while True:
            linea = await asyncio.wait_for(self.cola.get(), espera)
            try:
                r = json.loads(linea)
            except json.JSONDecodeError:
                raise RuntimeError("respuesta que no es JSON: " + linea[:120])
            if r.get("rid") == self.rid:
                return r

    async def autentica(self, codigo: str):
        hola = await self.rpc({"op": "hello"})
        clave = bytes.fromhex(codigo.replace("-", ""))
        prueba = cmac(clave, b"RCR-AUTH" + bytes.fromhex(hola["chal"]))[:8].hex().upper()
        r = await self.rpc({"op": "auth", "proof": prueba})
        if not r.get("ok"):
            raise RuntimeError("el nodo rechaza la autenticacion: " + json.dumps(r))
        return hola


class PinPorSerie:
    """Escucha el puerto de la placa mientras se empareja.

    Se abre ANTES de conectar: el nodo imprime el PIN en cuanto el PC pide el
    emparejamiento, y eso puede ser antes de que Windows llame al manejador.
    """
    PATRON = re.compile(rb"PIN de vinculacion:\s*(\d{6})")

    def __init__(self, puerto):
        import serial
        import threading
        self.p = serial.Serial()
        self.p.port, self.p.baudrate, self.p.timeout = puerto, 115200, 0.2
        self.p.dtr = False
        self.p.rts = False
        self.p.open()
        self.pin = None
        self._fin = threading.Event()
        self._hilo = threading.Thread(target=self._lee, daemon=True)
        self._hilo.start()

    def _lee(self):
        buf = b""
        while not self._fin.is_set():
            buf = (buf + self.p.read(256))[-512:]
            m = self.PATRON.search(buf)
            if m:
                self.pin = m.group(1).decode()

    def espera(self, segundos=20.0):
        t = time.time()
        while self.pin is None and time.time() - t < segundos:
            time.sleep(0.1)
        return self.pin

    def cierra(self):
        self._fin.set()
        self._hilo.join(1.0)
        self.p.close()


async def empareja(direccion, pin, olvidar=False):
    """Vinculo LE Secure Connections con passkey. bleak solo sabe Just Works en
    Windows (BleakClientWinRT.pair), y el nodo lo rechaza: se usa WinRT
    directamente con la ceremonia PROVIDE_PIN.

    Va ANTES de conectar con bleak, y no es un detalle: el nodo pide cifrado en
    cuanto alguien conecta (Security Request), y si la conexion es de bleak
    Windows arranca su propio emparejamiento de sistema, sin llamar a este
    manejador, y falla con DevicePairingResultStatus 19. Visto en banco el
    2026-10-20. Abriendo la ceremonia aqui, la conexion la hace Windows ya
    dentro de ella."""
    from winrt.windows.devices.bluetooth import BluetoothLEDevice
    from winrt.windows.devices.enumeration import (
        DeviceInformation, DevicePairingKinds, DevicePairingProtectionLevel,
        DevicePairingResultStatus)
    le = await BluetoothLEDevice.from_bluetooth_address_async(
        int(direccion.replace(":", ""), 16))
    info = await DeviceInformation.create_from_id_async(le.device_information.id)
    if info.pairing.is_paired:
        if not olvidar:
            le.close()
            return
        await info.pairing.unpair_async()
        info = await DeviceInformation.create_from_id_async(le.device_information.id)

    def manejador(_s, args):
        # Cualquier otra ceremonia seria un emparejamiento sin PIN: no se acepta.
        if args.pairing_kind == DevicePairingKinds.PROVIDE_PIN:
            valor = pin()
            if valor:
                args.accept(valor)

    custom = info.pairing.custom
    token = custom.add_pairing_requested(manejador)
    try:
        r = await custom.pair_async(DevicePairingKinds.PROVIDE_PIN,
                                    DevicePairingProtectionLevel.ENCRYPTION_AND_AUTHENTICATION)
    finally:
        custom.remove_pairing_requested(token)
        le.close()
    if r.status not in (DevicePairingResultStatus.PAIRED,
                        DevicePairingResultStatus.ALREADY_PAIRED):
        sys.exit(f"el emparejamiento BLE ha fallado ({r.status}): PIN mal, fuera de "
                 "tiempo o vinculo viejo (prueba con --olvidar)")
    print("vinculado con el nodo (LE Secure Connections)")
    # La conexion de la ceremonia es de Windows y tarda en soltarse. Conectar
    # con bleak encima de ella dejaba start_notify() colgado sin plazo (banco,
    # 2026-10-20); con el vinculo ya guardado, una conexion nueva cifra sola.
    await asyncio.sleep(4.0)


async def conecta(nombre, puerto=None, olvidar=False):
    from bleak import BleakClient, BleakScanner
    print(f"buscando {nombre or 'RCR-*'} por BLE...")
    dev = await BleakScanner.find_device_by_filter(
        lambda d, ad: bool(d.name) and (d.name == nombre if nombre else d.name.startswith("RCR-")),
        timeout=15.0)
    if not dev:
        sys.exit("no aparece el nodo por BLE: abre su BLE ('abrir aqui ble 10') y acercalo")
    lector = PinPorSerie(puerto) if puerto else None

    def pin():
        if lector:
            v = lector.espera()
            print(f"PIN leido por {puerto}: {v}" if v else f"no llega el PIN por {puerto}")
            return v
        return input("PIN de 6 cifras que muestra la pantalla del nodo: ").strip()

    try:
        c = BleakClient(dev)
        if sys.platform == "win32":
            await empareja(dev.address, pin, olvidar)   # antes de conectar: ver empareja()
            await c.connect()
        else:
            await c.connect()
            await c.pair()        # BlueZ: el PIN lo pide el agente del sistema
    finally:
        if lector:
            lector.cierra()
    mtu = getattr(c, "mtu_size", 23) or 23
    n = Nodo(c, mtu)
    try:
        await asyncio.wait_for(c.start_notify(TX, n._notif), 20.0)
    except Exception as e:
        await c.disconnect()
        sys.exit(f"el nodo no deja suscribirse ({e}). Sin vinculo valido no hay "
                 "enlace: si la placa se ha reflasheado, repite con --olvidar")
    print(f"conectado a {dev.name} ({dev.address}), MTU {mtu}")
    return c, n


# ---------------------------------------------------------------------------
# Prueba completa de la seccion "datos"
# ---------------------------------------------------------------------------
CANALES_BANCO = [
    {"canal": 1, "tipo": "temp", "esclavo": 1, "fn": 4, "reg": 0, "signo": True, "x": 0.1,
     "per": 60, "db": 0.5, "umbral": "alto", "limite": 30, "hist": 1, "alarma": "critica"},
    {"canal": 2, "tipo": "hum", "esclavo": 1, "fn": 4, "reg": 1, "x": 0.1, "per": 60, "db": 2},
    {"canal": 3, "tipo": "cont", "esclavo": 1, "fn": 4, "reg": 2, "nregs": 2, "per": 120},
    {"canal": 4, "tipo": "din", "esclavo": 1, "fn": 4, "reg": 4, "per": 300, "db": 1, "prio": "aviso"},
    {"canal": 9, "tipo": "nivel", "esclavo": 1, "fn": 4, "reg": 9, "per": 120, "db": 20,
     "umbral": "bajo", "limite": 200, "hist": 20, "alarma": "aviso"},
]


async def prueba(n):
    fallos = 0

    def comprueba(nombre, cond, detalle=""):
        nonlocal fallos
        print(("  ok   · " if cond else "  FALLO· ") + nombre + ("" if cond else f" -> {detalle}"))
        fallos += 0 if cond else 1

    print("\n[1] Lectura de la seccion")
    r = await n.rpc({"op": "get", "what": ["datos"]})
    d = r.get("datos", {})
    comprueba("get datos responde", r.get("ok") and "canales" in d, json.dumps(r)[:200])
    comprueba("trae la lista de tipos", "temp" in d.get("tipos", []), d.get("tipos"))
    original = d

    print("\n[2] Escritura de canales, modo y bus")
    r = await n.rpc({"op": "set", "save": True, "datos": {
        "modo": "modbus", "bus": {"baudios": 9600, "muestreoS": 5, "intervaloS": 20},
        "canales": CANALES_BANCO}})
    comprueba("se aplica", r.get("ok") and "datos.canales" in r.get("applied", []), json.dumps(r))
    r = await n.rpc({"op": "get", "what": ["datos"]})
    d = r["datos"]
    comprueba("se leen los 5 canales", [c["canal"] for c in d["canales"]] == [1, 2, 3, 4, 9],
              [c["canal"] for c in d["canales"]])
    c1 = d["canales"][0]
    comprueba("el canal 1 vuelve igual", c1["tipo"] == "temp" and c1["signo"] is True and
              abs(c1["x"] - 0.1) < 1e-6 and c1["umbral"] == "alto" and c1["limite"] == 30 and
              c1["alarma"] == "critica", c1)
    comprueba("el contador de 32 bits", d["canales"][2]["nregs"] == 2)
    comprueba("modo modbus", d["modo"] == "modbus", d["modo"])

    print("\n[3] Una lista con un canal mal se rechaza ENTERA, con la ruta del campo")
    malos = [dict(CANALES_BANCO[0]), {**CANALES_BANCO[1], "reg": 70000}]
    r = await n.rpc({"op": "set", "datos": {"canales": malos}})
    rech = r.get("rejected", [])
    comprueba("rechazo con ruta datos.canales[1].reg",
              any(x.get("field") == "datos.canales[1].reg" for x in rech), json.dumps(rech))
    d = (await n.rpc({"op": "get", "what": ["datos"]}))["datos"]
    comprueba("y la lista anterior sigue intacta", len(d["canales"]) == 5, len(d["canales"]))
    r = await n.rpc({"op": "set", "datos": {"canales": [{**CANALES_BANCO[0], "tipo": "ALARM_STATE"}]}})
    comprueba("un tipo de control no vale como canal",
              any(x.get("field") == "datos.canales[0].tipo" for x in r.get("rejected", [])),
              json.dumps(r))
    r = await n.rpc({"op": "set", "datos": {"canales": [CANALES_BANCO[0], CANALES_BANCO[0]]}})
    comprueba("canal repetido",
              any(x.get("why") == "duplicate" for x in r.get("rejected", [])), json.dumps(r))
    r = await n.rpc({"op": "set", "datos": {"modo": "satelite", "bus": {"baudios": 1234}}})
    campos = {x.get("field") for x in r.get("rejected", [])}
    comprueba("modo y baudios fuera de rango",
              {"datos.modo", "datos.bus.baudios"} <= campos, campos)

    print("\n[4] Lecturas en vivo")
    await asyncio.sleep(7)   # al menos un muestreo
    r = await n.rpc({"op": "get", "what": ["lecturas"]})
    lec = r.get("lecturas", {})
    comprueba("get lecturas responde con los canales", len(lec.get("canales", [])) == 5,
              json.dumps(lec)[:300])
    print("    " + json.dumps(lec)[:400])

    print("\n[5] Modo tunel, persistente")
    r = await n.rpc({"op": "set", "datos": {"modo": "tunel",
                                            "tunel": {"baudios": 9600, "destino": 65535}}})
    comprueba("se aplica el modo tunel", "datos.modo" in r.get("applied", []), json.dumps(r))
    d = (await n.rpc({"op": "get", "what": ["datos"]}))["datos"]
    comprueba("se lee como tunel", d["modo"] == "tunel" and d["tunel"]["destino"] == 65535, d)
    comprueba("y los canales se conservan aunque no se usen", len(d["canales"]) == 5)

    return fallos, original


ROLES = {"campo": 0, "camara": 0, "repetidor": 1, "router": 2}


async def alta(a):
    """op:"enroll" de una placa virgen por BLE, igual que la app (config-link.md 9.4).

    El codigo de alta (4 grupos de 4 hex) es el de la OLED, o el que imprime el
    firmware al arrancar ('[main]  codigo para la app'). La frase se lee de la
    variable de entorno RCR_FRASE o se pide sin eco: no va en la linea de
    ordenes ni se imprime."""
    import getpass
    import os
    if not a.codigo or not re.fullmatch(r"[0-9A-F]{4}(?:-[0-9A-F]{4}){3}", a.codigo):
        sys.exit("alta: falta --codigo con el codigo de alta de la pantalla (XXXX-XXXX-XXXX-XXXX)")
    if not (a.red and a.id and a.rol in ROLES):
        sys.exit("alta: hacen falta --red, --id y --rol (campo|repetidor|router)")
    frase = os.environ.get("RCR_FRASE") or getpass.getpass("frase de la red: ")
    nombre = a.nombre
    if a.serie:
        _, nombre_serie = por_serie(a.serie, virgen=True)
        nombre = nombre or nombre_serie
    c, n = await conecta(nombre, a.serie, a.olvidar)
    try:
        hola = await n.rpc({"op": "hello"})
        if hola.get("init", True):
            sys.exit("la placa ya esta dada de alta (init != false): 'fabrica si' antes")
        print(f"placa virgen {hola.get('mac')}, needs={hola.get('needs')}, fw {hola.get('fw')}")
        r = await n.rpc({"op": "enroll", "code": a.codigo, "netName": a.red,
                         "passphrase": frase, "nodeId": a.id, "role": ROLES[a.rol],
                         "cameras": a.camaras}, espera=20.0)
        if not r.get("ok"):
            sys.exit("el nodo rechaza el alta: " + json.dumps(r))
        # El pairingCode es la configKey del nodo: se confirma que ha llegado
        # pero no se imprime entero.
        pc = r.get("pairingCode", "")
        print(f"alta ok: id={r.get('id')} rol={r.get('role')} red={r.get('netId')} "
              f"pairingCode={pc[:4]}-...-{pc[-4:]} reinicio={r.get('rebootNeeded')}")
    finally:
        try:
            await c.disconnect()
        except Exception:
            pass                  # el nodo se reinicia tras contestar
    return 0


async def main_async(a):
    if a.orden == "alta":
        return await alta(a)
    codigo, nombre = (a.codigo, a.nombre)
    if a.serie:
        codigo, nombre_serie = por_serie(a.serie)
        nombre = nombre or nombre_serie
    if not codigo:
        sys.exit("falta --serie o --codigo")
    c, n = await conecta(nombre, a.serie, a.olvidar)
    try:
        hola = await n.autentica(codigo)
        print(f"sesion abierta con el nodo {hola.get('id')} ({hola.get('name')}), fw {hola.get('fw')}")
        if a.orden == "get":
            r = await n.rpc({"op": "get", "what": a.args or ["datos"]})
            print(json.dumps(r, indent=2, ensure_ascii=False))
        elif a.orden == "set":
            with open(a.args[0], encoding="utf-8") as f:
                cuerpo = json.load(f)
            r = await n.rpc({"op": "set", "save": True, **cuerpo})
            print(json.dumps(r, indent=2, ensure_ascii=False))
        elif a.orden == "prov":
            # Provision de la subida a la plataforma: URL, token y CA. El token
            # se lee de su fichero y NO se imprime; el nodo tampoco lo devuelve
            # (los secretos vuelven como "***"). Ver docs/config-link.md 5.6.
            import os
            tls = a.tls or os.path.join(os.path.dirname(__file__), "..", "..", "..",
                                         "platform", "data", "banco-tls")
            with open(os.path.join(tls, "token-router-2.txt"), encoding="utf-8") as f:
                token = f.read().strip()
            with open(os.path.join(tls, "ca.crt"), encoding="utf-8") as f:
                ca = f.read()
            if not a.url or not a.url.startswith("https://"):
                sys.exit("falta --url https://... (la del banco: tools/banco-https.js estado)")
            r = await n.rpc({"op": "set", "save": True, "prov": {
                "httpPostUrl": a.url, "ingestToken": token, "httpCaPem": ca}})
            print("aplicado:", r.get("applied"), "| rechazado:", r.get("rejected"),
                  "| reinicio:", r.get("rebootNeeded"))
            r = await n.rpc({"op": "get", "what": ["prov", "settings"]})
            p = r.get("prov", {})
            print("prov:", {k: p.get(k) for k in ("httpPostUrl", "ingestToken", "httpCaPem", "ssid", "source")})
            st = r.get("settings", {})
            print("wifi:", {k: st.get(k) for k in ("wifiMode", "ssid", "ssid2")})
        elif a.orden == "prueba":
            fallos, _ = await prueba(n)
            print(f"\nprueba de la seccion datos: {fallos} fallos")
            return 1 if fallos else 0
    finally:
        await c.disconnect()
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--serie", help="puerto USB de la placa (abre su BLE y lee el codigo)")
    ap.add_argument("--codigo", help="codigo de emparejamiento XXXX-XXXX-...")
    ap.add_argument("--nombre", help="nombre BLE del nodo, p. ej. RCR-CAM1")
    ap.add_argument("--olvidar", action="store_true",
                    help="quita el vinculo BLE que tenga Windows con la placa y empareja de nuevo")
    ap.add_argument("orden", choices=["get", "set", "prueba", "prov", "alta"])
    ap.add_argument("--red", help="alta: nombre de la red de malla")
    ap.add_argument("--id", type=int, help="alta: nodeId (1..65534)")
    ap.add_argument("--rol", help="alta: campo | repetidor | router")
    ap.add_argument("--camaras", type=int, default=0, help="alta: camaras (>=1 si rol campo)")
    ap.add_argument("--url", help="prov: URL https de ingesta")
    ap.add_argument("--tls", help="prov: carpeta con ca.crt y token-router-2.txt")
    ap.add_argument("args", nargs="*")
    a = ap.parse_args()
    sys.exit(asyncio.run(main_async(a)))


if __name__ == "__main__":
    main()
