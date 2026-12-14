# Endurecimiento del dispositivo

Estado a **2026-08-27**, tras unificar el firmware.

## Secretos y configuración

El firmware no incluye `secrets.h` ni credenciales de instalación. El binario
de fábrica arranca sin identidad, rol, red de malla, WiFi, plataforma, MQTT ni
cámaras. Todo se provisiona en NVS mediante el enlace de configuración descrito
en [`config-link.md`](config-link.md).

Esto evita que un mismo binario distribuido a todas las placas revele los
secretos de una instalación. No evita que alguien con acceso físico a una placa
ya provisionada extraiga su NVS.

Medidas operativas recomendadas:

- usar una clave de malla distinta por instalación;
- emitir una credencial de ingesta por gateway y revocarla si se retira el nodo;
- no reutilizar credenciales de WiFi, MQTT o cámara entre instalaciones;
- borrar la flash antes de reutilizar o desechar una placa;
- comprobar en la app que rol, ID, red y destino de ingesta son correctos antes
  de instalar el nodo.

## Protección ante acceso físico

El framework Arduino distribuido para ESP32-S3 usa un bootloader precompilado
sin Secure Boot ni Flash Encryption. Activarlos no es un simple ajuste de
`platformio.ini`: exige construir con ESP-IDF (Arduino como componente),
gestionar claves y quemar eFuses.

Los eFuses son irreversibles. Antes de aplicar esa migración a una placa de
producción hay que validar en hardware de repuesto el ciclo completo de
fabricación, actualización, recuperación y revocación.

Para producción, Secure Boot y Flash Encryption siguen siendo necesarios:
sin ellos, el acceso USB permite leer la configuración provisionada o sustituir
el firmware. Mientras no se implanten, deben compensarse con control físico,
sellos de manipulación, inventario de placas y rotación inmediata de las
credenciales asociadas a una placa perdida.
