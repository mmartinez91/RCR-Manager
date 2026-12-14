# RCR Firmware

Firmware unificado de los nodos de la Red Civil Resiliente (RCR): una red
mallada LoRa que sigue funcionando cuando caen la red móvil y la luz.
Nace como fork del firmware de detección temprana de incendios con cámaras
térmicas, que se conserva como uno de sus casos de uso.

El mismo binario permite utilizar cada equipo como nodo de cámaras, repetidor
o router. El rol y la configuración se asignan después del flasheo, sin
necesidad de recompilar ni mantener firmwares diferentes.

> Estado del proyecto: beta 0.5 (ver «Versiones»); los controles regulatorios
> descritos aquí aún requieren ensayo de radio, banco y evaluación de
> conformidad del producto completo.

## Hardware objetivo

- Heltec WiFi LoRa 32 V3.
- ESP32-S3.
- Transceptor LoRa SX1262.
- Pantalla OLED integrada.
- Banda configurada: 869,525 MHz, BW 125 kHz, SF9.
- Potencia máxima: 22 dBm conducidos con antena autorizada de hasta 3 dBi.
- Ciclo de trabajo: 10 % total, con tráfico ordinario limitado al 8 % para
  reservar el 2 % restante a alarmas y confirmaciones.

## Un binario, tres roles

| Rol | Función | Cámaras |
|---|---|---:|
| Cámara | Nodo de campo conectado a cámaras térmicas | 1–4 |
| Repetidor | Amplía la cobertura y reenvía tráfico de la malla | 0 |
| Router | Reenvía la malla y proporciona salida hacia la plataforma | 0 |

El rol, el ID del nodo y el número de cámaras viven en NVS. Cambiar el rol no
requiere reflashear, aunque sí reiniciar el nodo para aplicar completamente el
nuevo comportamiento.

## Estado de fábrica y enrolamiento

Una placa recién flasheada arranca sin inicializar:

- rol sin asignar e ID 0;
- radio LoRa y criptografía de malla desactivadas;
- ninguna clave de red ni credencial de instalación;
- código de alta aleatorio visible en el OLED;
- enlace de configuración disponible para realizar el enrolamiento.

La aplicación de campo completa el alta asignando de forma atómica:

1. identidad del nodo;
2. rol y número de cámaras;
3. nombre y clave de la red de malla;
4. configuración de red y servicios necesaria para su función.

Después del alta, la configuración queda almacenada en NVS y sobrevive a los
reinicios y actualizaciones de firmware.

## Gestión de configuración y secretos

El repositorio no contiene `secrets.h`, claves de malla, contraseñas WiFi,
tokens de ingesta ni credenciales MQTT o de cámaras.

Los valores propios de cada instalación se provisionan desde la aplicación y
se almacenan en NVS:

- ID, nombre, rol y número de cámaras;
- nombre y clave de la red de malla;
- WiFi principal y secundario;
- URL HTTPS, token de ingesta y CA de confianza de la plataforma;
- hosts y credenciales de cámaras.

Esto permite distribuir el mismo binario a todas las placas sin incluir los
secretos de ninguna instalación. Una placa ya provisionada sí contiene sus
credenciales en NVS y debe tratarse como un dispositivo sensible.

La salida de ingesta falla cerrada: rechaza `http://`, no conecta por HTTPS si
falta la CA o el reloj todavía no permite validar certificados, y mantiene las
alarmas en la cola local. MQTT/1883 está deshabilitado porque expondría
credenciales y eventos en claro.

## Actualización y trazabilidad

El firmware no contiene OTA/FUOTA ni acepta imágenes ejecutables por LoRa,
BLE, WiFi o HTTP. Las actualizaciones se instalan físicamente por USB con el
flasher local (`flasher/`).

Tras una instalación correcta, el flasher registra un manifiesto local con la
versión, el commit de origen, el tamaño y el SHA-256 del binario instalado. La
versión y el canal `usb-flasher` también se exponen en `op:"hello"`.

## Requisitos de compilación

- [PlatformIO](https://platformio.org/) Core o extensión para Visual Studio
  Code.
- Cable USB de datos para flashear la placa.

PlatformIO instala automáticamente el framework Arduino para ESP32 y las
dependencias declaradas en `platformio.ini`:

- RadioLib;
- U8g2;
- ArduinoJson.

## Compilar

Desde la raíz de este repositorio:

```powershell
pio run -e fabrica
```

El binario resultante se genera en:

```text
.pio/build/fabrica/firmware.bin
```

## Flashear y abrir el monitor serie

Con la Heltec conectada por USB:

```powershell
pio run -e fabrica -t upload -t monitor
```

El monitor serie trabaja a 115200 baudios. También se puede flashear el mismo
entorno `fabrica` mediante el flasher del monorepo (`../flasher`).

## Estructura del repositorio

```text
firmware/
├── include/          Cabeceras, protocolo, hardware y configuración
├── src/              Implementación del firmware
├── platformio.ini    Entorno único de compilación `fabrica`
├── .gitignore        Exclusión de compilaciones y configuración local
└── README.md
```

Módulos principales:

- `settings`: configuración persistente y enrolamiento;
- `mesh_radio`, `mesh_node` y `mesh_frame`: transporte y protocolo LoRa;
- `mesh_crypto`: autenticación y cifrado de las tramas;
- `config_link`, `ble_link` y `config_http`: configuración desde la aplicación;
- `camera_link`: comunicación con cámaras térmicas;
- `uplink`: salida HTTPS validada de los routers;
- `display_ui`: interfaz local mediante OLED y botón.

## Restauraciones

Existen dos operaciones diferentes:

- **Restaurar ajustes:** recupera los valores operativos predeterminados, pero
  conserva identidad, rol, red y credenciales.
- **Restablecimiento de fábrica:** borra identidad, red, provisión y ficha del
  emplazamiento para devolver el nodo al flujo de enrolamiento.

Los contadores criptográficos persistentes se conservan para evitar la
reutilización de nonces si el dispositivo vuelve a darse de alta con la misma
red e identidad.

## Versiones

`X.Y.Z.compilación`, por ejemplo `0.5.0.17`. Mientras X sea 0 es una beta.

| Parte | Cuándo sube |
|---|---|
| X.Y | Funcionalidad nueva, o cambio del contrato con la app o la plataforma (tipos de trama, campos del enlace) |
| Z | Arreglos que no cambian el contrato |
| compilación | La pone sola `tools/version.py`: número de commits del repo |

Solo se edita `RCR_FW_VERSION_BASE` en `include/firmware_version.h`. El número
completo lo genera `tools/version.py` antes de cada compilación, en
`include/firmware_build.h`, que no va a git. Ese mismo fichero es el que lee el
flasher para el manifiesto.

- **El número de compilación es el número de commits**, no un contador local:
  el mismo código da el mismo número en cualquier máquina.
- **`-local` detrás** (`0.5.0.17-local`) significa que se compiló con cambios
  sin commitear. Ese binario no es una versión oficial y no debe instalarse en
  campo.

Hasta 2026-10 la versión era `2.1.0`, un número heredado de la PoC que no
correspondía a ningún hito. Se rebajó a la beta `0.5.0`: no hay nada que
compare versiones de firmware, ni en la app ni en la plataforma (allí es texto
en el historial de cada nodo).

## Validación actual

La versión actual compila correctamente con el entorno `fabrica` para Heltec
WiFi LoRa 32 V3. La regresión normativa se ejecuta con:

```powershell
python tools/test_compliance_guards.py
```

Antes de considerarla apta para producción deben completarse
las pruebas físicas de:

- enrolamiento de una placa limpia;
- funcionamiento y cambio entre los tres roles;
- persistencia después de reiniciar;
- comunicación LoRa entre varios nodos;
- alcance y airtime real con BW 125 kHz en toda la malla;
- potencia radiada con la antena final y ensayo ETSI EN 300 220;
- saturación de la reserva de alarmas sin superar el 10 %;
- HTTPS contra el certificado y la CA reales del despliegue;
- cámaras y salida HTTPS en una instalación real.

El código y una compilación correcta no sustituyen la evaluación de riesgos,
el expediente técnico, la gestión de vulnerabilidades, los ensayos RED/EMC ni
la evaluación de conformidad exigibles al producto comercial.
