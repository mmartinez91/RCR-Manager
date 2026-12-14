# Arquitectura de datos genérica

Estado: **integrado en el firmware de siempre**, pendiente de probar en banco, 2026-10-13. Sustituye al borrador
de «protocolo v4»: no se diseña otro protocolo de radio, sino un núcleo de
datos que no sabe de dónde vienen los datos ni por dónde se van.

## La idea

El firmware actual sabe de fuego y de cámaras: sus tramas se llaman
`MSG_FIRE_ALARM` y su telemetría lleva `cameraOnlineMask`. Para que el mismo
producto sirva en agroindustria, en una cámara de frío o en un monte, lo que
depende del caso de uso tiene que ser **configuración**, y lo que depende del
transporte, un **número de bytes**.

```
 Fuentes            Núcleo (lib/datacore)                    Transporte
┌──────────┐   ┌───────────────────────────────────────┐   ┌──────────────┐
│ Modbus   │──▶│ Almacén de canales                    │   │ Malla RCR    │ 46 B
│ contacto │──▶│   último valor, error, umbrales       │   │ LoRaWAN DR0  │ 51 B
│ ISAPI    │──▶│ Seleccionador  ◀── presupuesto (B) ───┼───│ LoRaWAN DR5  │ 222 B
│ ADC ...  │──▶│   qué cabe y qué es más importante    │──▶│ serie, ...   │
└──────────┘   │ Codificación [canal][tipo][valor]     │   └──────────────┘
               └───────────────────────────────────────┘
```

- **Fuentes**: leen periféricos y llaman a `update()` o `fail()`. No deciden
  cuándo se envía nada.
- **Almacén** (`data_store.h`): último valor por canal, lo último enviado y la
  regla de umbral con histéresis.
- **Seleccionador** (`selector.h`): recibe un presupuesto en bytes y llena la
  trama con lo más importante que quepa. Lo que no cabe espera a la siguiente.
- **Codificación** (`tlv.h`): cada valor lleva su canal y su tipo.
- **Transporte**: dice cuántos bytes hay y si el duty cycle deja emitir. El
  núcleo no sabe nada más de él.

El mismo almacén sirve con 46 B o con 222 B: con menos espacio salen menos
valores por trama y el resto sale en la siguiente.

## Decisiones

| Decisión | Elegida | Motivo |
|---|---|---|
| Codificación | **Autodescriptiva**: `[canal][tipo][valor]` | Si la ficha del nodo y la de la plataforma no coinciden, el dato no se etiqueta mal en silencio. Cuesta 2 B por valor |
| Órdenes hacia el nodo | **Reservadas, no implementadas** | La plataforma no emite órdenes hasta decidir seguridad y caso de uso. Las acciones locales (umbral → relé) sí entran |
| Migración | **Corte limpio** | Los 6 nodos de la PoC hay que reflashearlos igualmente |
| Prioridades | **Crítica, aviso, informativa** | La crítica puede usar la reserva del 2 % del duty cycle; las demás, solo el 8 % ordinario |

**La prioridad la fija la configuración del canal, no el tipo de sensor.** El
mismo contacto seco es crítico si lo cierra una cámara térmica e informativo
si es la puerta de una caseta. Una alarma de umbral sube el canal a su
`alarmPriority` mientras dura.

## Qué decide el seleccionador

Un canal tiene algo que enviar si:

| Motivo | Cuándo |
|---|---|
| Alarma | Ha entrado o salido de un umbral (con histéresis) |
| Error | La lectura falla con un código distinto del último enviado |
| Cambio | Primer valor, vuelve de un error o se mueve más que su banda muerta |
| Periodo | Ha pasado su periodo de informe sin enviarse |

Orden: prioridad efectiva, después motivo y después antigüedad del último
envío. Se rellena con avaricia: si un elemento no cabe se prueba el
siguiente, que puede ser más pequeño. Lo enviado solo se marca cuando la
trama **ha salido** (`commit`); si el duty cycle o la radio la frenan, sigue
pendiente.

Un sensor que no contesta viaja como elemento `ERROR` con su código, no como
un 0. Se envía una vez y después se recuerda con el periodo del canal, para que
un sensor muerto no ocupe todas las tramas.

## Formato

Payload de una trama de datos:

```
[flags 1B][canal 1B][tipo 1B][valor][canal][tipo][valor]...
```

| Flag | Significado |
|---|---|
| `0x01` MORE | Quedan pendientes que no cupieron |
| `0x02` CRITICAL | Lleva algún elemento crítico |
| `0x04` ALARM | Lleva una entrada o salida de alarma |

Los tipos están en `lib/datacore/src/value_types.cpp`. **La tabla solo
crece**: cambiar la escala de un código existente haría que un receptor viejo
leyera mal los bytes sin ningún error a la vista. Un tipo desconocido obliga
al receptor a rechazar la trama entera, porque no sabe cuánto saltar; por eso
se añade primero en los decodificadores y después en los nodos.

| Código | Tipo | Bytes | Escala |
|---|---|---|---|
| `0x00` | ERROR | 1 | código de error |
| `0x01` | DIGITAL_IN | 1 | 0/1 |
| `0x02` | DIGITAL_OUT | 1 | 0/1 |
| `0x03` | COUNTER | 4 | 1 |
| `0x10` | TEMPERATURE | 2 con signo | 0,1 °C |
| `0x11` | HUMIDITY | 1 | 0,5 % |
| `0x12` | PRESSURE | 2 | 0,1 hPa |
| `0x13` | ILLUMINANCE | 2 | 1 lx |
| `0x14` | VOLTAGE | 2 | 1 mV |
| `0x15` | CURRENT | 2 con signo | 1 mA |
| `0x16` | SOIL_MOISTURE | 2 | 0,1 % VWC |
| `0x17` | CONDUCTIVITY | 2 | 1 µS/cm |
| `0x18` | PH | 2 | 0,01 |
| `0x19` | LEVEL | 2 | 1 mm |
| `0x20` | RAW_I16 | 2 con signo | según ficha |
| `0x21` | RAW_I32 | 4 con signo | según ficha |
| `0x31` | FRAME_ID | 2 | identificador de trama para el acuse, en el canal 0 (ver «Acuse de los MSG_DATA que importan») |
| `0x30` | ALARM_STATE | 1 | bit 0: entra (1) o sale (0); bit 1: umbral bajo (1) o alto (0); bits 2-3: prioridad (0 info, 1 aviso, 2 crítica) |

**`ALARM_STATE` va siempre en la misma trama que el valor del canal que lo
provoca:** los dos o ninguno. Un evento sin su dato, o un dato que debería
abrir un evento y no lo abre, es peor que esperar a la trama siguiente.

Existe porque el flag `ALARM` del primer byte es de toda la trama: con
varios canales en ella, la plataforma no sabía cuál había cruzado el umbral.
Si un canal entra y sale de alarma antes de que salga la trama, se envía el
estado final.

Códigos de error: 1 sin respuesta, 2 CRC, 3 respuesta con forma inesperada,
4 fuera del rango del tipo, `0x80 | n` excepción Modbus *n*. Un valor que no
cabe en su tipo es un error 4: no se satura en silencio.

## En el firmware

No hay binario aparte: todo va en el firmware de siempre (`pio run -e fabrica`).

| Pieza | Dónde |
|---|---|
| Núcleo (tipos, almacén, seleccionador, codificación, autoprueba) | `lib/datacore/` |
| Tipo de trama `MSG_DATA = 8` | `include/mesh_frame.h`. No cambia `RCR_VERSION`: no altera ningún payload, y un nodo v3 anterior lo repite como cualquier tipo que no conoce |
| `Mesh.sendData()` y recepción (`setDataSink`) | `mesh_node.cpp`. Un repetidor repite con prioridad de emergencia los `MSG_DATA` con el flag CRITICAL |
| Router: sube el payload en hex (`payload.hex`) sin interpretarlo | `uplink.cpp` |
| Nodo de datos: canales en NVS, lectura Modbus, envío y volcado JSON | `data_node.cpp` |
| Maestro Modbus RTU (con o sin pin DE) | `modbus_rtu.cpp` |
| Alta sin app por consola: `alta <red> <frase> <id> <rol>` | `main.cpp` |

El Modbus se lee en una tarea de FreeRTOS en el núcleo 0, como la API de la
cámara: el bucle de la radio no espera nunca a un esclavo lento o mudo. Los
canales viven en NVS (namespace `datos`) y el reset de fábrica los borra.

Cualquier rol puede tener canales. Todo nodo que recibe un `MSG_DATA` lo
vuelca por serie como una línea JSON que empieza por `{`.

### Consola

| Comando | Efecto |
|---|---|
| `datos` | Bus, contadores, canales y valores actuales |
| `datos canal <n> <tipo> <esclavo>:<fn>:<reg>[:2] [s] [x=] [per=] [db=] [alto=\|bajo=] [hist=] [prio=] [alarma=]` | Crea o sustituye un canal |
| `datos borrar <n>\|todo` | |
| `datos bus <baudios>` · `muestreo <s>` · `intervalo <s>` · `presupuesto <4-46>` | |
| `datos prueba` | Autoprueba del núcleo en la placa |

Tipos: `din dout cont temp hum pres lux mv ma suelo ec ph nivel raw16 raw32`.
`s` = registro con signo; `:2` = dos registros (32 bits, palabra alta
primero); `x` = escala del registro a unidades físicas; `db` = banda muerta en
unidades físicas.

## Banco de taller

Dos Heltec con el firmware de siempre y el PC:

```
PC ─ USB-RS485 ══ A/B ══ TTL-RS485 ── Heltec A (campo) ~~ LoRa MSG_DATA ~~ Heltec B (repetidor) ─ USB ─ PC
   (banco.py: sensor Modbus)                                                  (banco.py: comprueba)
```

### Conexiones de la Heltec A

| Señal en la Heltec V3 | Módulo MAX485 (DI/RO/DE/RE) | Módulo automático (TXD/RXD) |
|---|---|---|
| 3V3 | VCC | VCC |
| GND | GND | GND |
| GPIO 6 (TX de la Heltec) | DI | TXD en el módulo del banco (ver nota) |
| GPIO 7 (RX de la Heltec) | RO | RXD en el módulo del banco (ver nota) |
| GPIO 42 | DE y RE puenteados | sin conectar |

- **En los módulos automáticos no hay convenio fijo** sobre si TXD/RXD se
  rotulan desde el módulo o desde el micro. El del banco los rotula desde el
  micro (TXD va al TX de la Heltec): con RXD en GPIO 6 no pasaba nada en
  ningún sentido. Si sale todo `PERDIDA`, prueba `--cruzado` antes de
  recablear.
- **A con A y B con B** entre los dos adaptadores; si sigue sin llegar,
  crúzalos.
- **Antenas puestas en las dos placas antes de encenderlas.** El firmware
  emite a 22 dBm: con las placas pegadas el receptor puede saturarse. Sepáralas
  un par de metros o baja la potencia desde el menú del OLED.

### Fase 1: solo RS-485 (PC → Heltec)

Antes de meter LoRa, comprobar el cableado con una sola placa. Vale una
Heltec recién grabada, sin alta: el monitor funciona igual.

1. Grabar la Heltec: `pio run -e fabrica -t upload --upload-port COMy`.
2. Cerrar el monitor serie y lanzar, con el USB-RS485 en COMz:
   `python tools/banco/rs485_prueba.py --rs485 COMz --heltec COMy`

El script hace de cámara. Envía una trama por segundo, alternando tres tipos:
- una línea de texto con evento, temperatura y píxel (formato inventado:
  no hay modelo de cámara);
- un Pelco-D;
- 32 bytes binarios con todos los patrones de bits.

Le pide a la Heltec `rs485 escucha` y compara byte a byte lo que ella vuelca
(`[rs485] RX n=… hex=…`). Cada trama sale como `OK`, `DIFERENTE` (con un
diagnóstico: baudios, A/B cruzados, masa) o `PERDIDA`.

Con `--reverso` prueba también el sentido Heltec → PC (`rs485 enviar …`),
que es el que ejercita el pin DE del módulo.

Si sale todo `PERDIDA` en los dos sentidos, lo primero es GPIO 6/7 cruzados:
`--cruzado` (o `rs485 escucha 9600 cruzado`) los intercambia por software,
sin recablear. Fue exactamente lo que pasó en la primera prueba del banco
(2026-10-19); con el cruce, 30/30 tramas y 10/10 de vuelta.

Comandos del monitor por consola: `rs485 escucha [baudios] [cruzado]`, `rs485 parar`,
`rs485 enviar <texto>`, `rs485 hex ff 01 00 08` y `rs485` (estado).

### Fase 2: LoRa entre dos Heltec

La Heltec A reenvía cada trama que recibe por RS-485, tal cual, como
`MSG_SERIAL` (tipo 9). La B la vuelca como
`[rs485] LORA de=… hex=…`, y el script compara eso con lo que el PC metió en
el bus.

1. Dar de alta las dos placas en la misma red, por consola:
   `alta banco <frase> 1 campo` en A y `alta banco <frase> 2 repetidor` en B.
2. Comprobar que se oyen con `vecinos`.
3. Lanzar la prueba:
   `python tools/banco/rs485_prueba.py --rs485 COM4 --heltec COM3 --receptor COM7 --destino 2`
   (los COM cambian si se recolocan los USB: `--puertos` y `status` en cada
   placa para saber cuál es cuál).
   (con `--modo largo --cada 10` para tramas de 43 a 256 B).

Resultados del 2026-10-19 (placas a ~1 m, 22 dBm, SF9):

| Prueba | Resultado |
|---|---|
| Tramas cortas (≤ 42 B, un fragmento) | 30 de 30, latencia de 245 a 487 ms |
| Tramas largas (43–256 B, 1 a 6 fragmentos) | 12 de 12, latencia de 0,5 a 8 s |
| Mezcla de los cuatro tipos | 16 de 16 |

En todas las pruebas: RSSI −22 a −16 dBm, SNR 10 a 12 dB, enlace directo.

#### Fragmentación (`include/serie_lora.h`)

Cada `MSG_SERIAL` lleva `[puerto][seq][índice·total][destino 2 B][≤ 41 B]`:
hasta 7 fragmentos, o sea, tramas de hasta 287 B. En la práctica, 256 B, que
es el búfer del monitor.

- **Emisor:**
  - antes de empezar comprueba que **toda** la trama cabe en el duty cycle,
    porque una trama a medias no sirve;
  - suelta los fragmentos de uno en uno sin llenar la cola de la malla, que
    comparte con las repeticiones de los vecinos;
  - tiene una cola de 3 tramas.
- **Pausa entre fragmentos:** 2 veces el aire del fragmento, más la espera
  máxima de repetición, más un margen (≈ 1,3 s). Sin ella, el repetidor
  reemitía el fragmento anterior justo cuando llegaba el siguiente y, como la
  radio no escucha mientras transmite, lo perdía. Medido: 2 de 24 tramas
  largas completas sin pausa, 12 de 12 con ella.
- **Receptor:** solo el `destino` recompone, entrega y acusa recibo. Los
  demás nodos se limitan a repetir. Sin el destino, cada nodo de la malla
  acusaría cada trama.
  - Recompone por (origen, puerto, seq), aunque los fragmentos lleguen
    desordenados.
  - Si en 60 s falta alguno, lo dice: `LORA incompleta … tiene=1001`. Una
    trama a medias nunca se entrega como buena.
- **El destino no repite lo que es solo para él.** Antes repetía cada
  fragmento, gastando su aire y pisando el siguiente.

#### Acuse de recibo (`MSG_SERIAL_ACK`, tipo 10)

`[para 2 B][puerto][seq][total][máscara]`: el destino le dice al origen qué
fragmentos tiene.

| Cuándo acusa el destino | Para qué |
|---|---|
| Al completar la trama | El origen la da por entregada |
| Al recibir el **último** fragmento si faltan otros (acuse parcial) | El origen reenvía **solo** lo que falta, sin esperar a su plazo |
| Al recibir un fragmento de una trama **ya entregada** | Se perdió el acuse: lo repite, pero **no** vuelve a entregar la trama |

Si el origen no oye ningún acuse en 4 s:
- si ya sabe qué falta, lo reenvía;
- si no, reenvía solo el último fragmento como sondeo, y el destino contesta
  con lo que tiene. Así no se gasta aire reenviando fragmentos que quizá ya
  llegaron.

El plazo crece ×1,5 por intento (4 → 6 → 9 → 13,5 s), con 5 intentos como
mucho. Después se rinde y lo dice: `LORA SIN ACUSE … se abandona`.

Para probarlo con las placas en la mesa, `rs485 perder <%>` descarta a
propósito lo que llega al túnel:
- en la B, fragmentos (`--perder` en el script);
- en la A, acuses (`--perder-acuses`).

No se guarda: al reiniciar vuelve a 0.

Resultados del 2026-10-19:

| Prueba | Entregadas | Detalle |
|---|---|---|
| 30 % de fragmentos perdidos en B | 16 de 16, ninguna doble | 9 fragmentos reenviados; una trama necesitó 4 intentos (3 pérdidas seguidas) |
| 50 % de acuses perdidos en A | 12 de 12, ninguna doble | B recibió 9 fragmentos de tramas ya entregadas: las volvió a acusar y no las entregó otra vez |

Límites:
- **Probabilidad de rendirse.** Con pérdidas del 50 % se agotan los 5 intentos
  en torno al 3 % de las veces (0,5⁵).
- **El plazo de 4 s está pensado para un salto.** Con varios repetidores
  entre origen y destino habrá que alargarlo o hacerlo proporcional a los
  saltos.
- **El acuse significa "ha llegado al router", no "ha llegado a la nube".**
  Si el router no tiene Internet en ese momento, la trama espera en su cola
  offline (24 huecos) y se reintenta desde ahí.

#### El router recompone y sube la trama entera

Un router que es el destino (su id, o `0xFFFF` = cualquier router) recompone
y sube **una** trama, nunca fragmentos. Los fragmentos y los acuses ya no se
suben. Envoltura igual que el resto (`docs/platform-api.md`), con
`msgType: 9` y:

```json
"payload": { "puerto": 1, "seq": 21, "frags": 7, "n": 256, "hex": "43313b..." }
```

- Clave de deduplicación en la plataforma: (red, `originId`, `puerto`,
  `seq`). Con dos routers, los dos suben la misma trama.
- `seq` es de 8 bits y da la vuelta: la deduplicación tiene que acotarse en
  el tiempo, igual que la del `eventId` de las alarmas.
- `msgId` es el del último fragmento y no identifica la trama.
- `UPLINK_PAYLOAD_MAX` sube de 640 a 1024 B: 256 B en hex son 512
  caracteres. Cuesta 9 KB más de RAM de cola offline.

Probado en banco el 2026-10-19, con la B como router y sin WiFi: 22 de 22
tramas de 7 a 256 B entraron una sola vez en la cola del uplink, sin
`nocaben`. La subida HTTPS real queda pendiente de WiFi y de la plataforma.

Coste: unos 1,3 s por fragmento. Una trama de 256 B tarda unos 8 s en
llegar y ocupa unos 2,2 s de aire en el emisor, más otros tantos en cada
repetidor. Con pocos datos no importa; con un informe largo de la cámara
cada pocos segundos, sí. Es otra razón para escribirle un driver a la cámara
en cuanto se sepa su protocolo y enviar solo lo que importa, en lugar de
tunelizar su salida.

#### Variante con canales Modbus (núcleo genérico)

1. Grabar las dos placas con el firmware de siempre:
   `pio run -e fabrica -t upload --upload-port COMx` (y lo mismo con COMy).
2. Darlas de alta en la misma red, por el monitor serie de cada una:
   - A: `alta banco <frase-de-8+> 1 campo`
   - B: `alta banco <frase-de-8+> 2 repetidor`

   La frase no admite espacios por consola. Cada placa se reinicia sola.
3. Cargar los canales del banco en A: `python tools/banco/banco.py --config`
   imprime los comandos `datos ...`; se pegan en el monitor de A.
4. Cerrar los monitores y lanzar el comprobador, con el USB-RS485 en COMz y B
   en COMy:
   `python tools/banco/banco.py --rs485 COMz --receptor COMy`

El simulador es el esclavo Modbus 1, con los registros de entrada 0 a 12 a
9600 8N1. Sus valores cambian con el tiempo:
- el contador empieza en 65 500 para cruzar el límite de la palabra baja en
  los primeros minutos;
- el nivel baja de 200 mm y dispara la alarma del canal 9.

| Tecla | Efecto |
|---|---|
| `f` | El sensor deja de contestar o vuelve. Deben llegar elementos `ERROR` y después la recuperación |
| `p` | Pico de 34 °C durante 30 s. El canal 1 pasa el umbral de 30 °C y sale en el acto como crítico |
| `e` | Resumen |
| `q` | Salir |

Para ver el seleccionador repartir, en A: `datos presupuesto 12`. Los 12
canales ocupan 49 B y la malla admite 46, así que incluso al máximo reparte.

### Qué comprueba

1. **Cada valor recibido** contra lo que el simulador sirvió en los últimos
   3 minutos, con tolerancia de medio paso del tipo.
2. **Los dos decodificadores**: B saca el payload en hex y los elementos que
   ha decodificado en C++; `banco.py` decodifica el hex por su cuenta.
   Cualquier diferencia sale como `DESACUERDO`.
3. Las tramas enviadas las cuenta A (`datos`), y las recibidas, `banco.py`.
   No se miran los huecos de `seq`: el msgId es común a todas las tramas del
   nodo (HELLO, telemetría, datos).

## Acuse de los MSG_DATA que importan

Código en `include/datos_acuse.h` y `src/datos_acuse.cpp`.

**Qué tramas lo piden:** las que llevan algo crítico o un cambio de alarma
(flag `CRITICAL` o `ALARM`). Esas tramas llevan, justo detrás del byte de
flags, `[00][0x31][id 2 B]`:

- `FRAME_ID` va en el canal 0, que no es un canal de datos.
- Es un contador de 16 bits por nodo que **empieza en un valor aleatorio en
  cada arranque**.

Las demás tramas no cambian: salen una vez, y si se pierden, la siguiente
trama periódica lo cubre.

**Quién acusa:** los routers. Responden con `MSG_DATA_ACK` (tipo 11,
`[para 2 B][FRAME_ID 2 B]`) como tráfico prioritario:
- el router no sube el acuse a la plataforma;
- un reintento de una trama que ya subió no se vuelve a subir: el router
  recuerda (origen, `FRAME_ID`) durante 2 min.

**Reintentos:**
- Cada reintento reenvía **exactamente los mismos bytes**. Solo cambia el
  `msgId` de la malla, que no puede repetirse porque forma parte del nonce de
  AES-CTR. La deduplicación es por (nodo, `FRAME_ID`), nunca por `msgId`.
- Plazo de 4 s, ×1,5 por intento, hasta 5 intentos (unos 40 s en total).
- Lo crítico usa la reserva de emergencias del duty cycle.

**Si se agotan los intentos,** el emisor vuelve a marcar como pendientes los
canales cuya alarma iba en la trama. La siguiente lleva su estado **actual**
con un `FRAME_ID` nuevo: el estado final siempre llega, aunque se pierda una
transición intermedia. Consecuencia para la plataforma: puede recibir una
segunda "salida" de un canal cuyo evento ya cerró. Eso es una salida
repetida, no una "salida sin entrada".

**Banco:** `datos perder <%>` descarta a propósito tramas con `FRAME_ID` en
el router, o acuses en el emisor. No se guarda en NVS: al reiniciar vuelve a 0.

Resultados del 2026-10-19 (pico de temperatura → entrada y salida de alarma
del canal 1):

| Prueba | Resultado |
|---|---|
| Sin pérdidas | Entrada y salida acusadas a la primera |
| El router descarta el 60 % de las tramas | La entrada se perdió y llegó en el reintento, una sola vez |
| El emisor descarta el 70 % de los acuses | 11 reintentos re-acusados y no entregados otra vez. Una salida agotó sus 5 intentos y se reenvió el estado con un `FRAME_ID` nuevo |

## Lo que falta para producción

1. **Configurar los canales desde la app** (hoy solo por consola), con un
   `cfgHash` que el nodo suba para detectar fichas desincronizadas.
2. **Más fuentes**: `din`, `dout`, `adc`, `pulse`, y la cámara térmica (`isapi`)
   como un driver más.
3. ~~Entrega fiable de lo crítico~~: hecho, ver «Acuse de los MSG_DATA que
   importan».
4. **Decodificador `MSG_DATA` en la plataforma** (`payload.hex`), con los
   mismos vectores que la autoprueba de C++ y la de `banco.py`.

## Preguntas abiertas

- ¿16 canales por nodo bastan? Una estación meteorológica Modbus completa
  ronda los 10.
- ¿Escrituras Modbus (fijar un variador) como acción local?
- Periodo de informe por defecto: ¿15 minutos?
- Los valores no llevan marca de tiempo: un dato que espera varias tramas
  llega con la edad de la espera. ¿Hace falta un byte de antigüedad?
