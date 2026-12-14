# RCR — app Android de configuración

App de campo para configurar los nodos RCR desde el móvil, por **Bluetooth
(BLE)** o **WiFi**. Habla el protocolo de [`docs/config-link.md`](../docs/config-link.md).

Lo que resuelve: hoy la posición GPS de un poste y la calibración de sus
cámaras se teclean en la oficina, en la base de datos de la plataforma, por
alguien que no estuvo allí. Con esto las escribe el técnico que está subido al
poste, con el GPS y la brújula del propio móvil.

---

## Qué se puede tocar

| Pestaña | Contenido |
|---|---|
| **Estado** | Identidad, firmware, batería, vecinos, RSSI, presupuesto de aire (duty cycle), modo seguro, cuelgues |
| **Posición** | Lat/lon/altitud/altura de torre. Lee el GPS del móvil, promedia y avisa si las muestras no se agrupan |
| **Cámaras** | Azimut, inclinación, FOV y resolución por cámara. La brújula del móvil da el azimut, corregido a **norte geográfico** |
| **Ajustes** | Los mismos que el menú del OLED: potencia, TTL, LBT, cadencias, pantalla, botón |
| **Provisión** | SSID y clave WiFi, token de ingesta, IP y credenciales de la cámara |
| **Acciones** | Presentarse, ver quién te oye, ping, baliza, **alarma simulada**, AP on/off, OTA, reiniciar |

Además: cola de cambios pendientes de subir a la plataforma, y sincronización
cuando el móvil recupera cobertura.

---

## Compilar

**Compila.** `assembleDebug` produce un APK de ~17 MB, con cero avisos del
compilador de Kotlin y cero errores de lint. Lo que **no** está hecho es
probarla en un móvil de verdad: nada de lo que hay aquí ha ejecutado ni un
`onCreate` en un dispositivo.

### Con Android Studio (recomendado)

1. `File > Open` y elegir la carpeta `android/` (no la raíz del repo).
2. `Run` con el móvil en modo desarrollador y depuración USB.

### Desde línea de comandos

```bash
cd android && gradle wrapper --gradle-version 8.9 && ./gradlew assembleDebug lintDebug
```

El `.apk` sale en `app/build/outputs/apk/debug/`. Para instalarlo:

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

**El `gradle-wrapper.jar` no está en el repo** (es un binario). La primera vez
hay que generarlo con `gradle wrapper` o dejar que lo haga Android Studio.

Con JDK 25 no compila: AGP 8.6.1 y Gradle 8.9 no lo soportan. Hay que apuntar
`JAVA_HOME` a un JDK 17 o 21 — el que trae Android Studio en
`C:\Program Files\Android\openjdk\jdk-21.0.8` sirve. Ojo: el JBR que Studio
usa para sí mismo es un 25.

Versiones fijadas en `gradle/libs.versions.toml`: AGP 8.6.1, Kotlin 2.0.21,
Compose BOM 2024.10.01, compileSdk 35, minSdk 26. Lint avisa de que hay
versiones más nuevas; están fijadas a propósito en un juego que se sabe
compatible, y subirlas es un cambio deliberado, no un mantenimiento de rutina.

El sufijo `-v26` de `res/mipmap-anydpi-v26` **no se puede quitar** aunque lint
diga que es innecesario: con este AGP, si la carpeta se llama sólo
`mipmap-anydpi` el merger la lee pero AAPT2 no compila el recurso y el enlazado
falla con *resource mipmap/ic_launcher not found*. Está documentado en
[`app/lint.xml`](app/lint.xml).

---

## Verificación

Los simuladores y scripts auxiliares de la fase de desarrollo se retiraron al
cerrarse el firmware único. La app se valida compilándola y el contrato se
prueba contra una placa real por BLE o WiFi.

---

## Decisiones que conviene conocer antes de tocar el código

**BLE y no Bluetooth clásico.** El ESP32-S3 no tiene BR/EDR. No hay
`BluetoothSocket` ni SPP: es GATT o nada. Ver
[`transport/BleTransport.kt`](app/src/main/java/io/github/mmartinez91/rcr/transport/BleTransport.kt).

**Se espera el ACK de cada trozo BLE.** Android admite una escritura GATT en
vuelo; lanzar varias seguidas pierde las últimas en silencio y el nodo se
queda esperando un JSON que nunca se cierra.

**Se sobreescriben las dos versiones de `onCharacteristicChanged`.** La de API
33+ trae el valor como parámetro; la anterior obliga a leer
`characteristic.value`. Implementar sólo una deja media flota sin
notificaciones, y eso se manifiesta como «el nodo no contesta».

**`LocationListener` con sus cuatro métodos.** No tuvo métodos por defecto
hasta API 30. Compilando contra el SDK 35 parece que basta
`onLocationChanged`, pero en un Android 8–10 el sistema llama a los otros
tres y salta `AbstractMethodError`.

**AES-CMAC a mano.** El JCA de Android no expone CMAC de forma fiable en todos
los fabricantes. Cuarenta líneas de RFC 4493 son más predecibles que un `Mac`
que puede no existir en el móvil del técnico. Está verificado contra los
vectores del RFC y contra las otras tres implementaciones (firmware, flasher,
nodo simulado).

**Promediar GPS no divide el error por raíz de N.** Los errores dominantes
(multitrayecto, ionosfera, geometría de satélites) están correlados entre
lecturas seguidas. La app declara como precisión la **mejor** muestra, no una
media dividida, y enseña la **dispersión** para que se vea si las lecturas se
agrupan. La plataforma se cree ese número para decidir cuánto se fía al
estimar la posición de un fuego: inflarlo sería mentirle.

**La declinación magnética se corrige.** El azimut que usa la plataforma es
respecto al norte geográfico; la brújula da el magnético. En la península hay
entre 0 y 2 grados, y dos grados a 5 km son 175 m de error en el punto del
fuego. Por eso hay que fijar la posición **antes** de calibrar las cámaras: sin
posición no se puede calcular la declinación.

**`fixSource` sólo dice «GPS» si lo es.** Si el técnico retoca las coordenadas
a mano después de leer el GPS, se guarda como manual. La plataforma tiene
derecho a saber de dónde salió el dato.

**Los secretos se escriben pero no se leen.** El nodo devuelve `"***"` o `""`.
El enlace de configuración no es un canal para extraer el `INGEST_TOKEN` de un
poste al que alguien se haya subido.

**Sin librería de navegación y sin inyección de dependencias.** Tres pantallas
y un ViewModel. Añadir Navigation y Hilt sería más código que el que ahorran.

**El icono tiene dos capas que deben coincidir.** La de color y la monocroma
(iconos temáticos de Android 13+) dibujan lo mismo; la monocroma va opaca para
que el sistema la tiña conservando el alfa.

**HTTP en claro, a propósito.** Los nodos son ESP32 en un monte, sin
certificados ni nombre de dominio. Lo que protege el canal es el
reto-respuesta AES-CMAC, no TLS: sin la clave derivada no se puede escribir
nada en un nodo aunque se escuche todo el tráfico. Ver
[`network_security_config.xml`](app/src/main/res/xml/network_security_config.xml).

---

## Permisos

| Permiso | Para qué | Desde |
|---|---|---|
| `ACCESS_FINE_LOCATION` | leer el GPS del móvil, que es el dato que se escribe | siempre |
| `ACCESS_COARSE_LOCATION` | obligatorio declararlo junto a la precisa | siempre |
| `BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT` | buscar y hablar con nodos | Android 12+ |
| `BLUETOOTH`, `BLUETOOTH_ADMIN` | lo mismo en versiones anteriores | hasta Android 11 |
| `INTERNET` | subir a la plataforma, hablar HTTP con el nodo | siempre |

En Android 11 y anteriores el escaneo BLE exigía permiso de ubicación (con las
balizas de alrededor se puede deducir dónde estás). Aquí la ubicación se pide
igual en todas las versiones, porque es la razón de ser de la app.

Desde Android 12 hay que pedir **precisa y aproximada juntas** o el sistema no
ofrece la opción de precisa. La aproximada por sí sola no sirve para situar un
poste —kilómetros de error—, así que la app exige la precisa y lo dice; con sólo
la aproximada el promediado del GPS descarta todas las muestras y la pantalla lo
explica, en lugar de escribir una posición inventada.

---

## Dónde se guarda qué

| Dato | Dónde |
|---|---|
| Códigos de emparejamiento | cifrados AES-256-GCM con clave del **llavero del sistema** (`SecretBox.kt`) |
| Token y contraseña de la plataforma | igual |
| Nodos emparejados, cola de pendientes | `SharedPreferences` en JSON, sin cifrar (no hay secretos ahí) |

La contraseña de la plataforma se guarda cifrada para poder renovar la sesión
sin volver a pedirla: el token dura 12 h y una jornada de campo es más larga.
«Salir» la borra.

Si el usuario cambia la huella del móvil o restaura desde otro terminal, la
clave del llavero cambia y lo guardado deja de descifrar. La app lo detecta,
descarta la entrada muerta y pide reemparejar, que es lo único que se puede
hacer.

---

## Pendiente

- **Probar en un móvil real.** Es lo único que no se puede sustituir por nada
  de lo de arriba. En particular el camino BLE: reensamblado con MTU 23,
  reconexión, y qué hace un fabricante concreto con `writeCharacteristic`.
- Leer el código de emparejamiento por **QR** en lugar de teclear 32
  caracteres.

---

## Lo que ya cumple el firmware

Tres avisos que estuvieron en la lista de arriba y que el firmware 0.5 ya
resuelve. Se dejan escritos porque cambian lo que hay que probar contra la
placa, no porque queden pendientes:

**El nodo ya tiene BLE.** `firmware/src/ble_link.cpp` levanta el servicio GATT
con los mismos UUID que
[`BleTransport.kt`](app/src/main/java/io/github/mmartinez91/rcr/transport/BleTransport.kt):
servicio `f1a70000-…-0001`, RX `…-0002`, TX `…-0003`. El nodo pide MTU 185 y
bombea la respuesta a trozos. Contra hardware real ya se puede ejercitar el
camino BLE, no sólo el WiFi.

**El firmware unificado habla el contrato.** `role`, `cameras`, `prov` y `mesh`
están implementados en `firmware/src/config_link.cpp`, así que los nombres de
campo que eligió la app quedan confirmados: ya no vuelven en `rejected`.

**La sesión caduca por inactividad**, como pide el §4.4 del contrato: 600 s sin
usarse, renovados por cada operación que exige sesión, con un tope absoluto de
4 h por higiene. Además, la sesión abierta por BLE muere con la conexión, así
que no vale luego por HTTP.

## Configuración de la aplicación

El menú conserva estos grupos y cada entrada abre una página con retorno a Configuración:

1. Resumen (contenido de plataforma existente).
2. Redes, Nodos y LoRaWAN.
3. Conectividad local.
4. Cuenta RCR, Sincronización e Inventario/VaultKey.
5. Gestor Alarmas, Sistema y Usuarios.
6. Información del sistema.

Redes y Nodos muestran su estado y dan acceso a los gestores existentes. Conectividad
local abre los ajustes Android de Bluetooth, Wi-Fi y permisos, y permite detener la
búsqueda o desconectar un nodo. Sistema abre permisos, batería y ubicación; Información
del sistema muestra las versiones reales de Android, app y firmware conectado.

Cuenta, cola de sincronización e inventario tienen páginas separadas. VaultKey enlaza
con la custodia y recuperación de claves de red existente; no muestra secretos en el menú.

Las páginas administrativas usan la sesión Bearer del cliente seleccionado:

| Página | Operaciones integradas |
|---|---|
| LoRaWAN | Leer redes y emplazamientos; crear una red `kind=lorawan`; editar nombre, región, notas y emplazamiento mediante `/api/networks` |
| Usuarios | Consultar miembros, añadir usuario, cambiar rol y quitar acceso al cliente mediante `/api/users` |
| Gestor Alarmas | Consultar `/api/alerting`; crear y archivar canales y reglas; configurar ámbito, severidad, tipos de evento, simulaciones, reconocimiento y hasta 20 pasos de escalado |

Solo administradores y propietarios pueden escribir. Usuarios no se consulta para
roles inferiores. La asignación o gestión de propietarios se limita a propietarios;
la API sigue aplicando sus controles de autorización y protección del último propietario.
La contraseña inicial de una cuenta nueva se muestra en un diálogo protegido contra
capturas y no se guarda en preferencias ni en el estado persistido de la pantalla.
Los datos administrativos se limpian al cambiar de sesión/cliente.

**Alcance LoRaWAN:** se configura la ficha de red en RCR. Las claves OTAA,
los dispositivos y la recepción radio se gestionan en el servidor LoRaWAN externo;
la API actual no expone su aprovisionamiento. No se ha añadido un conector TTN/ChirpStack.
Los canales se crean sin enviar mensajes de prueba automáticamente.

### Verificación de estas páginas

- Compilación: `./gradlew.bat :app:assembleDebug :app:lintDebug` con el JDK configurado.
- Navegación: `./tools/test-settings-navigation.ps1` sobre `emulator-5554`, con la app
  abierta como invitado o en el formulario de acceso. Comprueba las doce páginas,
  el retorno al menú y que el invitado no tenga acciones administrativas.
- Pendiente con cuenta de pruebas: crear/editar red LoRaWAN, cambiar cliente, añadir
  usuario y recoger su contraseña inicial, cambiar/revocar roles, crear canales y
  reglas, comprobar rechazos 403/409 y recuperación tras fallos de conexión.
- Pendiente en equipo físico: Bluetooth, Wi-Fi, permisos y operaciones sobre nodos.

## Pestaña Datos: canales Modbus y puerto RS-485

Configura qué lee el nodo por su RS-485 y qué hace con ello. Contrato en
`docs/config-link.md` §12; necesita firmware con el commit `045fdd2` o
posterior. Con un firmware anterior, la pestaña lo dice y no ofrece nada.

- **Modo del puerto:**
  - **Modbus**: el nodo lee sus canales y los envía por la malla;
  - **túnel**: reenvía tal cual las tramas de un equipo sin driver (la cámara);
  - **apagado**.

  Es un solo selector porque el puerto es uno.
- **Canales:** la lista con la última lectura de cada uno al lado, en rojo si
  el sensor no contesta. Tocar un canal abre su editor, que valida con los
  mismos rangos que el firmware.
- **Borrador:** todo se edita sobre un borrador y solo se manda con **Guardar
  en el nodo**. El nodo sustituye la lista de canales entera o no la toca;
  mandar canal a canal dejaría el poste con configuraciones intermedias. Tras
  guardar se relee el nodo, y si rechaza algo, el aviso dice qué campo.
- **Lecturas:** **Leer valores** refresca solo las lecturas, sin perder el
  borrador.

### Verificación

- Compilación y lint: `./gradlew.bat :app:assembleDebug :app:lintDebug`.
- El lado del nodo está probado por BLE desde el PC con
  `firmware/tools/banco/cfglink.py prueba`, que habla el mismo protocolo que
  esta pestaña.
- **Pendiente en un móvil real:** la pantalla en sí (editor, guardar, leer
  valores) contra una placa con sensor Modbus.
