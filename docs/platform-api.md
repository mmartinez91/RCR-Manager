# Contrato de uplink RCR → Plataforma web

Documento para el ingeniero de firmware: cómo deben subir los nodos-router
(`ROLE_ROUTER`) a la plataforma los mensajes que reciben de la red mesh.

> **La plataforma es multi-tenant desde la versión 0.2.0.** Varias redes de
> varios clientes suben a la misma instalación. La buena noticia para el
> firmware: **la envoltura JSON no cambia ni un campo**, y el nodo no necesita
> saber a qué cliente pertenece. Lo que cambia es de dónde sale su identidad,
> y las dos piezas ya son provisionables por NVS (`set:prov`), así que **no
> hace falta recompilar**. Ver [Identidad del cliente](#identidad-del-cliente).

Hay dos vías; el mensaje JSON es **idéntico** en ambas:

1. **HTTP POST** a `https://<servidor>/api/t/<cliente>/ingest`  ← recomendada
   - Cabecera `Content-Type: application/json`
   - Cabecera `X-RCR-Token: <token de ingesta del router>`
   - `/api/ingest` sin el slug del cliente **sigue funcionando**: el token
     basta para saber de quién es el mensaje. El slug de la ruta es para
     enrutar y para leer los logs.
2. **MQTT** — **no disponible en el despliegue multi-tenant.** Los topics del
   firmware son `#define` (`include/config.h`) y no llevan cliente, así que un
   mensaje MQTT no se puede atribuir. El puente solo arranca si se le declara
   a qué cliente pertenece TODO lo que entra por él (`MQTT_TENANT_SLUG`), o sea
   un broker por cliente. Ver [MQTT](#mqtt-y-el-multi-tenant).

## Identidad del cliente

**El cliente lo resuelve la credencial, nunca el cuerpo del mensaje.**

| Pieza | Antes | Ahora |
|---|---|---|
| Token | `INGEST_TOKEN` único en `platform/.env`, leído al arrancar | Fila en la tabla `ingest_credentials`, guardada como SHA-256, con `tenant_id`, `network_id` y `node_addr` |
| Alta / revocación | Editar `.env` y **reiniciar** el proceso | `tools/tenant.js token issue` / `revoke`, sin reiniciar |
| Identidad del emisor | Un entero de gateway, que colisiona entre clientes | La credencial identifica cliente + red + gateway |

Un campo `networkId` en el JSON **no** serviría: sería auto-declarado por el
emisor y por tanto inútil como frontera. Por el mismo motivo, si el slug de la
URL no coincide con el cliente de la credencial, la respuesta es `403`.

### Qué hay que provisionar en cada nodo-router

Las dos cosas viven ya en NVS y se escriben con `set:prov` desde la app de
campo (`src/config_link.cpp`, `src/settings.cpp`). El flasher ya no
provisiona: es de binario único y solo compila y flashea el entorno `fabrica`
(ver [Seguridad del token de ingesta](#seguridad-del-token-de-ingesta)):

```
httpPostUrl = https://<servidor>/api/t/<cliente>/ingest
ingestToken = <token propio de ESE router>
```

**Un token por router, no uno compartido.** Con un token por gateway la
credencial IDENTIFICA al emisor, y la plataforma puede exigir que el
`gatewayId` del cuerpo coincida (si no, `403`). Con un token compartido no se
puede: cualquiera que lo tenga habla en nombre de cualquier nodo, incluido
emitir el `MSG_ALARM_CLEAR` que **apaga una alarma real**.

Los tokens se muestran **una sola vez**, al emitirlos:

```powershell
cd platform
node tools/tenant.js token issue --slug=<cliente> --red=red-1 --gateway=5 --label="Router 1"
```

## Version del protocolo

La trama LoRa va en **RCR v3** (`RCR_VERSION` en `include/mesh_frame.h`).

- **v2** respecto a v1: `FireAlarmPayload` y `TelemetryPayload` crecieron
  2 bytes cada uno con `dutyRemainingS`, y la cabecera lleva un byte `epoch`.
- **v3**: `TelemetryPayload` lleva un byte `accessState` — interfaz de
  configuración abierta en el nodo y minutos restantes. Sin ese byte, un nodo
  con la puerta de configuración abierta se ve en la plataforma exactamente
  igual que uno sano, y un ataque por reenvío del comando de acceso sería
  silencioso: un dato de seguridad que solo existe en el puerto serie de un
  poste no existe. El router lo sube ya desglosado (`accessIface`,
  `accessLeftMin`, ver telemetría abajo).

Dos nodos con versión distinta **no se entienden**, y eso es deliberado: el
receptor rechaza la version distinta en lugar de malinterpretar los bytes. Los
seis nodos de una red tienen que llevar el mismo firmware. Si sospechas
firmware mezclado, el comando `status` de la consola serie lo delata en el
contador `versionMix`.

El discriminante de versión viaja en la trama LoRa, no en la envoltura JSON,
que no cambió: en la plataforma el decodificador registrado es `rcr-v3`, y
`rcr-v2` queda como alias del mismo (`server/decoders.js`).

## Envolvente JSON

El router descifra y verifica la trama RCR (MIC OK) y la reempaqueta así:

```json
{
  "msgType": 1,
  "originId": 2,
  "msgId": 321,
  "nodeType": 0,
  "hopCount": 2,
  "lastRelay": 4,
  "gatewayId": 5,
  "rxRssi": -87.5,
  "rxSnr": 7.2,
  "payload": { }
}
```

| Campo       | Origen en la trama RCR                              |
|-------------|-----------------------------------------------------|
| `msgType`   | `MeshHeader.msgType` (1 alarma, 2 rearme, 3 telemetría) |
| `originId`  | `MeshHeader.originId`                               |
| `msgId`     | `MeshHeader.msgId`                                  |
| `nodeType`  | `MeshHeader.nodeType`                               |
| `hopCount`  | `MeshHeader.hopCount` (al recibirlo el router)      |
| `lastRelay` | `MeshHeader.lastRelay`                              |
| `gatewayId` | `NODE_ID` del propio router (5 o 6 en la PoC)       |
| `rxRssi`/`rxSnr` | metadatos de recepción LoRa (`RxInfo`)        |
| `payload`   | el payload ya descifrado, serializado campo a campo (ver abajo) |

La plataforma sella la hora de recepción; no hace falta reloj en el router.

## Payloads (campos del struct, en JSON)

**MSG_FIRE_ALARM (1) / MSG_ALARM_CLEAR (2)** — `FireAlarmPayload`:

```json
{
  "eventId": 42, "cameraId": 3, "alarmType": 1,
  "pixelX": 220, "pixelY": 170, "maxTempDeciC": 875,
  "batteryPct": 81, "flags": 33, "attempt": 0,
  "dutyRemainingS": 298, "enriched": true, "dutyOverride": false
}
```

`flags` (bits de `include/mesh_frame.h`):

| bit | nombre | significado |
|-----|--------|-------------|
| 0x01 | ACTIVE | alarma activa (0 = rearmada) |
| 0x02 | CAM_OFFLINE | la camara no responde |
| 0x04 | LOW_BATT | bateria baja |
| 0x08 | SIMULATED | evento de prueba: **no avisar a emergencias** |
| 0x10 | DUTY_OVERRIDE | emitida con el duty cycle agotado |
| 0x20 | ENRICHED | `pixelX/Y` y temperatura vienen de la API de la camara |

`dutyRemainingS`: segundos de aire que le quedan al nodo en la ventana de una
hora. Si llega a 0, ese nodo **solo** emitira emergencias: dejara de mandar
telemetria, bateria y salud. El panel debe distinguir "nodo callado" de
"nodo sin presupuesto".

`enriched` y `dutyOverride` los sube el router ya desglosados por comodidad;
la fuente de verdad sigue siendo `flags`.

**MSG_TELEMETRY (3)** — `TelemetryPayload`:

```json
{
  "batteryPct": 87, "batteryMv": 4050, "cameraOnlineMask": 15,
  "cameraAlarmMask": 0, "lastRssiDbm": -88, "uptimeMin": 3210,
  "rxCount": 4521, "dutyPermille": 12, "resetReason": 1,
  "dutyRemainingS": 316, "accessIface": 0, "accessLeftMin": 0
}
```

`cameraOnlineMask`: con enriquecimiento ISAPI activo refleja que camaras han
contestado de verdad a la ultima consulta. Con el contacto seco a secas no
hay forma de saberlo y el nodo asume todas presentes.

`accessIface` / `accessLeftMin` (v3): interfaz de configuración abierta en el
nodo (0 ninguna, 1 AP, 2 WiFi cliente, 3 BLE) y minutos que le quedan. Son el
byte `accessState` de la trama, desglosado por el router. La plataforma lo
convierte en razón de mantenimiento en `/api/overview`: un acceso abierto sin
intervención programada es la única señal de que alguien ha abierto la puerta
de un poste desde el aire.

`MSG_CLOUD_ACK` y `MSG_PING` pueden subirse igualmente; la plataforma los
registra en el log y los ignora (`action: "ignored"`).

## Datos genéricos: `MSG_DATA` (8) y `MSG_SERIAL` (9)

El router **no interpreta** estas tramas: sube el payload descifrado en hex,
en `payload.hex`. La decodificación es de la plataforma
(`server/datacore.js`). Así, un tipo de valor nuevo en los nodos de campo solo
exige actualizar el servidor, no reflashear los routers.

```json
{ "msgType": 8, "originId": 1, "msgId": 412, "gatewayId": 5, "...": "...",
  "payload": { "hex": "000110e2000211760300010001" } }
```

**`MSG_DATA`**: canales del núcleo de datos del firmware,
`[flags][canal][tipo][valor]…`.
- La tabla de tipos es la de `firmware/lib/datacore/src/value_types.cpp` y solo
  puede crecer.
- Cada trama se guarda como muestra (`telemetry_samples`, `kind: "datos"`).
- El último valor de cada canal va a `node_state.state.canales`, fusionado
  canal a canal: una trama con parte de los canales no borra los demás.
- Un elemento `ERROR` se guarda como error y conserva al lado el último valor
  bueno; nunca como un 0.
- **Duplicados.** Hay dos casos, y cada uno tiene su clave:
  - **La copia del segundo router** es la misma trama con el mismo `msgId`.
    Se deduplica por (nodo, `msgId`) en una ventana de 10 min.
  - **Los reintentos del acuse.** Las tramas `CRITICAL` o `ALARM` con firmware
    de acuse llevan un `FRAME_ID` (tipo 0x31, 2 B, en el **canal 0**, justo
    detrás de los flags). El nodo las reenvía con los mismos bytes y un `msgId`
    nuevo, porque el `msgId` forma parte del nonce del cifrado y no puede
    repetirse. Se deduplica por (nodo, `FRAME_ID`) **y contenido**, también en
    10 min: el contador arranca en un valor aleatorio en cada reinicio, así que
    el mismo `FRAME_ID` con otros bytes es otra trama.
  - Gracias a esto, el reintento de una salida de alarma no crea una «salida
    sin entrada» falsa.
  - Si el nodo agota los intentos, reenvía el estado actual con un `FRAME_ID`
    nuevo. Eso sí es una trama nueva: una entrada repetida, que se consolida en
    el evento abierto.
  - `FRAME_ID` fuera del canal 0 o repetido en la misma trama: `400`.
- Respuestas: `200 data` y `200 deduplicated`; `400` si la trama está mal
  formada (tipo desconocido, elemento truncado o hex inválido).
- **Eventos por canal (`ALARM_STATE`, tipo 0x30, firmware `92af0f3`).**
  - Formato: `[canal][0x30][estado]`, con bit 0 entra/sale, bit 1 umbral
    bajo/alto y bits 2-3 prioridad (info/aviso/crítica). Va en la misma trama
    que el valor del canal que lo provoca.
  - **Entrada:** abre un evento `umbral-canal` con la gravedad de la trama
    (crítica → `critical`, aviso → `warning`) y el canal, el valor y la unidad
    en `payload`. Lanza los avisos como cualquier alarma, así que las
    políticas de aviso pueden filtrar por el tipo `umbral-canal`. Una entrada
    repetida se consolida en el evento abierto.
  - **Salida:** cierra el evento abierto de ese canal y cancela los avisos
    pendientes.
  - **Salida repetida:** si una salida no encuentra evento abierto, pero el
    último evento de ese canal se cerró hace menos de 10 min, se anota en él
    (`salidas_repetidas`) y no se crea nada. Pasa cuando el nodo agota los
    intentos sin oír acuse y reenvía el estado actual con un `FRAME_ID` nuevo.
    Está medido en banco.
  - **Salida sin entrada:** pasa si el canal entra y sale antes de enviarse la
    trama, o si la entrada se perdió (hoy un `MSG_DATA` crítico sale una sola
    vez y sin acuse). Se registra como evento ya cerrado, con
    `payload.salida_sin_entrada`, y sin avisos.
  - `source_event_id` es sintético y negativo, para no chocar nunca con los
    `eventId` del firmware.
  - Un firmware sin `ALARM_STATE`, que solo pone el flag `ALARM` de la trama,
    no dice qué canal cruzó: no se inventa un evento, queda en el registro.

**`MSG_SERIAL`**: una trama del túnel serie (RS-485 tal cual). Hay dos
formas, según el firmware del router.

**Router con firmware `ed6d9d6` o posterior: trama entera.** El router
recompone los fragmentos y sube la trama:

```json
{ "msgType": 9, "originId": 1, "msgId": 733, "gatewayId": 5, "linkType": "4g",
  "payload": { "puerto": 1, "seq": 21, "frags": 7, "n": 256, "hex": "43313b..." } }
```

- `hex` son los bytes crudos del puerto serie, hasta 300 B. `n` tiene que
  coincidir con el hex, o la trama se rechaza.
- **`msgId` no identifica la trama**: es el del último fragmento.
- Se deduplica por (nodo, puerto, seq) **y contenido**, en una ventana de
  5 minutos. El seq vuelve a 0 cuando el nodo reinicia, así que el mismo seq
  con otros bytes es una trama nueva.
- Con dos routers llegan dos copias: la segunda responde `serial-duplicate` y
  queda anotada como otro router de entrada.
- Los fragmentos sueltos y los `MSG_SERIAL_ACK` ya no se suben.

**Router con firmware anterior: fragmentos sueltos.** Cada fragmento llega por
separado, `[puerto][seq][índice<<4|total][destino 2B][≤ 41 B]` en
`payload.hex`, y con dos routers llegan repetidos. Esta vía se conserva para
los nodos sin actualizar. El comentario de la migración 012 describe esta
época; no se corrige porque una migración aplicada no se puede editar.
- La plataforma recompone en `serial_frames` (migración 012):
  - fusión atómica de cada fragmento;
  - la trama completa se sella y se entrega **una** vez, aunque los fragmentos
    lleguen desordenados y por los dos routers;
  - la trama entregada se guarda en `telemetry_samples` (`kind: "serie"`, con
    `hex` y `texto`).
- Una fila de más de 5 min, o con otro total de fragmentos, es una trama nueva
  que reutiliza el `seq`, que es de 8 bits.
- Respuestas: `200 serial-fragment`, `serial-frame` o `serial-duplicate`;
  `400` si el fragmento está mal formado.
- `MSG_SERIAL_ACK` (10) es tráfico de la malla y se ignora.

**`linkType`** (opcional, firmware `9789f6c`): en la envoltura de todo lo que
sube el router, incluida su propia telemetría. Vale `"wifi"` o `"4g"`; `"4g"`
significa un router 4G externo al que la Heltec sale por WiFi.
- Se anota en el estado **del router** por el que entra el mensaje
  (`node_state.state.link_type`), no en el del nodo de origen.
- La ficha del router muestra «4G por router externo (datos móviles)».
- Un valor desconocido o ausente no cambia nada: el firmware anterior no lo
  envía.

**Lectura**: `GET /api/nodes/:addr/datos?network=<red>&hours=24` (rol de
lectura) devuelve:
- `canales`: el último valor o error de cada canal;
- `tramas`: las tramas serie completas, como mucho 50;
- `incompletas`: tramas a medias con más de 1 min, con qué fragmentos llegaron.
  Antes de ese minuto pueden estar todavía en camino.

## Entrada LoRaWAN estándar (ChirpStack y The Things Network)

En LoRaWAN la plataforma no habla con la radio: lo hace el servidor de red.
Este ya deduplica lo que oyen varios gateways, gestiona claves y joins, y nos
reenvía cada uplink por webhook.

```
POST https://<servidor>/api/t/<cliente>/lorawan/chirpstack
POST https://<servidor>/api/t/<cliente>/lorawan/ttn
X-RCR-Token: <credencial de ingesta de una red de tipo lorawan>
```

### Puesta en marcha

1. **Crea una red de tipo `lorawan`** en el panel (Emplazamientos y redes).
2. **Da de alta cada sensor por su DevEUI.**
   - Se hace en Dispositivos → Nuevo nodo, campo DevEUI (16 hex; se aceptan
     guiones y mayúsculas).
   - El número de nodo lo asigna la plataforma.
   - Perfil por defecto, `lorawan-objeto`: los valores los decodifica el
     servidor de red con el códec del dispositivo. Sirve para cualquier sensor
     comercial cuyo códec esté en el servidor de red.
   - `lorawan-datacore`: para nodos propios que envían el formato de canales
     del firmware.
3. **Emite una credencial para esa red**, sin router.
4. **Configura el webhook en el servidor de red:**
   - **ChirpStack v4**: aplicación → *Integrations* → *HTTP*.
     - URL del evento: `…/lorawan/chirpstack`.
     - Codificación: JSON.
     - Cabecera `X-RCR-Token` con la credencial.
     - ChirpStack añade `?event=up`; los demás eventos (join, status, ack…) se
       aceptan con `200 ignored`.
   - **The Things Stack v3**: aplicación → *Webhooks* → *Custom webhook*.
     - URL base `…/lorawan/ttn`, formato JSON.
     - En *Additional headers*, `X-RCR-Token`.
     - Activa *Uplink message*. Los demás mensajes que lleguen se ignoran.

### Qué hace con cada uplink

- **Quién es:**
  - el cliente y la red los decide la **credencial**, y tiene que ser de una
    red `lorawan` (si no, `409`);
  - el dispositivo, el **DevEUI** dado de alta en esa red (si no, `404`).
  - El cuerpo nunca decide nada de esto.
- **Qué dice:**
  - **`lorawan-objeto`:** cada hoja numérica o booleana de `object` (ChirpStack)
    o `decoded_payload` (TTN) es un canal, con su ruta como nombre
    (`battery.voltage`). Textos y listas no se convierten en canal.
  - **`lorawan-datacore`:** el payload se decodifica aquí, con la misma tabla de
    tipos que `MSG_DATA`.
  - **Sin códec en el servidor de red:** se guarda el payload crudo con
    `sin_codec: true` y la respuesta lo avisa.
- **Duplicados:** un reintento del webhook se descarta por fCnt **y contenido**
  en una ventana de 10 min. Tras un join el fCnt vuelve a 0, y el mismo fCnt
  con otros bytes es un uplink nuevo.
- **Se guarda igual que un `MSG_DATA`:**
  - una muestra con `kind: "datos"`, más `lorawan`, `fcnt`, `fport`, `hex` y el
    mejor gateway;
  - el último valor por canal en `state.canales`, que es lo que muestra la
    ficha del nodo;
  - el RSSI del mejor gateway como RSSI del enlace;
  - el primer uplink pasa el nodo de planificado a activo.
- **Registro:** cada uplink queda en `uplink_log`, aceptado o no.

Respuestas: `200 data`, `200 deduplicated` y `200 ignored`; `400` si el
uplink está mal formado; `401` si la credencial no vale; `404` si el DevEUI no
está dado de alta o el proveedor no existe; `409` si la credencial no es de
una red `lorawan`.

## Deduplicación en la nube (Opción A acordada)

Los dos routers subirán el mismo evento físico. La plataforma deduplica por
**`(nodo, eventId)`**, donde el nodo es **`(red, originId)`** y la red la dice
la credencial: la segunda entrega no crea otra alerta, solo actualiza
`last_seen`, incrementa `deliveries` y anota ambos `gatewayId`.
**No implementar lógica master/slave en el borde.**

Que la clave incluya la red no es un detalle de esquema. `eventId` es un
contador **por nodo** que arranca en 1 en cada red, y `originId` también se
numera desde 1 en cada red. Con la clave global anterior, el nodo 1 de un
segundo cliente con `eventId` 42 se consolidaba en la alerta del primero: la
plataforma respondía `200`, el router daba el mensaje por entregado y lo
sacaba de su cola (`src/uplink.cpp`), y **el incendio no quedaba registrado en
ningún sitio ni se reintentaba**. Está cubierto por
`platform/tools/test-ingesta.js`, apartado 3.

Respuestas HTTP: `201` alerta creada · `200` consolidada/rearme/telemetría ·
`400` formato inválido · `401` credencial inválida o revocada ·
`403` la credencial no es de ese gateway o de ese cliente ·
`404` el nodo no está registrado en esa red ·
`409` la credencial no dice a qué red pertenece y el cliente tiene varias ·
`503` error interno **(el router debe reintentar)**.

### MQTT y el multi-tenant

El puente MQTT no pasa por la credencial de ingesta: llama a la ingesta
directamente, así que el broker **es** la frontera de confianza. Con los
topics actuales, que son constantes de compilación, un mensaje no trae
identidad de cliente. Por eso el puente exige `MQTT_TENANT_SLUG` y atribuye a
ese cliente todo lo que entra: es un puente de **un solo cliente**, y se niega
a arrancar sin la declaración en lugar de aceptar mensajes que no puede
atribuir.

La vía multi-cliente de verdad necesita firmware nuevo: topic por cliente
(`rcr/t/<cliente>/...`), un usuario de broker por cliente con ACL, y el puente
derivando el cliente del **usuario conectado** y verificándolo contra el topic
—nunca solo del topic, que lo elige quien publica.

## Alarma en dos tiempos: relé primero, píxel después

El contacto seco de la cámara da **un bit**. El píxel del foco y la
temperatura solo los da la cámara por su API (ISAPI). Para no retrasar una
emergencia esperando a una petición HTTP, el nodo manda **dos mensajes**:

| # | Cuándo | Contenido | `flags` |
|---|--------|-----------|---------|
| 1 | Al cerrar el relé (ms) | `pixelX=0, pixelY=0, maxTempDeciC=0` | sin `ENRICHED` |
| 2 | Cuando contesta la cámara (~1 s) | píxel y temperatura reales | con `ENRICHED` |

Ambos llevan el **mismo `eventId`**, así que la plataforma actualiza la misma
alerta (respuesta `action: "enriched"`).

Dos reglas que se derivan de esto y que la plataforma ya aplica:

1. **El píxel `0,0` no es un píxel.** Sin `ENRICHED`, la posición se estima
   con el **eje óptico** de la cámara (centro de imagen) y una incertidumbre
   de ±FOV/2. Tratar `0,0` como dato real apuntaría a la esquina superior
   izquierda del encuadre, que es un error de cientos de metros.
2. **No degradar.** Si la alerta ya tiene posición calculada con píxel real,
   un reintento posterior sin píxel (o la copia que llega por el segundo
   router) **no** la sobreescribe. Por la mesh el orden de llegada no está
   garantizado. Ver `keepGeo` en `server/ingest.js`.

## Estimación de la posición del foco

La calcula la plataforma (nunca el nodo) a partir de `pixelX/pixelY` y la
calibración de la cámara registrada en la BD (azimuth, tilt, FOV, resolución,
altura de torre). Modelo de terreno plano — ver `platform/server/geo.js`.

**Versionado de calibración**: cada cámara tiene `calib_version` y
`calibrated_at` en la BD. Si se recoloca o reorienta una cámara, hay que
actualizar su calibración **e incrementar `calib_version`**. Cada alerta
guarda la versión usada en su estimación: una alerta histórica con
`calib_version` distinta de la actual ya no es comparable.

**Triangulación**: cuando dos nodos distintos tienen alertas activas en una
ventana de 30 min, la plataforma cruza los vectores de bearing
(`server/triangulate.js`) y publica el punto de intersección en
`/api/overview` (`triangulations[]`). Cruces con ángulo < 10° o a más de
20 km se descartan por espurios.

## Seguridad del token de ingesta

El token es la única barrera contra la inyección de falsas alarmas por HTTP.

En la plataforma se guarda **hasheado** (SHA-256, tabla `ingest_credentials`):
un volcado de esa tabla no permite inyectar nada, porque el token son 32 bytes
aleatorios. Rotarlo ya **no** implica tocar `.env` ni reiniciar el servidor,
solo reprovisionar el router afectado:

```powershell
node tools/tenant.js token issue  --slug=<cliente> --gateway=5 --label="Router 1"
node tools/tenant.js token revoke --id=<uuid de la vieja>
```

En los nodos se provisiona en campo desde la app (`set:prov` por BLE/WiFi)
y se guarda en NVS, **nunca** en el repositorio ni en el código.

El flasher solo instala el binario único y no almacena plantillas ni secretos.
La app debe provisionar después una clave de malla nueva y la credencial de
ingesta emitida para ese gateway. El paquete de provisión que genera el panel
(`#/provision`, `server/provision.js`) sigue existiendo como transporte de los
tokens y del inventario, pero el flasher ya **no** lo importa: el destino
final de ese flujo está pendiente de decidirse con el reparto app/plataforma.

## Escritura de la ficha de un nodo (app Android)

La app de campo [`android/`](../android/) escribe la posición y la calibración
en el **nodo** y las sube aquí. Contrato del enlace móvil:
[`config-link.md`](config-link.md).

```
POST /api/auth/login              { email, password, tenant? } -> { token, tenant, role }
GET  /api/networks                -> redes del cliente de la sesión
GET  /api/nodes
PUT  /api/nodes/:id               { role?, name, lat, lon, altM, towerM, notes, network? }
PUT  /api/nodes/:id/cameras/:cam  { label, azimuthDeg, tiltDeg,
                                    fovHDeg, fovVDeg, resX, resY, network? }
```

`:id` **sigue siendo el `NODE_ID` del firmware**, no un identificador nuevo:
la app no necesita cambios mientras el cliente tenga una sola red.

**Cambios que la app sí tiene que absorber** (coordinar con la sesión que lleva
`android/` y `config-link.md`):

1. **El login es por correo, no por nombre de usuario**, y devuelve el cliente
   de la sesión. Si la cuenta tiene acceso a varios clientes, la respuesta es
   `{ needsTenant: true, tenants: [...] }` **sin token**: hay que repetir el
   login indicando `tenant`. Una sesión no atada a un cliente no puede
   consultar nada, así que no se entrega.
2. **Con varias redes por cliente hay que decir a cuál se sube la ficha**, con
   `?network=<slug>` o `"network"` en el cuerpo. Con una sola red se resuelve
   sola; con varias, la respuesta es `400` y **no** se adivina: el nodo 1 puede
   existir en las dos y escribir la ficha en el poste equivocado mueve el
   vértice desde el que se proyectan los fuegos.
3. **Los identificadores de alerta son UUID**, no enteros autoincrementales.
   Si la app guardaba ids de alerta, dejan de valer. El id de nodo no cambia.
4. **Roles nuevos**: `owner`, `admin`, `operator`, `installer`, `viewer`, y el
   rol es **por cliente**, no global. Para la app de campo el rol natural es
   `installer`: puede escribir ficha y calibración, y nada más.

Escribir ficha o calibración requiere `owner`, `admin`, `operator` o
`installer`; un `viewer` recibe `403`. La app usa `Authorization: Bearer
<token>`, el panel web sigue con su cookie httpOnly.

Dos comportamientos que conviene conocer porque afectan al histórico:

- **`PUT /api/nodes/:id` con lat/lon distintas sube `calib_version` de TODAS
  las cámaras de ese nodo.** Mover un poste no cambia el azimut de sus
  cámaras, pero sí el vértice desde el que se proyecta: una alerta estimada
  antes del traslado ya no es comparable con una de después.
- **`PUT` de cámara sube `calib_version` sólo si cambió la geometría.**
- **`name` en `PUT /api/nodes/:id` sólo bautiza un nodo nuevo.** Es el
  «nombre del emplazamiento» que guarda la placa (24 caracteres), no el
  nombre de inventario. En un nodo que ya existe se ignora: antes lo pisaba,
  y fijar la posición desde la app renombraba el nodo en el panel y en los
  correos de alarma. La app, con varias redes, resuelve la red de cada nodo
  por `/api/overview` y la manda en `?network=`.
  Renombrar una cámara no invalida nada, y no debe marcar como incomparables
  alertas que sí lo son.

Si el nodo no estaba registrado, el `PUT` lo **crea** (hace falta `role`). Un
poste se configura en el monte antes de que nadie lo haya dado de alta en el
panel, y obligar a crearlo primero a mano sólo garantiza que alguien se lo
salte y acabe con la ficha sin subir.

## Lectura del estado: `GET /api/overview`

Es la vista consolidada que el panel pide cada pocos segundos y la que
consume la app Android. Cualquier rol con sesión puede leerla, y devuelve
solo lo del cliente de la sesión. Forma real de la respuesta
(`server/index.js`, `nodoParaPanel`):

```json
{
  "now": "2026-08-28T10:00:00.000Z",
  "tenant": { "slug": "ajuntament-x", "name": "Ajuntament X" },
  "offlineAfterMs": 900000,
  "refreshAfterMs": 300000,
  "nodes": [ { } ],
  "alerts": [ { } ],
  "triangulations": [ { } ],
  "maintenance": [ { "id": 1, "name": "Torre 1", "level": "warn", "reasons": [] } ],
  "counts": { "activeAlerts": 0, "online": 5, "total": 6, "planned": 2 }
}
```

Cada elemento de `nodes[]`:

- `id` = `node_addr`, el número que el operador ve pintado en el poste y el
  que lleva el firmware; `uuid` para las referencias internas.
- `name`, `role`, `profile`, `network`, `site` / `site_name`, `lat`, `lon`,
  `alt_m`, `tower_m`.
- `level`: `planned | maintenance | offline | alarm | warn | ok`. Planificado
  **no** es caído: un poste dado de alta sin instalar y uno que ha dejado de
  responder son dos cosas distintas para quien está de guardia.
- `lifecycle` (estado administrativo del poste) y `position_source`.
- `maintenance`: las razones concretas (batería, cámaras caídas, presupuesto
  de emisión, interfaz de configuración abierta...).
- `cameras[]`: la calibración completa de cada cámara (`azimuth_deg`,
  `tilt_deg`, `fov_h_deg`, `fov_v_deg`, `res_x`, `res_y`, `calib_version`).
- `status`: `last_seen`, `last_telemetry`, `refresh_after_ms`,
  `offline_after_ms`, `battery_pct`, `last_rssi_dbm`, `gateway_id`,
  `duty_remaining_s`, `duty_permille`, más las métricas del perfil
  (`battery_mv`, `camera_online_mask`, `uptime_min`, `rx_count`,
  `reset_reason`, `access_iface`, `access_left_min`...).

`alerts[]` son las activas (hasta 200 **por cliente**, no globales): `id`
(uuid), `event_id`, `kind`, `severity`, `status`, `simulated` (0/1), `flags`,
`first_seen`, `last_seen`, `deliveries`, `gateways`, `hops`, `rssi`, `snr`,
`origin_id` / `origin_uuid`, `site` / `site_name`, la estimación del foco
(`fire_lat`, `fire_lon`, `fire_dist_m`, `fire_bearing`, `fire_unc_m`,
`pixel_x/y`, `max_temp_c`, `calib_version`, `optical_axis_only`) y un objeto
`node` con `uuid`, `name`, `lat`, `lon`.

`triangulations[]` (ver [Estimación de la posición del foco](#estimación-de-la-posición-del-foco)):
`{ alerts: [id, id], origins, origin_uuids, lat, lon, unc_m, cross_angle_deg,
simulated }`.

`maintenance[]` es el subconjunto de `nodes` con razones pendientes, ya
filtrado para no recorrer la lista entera; `counts` excluye los planificados
de `online`/`total` porque meterlos haría parecer averiada una red que
simplemente no está montada.

### Umbrales de contacto

Dos niveles, y el panel y la app pintan cada uno distinto:

- **`offline_after_ms`**: el nodo se da por caído. Equivale a **tres latidos
  perdidos** (15 min con telemetría a 5). Prioridad: el perfil del
  dispositivo, luego `tenants.settings.offline_after_ms`, luego el
  `OFFLINE_AFTER_MS` del proceso (900000 ms por defecto).
- **`refresh_after_ms`**: primer nivel de degradación — falta **un** refresco.
  Por defecto es un tercio del umbral de caída. Hoy solo puede fijarse de
  forma explícita en `tenants.settings.refresh_after_ms`, y **nada lo
  escribe** (ni la CLI ni el API): la vía de escritura está pendiente.

La respuesta los expone en global (`offlineAfterMs`, `refreshAfterMs`) y por
nodo (`status.offline_after_ms`, `status.refresh_after_ms`, ya resueltos con
el perfil). **La app Android depende de estos nombres exactos**: renombrarlos
la rompe.

## Historial de alarmas: `GET /api/alerts`

```
GET /api/alerts?limit=<=500&before=<ISO>   -> { alerts[], nextBefore }
```

Paginación **por cursor**, no por página: descendente sobre `last_seen`, y
`nextBefore` es el cursor de la siguiente página (o `null` si no hay más). Se
pagina por cursor y no por `OFFSET` porque llegan alarmas mientras se lee, y
con `OFFSET` una alarma nueva desplaza la lista y se salta filas.

Cada alarma trae los mismos campos que en `/api/overview` (mismo `SQL_EVENTOS`)
más el acuse: `acked_at` y **`acked_por`**, el correo de quien la acusó. Ese
segundo campo existe porque «acusada» sin nombre no responde a la pregunta que
se hace en una revisión de incidente. Sale de un `LEFT JOIN users` **dentro del
contexto del cliente**: si quien acusó fue personal del proveedor sin membresía,
llega `null`, y el panel lo dice en vez de inventarlo.

Un cliente que quiera reconstruir el expediente completo de una alarma junta
esto con `GET /api/notification-deliveries?event=<id>`.

## Resumen de inicio: `GET /api/inicio`

Los números que un operador quiere ver antes que nada, en un solo viaje. El
estado por nodo ya baja cada pocos segundos en `/api/overview`; esto trae lo
que aquel no tiene (`server/gestion.js`):

```json
{
  "actividad": { "uplinks_24h": 0, "rechazados_24h": 0, "routers_activos": 0 },
  "eventos":   { "nuevos_24h": 0, "activas_reales": 0, "activas_simuladas": 0 },
  "flota":     { "bateria_minima": 0, "duty_minimo": 0, "ultimo_mensaje": "..." },
  "ultimas":   [ { } ],
  "series":    [ { "day": "...", "uplinks": 0, "events_new": 0, "rejected": 0 } ]
}
```

- `actividad`: las últimas 24 h de `uplink_log`, incluidos los rechazados.
- `flota` trae **mínimos**, no medias: la media de batería de seis nodos
  esconde al que está al 9%, y ese es el que importa.
- `ultimas`: las 8 alertas más recientes con quién las acusó (`acked_por`).
- `series`: 14 días de `usage_daily`.

Cualquier rol con sesión puede leerla. **Todavía no tiene sección en el
panel**: la ruta existe y está probada, la UI está pendiente.

## Personas del cliente: `/api/users`

Gestión de los miembros del cliente desde el panel; hasta ahora solo existía
en la CLI del proveedor (`tools/tenant.js`), o sea que un cliente no podía
dar de alta a su propio operador de guardia sin llamar al proveedor. Rol
mínimo `admin` en las cuatro (`server/usuarios.js`):

```
GET    /api/users            -> miembros + "you" (tu propio id)
POST   /api/users            { email, role, name? } -> 201, con password si la cuenta es nueva
PATCH  /api/users/:id/role   { role }
DELETE /api/users/:id/role   -> quita la membresía (la cuenta NO se borra)
```

Las guardas que la CLI no necesitaba, porque allí quien escribe es el
proveedor:

- **Solo un owner nombra o gestiona owners.** Si un admin pudiera, se
  autoascendería con una cuenta de paja y el rol owner no valdría nada.
- **El último owner es intocable**: ni degradarlo ni quitarlo (409). La
  comprobación bloquea las filas con `FOR UPDATE`: dos degradaciones
  concurrentes verían ambas dos owners y dejarían al cliente con cero.
- **Nadie se toca a sí mismo** (409): quitarse el propio rol es de las formas
  más tontas de quedarse fuera, y siempre hay otro admin u owner que puede
  hacerlo si de verdad hace falta.
- La contraseña de una cuenta **nueva** se enseña **una** vez, en la
  respuesta, igual que los tokens de ingesta: no se guarda en claro y no se
  recupera. Si el correo ya existía (un instalador que trabaja para varios
  clientes) solo se añade la membresía y su contraseña no se toca.
- Quitar a alguien **revoca sus sesiones**: que no arrastre un token emitido
  cuando aún era miembro.

## Avisos y escalado: `/api/alerting` y compañía

Antes de esto, una alarma sólo existía en el panel: si nadie tenía el mapa
abierto, no pasaba nada. Ahora una instalación puede declarar **a quién se
avisa, por qué canal, en qué orden y con cuánta espera**. El modelo vive en la
migración 009 y las rutas en `server/alerting.js`.

Lo que hay que entender antes de usarlo: **la detección y el aviso están
separados a propósito**. La ingesta sólo ENCOLA en PostgreSQL, dentro de la
misma transacción que crea el evento (`server/ingest.js` →
`alerting.enqueueEvent`), y un proceso aparte (`tools/notification-worker.js`)
transporta. Perder el worker retrasa avisos; no pierde alarmas.

```
GET    /api/alerting                            -> { channels, policies }   (viewer)
POST   /api/notification-channels               { name, kind, target }      (admin)
POST   /api/notification-channels/:id/test      {}                          (admin)
POST   /api/notification-channels/:id/archive   {}                          (admin)
POST   /api/alert-policies                      { name, site?, eventKinds[],
                                                  minSeverity, includeSimulated?,
                                                  stopOnAck?, steps[] }     (admin)
POST   /api/alert-policies/:id/archive          {}                          (admin)
GET    /api/notification-deliveries?event=&status=&limit=                   (admin)
```

- `kind` es `email` o `webhook`. Un webhook **tiene que ser HTTPS y sin
  credenciales, query ni fragmento**: un secreto en la URL acabaría en los
  logs, en la auditoría y en cualquier volcado de la base. Y el worker resuelve
  el DNS y **rechaza direcciones privadas**, que es la diferencia entre un
  webhook y un escáner de la red interna del cliente.
- `GET /api/alerting` **enmascara el destino** (`g***@dominio`) porque lo puede
  leer un viewer. El destino completo sólo aparece en el rastro de entregas,
  que exige admin.
- `steps` es `[{ channelId, delaySeconds }]`, con la espera contada **desde la
  primera detección**, no desde el paso anterior: así «a los 0 s al vigilante y
  a los 300 s al jefe de guardia» se lee tal cual. Dos pasos con el mismo
  `delaySeconds` avisan a la vez.
- `stopOnAck` (por defecto `true`) detiene los pasos pendientes cuando alguien
  acusa la alarma; queda `status='suppressed'` con
  `error_code='acknowledged'`, o sea que se puede demostrar por qué NO se avisó
  al segundo nivel.
- `includeSimulated` es `false` por defecto. Una alarma con el bit de
  simulación **no despierta a nadie** salvo que se pida explícitamente.
- `POST …/:id/test` envía un aviso de **prueba real** por ese canal y, si el
  transporte lo acepta, sella `verified_at`. Devuelve **502** con el motivo si
  no llega (y entonces NO marca nada), **429** si se abusa del botón (un envío
  por canal y minuto, diez por cliente y hora) y **404** para un canal de otro
  cliente. El mensaje de prueba está escrito para que se lea `PRUEBA` antes que
  nada: un simulacro que parece un incendio es peor que no probar. No escribe
  en `notification_attempts`, que es insert-only y sólo admite intentos de
  entregas reales: la huella de la prueba va a la auditoría del cliente.
- `verified_at` **no condiciona la entrega**: un canal sin verificar avisa
  igual. Verificar sólo demuestra que el destino existe y acepta el mensaje.
- `GET /api/notification-deliveries?event=<uuid>` es el **rastro de una
  alarma**, en orden cronológico, con el paso, el canal, el destino que se usó,
  el momento programado, el de envío y el motivo del fallo. Es lo que responde
  a «¿salió el aviso?» delante de un cliente o de un pliego. Sin `event` es el
  listado general, con lo último arriba.

## Firmware de un nodo: `/api/nodes/:addr/firmware`

La plataforma **no puede deducir** qué firmware lleva un poste: la telemetría de
uplink no trae la versión (`server/decoders.js`) y el nodo sólo la publica por
su enlace de configuración local, que es de la app de campo. Lo único que existe
es el **manifiesto que el flasher escribe al grabar** (versión, commit, sha256
del binario, puerto, fecha) en `platform/flasher/generated/manifests/`.

Ese manifiesto identifica el **puerto del taller** (`COM7`), no el poste, así
que la atribución la hace una persona: pega el JSON en la ficha del nodo que
acaba de flashear. Tabla en la migración 011.

```
GET  /api/nodes/:addr/firmware?network=<slug>   -> { firmware[], actual }   (viewer)
POST /api/nodes/:addr/firmware?network=<slug>   { manifest, notes?, source? } (installer)
```

- `manifest` se acepta **tal cual lo escribe el flasher** (camelCase:
  `firmwareVersion`, `firmwareCommit`, `sha256`, `flashedAt`, `binaryBytes`,
  `environment`, `port`), sin traducirlo a mano.
- Obligatorios: la **versión**, el **sha256** del binario (64 hex) y la
  **fecha**. El sha256 es la evidencia de QUÉ se grabó: el número de versión lo
  puede repetir un despiste entre dos compilaciones distintas, la huella no.
- Una fecha **en el futuro** se rechaza: es un reloj mal puesto en el portátil
  del taller, y un historial ordenado por una fecha inventada deja de responder
  «qué lleva hoy este nodo».
- Pegar **el mismo manifiesto dos veces** devuelve `200 { yaEstaba: true }`, no
  un error ni una fila duplicada.
- `source` es `flasher_manifest` (por defecto), `config_link` (lo declaró el
  nodo; queda listo para cuando la app de campo lo reporte) o `manual`. Se
  guarda porque no es lo mismo un sha256 firmado por el flasher que lo que
  alguien recuerda.
- Es un **historial**, no un estado: la fila más reciente por `flashed_at` es lo
  que lleva el nodo hoy, y `GET /api/nodes/:addr` devuelve sólo ésa en
  `firmware`. El rol de aplicación **no tiene DELETE** sobre esta tabla: qué
  binario llevó un poste es evidencia de cumplimiento, no una nota.

Para qué sirve, dicho claro: cuando aparezca una vulnerabilidad del ESP32, esta
tabla es la única respuesta a «¿qué postes hay que ir a actualizar?». Sin canal
OTA, esa lista son desplazamientos, así que conviene que sea exacta.

## Consola del proveedor: `/api/admin/tenants`

El **único** privilegio que cruza clientes, y por eso no lo da un rol de
cliente sino `users.is_provider_staff`. Un admin de un cliente recibe 403 aquí
aunque sea owner.

```
GET   /api/admin/tenants                  -> catálogo con personas y credenciales
POST  /api/admin/tenants                  { slug, name, ownerEmail, ownerName?,
                                            siteName, deploymentProfile }
PATCH /api/admin/tenants/:slug/status     { status }
```

- El alta gestionada crea cliente, primer emplazamiento y cuenta owner en una
  operación, y devuelve la contraseña inicial **una** vez.
- `deploymentProfile` es `managed` u `on_premise` (migración 010). Es una
  propiedad comercial del cliente: no cambia el aislamiento ni crea otra
  arquitectura.
- Se marca personal del proveedor por CLI, nunca por API:
  `node tools/tenant.js staff add --email=…`.

## Cambio de contraseña: `POST /api/auth/password`

```
POST /api/auth/password   { current, next }   -> { ok, reloginRequired }
```

Mínimo 12 caracteres y distinta de la actual. **Cierra todas las sesiones**,
incluida la que la cambia (sube `token_version`): si se cambia porque se cree
comprometida, dejar sesiones vivas anula el cambio. Devuelve **401** cuando la
contraseña actual no es correcta —que es distinto de una sesión caducada, y el
panel lo distingue para no echar al usuario por una errata— y **400** con el
motivo cuando la nueva no cumple.

## Custodia de la clave de malla: `/api/networks/:slug/escrow`

Lo que hace Azure AD con las claves de recuperación de BitLocker. El servidor
guarda la frase de paso de una red para que el cliente pueda recuperarla si la
pierde, porque la alternativa es subir a cada poste con un cable.

Contradice deliberadamente lo que dice `server/provision.js` —la clave de malla
no debería salir del monte— y la contradicción está asumida y escrita: de la
frase sale, por PBKDF2, la clave de la malla; de ahí, el código de
emparejamiento de cualquier nodo; y con la clave de la malla **se pueden forjar
tramas**, o sea inyectar una alarma de incendio falsa y silenciar una
verdadera. Por eso este módulo va aparte y por eso todo lo que sigue existe.

```
GET    /api/escrow/estado                        -> { disponible, alg, motivo }
GET    /api/networks/:slug/escrow/estado         -> ¿hay copia? SIN la frase   (admin)
PUT    /api/networks/:slug/escrow                { passphrase, netName,
                                                   netFingerprint, source?, reason? } (admin)
GET    /api/networks/:slug/escrow?motivo=…       -> la frase EN CLARO          (admin)
GET    /api/networks/:slug/escrow/accesos?limite= -> quién la ha tocado        (admin)
DELETE /api/networks/:slug/escrow?motivo=…       -> retira la copia            (admin)
```

- **Falla cerrado.** Sin `ESCROW_KEY` (32 bytes en hex, en el ENTORNO del
  servidor y nunca en la base) las rutas devuelven **503 `SIN_ESCROW`** y no se
  guarda nada. Es mejor no poder guardar la frase que guardarla en claro. Un
  volcado de la base robado por sí solo no sirve: hacen falta las dos mitades.
- La frase se valida con **los mismos límites que el firmware** (8..63
  caracteres, ASCII imprimible). Con acentos, el móvil puede entregarla en dos
  codificaciones distintas y PBKDF2 daría dos claves: una frase que el nodo
  rechazaría no puede guardarse aquí con aspecto de válida, porque el error
  aparecería en el monte.
- **Toda lectura deja fila** en `network_key_access`, y la fila se escribe
  **antes** de descifrar y responder: si el registro falla, la lectura no
  ocurre. Esa tabla no tiene concedidos `UPDATE` ni `DELETE`, ni para el
  proveedor. Es lo que convierte «el proveedor puede leer mi clave» en «puede,
  y yo lo veo».
- `GET …/escrow/estado` existe precisamente para **no** ensuciar ese registro:
  antes, la única forma de saber si había copia era pedir la frase, así que
  pintar una pantalla que dijera «esta red tiene custodia» habría generado un
  acceso registrado por cada visita. Devuelve el nombre corto, la huella de 4
  hex (que identifica qué clave es, no la clave) y las fechas.
- Guardar una frase distinta de la que había queda como **`rotate`**, no como
  `store`: sin esa distinción, una frase sustituida parecería la original de
  siempre.
- Retirar la copia **borra el secreto, no el rastro**: queda la fila que dice
  que se retiró, con quién y por qué.
- El panel exige **motivo** para leer y para retirar (el servidor lo acepta
  opcional para no romper la app), y retirar se confirma escribiendo el slug de
  la red, no con un sí/no.

## Ciclo de servicio del emplazamiento

La migración 010 añadió a `sites` dos columnas que viajan en `GET /api/sites` y
se escriben con `PATCH /api/sites/:slug { serviceStatus }`:

- `service_status`: `planned` → `commissioning` → `operational` →
  `maintenance` → `retired`. Es el estado de la **instalación llave en mano**,
  no de sus postes: un emplazamiento planificado es trabajo pendiente, no una
  avería, y un poste caído dentro de un emplazamiento operativo sigue siendo
  una avería.
- `commissioned_at`: la fecha real de aceptación. La pone el servidor **la
  primera vez** que el sitio pasa a `operational` y no se borra al volver
  atrás, porque la aceptación ya ocurrió. La migración no inventó fechas para
  las instalaciones que ya existían.

## Prueba sin hardware

```powershell
cd platform
node tools/simulate.js [escenario] [--slug=<cliente>] [--red=red-1]
#   (sin escenario)  telemetría + alarma duplicada por ambos routers
#   clear            rearme del evento 1
#   burst 30         ESTRÉS: 30 alarmas x2 routers, verifica dedup
#   tri              dos nodos ven el mismo fuego: triangulación
#   enrich           relé → ISAPI → reintento: prueba la no-degradación
#   maint            batería baja + cámara caída: mantenimiento
```

El simulador **emite sus propias credenciales** etiquetadas `simulador` en cada
ejecución y revoca las de la anterior (los tokens se guardan hasheados y no se
pueden recuperar). Se niega a funcionar con `NODE_ENV=production`.

Antes de salir al campo, además de `burst 30`, ejecutar las dos pruebas de
regresión, que son las que cubren lo que falla **sin dar error**:

```powershell
npm run test:aislamiento   # 30 comprobaciones: ningún cliente ve ni escribe lo de otro
node tools/test-ingesta.js # 43 comprobaciones: dedup, no-degradación, credenciales
```

`npm test` encadena las nueve suites completas (aislamiento, frontera,
triangulación, config MQTT, ingesta, panel, gestión, usuarios y custodia de
claves), pero esas dos son las imprescindibles antes de campo.

`test-ingesta.js` siembra dos clientes de usar y tirar con **la misma
numeración de nodos y el mismo `eventId`** —el caso que hacía desaparecer una
alarma— y los borra al terminar. Necesita el servidor arrancado.
