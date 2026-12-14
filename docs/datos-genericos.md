# Datos genéricos: fuentes, tipos y plantillas por caso de uso

Estado: **contrato v3**, 2026-10-27. Amplía [`config-link.md` §12](config-link.md)
(configuración `datos` del nodo) y la tabla de tipos de
`firmware/docs/arquitectura-datos.md`. Todo lo de la v2 sigue valiendo:
un canal sin `fuente` es un canal Modbus, exactamente igual que antes.

El objetivo es que agricultura, ganadería extensiva y cámaras térmicas
autónomas sean **configuración del mismo firmware**, no tres productos.

**Orden de despliegue: primero quien lee.**

1. La plataforma y la app aprenden los tipos y campos nuevos.
2. Después se graban nodos que los envían.

Un tipo desconocido hace que el receptor rechace la trama entera.

---

## 1. Tipos de valor nuevos

| Código | Nombre | Alias | Bytes | Valor | Para qué |
|---|---|---|---|---|---|
| `0x1A` | PERCENT | `pct` | 1 | 1 %, sin signo | Batería, ocupación |
| `0x1B` | ALTITUDE | `alt` | 2 con signo | 1 m | GPS |
| `0x1C` | SPEED | `vel` | 2 | 0,1 km/h | GPS: animal en movimiento o huida |
| `0x1D` | DISTANCE | `dist` | 4 | 1 m | Distancia a un punto: **geovalla** |
| `0x40` | POSITION | `pos` | 8 | compuesto | Posición GPS |
| `0x41` | THERMAL_SPOT | `foco` | 6 | compuesto | Foco de una cámara térmica |

**Tipos compuestos** (`0x40`–`0x4F`): el valor es una estructura en little
endian, como el resto de la trama.

| Tipo | Estructura |
|---|---|
| POSITION | `int32 lat`, `int32 lon`, en 1e-7 grados (WGS84). Ejemplo: 38,4612345° → 384612345 |
| THERMAL_SPOT | `uint16 x`, `uint16 y` (píxel en la matriz térmica), `int16 t` (0,1 °C) |

Un tipo compuesto **no admite umbral ni banda muerta**: no hay un único
número que comparar. Sale por su periodo. Para alarmar con la posición se usa
la geovalla (§3.7).

**Códigos de error nuevos** en un elemento `ERROR`:

| Código | Significado |
|---|---|
| 5 | Lazo de 4-20 mA abierto: menos de 3,6 mA, es decir, cable cortado o sensor sin alimentar |
| 6 | GPS sin posición válida (sin fix) |

---

## 2. Fuente de un canal

Cada canal tiene una `fuente`. Lo que no es de su fuente se ignora al leer y
no aparece en `get`.

| `fuente` | Qué lee | Tipos admitidos |
|---|---|---|
| `modbus` (por defecto) | Registros de un esclavo Modbus RTU por RS-485 (§12 de config-link) | Cualquier tipo de medida no compuesto |
| `din` | Entrada digital: contacto seco, puerta, alarma de una cámara | `din` |
| `dout` | Salida digital o relé. Informa de su estado real | `dout` |
| `pulsos` | Contador de pulsos: pluviómetro, caudalímetro, contador de energía | `cont`, o cualquier medida escalada (`nivel` en mm de lluvia, por ejemplo) |
| `adc` | Entrada analógica: lazo de 4-20 mA con resistencia de medida, o tensión con divisor | Cualquier medida no compuesta |
| `sistema` | El propio nodo: batería, temperatura interna, tiempo encendido | Según la magnitud |
| `gps` | Receptor GPS por UART (NMEA) | Según la magnitud |

**Pines.** `din`, `dout`, `pulsos` y `adc` llevan `pin`. El firmware rechaza
(`why: "pin"`):
- los pines que ya usa la placa: radio, pantalla, botón, LED, USB, RS-485,
  batería y la UART del GPS si hay canales GPS;
- los pines de arranque;
- los de las entradas de cámara que estén en uso;
- un pin usado por dos canales.

`adc` solo admite pines del ADC1 (GPIO 1–10), porque el ADC2 deja de
funcionar con el WiFi encendido.

En la Heltec V3 eso deja, como mucho:
- digitales: 2, 3, 4, 5, 33, 34, 38, 39, 40, 41, 47 y 48;
- `adc`: 2, 3, 4 y 5.

Del 2 al 5 son también las entradas de cámara, y 47 y 48 la UART del GPS por
defecto.

### 2.1 Perfil de placa: `datos.placa`

Los pines libres dependen de dónde va montada la Heltec:

| `placa` | `din`, `pulsos` | `dout` | `adc` | GPS |
|---|---|---|---|---|
| `heltec` (por defecto) | GPIO de la lista de arriba | GPIO | 2–5 | sí |
| `base_a` ([placa base rev. A](hardware/placa-base-heltec.md)) | 2–5 (optoacopladas, activas a nivel bajo) | 100, 103–107 | 200–203 | no |

En la placa base los GPIO libres son del W5500 y del módem. Las salidas y las
analógicas van por el I2C propio de la placa (GPIO 19/20), como **pines
virtuales**:
- **`100 + n`**: salida P*n* del TCA9554.
  - 100 es el relé.
  - P1 y P2 son del módem y no se ofrecen.
- **`200 + n`**: entrada AIN*n* del ADS1115, en mV en la entrada del chip.
  - 200: 4-20 mA, con `shunt: 150`.
  - 201: batería; 202: panel solar; 203: tensión de 0 a 30 V. Las tres con
    divisor de factor 11, así que `x: 11`.

La app no tiene que conocerlos: aparecen en `datos.pines` como cualquier pin.

Un I2C que no contesta da el error 1 (sin respuesta) en sus canales.

Cambiar `placa` se rechaza con `why: "pin"` si algún canal de los que hay no
cabe en la nueva. La lista de pines válidos la devuelve `get`
en `datos.pines`, por fuente.

---

## 3. Campos por fuente

Comunes a todas: `canal`, `tipo`, `per`, `db`, `prio`, `umbral`, `limite`,
`hist` y `alarma`, como en §12.3.

### 3.1 `modbus`

Sin cambios: `esclavo`, `fn`, `reg`, `nregs`, `signo` y `x`.

### 3.2 `din`

| Campo | Defecto | Qué es |
|---|---|---|
| `pin` | — | GPIO |
| `pullup` | `true` | Resistencia interna a 3,3 V, para un contacto seco a masa |
| `invertir` | `false` | `true`: el contacto cerrado vale 0 |

Con `pullup`, el contacto va a masa: cerrado (nivel bajo) vale 1. Sin
`pullup`, la entrada es una señal de tensión: nivel alto vale 1. `invertir`
da la vuelta a cualquiera de los dos.

El valor es 0 o 1. Se lee cada 20 ms con antirrebote de 100 ms, y **un
cambio sale en el acto**: la banda muerta queda fija en 1. Para que sea una
alarma (la cámara que detecta fuego): `umbral: "alto"`, `limite: 0.5` y
`alarma: "critica"`.

### 3.3 `dout`

| Campo | Defecto | Qué es |
|---|---|---|
| `pin` | — | GPIO |
| `invertir` | `false` | `true`: el relé se activa con el pin a 0 |
| `sigue` | — | Canal cuya **alarma** sigue la salida: activa mientras ese canal esté en alarma |

Es la **regla local**: un umbral acciona un relé sin Internet y sin órdenes
de la plataforma. Ejemplos:
- `sigue` el canal de humedad del suelo con umbral `bajo`: la salida riega
  mientras el suelo esté seco;
- `sigue` un nivel bajo de depósito: la salida corta la bomba.

Las **órdenes remotas** desde la plataforma siguen reservadas (`MSG_COMMAND`,
sin implementar).

Al arrancar, la salida queda en reposo hasta la primera evaluación. El canal
informa del estado real del pin.

### 3.4 `pulsos`

| Campo | Defecto | Qué es |
|---|---|---|
| `pin` | — | GPIO |
| `pullup` | `true` | |
| `x` | 1 | Valor físico por pulso. Por ejemplo, 0,2 mm de lluvia por vuelco, o 1 L por pulso |

Cuenta flancos de bajada con un antirrebote de 5 ms (contactos reed). El
valor es el **acumulado** desde el arranque × `x`. La plataforma calcula los
incrementos y detecta el reinicio porque el acumulado baja. El acumulado no se
guarda en NVS: un reinicio lo pone a 0.

### 3.5 `adc`

| Campo | Defecto | Qué es |
|---|---|---|
| `pin` | — | GPIO del ADC1 |
| `shunt` | 0 | Ohmios de la resistencia de medida del lazo. **0 = modo tensión** |
| `a4`, `a20` | — | Con `shunt`: valor físico a 4 mA y a 20 mA (escala lineal) |
| `x` | 1 | Sin `shunt`: valor físico por mV en el pin (incluye el divisor) |

Con `shunt`, menos de 3,6 mA es el error 5, lazo abierto, y no un 0. Es la
diferencia entre "depósito vacío" y "cable cortado".

### 3.6 `sistema`

| `magnitud` | Tipo | Qué es |
|---|---|---|
| `bateria_mv` | `mv` | Tensión de la batería de la placa |
| `bateria_pct` | `pct` | Carga estimada |
| `temp_interna` | `temp` | Temperatura del chip. No es ambiente; sirve para detectar una caja que se recalienta al sol |
| `uptime` | `cont` | Minutos encendido. Si baja, hubo un reinicio |

### 3.7 `gps`

Todos los canales GPS comparten un receptor, configurado en `datos.gps`
(§4).

| `magnitud` | Tipo | Qué es |
|---|---|---|
| `posicion` | `pos` | Latitud y longitud |
| `altitud` | `alt` | |
| `velocidad` | `vel` | |
| `satelites` | `cont` | Satélites en uso |
| `distancia` | `dist` | Distancia en metros a `baseLat`/`baseLon` |

**Geovalla:** un canal `distancia` con `umbral: "alto"` y `limite` igual al
radio en metros. Usa la misma máquina de alarmas que el resto, con
`ALARM_STATE` y acuse de recibo. `baseLat` y `baseLon` van en grados
decimales.

Sin fix, todos los canales GPS envían el error 6.

---

## 4. Configuración global nueva en `datos`

```json
"gps":     { "rx": 47, "tx": 48, "baudios": 9600, "esperaS": 60 },
"dormido": { "cicloS": 0, "ventanaS": 600 }
```

| Campo | Defecto | Qué es |
|---|---|---|
| `gps.rx` / `gps.tx` | 47 / 48 | Pines de la UART del GPS |
| `gps.baudios` | 9600 | |
| `gps.esperaS` | 60 | En modo dormido: cuánto espera el fix tras despertar antes de enviar sin posición |
| `dormido.cicloS` | 0 | **0 = siempre despierto**. Si no, de 300 a 86400: el nodo es un **nodo dormido** (§5) |
| `dormido.ventanaS` | 600 | De 60 a 3600. Tiempo que queda despierto y configurable tras pulsar el botón |

`cicloS` por debajo de 300 se rechaza con `why: "range"`. El duty cycle se
cuenta en RAM y se pierde al dormir: con 5 minutos, el peor ciclo (reintentos
de acuse y tramas MORE) no pasa del 2 % del aire.

Un router no puede dormir, porque es el puente de los demás: su `cicloS > 0`
se rechaza con `why: "role"`.

`get` añade `"pines": { "din": [...], "dout": [...], "pulsos": [...], "adc": [...] }`
y los alias nuevos en `tipos`.

---

## 5. Nodo dormido: el collar

Un nodo con `dormido.cicloS > 0`:

1. Despierta cada `cicloS`.
2. Lee sus canales: espera el fix del GPS hasta `gps.esperaS`.
3. Envía un `MSG_DATA` con **todos** sus canales, sin esperar a periodos ni
   bandas muertas.
4. Si la trama pide acuse, espera hasta 10 s.
5. Vuelve a dormir (deep sleep).

Lo que cambia respecto a un nodo normal:
- **No repite la malla.** Un collar dormido no puede hacer de repetidor. La
  malla necesita repetidores fijos que cubran la zona de pasto.
- **La radio, el WiFi y el BLE solo existen mientras está despierto.** La app
  solo puede hablar con él en la **ventana de configuración**: al pulsar el
  botón PRG, el nodo despierta y se queda `ventanaS` despierto y enlazable.
- **Consumo.** Del orden de 20–40 s despierto por ciclo, según el fix. Con
  `cicloS: 900` (15 min), unas 96 tramas al día por animal. El consumo real
  depende del GPS y de la placa: está por medir.
- **El collar se ve en la plataforma por sus tramas, no por la telemetría:**
  un collar dormido no manda latidos de salud entre ciclos, ni HELLO. "Caído"
  es "no ha llegado su trama en 2 ciclos".
- **El estado de alarma sobrevive al sueño.** Salir de la geovalla se envía
  aunque la entrada fuera varios ciclos antes. Una alarma cuya trama se quedó
  sin acuse al dormir vuelve a salir en el ciclo siguiente.
- **Tope por ciclo:** `gps.esperaS` + 40 s. Un sensor que no contesta no deja
  el collar despierto hasta vaciar la batería.
- **PRG durante un ciclo** reinicia el nodo con la ventana abierta. La
  ventana vuelve a empezar con cada `set` de `datos`.
- **Salidas `dout`:** durante el sueño no se mantienen. Un nodo que mueve un
  relé no debe ser dormido.
- **msgId:** se reserva por bloques en NVS, como en cualquier nodo. Con
  `cicloS: 900` es una escritura de NVS por ciclo, y el epoch tarda años en
  dar la vuelta.

---

## 6. Plantillas por caso de uso

Son **listas de canales de partida**: la app las ofrece al dar de alta un
nodo y el instalador ajusta pines, esclavos y umbrales. No hay nada especial
en el firmware: una plantilla es un `set` de `datos` normal.

### 6.1 Agricultura: riego y cultivo

```json
{ "modo": "modbus",
  "bus": { "intervaloS": 900 },
  "canales": [
    { "canal": 1, "tipo": "suelo", "esclavo": 1, "reg": 0, "x": 0.1, "per": 900, "db": 2,
      "umbral": "bajo", "limite": 18, "hist": 3, "alarma": "aviso" },
    { "canal": 2, "tipo": "temp",  "esclavo": 1, "reg": 1, "signo": true, "x": 0.1, "per": 900, "db": 0.5 },
    { "canal": 3, "tipo": "ec",    "esclavo": 1, "reg": 2, "per": 1800, "db": 100 },
    { "canal": 4, "tipo": "nivel", "fuente": "pulsos", "pin": 38, "x": 0.2, "per": 900 },
    { "canal": 5, "tipo": "nivel", "fuente": "adc", "pin": 4, "shunt": 150, "a4": 0, "a20": 3000,
      "per": 900, "db": 50, "umbral": "bajo", "limite": 300, "hist": 100, "alarma": "aviso" },
    { "canal": 6, "tipo": "dout",  "fuente": "dout", "pin": 39, "sigue": 1, "per": 900 },
    { "canal": 7, "tipo": "mv",    "fuente": "sistema", "magnitud": "bateria_mv", "per": 3600, "db": 100 }
  ] }
```

Los canales son:
1. humedad del suelo, que dispara el riego por debajo del 18 %;
2. temperatura;
3. conductividad;
4. pluviómetro, a 0,2 mm por vuelco;
5. nivel del depósito, por 4-20 mA, en mm;
6. relé de riego, que **sigue** al canal 1;
7. batería.

### 6.2 Ganadería extensiva: collar

```json
{ "modo": "off",
  "gps": { "rx": 47, "tx": 48, "baudios": 9600, "esperaS": 60 },
  "dormido": { "cicloS": 900, "ventanaS": 600 },
  "canales": [
    { "canal": 1, "tipo": "pos",  "fuente": "gps", "magnitud": "posicion", "per": 900 },
    { "canal": 2, "tipo": "dist", "fuente": "gps", "magnitud": "distancia",
      "baseLat": 38.4612345, "baseLon": -0.7012345, "per": 900,
      "umbral": "alto", "limite": 2500, "hist": 200, "alarma": "critica" },
    { "canal": 3, "tipo": "vel",  "fuente": "gps", "magnitud": "velocidad", "per": 900 },
    { "canal": 4, "tipo": "pct",  "fuente": "sistema", "magnitud": "bateria_pct", "per": 900,
      "umbral": "bajo", "limite": 20, "hist": 5, "alarma": "aviso" }
  ] }
```

Los canales son:
1. posición;
2. **geovalla** de 2,5 km alrededor de la base: salir de ella es una alarma
   crítica;
3. velocidad;
4. batería, con aviso por debajo del 20 %.

### 6.3 Cámara térmica autónoma (con placa solar)

```json
{ "modo": "tunel",
  "tunel": { "baudios": 9600, "destino": 65535 },
  "canales": [
    { "canal": 1, "tipo": "din", "fuente": "din", "pin": 40, "pullup": true,
      "umbral": "alto", "limite": 0.5, "alarma": "critica", "per": 3600 },
    { "canal": 2, "tipo": "mv",  "fuente": "adc", "pin": 5, "x": 6.0, "per": 1800, "db": 200,
      "umbral": "bajo", "limite": 11500, "hist": 300, "alarma": "aviso" },
    { "canal": 3, "tipo": "mv",  "fuente": "adc", "pin": 3, "x": 11.0, "per": 1800, "db": 500 },
    { "canal": 4, "tipo": "temp", "fuente": "sistema", "magnitud": "temp_interna", "per": 3600,
      "db": 3, "umbral": "alto", "limite": 70, "hist": 5, "alarma": "aviso" }
  ] }
```

Los canales son:
1. **contacto de alarma de la cámara**, crítico, con acuse;
2. batería de 12 V con divisor 1:6 y aviso por debajo de 11,5 V;
3. tensión del panel solar, con divisor 1:11;
4. temperatura de la caja, con aviso por encima de 70 °C.

El RS-485 queda en `tunel` para la salida de datos de la cámara mientras no
tenga driver.

Los pines de las plantillas son de una Heltec suelta. En la placa base
(`"placa": "base_a"`):
- **agricultura:**
  - pluviómetro `pin: 2`;
  - nivel `pin: 200`, con `shunt: 150`;
  - relé `pin: 100`;
- **cámara autónoma:**
  - alarma `pin: 2`;
  - batería `pin: 201, x: 11`;
  - panel `pin: 202, x: 11`.

El collar no usa la placa base.
