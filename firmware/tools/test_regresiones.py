#!/usr/bin/env python3
"""Guardas estaticas contra la reaparicion de defectos ya corregidos.

Hermano de test_compliance_guards.py, que cubre lo normativo (radio, duty
cycle, TLS, OTA). Este cubre los defectos de la auditoria de 2026-09-04.

NO es un test funcional: no ejecuta el firmware. Comprueba que las guardas
siguen en el codigo, que es exactamente lo que se pierde en una refactorizacion
descuidada. Un defecto que vuelve por la puerta de atras cuesta mucho mas de
encontrar la segunda vez, porque ya se dio por resuelto.

Uso:  python tools/test_regresiones.py
"""

import re
import sys
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
FALLOS = []


def leer(rel):
    p = RAIZ / rel
    if not p.exists():
        FALLOS.append(f"{rel}: no existe")
        return ""
    return p.read_text(encoding="utf-8", errors="replace")


def exige(rel, patron, motivo, flags=0):
    """El patron TIENE que aparecer."""
    txt = leer(rel)
    if txt and not re.search(patron, txt, flags):
        FALLOS.append(f"{rel}: falta la guarda -> {motivo}")


def prohibe(rel, patron, motivo, flags=0):
    """El patron NO puede aparecer."""
    txt = leer(rel)
    if txt and re.search(patron, txt, flags):
        FALLOS.append(f"{rel}: ha vuelto el defecto -> {motivo}")


def sin_comentarios(texto):
    """Quita // y /* */ para no dar por buena una guarda que solo esta citada
    en un comentario. Es tosco pero suficiente: no hay cadenas con '//' en las
    zonas que se comprueban."""
    texto = re.sub(r"/\*.*?\*/", "", texto, flags=re.S)
    return re.sub(r"//[^\n]*", "", texto)


def exige_codigo(rel, patron, motivo, flags=0):
    txt = sin_comentarios(leer(rel))
    if txt and not re.search(patron, txt, flags):
        FALLOS.append(f"{rel}: falta la guarda (en codigo, no en comentario) -> {motivo}")


def prohibe_codigo(rel, patron, motivo, flags=0):
    txt = sin_comentarios(leer(rel))
    if txt and re.search(patron, txt, flags):
        FALLOS.append(f"{rel}: ha vuelto el defecto -> {motivo}")


# --- unicidad de msgId: el nonce de AES-CTR depende de esto ---------------
# El defecto original [CRI-001]: 'msglim' guardaba la base del bloque en vez
# del limite, asi que tras un reinicio se reutilizaban msgId ya emitidos y con
# ellos el keystream. Se reserva por bloques y se persiste ANTES de consumir.
exige_codigo("src/mesh_node.cpp", r"reserveMsgBlock\s*\(",
             "reserva de msgId por bloques")
exige_codigo("src/mesh_node.cpp", r"putUShort\s*\(\s*\"msglim\"",
             "'msglim' debe persistirse")
exige_codigo("src/mesh_node.cpp", r"_epoch\s*=\s*\(uint8_t\)\(\s*_epoch\s*\+\s*1\s*\)",
             "el epoch sube al desbordar el msgId")
# Y el resultado de esas escrituras SE COMPRUEBA: si NVS falla en silencio, el
# limite se queda en RAM y al reiniciar se repite la serie con el mismo epoch.
exige_codigo("src/mesh_node.cpp", r"putUShort\s*\(\s*\"msglim\".*?\)\s*==\s*0",
             "comprobar el resultado de escribir 'msglim'", re.S)
exige_codigo("src/mesh_node.cpp", r"markIdsUnsafe",
             "senalizar que los contadores no se han persistido")

# --- frescura: una grabacion del aire no vale para siempre ----------------
exige_codigo("src/mesh_node.cpp", r"bool\s+MeshNode::freshOk\s*\(",
             "ventana anti-reenvio por origen")
# El epoch se compara como contador CIRCULAR. Con un entero plano, la vuelta
# 255 -> 1 parece un salto atras enorme y silencia al nodo para siempre.
exige_codigo("src/mesh_node.cpp", r"\(int8_t\)\(uint8_t\)\(\s*epoch\s*-\s*slot->epoch\s*\)",
             "comparacion circular del epoch en freshOk")
# Se aplica a los dos caminos: al general y al HELLO, que no entra en la dedup.
if leer("src/mesh_node.cpp").count("freshOk(hdr.originId") < 2:
    FALLOS.append("src/mesh_node.cpp: freshOk debe aplicarse tambien al MSG_HELLO, "
                  "que no entra en la tabla de deduplicacion")

# --- vecinos: lastRelay va fuera del MIC ---------------------------------
# Un duplicado puede refrescar un vecino conocido, pero no crear ni desalojar
# ranuras: si no, se inyectan vecinos fantasma reenviando tramas validas.
exige_codigo("src/mesh_node.cpp", r"noteNeighbor\s*\(\s*hdr\s*,\s*rx\s*,\s*now\s*,\s*d\.isNew\s*\)",
             "noteNeighbor solo asigna ranura con trama nueva")
exige_codigo("src/mesh_node.cpp", r"if\s*\(\s*!existente\s*&&\s*!mayAllocate\s*\)\s*return",
             "un duplicado no puede crear ranura de vecino")

# --- tabla anti-reenvio de MSG_ACCESS ------------------------------------
# Con la tabla llena se DESCARTA. Desalojar permitia tirar el ancla de un nodo
# legitimo inundando desde otros origenes y reproducirle comandos grabados.
prohibe_codigo("src/mesh_node.cpp", r"slot\s*=\s*free_\s*\?\s*free_\s*:\s*&_accessSeq\[0\]",
               "el desbordamiento de _accessSeq no puede desalojar el slot 0")

# --- centinelas de tiempo: 0 no puede significar "no activo" -------------
# (int32_t)(now - 0) < 0 se vuelve cierto a los ~24,86 dias de millis().
exige_codigo("src/config_link.cpp", r"bool\s+lockActive\s*\(",
             "el bloqueo por intentos usa un flag propio, no el centinela 0")
exige_codigo("src/config_link.cpp", r"g_locked\s*=\s*false",
             "flag explicito de bloqueo")
exige_codigo("src/display_ui.cpp", r"armado\s*&&\s*\(int32_t\)\(\s*now\s*-\s*armadoHasta\s*\)",
             "el reset de fabrica exige el flag 'armado', no solo el plazo")

# --- credenciales de camara ----------------------------------------------
# Basic manda usuario y clave en base64 sobre HTTP en claro, y el retroceso lo
# disparaba cualquiera que contestase un 401 sin ofrecer Digest.
prohibe_codigo("src/camera_link.cpp", r"Basic\s*\"\s*\+\s*base64",
               "retroceso a HTTP Basic con las credenciales de camara")
prohibe_codigo("src/camera_link.cpp", r'challenge\.indexOf\("qop"\)',
               "qop debe leerse como valor, no como subcadena del reto")

# --- camaras: sin consulta sincrona en el hilo del bucle de radio --------
prohibe("include/camera_link.h", r"bool\s+probe\s*\(",
        "probe() sincrono: bloqueaba el bucle de radio desde loop()")
prohibe_codigo("src/config_link.cpp", r"Camera\.probe\s*\(",
               "act:probeCamera no puede consultar de forma sincrona")
prohibe_codigo("src/main.cpp", r"Camera\.probe\s*\(",
               "el verbo 'isapi' de consola no puede consultar de forma sincrona")
# El pixel se escala con la resolucion CALIBRADA, no con las macros: la
# plataforma divide por la provisionada y el descuadre desvia el rumbo.
prohibe_codigo("src/camera_link.cpp", r"toPixel\s*\([^)]*THERMAL_(WIDTH|HEIGHT)\s*\)",
               "toPixel debe usar la resolucion calibrada por camara")
# Un pixel que no se ha leido no puede viajar marcado como medido.
exige_codigo("src/main.cpp", r"rd\.hasPixel",
             "solo se refina la alarma si hay pixel de verdad")

# --- uplink del router ---------------------------------------------------
# Un 4xx permanente sale de la cola: reintentarlo bloqueaba la cabeza para
# siempre y nada de lo que venia detras salia nunca, alarmas incluidas.
exige_codigo("src/uplink.cpp", r"Delivery::Rejected",
             "un 4xx permanente debe descartarse, no reintentarse")
exige_codigo("src/uplink.cpp", r"code\s*>=\s*400\s*&&\s*code\s*<\s*500",
             "clasificacion de los 4xx")
# El handshake TLS no lo cubre ningun timeout de HTTPClient: 120 s por defecto.
exige_codigo("src/uplink.cpp", r"setHandshakeTimeout\s*\(",
             "acotar el handshake TLS")
prohibe_codigo("src/uplink.cpp", r"setHandshakeTimeout\s*\(\s*Settings\.v\.uplinkTimeoutMs",
               "setHandshakeTimeout recibe SEGUNDOS: pasarle ms fija 2500 s")
# Sin token la plataforma responde 401 a todo: no anunciarse listo.
exige_codigo("src/uplink.cpp", r"ingestToken\(\)\[0\]\s*==\s*'\\0'",
             "fallar cerrado sin token de ingesta")
# Volver al enlace principal se mide desde la conmutacion, no desde la ultima
# senal de vida: con _linkSince el nodo no volvia nunca si el respaldo iba.
exige_codigo("src/uplink.cpp", r"now\s*-\s*_switchedAt\s*\)\s*>\s*LINK_RETURN_MS",
             "la vuelta al principal se mide con _switchedAt")

# --- sesion del enlace de configuracion ----------------------------------
# La rama HTTP tambien queda atada a su transporte: una sesion abierta por BLE
# valia por HTTP y se saltaba la garantia de "muere con la conexion".
exige_codigo("src/config_link.cpp", r"g_sessionVia\s*==\s*VIA_HTTP",
             "la sesion HTTP debe exigir su propio transporte")
# auth exige que la configKey este derivada de verdad, no solo initialized().
exige_codigo("src/config_link.cpp", r"if\s*\(\s*!g_hasKey\s*\)",
             "auth no puede operar con una configKey de ceros")
# Validar en el tipo ancho antes de estrechar.
exige_codigo("src/config_link.cpp", r"bool\s+cdegOk\s*\(",
             "validacion de rango antes de estrechar a 16 bits")

# --- estado sin inicializar ----------------------------------------------
exige_codigo("src/settings.cpp", r"if\s*\(\s*k\s*==\s*nullptr\s*\)",
             "netFingerprint no puede pasar un puntero nulo a AES")
exige_codigo("src/mesh_crypto.cpp", r"if\s*\(\s*key\s*==\s*nullptr\s*\)",
             "cmacWithKey debe rechazar una clave nula")
exige_codigo("src/mesh_node.cpp", r"if\s*\(\s*!Settings\.initialized\(\)\s*\)\s*return\s+false",
             "emitOwn no emite sin inicializar")
# El orden de arranque: Settings.begin() antes de Ui.begin(), porque
# DisplayUI::begin lee el contraste y el rol de NVS.
# Solo dentro de setup(): 'Settings.applyNetwork()' tambien aparece en un
# verbo de consola muy anterior, y compararse con ese daba un falso positivo.
main_txt = sin_comentarios(leer("src/main.cpp"))
_i_setup = main_txt.find("void setup()")
setup_txt = main_txt[_i_setup:] if _i_setup >= 0 else main_txt
if _i_setup < 0:
    FALLOS.append("src/main.cpp: no se encuentra setup()")
i_set = setup_txt.find("Settings.begin()")
i_ui = setup_txt.find("Ui.begin()")
if i_set < 0 or i_ui < 0:
    FALLOS.append("src/main.cpp: no se encuentran Settings.begin()/Ui.begin()")
elif i_set > i_ui:
    FALLOS.append("src/main.cpp: Settings.begin() debe correr ANTES de Ui.begin(); "
                  "si no, todos los nodos arrancan con la pagina 'ALTA' y al "
                  "contraste mas bajo")
# Y cfglink::begin() antes de applyNetwork(), o el AP se levanta sin clave.
i_cfg = setup_txt.find("cfglink::begin()")
i_net = setup_txt.find("Settings.applyNetwork()")
if i_cfg < 0 or i_net < 0:
    FALLOS.append("src/main.cpp: no se encuentran cfglink::begin()/applyNetwork()")
elif i_cfg > i_net:
    FALLOS.append("src/main.cpp: cfglink::begin() debe correr ANTES de "
                  "applyNetwork(); si no, un nodo provisionado en modo AP "
                  "levanta un punto de acceso ABIERTO")

# --- pagina HTML del nodo ------------------------------------------------
exige_codigo("src/config_http.cpp", r"htmlEsc\s*\(",
             "el nombre del nodo debe escaparse en la pagina de estado")

# --- la consola no puede anunciar envios que no ocurren ------------------
# Hallado en la PRIMERA prueba con hardware: la guarda de emitOwn() funcionaba
# -- txCount se quedaba a 0 -- pero la consola contestaba "ping enviado". El
# menu del OLED si estaba protegido; estos verbos no pasan por runActionId().
exige_codigo("src/main.cpp", r"if\s*\(\s*Mesh\.sendPing\(\)\s*\)",
             "el verbo 'ping' debe respetar el retorno de sendPing()")
exige_codigo("src/main.cpp", r"if\s*\(\s*ev\s*!=\s*0\s*\)",
             "el verbo 'alarm' debe respetar el eventId devuelto")
# La baliza se arma en UN solo sitio. El bloque que la sirve vive despues del
# retorno temprano de loop(), asi que en un nodo virgen no se ejecuta nunca:
# armarla dejaba el interruptor puesto sin emitir ni cancelarse.
exige_codigo("src/main.cpp", r"if\s*\(\s*uiToggleBeacon\(\)\s*\)",
             "el verbo 'baliza' debe pasar por uiToggleBeacon()")
if len(re.findall(r"beaconUntil\s*=\s*millis\(\)", sin_comentarios(leer("src/main.cpp")))) > 1:
    FALLOS.append("src/main.cpp: la baliza se arma en mas de un sitio; "
                  "uiToggleBeacon() debe ser el unico dueno del interruptor")

# --- ALT-02 (auditoria 2026-10-20): el alta no viaja en claro por radio ---
# Por el AP y el BLE pasan el alta y 'set mesh' con la frase de la malla, de la
# que sale la clave de toda la red. Ninguno de los dos puede volver a ir abierto.
exige_codigo("src/settings.cpp", r"v\.initialized\s*\?\s*apPassword\(\)\s*:\s*v\.enrollCode",
             "el AP de la placa virgen usa el codigo de alta como clave WPA2")
prohibe_codigo("src/settings.cpp", r"softAP\s*\([^;]*nullptr",
               "softAP() sin clave levanta una red ABIERTA")
for patron, motivo in (
    (r"ESP_LE_AUTH_REQ_SC_MITM_BOND", "emparejamiento Secure Connections con MITM"),
    (r"ESP_IO_CAP_OUT", "passkey MOSTRADO en la pantalla del nodo"),
    (r"ESP_BLE_SM_ONLY_ACCEPT_SPECIFIED_SEC_AUTH", "rechazar el emparejamiento legacy"),
    (r"rx->setAccessPermissions\s*\(\s*ESP_GATT_PERM_WRITE_ENC_MITM\s*\)",
     "RX solo se escribe con enlace cifrado y autenticado"),
    (r"g_cccd->setAccessPermissions\s*\(\s*ESP_GATT_PERM_READ_ENC_MITM\s*\|\s*"
     r"ESP_GATT_PERM_WRITE_ENC_MITM\s*\)",
     "el CCCD de TX solo se escribe con enlace cifrado y autenticado"),
):
    exige_codigo("src/ble_link.cpp", patron, motivo)
# Un PIN fijo es el mismo en todos los nodos y deja de exigir ver la pantalla.
prohibe_codigo("src/ble_link.cpp", r"setStaticPIN|ESP_BLE_SM_SET_STATIC_PASSKEY",
               "el PIN BLE debe ser aleatorio en cada emparejamiento")


if FALLOS:
    print("FALLOS DE REGRESION:")
    for f in FALLOS:
        print("  -", f)
    sys.exit(1)

print("OK: msgId, frescura, vecinos, centinelas, credenciales, uplink, sesion,")
print("    estado sin inicializar, orden de arranque y alta cifrada siguen protegidos")
