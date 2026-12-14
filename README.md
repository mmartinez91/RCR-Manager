# RCR — Red Civil Resiliente

Red mallada LoRa de nodos autónomos pensada para seguir funcionando cuando
fallan la red móvil, internet o el suministro eléctrico.

RCR nace como fork de un proyecto de detección temprana de incendios con
cámaras térmicas y conserva todo lo que ya funcionaba: firmware único para los
nodos, app de campo, plataforma de gestión y placa base propia.

## Objetivos

| Capacidad | Estado |
|---|---|
| **Sensores y detección**: cámaras térmicas, entradas digitales, 4–20 mA, Modbus, GPS | Implementado; pruebas en banco |
| **Funcionar sin internet**: la malla opera sola y la plataforma se puede desplegar en local | Malla: sí. Plataforma local: perfil `on_premise` (ver `docs/perfil-on-premise.md`) |
| **Mensajería de emergencia**: texto entre personas, móvil ↔ nodo por BLE | Pendiente |
| **Alertas a la población**: avisos difundidos hacia nodos y móviles | Pendiente |

## Estructura

| Carpeta | Qué es | Licencia |
|---|---|---|
| [`firmware/`](firmware/) | Firmware único de los nodos (Heltec WiFi LoRa 32 V3): malla cifrada, roles, datos genéricos, túnel RS-485 | GPL-3.0 |
| [`flasher/`](flasher/) | Herramienta de taller para grabar el firmware por USB | GPL-3.0 |
| [`platform/`](platform/) | Plataforma web: ingesta, panel, mapa, avisos | GPL-3.0 |
| [`android/`](android/) | App de campo: alta y configuración de nodos por BLE/WiFi | GPL-3.0 |
| [`hardware/`](hardware/) | Placa base para el Heltec V3 (KiCad) | CERN-OHL-S-2.0 |
| [`docs/`](docs/) | Contratos entre componentes y diseño | GPL-3.0 |

Cada carpeta tiene su propio README con cómo compilar, ejecutar y probar.

## Radio

Banda de 868 MHz (869,525 MHz, BW 125 kHz, SF9), 22 dBm conducidos como
máximo y ciclo de trabajo del 10 % con reserva para alarmas. Ver
[`firmware/docs/controles-regulatorios.md`](firmware/docs/controles-regulatorios.md).
El producto completo todavía no ha pasado ensayos RED/EMC ni evaluación de
conformidad: no es apto para uso en producción.

## Licencia

El software y la documentación se distribuyen bajo
[GPL-3.0](LICENSE). El hardware, bajo
[CERN-OHL-S-2.0](hardware/LICENSE).
