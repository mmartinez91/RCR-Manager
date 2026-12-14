# Documentación de RCR

Contratos que cruzan componentes del monorepo y documentos de diseño. La
documentación interna de cada componente vive en su propia carpeta.

| Carpeta | Qué es |
|---|---|
| `firmware/` | Firmware único de los nodos (Heltec V3): malla, datos genéricos, túnel RS-485 |
| `flasher/` | Herramienta de taller para grabar el firmware por USB |
| `platform/` | Plataforma multi-cliente: ingesta, panel, avisos |
| `android/` | App de campo: alta y configuración de nodos por BLE/WiFi |
| `hardware/` | Placa base para el Heltec V3 |
| `docs/` | Esta carpeta |

## Contratos

Un cambio en estos documentos afecta a más de un componente. Se cambian aquí,
y cada lado lo implementa: primero el que **lee**, después el que **escribe**.
Un tipo desconocido hace que el receptor rechace la trama entera.

| Documento | Entre |
|---|---|
| [`platform-api.md`](platform-api.md) | firmware (router) ↔ plataforma ↔ app |
| [`config-link.md`](config-link.md) | firmware ↔ app (enlace de configuración BLE/WiFi) |
| [`datos-genericos.md`](datos-genericos.md) | firmware ↔ app ↔ plataforma: fuentes por canal, tipos nuevos, nodo dormido y plantillas por caso de uso |

El formato de las tramas de datos y la tabla de tipos de valor están en
`firmware/docs/arquitectura-datos.md`, junto a su implementación.

## Diseño y producto

- [`plataforma-saas.md`](plataforma-saas.md): arquitectura multi-cliente y estado
- [`perfil-on-premise.md`](perfil-on-premise.md): despliegue en el hierro del cliente
- [`firmware-unico-diseno.md`](firmware-unico-diseno.md): un binario, tres roles
- [`hardening-dispositivo.md`](hardening-dispositivo.md): endurecimiento del nodo
- [`ficha-camara-termica.md`](ficha-camara-termica.md): datos a rellenar cuando se elija la cámara
- [`hardware/placa-base-heltec.md`](hardware/placa-base-heltec.md): arquitectura de la placa base
