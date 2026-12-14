# Enlace de configuración RCR — contrato nodo ⇄ móvil

Documento de interfaz entre el firmware del nodo (ESP32-S3) y la app Android
(`android/`). Define un único protocolo JSON que viaja por **dos transportes
intercambiables**: BLE y WiFi. La app implementa el protocolo una vez y elige
transporte según lo que haya disponible en el monte.

Versión del protocolo: **`proto = 1`**.

Estado de implementación:

| pieza | dónde | estado |
|---|---|---|
| Despachador del protocolo | `src/config_link.cpp` | hecho |
| Transporte **WiFi/HTTP** | `src/config_http.cpp` | hecho |
| Transporte **BLE (GATT)** | `src/ble_link.cpp` | hecho |
| Ficha de instalación | `include/node_info.h`, `src/node_info.cpp` | hecho |
| App Android | `android/` | hecha, compila, sin probar en un móvil |
El simulador y los scripts auxiliares usados durante el desarrollo se retiraron
al cerrar el firmware único; la referencia ejecutable es el propio firmware.

---

## 1. Por qué dos transportes y no uno

| | BLE | WiFi |
|---|---|---|
| Alcance | 10–30 m | 30–80 m (AP), toda la LAN si hay red |
| Necesita infraestructura | no | no en modo AP |
| Consumo en el nodo | ~1 mA anunciándose | ~80 mA con el AP levantado |
| Velocidad útil | 3–8 KB/s | 200–800 KB/s |
| OTA de firmware | **no** (1 MB serían ~5 min) | sí |
| Con el nodo en un poste a 6 m | sí, desde el suelo | sí |

**El ESP32-S3 no tiene Bluetooth clásico**, sólo BLE. Eso descarta el
SPP/RFCOMM (`BluetoothSocket`) que se usa con los ESP32 originales: la app
tiene que hablar GATT. No es un detalle de implementación, es una restricción
del silicio.

Regla de coexistencia: **BLE y el AP propio no se levantan a la vez**. Los dos
comparten la radio de 2.4 GHz y la RAM; activar el AP detiene el anuncio BLE y
al revés. Una sesión, un transporte.

---

## 2. Descubrimiento

### 2.1 BLE

El nodo se anuncia siempre que `bleOn` esté activo:

- **Nombre**: `RCR-` + `Settings.displayName()`, truncado a 20 caracteres.
  P. ej. `RCR-CAM1` o `RCR-Collado Alto`.
- **Service UUID** en el paquete de anuncio. Permite filtrar el escaneo sin
  conectar, que es lo que ahorra batería en el móvil.
- **Manufacturer data**, ID `0xFFFF` (uso privado), 6 bytes:

  | offset | tamaño | campo |
  |---|---|---|
  | 0 | 2 | `nodeId` (little-endian) |
  | 2 | 1 | `role` (0 CAM, 1 REP, 2 RTR) |
  | 3 | 1 | `proto` |
  | 4 | 1 | `batteryPct` |
  | 5 | 1 | flags: bit0 alarma activa, bit1 modo seguro, bit2 sin posición |

  Con esto la lista de nodos de la app ya muestra rol, batería y "sin
  posición" **antes** de conectarse a ninguno.

### 2.2 UUIDs GATT

```
Servicio   f1a70000-0000-1000-8000-00805f9b0001
RX  (W)    f1a70000-0000-1000-8000-00805f9b0002   móvil -> nodo
TX  (N)    f1a70000-0000-1000-8000-00805f9b0003   nodo  -> móvil (notify)
```

**RX, TX y el CCCD de TX exigen enlace cifrado y autenticado**
(`ESP_GATT_PERM_*_ENC_MITM`). Hasta que el móvil se vincula con el PIN que
enseña la pantalla del nodo, cualquier escritura —empezando por la suscripción
a TX— vuelve con *Insufficient Authentication*. El nodo pide el cifrado al
conectar y Android enseña su diálogo de PIN; la app espera a la vinculación y
repite la suscripción. Ver §4.8.

Estos son los del firmware (`src/ble_link.cpp`). **Este documento tuvo otros
durante un tiempo**, y la app los siguió: el resultado era que
`getService()` devolvía null y la app decía «este dispositivo no es un nodo
RCR» ante un nodo perfectamente sano. Manda el firmware, siempre, y en esto
más que en nada: no hay OTA, así que corregir el firmware significa subir a
cada poste con un cable.

**El anuncio BLE no lleva el UUID de servicio.** El firmware llama a
`addServiceUUID()`, pero después llama a `setAdvertisementData()`, y eso
sustituye el payload autogenerado entero. Consecuencia práctica: un
`ScanFilter` por UUID de servicio **no puede casar nunca**, ni con los UUID
correctos. Hay que escanear sin filtro y discriminar por el nombre
(`RCR-`) o por el byte de versión.

**Y el bloque de fabricante no lleva Company ID.** El firmware escribe seis
bytes crudos en la estructura `0xFF`. Android interpreta siempre los dos
primeros octetos de esa estructura como Company ID, así que
`getManufacturerSpecificData()` queda indexado **por el `nodeId` en
little-endian** y sólo devuelve los cuatro bytes restantes. Pedirlo con
`0xFFFF` devuelve null siempre. Hay que recorrer las estructuras AD a mano.

### 2.3 WiFi

Dos caminos, en este orden de preferencia:

1. **LAN existente**. Los nodos CAM y RTR ya están en WiFi cliente. El nodo
   publica mDNS: servicio `_rcr._tcp` en el puerto 80, hostname
   `rcr-<rol><id>.local`, con registros TXT `id`, `role`, `proto`, `name`.
   La app lo descubre con `NsdManager`.
2. **AP propio del nodo**, a demanda. SSID `Settings.apSsid()` →
   `RCR-CAM1`. IP del nodo: **`192.168.4.1`**. Va **siempre con WPA2**, y la
   clave depende del estado:

   | nodo | clave WPA2 |
   |---|---|
   | sin inicializar | el **código de alta** de su pantalla, tal cual: `A93F-1C08-77B2-4E01` (19 caracteres, mayúsculas y guiones) |
   | provisionado, con `apPass` | `apPass` (mínimo 8 caracteres, el mínimo que acepta el ESP32) |
   | provisionado, sin `apPass` | 16 hex de `AES-CMAC(configKey, "RCR-AP")`, primeros 8 bytes. La puede calcular quien tenga `configKey`; la app todavía no lo hace, y el nodo la imprime por el puerto serie al arrancar |

   Si no hay clave válida, el nodo **no levanta el AP** y lo dice por el
   puerto serie: ya no existe una red abierta, ni a propósito ni por descuido.
   El AP se apaga solo tras 10 minutos sin ninguna petición.

Endpoints HTTP:

| método | ruta | para qué |
|---|---|---|
| `POST` | `/rpc` | todo el protocolo JSON de este documento |
| ~~`POST`~~ | ~~`/ota`~~ | **NO EXISTE.** Ver §7 |
| `GET`  | `/` | página mínima de estado, para un navegador de emergencia |

---

## 3. Trama

Un objeto JSON por mensaje. Sin envoltorio binario, sin longitudes previas.

### 3.1 Sobre BLE

- Terminador: **`\n` (0x0A)**. El nodo acumula escrituras en un buffer hasta
  verlo; la app hace lo mismo con las notificaciones.
- Trozos de `MTU − 3` bytes. La app pide MTU 517 y **debe funcionar igual con
  MTU 23** (20 bytes útiles): un móvil viejo no es un caso raro en campo.
- Límites: petición ≤ **4096 B**, respuesta ≤ **4096 B**. El aumento permite
  transportar una CA PEM sin aceptar cuerpos arbitrariamente grandes. Pasarse devuelve
  `err: "toobig"`; el nodo vacía el buffer para no quedarse desincronizado.
- Una petición en vuelo a la vez. Mientras hay una sin contestar, el nodo
  responde `err: "busy"`.

### 3.2 Sobre HTTP

`POST /rpc`, `Content-Type: application/json`, cuerpo = el objeto. Sin `\n`
terminador (la longitud ya la da HTTP). La respuesta va en el cuerpo con
código **200 siempre que el JSON sea válido**, incluso si `ok:false`: los
errores del protocolo se leen en el cuerpo, no en el código HTTP. Se reservan
`400` para JSON ilegible y `413` para cuerpo excesivo.

### 3.3 Forma común

```json
{ "rid": 7, "op": "get" }
```

```json
{ "rid": 7, "ok": true }
{ "rid": 7, "ok": false, "err": "range", "detail": "site.lat" }
```

`rid` es un entero que la app incrementa y el nodo **devuelve tal cual**. Sirve
para descartar una respuesta atrasada tras un reintento.

Códigos de `err`:

| código | significado |
|---|---|
| `badjson` | no se pudo parsear |
| `toobig` | petición por encima del límite |
| `unknownop` | `op` desconocido (versión de app más nueva) |
| `auth` | falta sesión, o la prueba criptográfica no cuadra |
| `locked` | demasiados intentos fallidos, enlace bloqueado |
| `range` | un campo fuera de rango; `detail` dice cuál |
| `nvs` | la flash no aceptó la escritura |
| `busy` | otra petición en curso |
| `unsupported` | operación válida pero no implementada en este firmware |

---

## 4. Autenticación

### 4.1 La amenaza

Sin autenticación, cualquiera a 30 metros con un móvil puede reescribir la
posición GPS de un nodo antiincendios. No hace falta ni mala intención: basta
un curioso. Y el efecto no se ve — el sistema sigue funcionando y avisando,
sólo que del sitio equivocado. Es el mismo razonamiento que hay detrás del MIC
de las tramas LoRa (`include/mesh_crypto.h`).

### 4.2 Clave de configuración

**Para configurar un nodo ya dado de alta, el móvil usa una clave derivada,
distinta en cada nodo**, y no la clave de la malla:

```
configKey = AES-CMAC-128( meshKey , "RCR-CFG" || nodeIdLo || nodeIdHi )
```

- `"RCR-CFG"` son 7 bytes ASCII, sin terminador nulo.
- `nodeIdLo`/`nodeIdHi`: `nodeId` en little-endian. Mensaje total: 9 bytes.
- Resultado: 16 bytes.

**`meshKey` es la clave guardada en NVS.** Si no existe, el nodo está sin
inicializar, mantiene LoRa apagado y sólo acepta el alta. El binario no incluye
una clave de respaldo.

Y una clave propia puede aparecer en cualquier momento, porque el nodo sabe
derivarla de un nombre de red y una frase de paso:

```
meshKey = PBKDF2-HMAC-SHA256( frase , "RCR-MESH:" || nombreRed , 10000, 16 bytes )
```

Nombre de red y frase van en **ASCII imprimible** y sólo en ASCII. No es
purismo: con acentos, el teclado de Android puede entregar la misma palabra en
NFC o en NFD, sus bytes UTF-8 son distintos, y PBKDF2 daría **dos claves
distintas** para lo que el técnico ve como la misma frase.

Consecuencia que hay que tener presente y que muerde en campo: **si a un nodo se
le deriva una clave de malla después de flasheado, su código de emparejamiento
cambia**, y el que muestra la web de flasheo deja de servir. Ver §4.7.

**Eso no quiere decir que la clave de la malla no entre en el móvil.** Este
documento lo afirmó durante un tiempo y dejó de ser verdad con el alta desde la
app: para dar de alta placas (§9.4) y cambiar de red (§6.1), la app guarda la
**frase de paso** de cada red en el llavero, cifrada (§9.2, §11.2), y de la
frase sale `meshKey` con la fórmula de arriba. Por eso hay dos casos:

- Un móvil que **solo** tiene códigos de emparejamiento expone la configuración
  de esos nodos, **no** la capacidad de inyectar alarmas falsas en la malla. Esa
  separación es el motivo de derivar en lugar de compartir.
- Un móvil que además **tiene la frase de una red**, que es lo normal en quien da
  de alta placas, expone la malla entera: puede derivar `meshKey`, calcular el
  código de cualquier nodo y forjar tramas.

Y la frase viaja por radio en cada `enroll` y en cada `set mesh`: §4.8 dice
cómo se protege.

### 4.3 Código de emparejamiento

`configKey` en 32 caracteres hexadecimales mayúsculas, en grupos de 4:

```
1A2B-3C4D-5E6F-7081-92A3-B4C5-D6E7-F809
```

Se obtiene por tres vías, todas equivalentes:

1. La web de flasheo lo muestra al provisionar la placa (`platform/flasher/`).
2. El menú del nodo, `Móvil > Ver código` (se lee del OLED, en dos líneas).
3. El puerto serie, comando `movil`.

Que sea legible desde la propia pantalla del nodo es deliberado: quien tiene
acceso físico al poste puede reflashearlo de todas formas, así que ocultarle
el código no protege de nada y sí estorba al que va a trabajar.

### 4.4 Secuencia

```
1. (BLE: conectar / HTTP: nada)

2. -> {"rid":1,"op":"hello"}
   <- {"rid":1,"ok":true,"proto":1,"id":1,"role":0,"name":"Collado Alto",
       "fw":"v2-2026.08","chal":"3F1A9C4E77B20D51","authed":false,
       "net":"E763","netName":"RCR Pirineo"}

3. proof = primeros 8 bytes de AES-CMAC( configKey , "RCR-AUTH" || chal )
   -> {"rid":2,"op":"auth","proof":"9C1D2E3F40516273"}
   <- {"rid":2,"ok":true,"session":"a1b2…32 hex…","ttlS":600}

4. resto de operaciones
```

- `chal` son **8 bytes aleatorios nuevos en cada conexión** (BLE) o en cada
  `hello` (HTTP), en hexadecimal. `"RCR-AUTH"` son 8 bytes ASCII: el mensaje
  del CMAC son 16 bytes justos. Se firman los **bytes** del reto, no su
  representación hexadecimal.
- `hello` es la **única** operación que no necesita sesión.
- En BLE la sesión muere con la conexión. En HTTP viaja en la cabecera
  `X-RCR-Session`.
- **La caducidad es por INACTIVIDAD, no absoluta.** Cada operación que pasa el
  control de sesión reinicia la cuenta de `ttlS`. Esto no es un detalle
  cosmético: una puesta en marcha real (promediar el GPS junto al poste,
  calibrar cuatro cámaras, lanzar la alarma de prueba) pasa de largo cualquier
  `ttlS` razonable, y con caducidad absoluta el nodo empieza a devolver
  `err:"auth"` en medio de una escritura, con el enlace vivo. El refresco debe
  hacerse **después** de validar la sesión y **solo** para las operaciones que
  la exigen: hacerlo dentro de la comprobación dejaría que un `hello` —que no
  necesita sesión— mantuviese viva indefinidamente la de otro.

  La app renueva la sesión sola: si recibe `err:"auth"` en una operación
  posterior a un `auth` correcto, rehace `hello`+`auth` y reenvía **la misma
  petición** una vez. Es seguro porque el nodo valida la sesión antes de
  ejecutar nada, así que el primer intento no aplicó ni disparó nada. Un solo
  reintento: insistir acabaría disparando el freno de §4.5.

### 4.5 Freno a la fuerza bruta

Cinco `auth` fallidos seguidos → el nodo devuelve `err:"locked"` durante
**300 s**. El contador se lleva en RAM, se pone a cero con un `auth` correcto
y se olvida al reiniciar. Con 8 bytes de prueba, adivinar es inviable; el
freno está para que nadie deje un móvil intentándolo toda la noche y agote la
batería del poste.

### 4.6 Huella de red: `netId` y `netName`

| campo | qué es |
|---|---|
| `netId` | 4 caracteres hex: primeros 2 bytes de `AES-CMAC(meshKey, "RCR-NETID")` |
| `netName` | el nombre de la red, o `""` si el nodo usa la clave literal |

La huella identifica la red **sin revelar nada de la clave**, y es lo que
convierte «el código no es correcto» en un diagnóstico: si la huella que
devuelve el nodo no es la de la red en la que crees que está, ningún código de
esa otra red va a funcionar, por bien que se teclee.

**Van en `get:status`, NO en `hello`.** Este documento decía lo contrario, y el
simulado los mandaba en `hello` para cuadrar con el documento; el firmware
(`src/config_link.cpp:795-809`) manda en `hello` sólo `init`, `mac` y `needs`.

Eso tiene una consecuencia incómoda que conviene saber en lugar de descubrir:
`get:status` **exige sesión**, así que en el momento exacto en que un `auth`
falla, la app **no puede saber** en qué red está el nodo. El diagnóstico de
§4.7 sólo se puede dar con los datos de una sesión anterior o leyendo el nodo
por su pantalla. Cambiarlo sería mandar `netId` en `hello`; hasta entonces, el
mensaje de la app dice «lo más habitual es que el código sea de otra red» sin
nombrarla, que es lo único honesto que puede decir.

### 4.7 Cuando el nodo rechaza el código

Síntoma: `hello` va bien, `auth` devuelve `err:"auth"`, y la app dice que el
nodo rechazó la autenticación. Por orden de probabilidad:

1. **El nodo tiene una clave de malla propia** y el código que se teclea es el
   que mostró la web de flasheo, calculado con la clave de la plantilla. Se
   comprueba en un segundo: la huella `net` del `hello` frente a la huella de la
   plantilla. Si no coinciden, es esto.
2. **El `nodeId` no es el que se cree.** El código se deriva del ID, así que un
   nodo al que se le cambió el ID desde el menú tiene otro código.
3. **El código es de otro nodo de la misma red.** Cada nodo tiene el suyo.

Las tres se resuelven leyendo el código **del propio nodo**, que es la única
fuente que no puede estar desactualizada:

- menú del OLED: `Móvil > Ver código`
- puerto serie: comando `movil`

La app calcula y guarda el código durante el alta o el cambio de red. También
puede leerse del propio nodo en el OLED o por el comando serie `movil`.

### 4.8 Qué secretos viajan por radio y cómo se protegen

Esta sección decía «BLE va en claro» y lo daba por aceptado porque de `chal` y
`proof` no se saca `configKey`. Eso es cierto para el `auth`, pero se olvidaba
de que `enroll` y `set mesh` llevan **la frase de paso de la red**, de la que
sale la clave de toda la malla (§4.2). Quien escuchara un solo alta con un
sniffer BLE o con una tarjeta WiFi en modo monitor sobre el AP, que entonces
iba abierto, podía calcular el código de cualquier poste y forjar o apagar
alarmas. Es el hallazgo ALT-02 de la auditoría del 2026-10-20, corregido en el
firmware 0.5.0.18 (commit `7edd9e3` de firmware/, rama `consolidacion-2026-10`).

**Qué viaja en cada operación** (→ de la app al nodo, ← del nodo a la app):

| operación | sentido | secreto | qué da a quien lo capture |
|---|---|---|---|
| `hello` | ← | `chal` | nada: es público y nuevo en cada conexión |
| `auth` | → | `proof` | nada: es un CMAC del reto, no sirve en otra conexión |
| `auth` | ← | `session` (solo vale por HTTP) | la sesión durante 10 min deslizantes: todo lo de abajo |
| `enroll` | → | `code`, `netName`, `passphrase` | **la clave de toda la malla** |
| `enroll` | ← | `pairingCode` (= `configKey` en hex) | la configuración de ese nodo |
| `set mesh` | → | `netName`, `passphrase` | **la clave de toda la malla** |
| `set mesh` | ← | `newPairingCode` | la configuración de ese nodo |
| `set prov` | → | `pass`, `pass2`, `apPass`, `ingestToken`, `camPass` | WiFi del cliente, entrada a la plataforma, cámaras |
| `set prov` | → | `httpPostUrl`, `httpCaPem` | no son secretos, pero si se **modifican** el router entrega sus alarmas a otro servidor |
| `get` | ← | ninguno: los secretos vuelven como `"***"` (§5.6) | — |

**Cómo se protege cada transporte:**

- **BLE**: LE Secure Connections con *passkey* y vínculo
  (`ESP_LE_AUTH_REQ_SC_MITM_BOND`, capacidad «solo pantalla»). En cada
  emparejamiento el nodo genera un **PIN aleatorio de 6 cifras** y lo enseña en
  su pantalla (cartel `PIN 123456`, 30 s) y por el puerto serie
  (`[ble] PIN de vinculacion`); el móvil se lo pide al técnico. El intercambio de
  claves es ECDH P-256, así que escuchar el emparejamiento no da la clave del
  enlace, y el PIN impide meterse en medio sin estar delante del nodo. RX, TX y
  el CCCD exigen enlace cifrado y autenticado: sin él la pila contesta
  *Insufficient Authentication* antes de que el firmware vea un byte. Se rechaza
  el emparejamiento *legacy* (`ESP_BLE_SM_ONLY_ACCEPT_SPECIFIED_SEC_AUTH`),
  porque su PIN se saca por fuerza bruta de una sola captura, y la clave es de
  16 bytes. Un PIN mal tecleado o cancelado corta la conexión en el acto.
  Algunos móviles (Samsung) piden antes confirmar la vinculación, y el PIN no
  sale en la pantalla del nodo hasta que se acepta.
  Después del primer emparejamiento el móvil guarda el vínculo y las conexiones
  siguientes se cifran sin PIN.
- **WiFi, AP del nodo**: WPA2-PSK siempre (§2.3). En la placa virgen la clave
  es el código de alta (64 bits aleatorios que solo se ven en su pantalla); en
  un nodo provisionado, la derivada o `apPass`. Capturar el saludo WPA2 y
  probar claves fuera de línea no es viable con 64 bits.
- **WiFi cliente, en la LAN**: **sigue en claro** (HTTP). El token de sesión y
  el cuerpo de cada petición viajan sin cifrar por la red del router: es
  [MED-03] de la misma auditoría. Mientras no exista §4.9, `enroll`, `set mesh`
  y `set prov` deben hacerse por BLE o por el AP del nodo, no por la LAN.

**Lo que sigue sin cubrir:**

1. **Quien ve la pantalla del nodo tiene la llave de entrada.** El código de
   alta, el PIN BLE y el código de emparejamiento se leen del OLED. Es
   deliberado (§4.3): el acceso físico ya permite reflashear.
2. **El vínculo BLE vive en el móvil.** Un móvil desbloqueado en manos ajenas
   conserva los vínculos y, si tiene la frase de una red, la malla entera
   (§4.2). Un reset de fábrica del nodo **no** borra los vínculos que guarda
   Bluedroid en la NVS.
3. **Sesión HTTP en la LAN**, ver arriba.
4. **El protocolo no autentica al nodo.** El `auth` prueba que la app conoce
   `configKey`, pero la app no comprueba que al otro lado esté el nodo de
   verdad. En BLE el emparejamiento lo cubre en la práctica: el PIN que se
   teclea es el de la pantalla del nodo que se tiene delante. Por HTTP no hay
   nada equivalente. §4.9 lo cierra.

**Cómo lo lleva la app** (android/ `a21ec7b`). El JSON, los UUID y el
troceado no cambian; lo que cambia es la conexión:

- **El emparejamiento lo lleva el sistema.** El nodo pide cifrado en cuanto el
  móvil conecta (*Security Request*). Si la suscripción a TX llega antes de
  vincular, vuelve con *Insufficient Authentication* (5) y la app la repite al
  quedar `BOND_BONDED`. Si Android no ha lanzado la vinculación, la app llama
  a `createBond()`.
- **El plazo de conexión es de 90 s, no 20 s.** La app pasa a «Teclea el PIN
  que muestra la pantalla del nodo» en cuanto llega `BOND_BONDING`. El fallo
  real lo marcan el nodo o Android (`BOND_NONE` tras `BOND_BONDING`), no el
  reloj: los 90 s son solo una red de seguridad. 40 s no bastaban (ver la
  primera prueba, abajo).
- **5, 15 y 137** (`INSUFFICIENT_AUTHENTICATION`, `INSUFFICIENT_ENCRYPTION`,
  `GATT_AUTH_FAIL`) sin vínculo, o `BOND_NONE` tras `BOND_BONDING`, salen como
  «PIN incorrecto o cancelado».
- **Vínculo viejo**: si la placa se reflashea borrando la NVS, el móvil
  conserva un vínculo que el nodo ya no conoce. El nodo corta en cuanto falla
  el cifrado, sin pedir PIN. La app intenta `removeBond` (por reflexión) y pide
  reconectar; si no puede, explica cómo quitar el dispositivo en
  *Ajustes > Bluetooth*.
- **Alta por AP**: el técnico se une a `RCR-…` desde los ajustes WiFi del
  móvil, y la clave es el código de alta tal cual se ve en la pantalla
  (mayúsculas y guiones). Lo dicen la pantalla del nodo virgen («codigo app /
  clave WiFi») y la ayuda de la app.

**Primera prueba en banco** (2026-10-20): placa CAM-1 ya provisionada con
`7edd9e3` grabado sin borrar la NVS, Samsung Galaxy S21 FE y app `a21ec7b`.

| caso | resultado |
|---|---|
| PIN correcto | `[ble] enlace cifrado y autenticado (LE Secure Connections)`; la app opera |
| reconexión con el vínculo guardado | entra sin PIN |
| «olvidar» en la app | borra el vínculo |
| PIN mal tecleado, cancelado o sin terminar | el nodo rechaza (motivos vistos: `0x56`, `0x58`, `0x63`) y la app dice «PIN incorrecto o cancelado» |

Lo que enseñó, y que hay que saber en campo:

- **Samsung pregunta antes «¿Vincular con RCR-CAM-1?»**, y el nodo **no saca
  el PIN hasta que se acepta**: el emparejamiento no pasa a la fase del PIN
  hasta entonces. Por eso un plazo contado desde la conexión cortaba la app
  con el técnico aún leyendo el primer diálogo.
- **El diálogo de PIN de Samsung sugiere «intente 0000 o 1234»**. No vale
  ninguno de los dos: el PIN es el de 6 cifras que enseña la pantalla del nodo
  y cambia en cada emparejamiento. Hay que decirlo en la formación.

Sin probar todavía: el alta (`enroll`) de una placa virgen por BLE y por AP, el
vínculo viejo tras borrar la NVS, el límite de 15 vínculos y `cfglink.py` desde
el PC.

### 4.9 Propuesta: cifrado y MAC por petición (no implementado)

La protección de §4.8 es la del transporte: depende de que el AP tenga clave y
el BLE esté vinculado, y no existe en la LAN. La forma de no depender de eso
es que el propio protocolo cifre y autentique cada petición después del
`auth`. Además daría autenticación mutua y cerraría [MED-03].

**1. Reto en los dos sentidos y clave de sesión.** La app añade su propio reto
al `auth`, y el nodo demuestra que también conoce `configKey`. `chalNodo` es el
`chal` del `hello` (§4.4), en bytes:

```
-> {"rid":2,"op":"auth","proof":"…","chalApp":"8 bytes hex"}
<- {"rid":2,"ok":true,"session":"…","proofNodo":"8 bytes hex","sec":"gcm1"}

proofNodo = AES-CMAC(configKey, "RCR-NODE" || chalApp || chalNodo)[0..7]
kSes      = AES-CMAC(configKey, "RCR-SESS" || chalNodo || chalApp)      16 bytes
```

La app **no manda nada más** si `proofNodo` no cuadra: al otro lado no está el
nodo. Un atacante que se limite a retransmitir `hello` y `auth` entre la app y
el nodo de verdad completa el `auth`, pero no conoce `kSes`: a partir de ahí
solo puede tirar tráfico, no leerlo ni cambiarlo.

**2. Sobre cifrado.** Toda petición y respuesta posterior va dentro de un sobre:

```
-> {"rid":5,"n":3,"x":"<base64(cifrado || etiqueta)>"}
<- {"rid":5,"n":3,"x":"<base64(cifrado || etiqueta)>"}

nonce (12 B) = sentido (1 B: 0x01 app->nodo, 0x02 nodo->app) || n (4 B, BE) || chalNodo[0..6]
AAD          = "RCR-RPC" || rid (4 B, BE)
cifrado      = AES-128-GCM(kSes, nonce, AAD, json interior), etiqueta de 16 B
```

- `n` es un contador por sesión y por sentido. Empieza en 1 y el nodo rechaza
  cualquier `n` menor o igual que el último aceptado: no hay repetición. Como
  `kSes` cambia en cada sesión, el par (clave, nonce) no se repite nunca, que en
  GCM es imprescindible.
- **GCM y no CCM**, a diferencia de lo que sugería la auditoría: Android no trae
  AES-CCM en su proveedor estándar (Conscrypt) y sí AES-GCM. En el nodo, mbedtls
  ya enlaza GCM para el TLS de la subida, con AES por hardware en el ESP32-S3.
- Por HTTP la cabecera `X-RCR-Session` sigue diciendo de qué sesión se trata,
  pero deja de bastar: sin `kSes` no se puede escribir una petición válida. Eso
  es lo que cierra [MED-03].
- Tamaño: base64 crece un tercio. Con el límite de 4096 B (§3.1) el interior
  tiene que caber en unos 3000 B, y la CA más grande (2048 B) cabe.

**3. El alta con su propia clave.** Antes del alta no hay `configKey`, así que
el sobre del `enroll` se cifra con una clave que sale del código de alta:

```
kAlta  = PBKDF2-HMAC-SHA256(código de alta, "RCR-ENROLL" || mac, 10000, 16 B)
nonce  = "ENR" || 0x01 || chalNodo                                   12 bytes
-> {"op":"enroll","x":"<base64(AES-128-GCM(kAlta, nonce, AAD = mac, {netName, passphrase, nodeId, role, cameras}))>"}
<- respuesta cifrada igual con "ENR" 0x02: lleva el pairingCode
```

El código ya no viaja: descifrar bien es la prueba de que se conoce. Las 10000
vueltas de PBKDF2 hacen inviable probar los 2^64 códigos sobre una captura, y
el nodo ya paga ese coste una vez en el alta, al derivar `meshKey`.

**4. Despliegue.** Sin OTA, los nodos de campo se quedan con el firmware que
tienen. `hello` anunciaría `"sec":"gcm1"`; la app usa el sobre cuando el nodo
lo ofrece y avisa cuando no. El nodo, cuando lo implemente, rechaza en claro
todo lo que no sea `hello` y `auth`. Cambia el contrato: requiere tocar a la vez
el firmware, la app (`core/NodeSession`, `transport/*`) y `cfglink.py` del
banco, y probar los vectores con una implementación de referencia en Python
antes de flashear.

---

## 5. `get` — leer

```json
{"rid":3,"op":"get","what":["status","settings","site","cams","net","prov","mesh"]}
```

`what` admite `"all"` como atajo. Cada bloque pedido aparece en la respuesta
con su nombre.

### 5.1 `status` (sólo lectura)

```json
"status": {
  "id": 1, "role": 0, "roleName": "CAM", "name": "Collado Alto",
  "fw": "v2-2026.08", "proto": 1, "rcrVersion": 2,
  "uptimeMin": 3210, "bootCount": 14, "resetReason": 1,
  "crashStreak": 0, "safeMode": false,
  "batteryPct": 87, "batteryMv": 4050,
  "dutyPermille": 12, "dutyRemainingS": 316,
  "neighbors": 3, "rxValid": 4521, "txCount": 890, "lastRssiDbm": -88,
  "alarmMask": 0, "camRelayMask": 0, "camOnlineMask": 1,
  "queueDepth": 0, "heapFreeKb": 142
}
```

### 5.2 `settings` (lectura y escritura)

Corresponde uno a uno con `NodeSettings` de
[`include/settings.h`](../include/settings.h).

| campo | tipo | valores admitidos | notas |
|---|---|---|---|
| `nodeId` | int | 1 … 65534 | **exige reiniciar** |
| `name` | string | ≤ 15 car. | sólo local, no viaja por LoRa |
| `wifiMode` | int | 0 apagado, 1 cliente, 2 AP | `RCR_WIFI_*` |
| `ssid` | string | ≤ 32 car. | |
| `helloMs` | int | 15000, 30000, 60000 | |
| `telemMs` | int | 60000, 300000, 900000 | |
| `txPowerDbm` | int | 17, 20, 22 | |
| `lbt` | bool | | escucha antes de transmitir |
| `rotateMs` | int | 0, 4000, 8000 | 0 = pantallas quietas |
| `contrast` | int | 0 … 2 | |
| `gestShortMs` | int | 400, 600, 900 | techo de lo que cuenta como toque |
| `gestPairMs` | int | 250, 320, 400 | hueco máximo entre los **dos toques** del par, no el umbral de una pulsación larga (`PAIR_OK` en `config_link.cpp`) |
| `ttl` | int | 1 … 6 | saltos de los mensajes propios |
| `bleOn` | bool | | anuncio BLE |

**El SSID se escribe en `settings`, no en `prov`.** El nodo lo acepta ahí. Es
fácil equivocarse porque en la lectura aparece en el bloque `prov`, junto al
resto de la provisión.

Los conjuntos cerrados (`helloMs`, `txPowerDbm`…) son los mismos que giran en
el menú del OLED (`include/ui_menus.h`). La app **no** debe ofrecer un valor
libre donde el nodo sólo acepta tres: acabaría enseñando un `range` por algo
que se puede evitar en el desplegable.

### 5.3 `site` — la ficha de instalación

```json
"site": {
  "lat": 42.1834521, "lon": -1.6427893,
  "altM": 940, "towerM": 8.5,
  "fixSource": 2, "hAccM": 4, "setAtEpoch": 1786012345,
  "name": "Collado Alto",
  "notes": "acceso por pista, llave en la caseta"
}
```

| campo | tipo | rango | en el nodo |
|---|---|---|---|
| `lat` | double | −90 … 90 | `int32` × 1e7 |
| `lon` | double | −180 … 180 | `int32` × 1e7 |
| `altM` | int | −500 … 5000 | `int16`, metros |
| `towerM` | double | 0 … 100 | `uint16`, centímetros |
| `fixSource` | int | 0 ninguna, 1 manual, 2 GPS móvil, 3 GPS promediado | |
| `hAccM` | int | 0 … 255 | precisión declarada, metros |
| `setAtEpoch` | int | epoch UTC | **lo pone el móvil**: el nodo no tiene reloj |
| `name` | string | ≤ 24 car. | |
| `notes` | string | ≤ 48 car. | |

`lat=0, lon=0` significa **sin posición**, no "el golfo de Guinea". La app lo
muestra como aviso, porque un nodo cámara sin posición hace que la plataforma
no pueda estimar dónde está el fuego que ve.

`fixSource` y `hAccM` existen para que la plataforma sepa de qué se puede
fiar: un punto puesto a dedo sobre un mapa y un promediado de GPS de cinco
minutos no son el mismo dato, y hoy la plataforma los trataría igual.

### 5.4 `cams` — calibración

Array, una entrada por cámara del poste (`CAMERA_COUNT`).

```json
"cams": [
  { "id": 1, "label": "sur - barranco",
    "azimuthDeg": 187.5, "tiltDeg": 4.0,
    "fovHDeg": 45.0, "fovVDeg": 37.0,
    "resX": 640, "resY": 512,
    "calibVersion": 3, "calibratedAt": 1786012345 }
]
```

| campo | tipo | rango | en el nodo |
|---|---|---|---|
| `id` | int | 1 … `CAMERA_COUNT` | obligatorio al escribir |
| `azimuthDeg` | double | 0 … 359.99 | `uint16` centésimas de grado |
| `tiltDeg` | double | −90 … 90 | `int16` centésimas, + = mira abajo |
| `fovHDeg` | double | 0.1 … 180 | `uint16` centésimas |
| `fovVDeg` | double | 0.1 … 180 | `uint16` centésimas |
| `resX` | int | 1 … 4096 | |
| `resY` | int | 1 … 4096 | |
| `label` | string | ≤ 16 car. | |
| `calibVersion` | int | — | **sólo lectura**, la sube el nodo |
| `calibratedAt` | int | — | sólo lectura, copia del `epoch` enviado |

Escribir cualquier campo **geométrico** (`azimuthDeg`, `tiltDeg`, `fovHDeg`,
`fovVDeg`, `resX`, `resY`) hace que el nodo **incremente `calibVersion`** y
ponga `calibratedAt` al `epoch` de la petición. Cambiar sólo `label` no la
sube: renombrar no invalida las alertas históricas.

Esto es lo que hace comparable —o no— una alerta antigua con una nueva; ver
"Versionado de calibración" en [`platform-api.md`](platform-api.md).

### 5.5 `net` (sólo lectura)

```json
"net": {
  "wifiMode": 1, "wifiModeNow": 2,
  "accessIface": "ap", "accessLeftS": 420,
  "staConnected": true, "ip": "192.168.1.42", "rssiDbm": -61,
  "ssid": "ZetaFiber_1957",
  "apActive": true, "apSsid": "RCR-CAM1", "apClients": 1, "apOffInS": 420,
  "bleOn": true, "mdns": "rcr-cam1.local"
}
```

`wifiMode` es el **configurado** y `wifiModeNow` el **efectivo**: un permiso de
acceso temporal levanta el AP sin cambiar el ajuste guardado, y al caducar el
nodo vuelve al configurado. Enseñar sólo uno de los dos hace que la pantalla
mienta justo en el caso en que importa.

`accessIface` / `accessLeftS`: la interfaz con permiso temporal (`"ap"`,
`"sta"`, `"ble"`, o `""`) y los segundos que le quedan.

### 5.6 `prov` — secretos

```json
"prov": {
  "ssid": "ZetaFiber_1957", "pass": "***", "apPass": "***",
  "ingestToken": "***", "httpPostUrl": "https://rcr.example/api/ingest",
  "httpCaPem": "***", "mqttHost": "", "mqttUser": "", "mqttPass": "",
  "camHost": ["192.168.1.64","","",""], "camUser": "rcr", "camPass": "***"
}
```

**Regla dura: los secretos se escriben pero no se leen.** Todo campo de tipo
contraseña o token devuelve `"***"` si tiene valor y `""` si está vacío. El
enlace de configuración no es un canal para extraer credenciales de un poste
al que alguien se ha subido; y una app comprometida no debe poder cosechar el
`INGEST_TOKEN`, que es la única barrera contra inyectar alarmas falsas por
HTTP en la plataforma.

El bloque trae también `source`, con `"provisionado"` o `"vacio"`. No existe
un valor de fábrica compilado.

**Lo que se puede ESCRIBIR por `prov` es un subconjunto**, y es deliberado:

| campo | escribible desde la app |
|---|---|
| `ingestToken`, `httpPostUrl`, `httpCaPem`, `camUser`, `camPass` | sí |
| `pass`, `apPass`, `pass2` | sí |
| `ssid` | sí, pero en el bloque `settings` |
| `ssid2`, `camHost` | sí |
| `mqtt*` | no; MQTT/1883 está deshabilitado |

`httpPostUrl` sólo admite `https://`, o vacío para desactivarlo. `httpCaPem`
admite una CA PEM de hasta 2048 bytes, se escribe pero no se devuelve, y es
obligatoria para que el router entregue el uplink. El reloj se sincroniza por
SNTP antes de validar la cadena TLS.

Escribir `prov` **no** reconecta el WiFi en caliente: la respuesta trae
`rebootNeeded: true` y la app lo dice.

### 5.7 `mesh` — la red de malla

```json
"mesh": {
  "netName": "RCR Pirineo", "netId": "E763", "customKey": true,
  "kdf": "PBKDF2-HMAC-SHA256", "kdfIters": 10000,
  "kdfSalt": "RCR-MESH:<netName>"
}
```

| campo | qué es |
|---|---|
| `netName` | nombre de la red, o `""` si usa la clave de compilación |
| `netId` | huella de 4 hex (§4.6) |
| `customKey` | `true` = clave propia en NVS; `false` = la de compilación |
| `kdf`, `kdfIters`, `kdfSalt` | parámetros de derivación, para poder reproducirla |

Este bloque es **sólo lectura por `get`**. Se escribe con la forma especial de
`set` de §6.1, que no es un campo más.

Su utilidad práctica: `customKey: true` significa que **el código que muestra la
web de flasheo no sirve para este nodo**. Sin este bloque, ese caso sólo se
manifiesta como un `auth` inexplicable.

---

## 6. `set` — escribir

```json
{
  "rid": 8, "op": "set", "epoch": 1786012345,
  "site":     { "lat": 42.1834521, "lon": -1.6427893, "fixSource": 2, "hAccM": 4 },
  "cams":     [ { "id": 1, "azimuthDeg": 187.5 } ],
  "settings": { "txPowerDbm": 20 },
  "save": true
}
```

- Todos los bloques y todos los campos son **opcionales**. Lo que no viene, no
  se toca. No hay que releer y reenviar la ficha entera para cambiar un dato.
- `epoch` (UTC, segundos) es la hora del móvil. Se usa para `setAtEpoch` y
  `calibratedAt`. Si falta, esos campos quedan a 0.
- `save: true` persiste en NVS al terminar. Con `false` los valores quedan
  aplicados pero en RAM: se pierden al reiniciar. La app **siempre** manda
  `true` salvo que el usuario esté probando algo a propósito.

Respuesta:

```json
{
  "rid": 8, "ok": true,
  "applied": ["site.lat","site.lon","site.fixSource","site.hAccM",
              "cams.1.azimuthDeg","settings.txPowerDbm"],
  "rejected": [ {"field":"settings.ttl","why":"range"} ],
  "saved": true, "rebootNeeded": false,
  "calibVersion": { "1": 4 }
}
```

**Aceptación parcial a propósito.** Un `set` con un campo malo aplica el resto
y lista lo rechazado. La alternativa (todo o nada) obliga al técnico a
adivinar cuál de los ocho campos que acaba de tocar es el que falla, subido a
un poste. `ok` es `true` si se aplicó **algo**; con `applied` vacío es `false`.

La app debe **releer con `get`** después de un `set` y mostrar lo que el nodo
dice de verdad, no lo que ella cree haber escrito.

### 6.1 Cambiar la red de malla

No es un campo más, así que tiene su propia forma y exige confirmación:

```json
{
  "rid": 9, "op": "set",
  "mesh": { "netName": "RCR Pirineo", "passphrase": "la frase", "confirm": true }
}
```

```json
{
  "rid": 9, "ok": true, "applied": ["mesh.netName"], "rebootNeeded": true,
  "mesh": {
    "netId": "E763", "netName": "RCR Pirineo",
    "newPairingCode": "56B2-EB6B-7FF9-E4A1-0B81-354F-6BF7-7361",
    "warning": "guarda el codigo nuevo antes de reiniciar"
  }
}
```

- Sin `confirm: true` se rechaza con `mesh.confirm`. Al reiniciar, el nodo deja
  de entenderse con los que sigan en la red anterior: eso no puede pasar por un
  toque accidental.
- **La respuesta trae el código de emparejamiento NUEVO.** Hay que guardarlo
  **antes** de reiniciar: después, el código viejo ya no vale y el nodo sólo se
  recupera por el puerto serie o reflasheando.
- `passphrase` son 8–63 caracteres ASCII imprimible, `netName` 1–16 (§4.2).
- No se aplica en caliente: `rebootNeeded: true`.

Quien manda esto tiene, por definición, la frase de paso de la red, y con ella
la clave de la malla. Es decir: **exponer esta operación en un cliente es
darle a ese cliente la capacidad de derivar la clave de la malla**, que es
justo lo que §4.2 evita con el código derivado. Es una decisión de despliegue,
no de protocolo. La app Android **no** la expone hoy.

---

## 7. `act` — acciones y actualización local

```json
{"rid":9,"op":"act","action":"ping"}
```

| `action` | efecto | notas |
|---|---|---|
| `ping` | emite `MSG_PING` | limitado a uno cada 10 s |
| `hello` | `MSG_HELLO` con `HELLO_FLAG_REQUEST` | los vecinos contestan en <1 s |
| `neighbors` | devuelve `"neighbors":[…]` | ver abajo |
| `testAlarm` | alarma con `ALARM_FLAG_SIMULATED` | la plataforma **no** avisa a emergencias |
| `rearm` | `MSG_ALARM_CLEAR` | requiere `"cam"` |
| `probeCamera` | consulta ISAPI | requiere `"cam"`; sólo rol CAM |
| `beacon` | baliza de 2 min, un ping cada 2 s | puesta en marcha |
| `save` | persiste ajustes y ficha | |
| `defaults` | valores de fábrica de `settings` | **no** borra `site` ni `cams` |
| `apOn` | levanta el AP; admite `"minutes"` (1…60, def. 10) | detiene el anuncio BLE |
| `apOff` | baja el AP | |
| `access` | permiso temporal sobre una interfaz | ver abajo |
| `reboot` | guarda y reinicia | la respuesta sale **antes** del reinicio |

`defaults` no toca la ficha de instalación a propósito: "valores de fábrica"
no puede significar "olvida dónde estás". Recuperar unas coordenadas exige
volver al monte. En el firmware es `resetTunables()`, que además conserva la
red de malla y la identidad: recuperar una clave de malla exigiría volver a
provisionar los seis nodos.

Cada vecino de `neighbors` viene así:

```json
{ "id": 4, "rssiDbm": -79, "ageS": 12, "theyHearMe": true,
  "heard": 2, "bestDbm": -74, "worstDbm": -88, "reverseDbm": -81 }
```

**El campo se llama `theyHearMe`**, no `hearsMe`. Es el dato que de verdad dice
si un poste está bien puesto —oírle a él no basta—, así que leerlo con el nombre
equivocado hace que todos los vecinos salgan como «no te oye» y la caminata de
cobertura no sirva de nada.

`bestDbm`/`worstDbm` son el histórico del enlace: 30 dB de diferencia entre los
dos no es un enlace, es suerte. `reverseDbm` es con qué nivel nos oye él.

**`access`** es la vía genérica, de la que `apOn`/`apOff` son el atajo:

```json
{"rid":9,"op":"act","action":"access","iface":"sta","minutes":10}
```

`iface` es `"ap"`, `"sta"`, `"ble"` o `"off"` para retirar el permiso ya.
`minutes` va de 1 a 60 (por defecto, el del firmware). Devuelve `iface` y
`leftS`, y `apSsid` cuando la interfaz es el AP.

Existe porque dejar una interfaz encendida para siempre es lo que acaba
convirtiendo un nodo en un punto de entrada permanente: el permiso se retira
solo. Y por eso `net` distingue el modo configurado del efectivo.

### OTA de firmware — NO EXISTE

Esta sección describía un `POST /ota`. **Esa ruta no está implementada.**
`src/config_http.cpp` registra exactamente dos:

```
server.on("/rpc", HTTP_POST, handleRpc);
server.on("/",    HTTP_GET,  handleRoot);
```

Cualquier subida a `/ota` recibe un 404, y una app que lo intente lo enseña
como un fallo de red: el técnico ve «reintentar» donde debería ver «esto no
existe». La app tenía esa tarjeta y se ha quitado.

**Consecuencia, y es la que gobierna todo este documento: actualizar el
firmware exige cable y subir al poste.** Por eso, ante cualquier discrepancia
entre este contrato y el firmware, manda el firmware. Cambiar el móvil cuesta
un `gradlew installDebug`; cambiar seis nodos cuesta una jornada de monte.

No se deja una implementación cliente latente: Android no selecciona binarios
ni contiene un método de subida, y el firmware no enlaza librerías OTA. El
único flujo admitido es el flasher local (`flasher/`), mediante USB.
Tras instalar, este registra versión, commit, tamaño y SHA-256 del binario en
un manifiesto operativo local.

---

## 8. Empujar a la plataforma

La posición vive en el nodo (§5.3), pero la plataforma es quien **calcula la
posición del fuego** a partir de ella. Si sólo se escribe en el nodo, la
plataforma sigue estimando con las coordenadas viejas y nadie se entera.

Por eso la app mantiene una **cola de pendientes**: cada `set` de `site` o
`cams` que se aplica en el nodo se apunta también como "por subir a la
plataforma", y se sube en cuanto el móvil tiene datos. Endpoints:

```
POST /api/auth/login              -> { token }        (también deja la cookie)
GET  /api/nodes
PUT  /api/nodes/:id               { role, name, lat, lon, altM, towerM, notes }
PUT  /api/nodes/:id/cameras/:cam  { label, azimuthDeg, tiltDeg,
                                    fovHDeg, fovVDeg, resX, resY }
```

`role` es **obligatorio si el nodo no estaba registrado** —la plataforma lo crea
en ese caso, porque un poste se configura en el monte antes de que nadie lo dé
de alta en el panel— e **ignorado al actualizar** uno que ya existe: la app de
campo no puede convertir un router en cámara por accidente. La app lo toma del
`hello` ya autenticado, no lo adivina: crear por defecto como cámara metería un
repetidor en la base de datos con la forma equivocada en el mapa de topología.

La app encola **lo que el nodo dice tener después de releerlo**, no lo que se le
pidió. Con aceptación parcial (§6), basta que entre un campo del bloque para que
`applied` no esté vacío; subir entonces los valores pedidos dejaría a la
plataforma con un azimut que la cámara no tiene, y divergiendo en silencio.

Requieren sesión con rol `admin` u `operator`. La app usa
`Authorization: Bearer <token>`; el panel web sigue usando la cookie.

El `PUT` de cámara **sube `calib_version`** en la base de datos igual que lo
hace el nodo, y sella `calibrated_at`. Las dos versiones no tienen por qué
coincidir en número —son contadores independientes—; lo que importa es que
ninguna alerta histórica quede comparada contra una calibración que ya no es
la que tenía.

Mientras haya pendientes, la app lo enseña en la pantalla de inicio. Un dato
escrito sólo en el nodo es la mitad del trabajo.

---

## 9. Firmware unificado: rol y red desde la app

**Estado: implementado.** Se flashea el mismo entorno `fabrica` en toda la
flota. La identidad, el rol, la red y la provisión viven en NVS.

### 9.1 `role` y `cameras`

| campo | tipo | valores | dónde se escribe |
|---|---|---|---|
| `role` | int | 0 cámara, 1 repetidor, 2 router | `op:"enroll"` o `set.settings` |
| `cameras` | int | 0 … 4 | `op:"enroll"` o `set.settings` |

Una cámara exige entre 1 y 4 entradas; repetidor y router usan 0. El cambio se
guarda inmediatamente pero se aplica después de reiniciar, porque altera los
módulos activos y el tipo que viaja en cada trama. La respuesta lleva
`rebootNeeded:true`.

`status.role`, `settings.role`, el anuncio BLE y las tramas LoRa salen todos de
`Settings.role()`. `roleName` devuelve `"CAM"`, `"REP"`, `"RTR"` o `"S/I"`.

### 9.2 La red también desde la app

Con `set mesh` (§6.1) se puede llevar un nodo a otra red de malla desde el
móvil. Eso resuelve el caso real de montar una red nueva sin cable, y tiene un
precio que hay que asumir a sabiendas:

**La frase de paso se teclea en el móvil, así que el móvil puede derivar la
clave de la malla.** Con ella se pueden forjar tramas y, por tanto, inyectar una
alarma de incendio falsa. Es exactamente lo que §4.2 evitaba con el código
derivado por nodo, y deja de ser cierto en cuanto esta operación se expone.

Reglas que lo acotan, y que la app cumple:

1. **La frase de paso SÍ se guarda, cifrada, y esto es un cambio.** La regla
   original decía lo contrario: que no fuera nunca al llavero. Se cambió a
   propósito, y el motivo está en §11.1 — resumido: sin guardarla hay que
   teclearla una vez por placa, y dos frases que difieren en un carácter dan
   dos claves distintas, con lo que las placas arrancan, transmiten y **no se
   oyen entre sí**. Se cambió el riesgo de «móvil desbloqueado en manos
   ajenas» por la eliminación de una clase entera de fallo silencioso en
   campo. Sigue sin ir al portapapeles ni a los registros.
2. **El código nuevo se guarda antes de reiniciar**, en cuanto llega en
   `mesh.newPairingCode`. Si no, el nodo queda inalcanzable salvo por serie.
3. **Doble confirmación**, con el nombre de la red escrito a mano: es la
   operación que más fácil deja seis nodos incomunicados entre sí.
4. Al cambiar de red, la app **reemparejará** el nodo con el código nuevo y
   avisa de que los demás nodos siguen en la red anterior hasta que se les
   haga lo mismo.

### 9.3 Provisión completa

Con un solo binario, lo que antes inyectaba el flasher (`secrets.h`) tiene que
poder escribirse por este canal: SSID y clave WiFi, clave del AP, red de
respaldo, token de ingesta, URL HTTPS, CA de confianza y credenciales de cámara.

| campo de `prov` | escribible |
|---|---|
| `ssid`, `pass`, `apPass` | sí (`apPass` mínimo 8: el ESP32 no levanta el AP con menos) |
| `ssid2`, `pass2` | sí |
| `ingestToken`, `httpPostUrl`, `httpCaPem` | sí |
| `camUser`, `camPass`, `camHost[]` | sí |

Sigue en pie la regla de §5.6: **se escriben pero no se leen.** Y sigue en pie
que `httpPostUrl` sólo admite `https://` y necesita `httpCaPem` para entregar.

Nada de esto se aplica en caliente: la respuesta trae `rebootNeeded: true`.

### 9.4 `op:"enroll"` — el alta de una placa virgen

Una placa recién flasheada está **sin inicializar**: no tiene red, ni rol, ni
identidad. `Settings.initialized()` es false, `roleName()` devuelve `"S/I"` y
el anuncio BLE lleva rol **255**.

`hello` es lo único que la delata sin gastar un intento:

```json
{"ok":true,"id":0,"role":255,"init":false,
 "mac":"7C:DF:A1:04:2B:E8","needs":"enroll","chal":"…"}
```

`init:false` es el campo que decide a qué pantalla va el técnico. **Cualquier
otra operación** —incluido `auth`— se rechaza con `err:"needsinit"`, porque sin
inicializar no hay `configKey` con la que autenticar nada. Un firmware anterior
no manda `init`; se asume `true`, que es el comportamiento de siempre.

`mac` es lo único que identifica una placa antes de enrolarla. La plataforma la
usa para devolverle su `nodeId` de siempre a una placa reflasheada, y para dar
uno nuevo a una de repuesto.

Petición:

```json
{"op":"enroll","code":"A93F-1C08-77B2-4E01",
 "netName":"Cliente-1","passphrase":"frase-larga-1",
 "nodeId":42,"role":0,"cameras":2}
```

`code` es el que el nodo **muestra en su pantalla**: ocho bytes aleatorios como
cuatro grupos de cuatro hex en mayúsculas, 19 caracteres. Eso es lo que
convierte «cualquiera a distancia de radio» en «hay que estar delante del
aparato». La comparación es **byte a byte, sin normalizar**: en minúsculas no
vale.

Reglas, todas de `SettingsStore::enroll`:

| campo | válido |
|---|---|
| `nodeId` | 1 … 65534 |
| `role` | 0, 1 o 2. **255 no vale** |
| `cameras` | 0 … 4, y **≥ 1 si `role` es 0** |
| `netName` | 1 … 16, ASCII imprimible |
| `passphrase` | 8 … 63, ASCII imprimible |

Sólo ASCII imprimible, y no es purismo: con acentos el teclado de Android puede
entregar la misma palabra en NFC o en NFD, sus bytes UTF-8 son distintos, y
PBKDF2 daría **dos claves** para lo que el técnico ve como la misma frase.

**Es todo o nada.** Si un campo falla no se aplica ninguno: un nodo a medio
enrolar es peor que uno sin enrolar, porque parece configurado. Y de paso
resuelve el caso de dos móviles actuando a la vez sobre la misma placa, que sin
sesión no tienen exclusión mutua.

Errores:

| `err` | qué pasó |
|---|---|
| `already` | la placa ya está dada de alta |
| `code` | el código no es el de su pantalla |
| `invalid` | algún campo no pasa la tabla de arriba |
| `locked` | cinco intentos fallidos: 300 s |

El contador de `locked` es **el mismo** que el de `auth` (`g_fails`), así que
cinco códigos de alta mal bloquean la placa cinco minutos **incluso para el
código correcto**. La app avisa antes de llegar al quinto.

Como el nodo contesta un único `invalid` sin decir qué campo falla, la app
valida los cinco campos localmente con estas mismas reglas
(`core/Enroll.kt`). Con seis placas, guantes y sol, «el nodo rechazó los datos»
no es una respuesta.

Respuesta:

```json
{"ok":true,"id":42,"role":0,"netId":"A19C",
 "pairingCode":"3F2A-…-91BC","warning":"guarda el codigo antes de reiniciar",
 "rebootNeeded":true}
```

**El nodo se reinicia justo después de contestar.** `pairingCode` es lo único
que permite volver a entrar: sin él, la placa sólo se recupera por el puerto
serie o con otro reset de fábrica, y las dos cosas significan volver al poste.
La app lo guarda en el llavero **antes** de enseñarlo, y aun así lo enseña con
una pantalla que no deja seguir hasta confirmar que se ha anotado — un diálogo
no sirve, porque se cierra tocando fuera.

La desconexión que viene después del alta **no es un fallo**: es el reinicio.

### 9.5 Lo que NO debería pasar a la app

`nodeId` sí, `role` sí, la red sí. Pero la **banda, el SF y el ancho de banda**
no: cambiarlos en un nodo lo deja incompatible con el resto de la malla, y ese
es el fallo más difícil de diagnosticar que tiene este sistema — la radio
perfecta, cero errores, silencio absoluto. Siguen siendo de compilación, con la
guarda de coherencia radio/legalidad que ya tiene `config.h`.

---

## 10. Orden de una puesta en marcha en campo

Lo que la app guía, en este orden, porque es el orden en que las cosas se
pueden verificar:

1. **Emparejar**: teclear o pegar el código del nodo (§4.3).
2. **`hello` + `auth`**: confirma que el código es el de este nodo.
3. **Identidad**: `nodeId` y `name`. Si cambia el ID, reiniciar ya.
4. **Posición**: leer el GPS del móvil junto al poste, promediar, escribir.
5. **Calibración**: apuntar el móvil en el eje de cada cámara para el azimut,
   teclear el FOV de la hoja de características.
6. **`act: hello`** y mirar los vecinos: ¿quién oye a este nodo?
7. **`act: testAlarm`**: la alerta debe aparecer en el panel marcada como
   simulada, con la posición nueva.
8. **Subir a la plataforma** los pendientes en cuanto haya cobertura.

El paso 7 es el que cierra el círculo: prueba de una vez la radio, la ruta
hasta un router, la subida a la nube y que las coordenadas que se acaban de
escribir son las que usa la plataforma.

---

## 11. El perfil de red: crear una vez, volcar muchas

### 11.1 Por qué la frase se teclea una sola vez

La clave de la malla es `PBKDF2-HMAC-SHA256(frase, "RCR-MESH:" || netName,
10000, 16)`. Es determinista, así que dos placas dadas de alta con la **misma**
frase acaban con la misma clave y se entienden.

Y al contrario: dos frases que difieren en un carácter dan dos claves
distintas. El síntoma de eso **no es un error**. Cada placa arranca, enciende
su radio y transmite; simplemente descarta como ruido las tramas de las demás,
porque el MIC no le cuadra. Un instalador ve seis nodos encendidos, con
batería, con GPS y con pantalla, y una central que no recibe ninguna alarma.
Ese fallo se paga volviendo a seis postes.

De ahí el diseño: la app crea una **red** una vez —nombre + frase, con la frase
pedida dos veces— y la vuelca en cada placa virgen. La frase se guarda cifrada
en el llavero del sistema (`AndroidKeyStore`, AES-256-GCM), no en el fichero de
preferencias.

Lo que hace falta guardar es la **frase**, no la clave: `op:"enroll"` manda
`netName` y `passphrase`, y es el nodo el que deriva. Guardar sólo los 16 bytes
de la clave no permitiría dar de alta una segunda placa.

### 11.2 Lo que la app recuerda de una red

| dato | dónde vive | secreto |
|---|---|---|
| `netName` | preferencias | no |
| `netId` (huella, 4 hex) | preferencias | no |
| IDs de nodo ya usados | preferencias | no |
| frase de paso | llavero del sistema, cifrada | **sí** |

Los IDs usados están para que la app proponga el siguiente libre. Dos nodos con
el mismo ID no dan ningún error: los dos contestan al mismo destino, la central
recibe telemetría alternada de dos postes como si fuera uno, y en el mapa
aparece un nodo que se teletransporta.

### 11.3 Custodia de la frase en la plataforma

El modelo es el de las claves de recuperación de BitLocker en Azure AD: la
plataforma guarda la frase para que un administrador del cliente pueda
recuperarla. Sirve para dos cosas reales: un cliente que pierde la frase, y un
móvil nuevo que hay que configurar sin volver a teclearla.

**Esto contradice una decisión anterior**, documentada en
`platform/server/provision.js`: que la clave de malla no subiera nunca, porque
de ella sale el código de emparejamiento de cualquier nodo de la red y la
plataforma no la necesita para nada. Ese argumento sigue siendo cierto, y el
riesgo es real: quien consiga la clave de cifrado del servidor **y** un volcado
de la base se lleva las redes de todos los clientes, y con ellas la capacidad
de inyectar una alarma falsa o silenciar una verdadera. Se hace igual, a
petición expresa, porque el fallo del otro lado también es real.

Lo que acota el riesgo, y está implementado:

| medida | dónde |
|---|---|
| AES-256-GCM con `ESCROW_KEY`, que vive en el **entorno** y no en la base | `platform/server/escrow-cripto.js` |
| `key_ref` para rotar la clave sin perder lo guardado | idem |
| Sin `ESCROW_KEY` las rutas responden 503: falla **cerrado** | `platform/server/escrow.js` |
| Leer exige rol `admin`; un instalador no lee frases | idem |
| Toda lectura deja fila en `network_key_access`, **antes** de descifrar | idem |
| Esa tabla no tiene `UPDATE` ni `DELETE` concedidos | `migrations/005` |
| El registro lo ve el propio cliente | política RLS de la 005 |

La última es la que convierte «el proveedor puede leer mi clave» en «puede, y
yo lo sé». Sin registro de accesos esto sería sólo un almacén de claves ajenas.

Rutas, todas bajo `/api` y con `Authorization: Bearer`:

| método | ruta | rol |
|---|---|---|
| `GET` | `/escrow/estado` | cualquiera con sesión |
| `PUT` | `/networks/:slug/escrow` | admin |
| `GET` | `/networks/:slug/escrow` | admin, **registrado** |
| `GET` | `/networks/:slug/escrow/accesos` | admin |
| `DELETE` | `/networks/:slug/escrow` | admin, **registrado** |

Al recuperar, la app **rederiva la clave y compara la huella** con la que la
plataforma guardó junto a la frase. Si no cuadra, no despliega nada: lo
guardado no es lo que se cree, y desplegar con ello dejaría placas fuera de la
red sin dar ningún error.

---

## 12. `datos` — canales Modbus y puerto RS-485

Configura qué lee el nodo por su puerto RS-485 y qué hace con ello. Es la
parte genérica del producto: una sonda de suelo, una estación meteorológica o
la cámara térmica son configuración, no firmware distinto (ver
`firmware/docs/arquitectura-datos.md`). Se guarda en su propio namespace de
NVS (`datos`) **al aplicarse**, sin depender de `save`, y el reset de fábrica
lo borra.

> **v3 (2026-10):** cada canal puede tener una `fuente` distinta de Modbus
> (entrada/salida digital, pulsos, 4-20 mA, sistema, GPS), hay tipos nuevos
> (posición, distancia, porcentaje…), un modo de nodo dormido para collares y
> plantillas por caso de uso. Todo está en [`datos-genericos.md`](datos-genericos.md).
> Lo de esta sección sigue valiendo: un canal sin `fuente` es Modbus.

### 12.1 El puerto es uno: `modo`

| `modo` | Qué hace el nodo con el RS-485 |
|---|---|
| `modbus` | Es maestro Modbus RTU: lee los registros de sus canales y los envía por la malla como `MSG_DATA` |
| `tunel` | Escucha el bus y reenvía cada trama tal cual por la malla (`MSG_SERIAL`) al `destino`. Es para equipos sin driver todavía: la cámara |
| `off` | No toca el bus |

Es un modo y no dos interruptores porque las dos cosas a la vez no pueden ser:
o la Heltec pregunta, o escucha. En modo `tunel` los canales **se conservan**
pero no se leen. El modo `tunel` arranca solo al encender.

### 12.2 `get` — `datos` y `lecturas`

`"all"` **no** los incluye: con 16 canales la respuesta no cabría en 4096 B
junto al resto. Se piden por su nombre: `{"op":"get","what":["datos"]}`.

```json
"datos": {
  "modo": "modbus",
  "bus":   { "baudios": 9600, "muestreoS": 5, "intervaloS": 60, "presupuesto": 46 },
  "tunel": { "baudios": 9600, "destino": 65535 },
  "maxCanales": 16,
  "tipos": ["din","dout","cont","temp","hum","pres","lux","mv","ma","suelo","ec","ph","nivel","raw16","raw32"],
  "canales": [
    { "canal": 1, "tipo": "temp", "esclavo": 1, "fn": 4, "reg": 0, "nregs": 1, "signo": true,
      "x": 0.1, "per": 60, "db": 0.5, "umbral": "alto", "limite": 30, "hist": 1,
      "alarma": "critica", "prio": "info" }
  ]
}
```

`lecturas` es lo que el instalador mira junto al poste para saber si el
sensor contesta, sin esperar a la plataforma:

```json
"lecturas": {
  "modo": "modbus", "modbusOk": 120, "modbusFallos": 2, "ultimoErr": 0,
  "tramas": 14, "retenidas": 0, "tunelTramas": 0,
  "canales": [ { "canal": 1, "valor": 21.4, "unidad": "C", "haceS": 3 },
               { "canal": 2, "error": 1, "haceS": 3 },
               { "canal": 9, "sinLectura": true } ]
}
```

`error` usa los códigos de `value_types.h`: 1 sin respuesta, 2 CRC, 3
respuesta rara, 4 fuera de rango del tipo, `0x80|n` excepción Modbus *n*.

### 12.3 Un canal

| Campo | Obligatorio | Rango | Qué es |
|---|---|---|---|
| `canal` | sí | 1..254 | Número del canal; único en la lista |
| `tipo` | sí | uno de `tipos` | Tipo de valor: fija la unidad y la escala en la trama |
| `esclavo` | sí | 1..247 | Dirección Modbus del sensor |
| `fn` | no (4) | 3, 4 | 3 holding, 4 input registers |
| `reg` | sí | 0..65535 | Primer registro |
| `nregs` | no (1) | 1, 2 | 2 = valor de 32 bits, palabra alta primero |
| `signo` | no (false) | | El registro es con signo |
| `x` | no (1) | ≠ 0 | Escala: valor físico = registro × `x` |
| `per` | no (300) | 0..86400 s | Reenviar aunque no cambie; 0 = solo por cambio |
| `db` | no (0) | ≥ 0 | Banda muerta en unidades físicas: cambio que fuerza envío |
| `prio` | no (`info`) | `info`, `aviso`, `critica` | Prioridad normal del canal |
| `umbral` | no | `alto`, `bajo`, `null` | Regla evaluada **en el nodo**, sin depender de Internet |
| `limite` | si hay umbral | | Valor del umbral, en unidades físicas |
| `hist` | no (0) | ≥ 0 | Histéresis de salida |
| `alarma` | no (`critica`) | `info`, `aviso`, `critica` | Prioridad mientras el umbral está cruzado. `critica` puede usar la reserva de emergencias del duty cycle |

`tipo` acepta el alias corto o el nombre completo (`temp` o `TEMPERATURE`),
pero solo tipos de **medida**: `ERROR` y `ALARM_STATE` son de control de la
trama y se rechazan.

### 12.4 `set`

```json
{"op":"set","datos":{
  "modo":"modbus",
  "bus":{"intervaloS":120},
  "canales":[ { "canal": 1, "tipo": "temp", "esclavo": 1, "reg": 0, "x": 0.1 } ]
}}
```

- Cada campo de `bus` y `tunel` se aplica o se rechaza por separado, como el
  resto del contrato.
- **`canales` sustituye la lista ENTERA, o no la toca.** Con un solo canal mal,
  se rechaza la lista completa y `rejected` dice qué falla, con la ruta:
  `{"field":"datos.canales[1].reg","why":"range"}`. Aplicar media lista
  dejaría el nodo con una configuración que nadie ha escrito. `why` puede ser
  `range`, `unknown` (tipo), `required` (falta `limite`) o `duplicate`
  (canal repetido).
- Para borrar todos los canales: `"canales": []`.
- `tunel.destino`: `65535` = cualquier router (lo normal); otro valor, un nodo
  concreto de la malla.
- Cambiar `modo` o `tunel` se aplica en caliente: no hace falta reiniciar.

Probado contra una placa por BLE con `firmware/tools/banco/cfglink.py prueba`
(el mismo camino que la app).
