# Firmware único RCR

Estado: implementado.

## Un binario, tres roles

PlatformIO sólo expone el entorno `fabrica`. El mismo binario ejecuta cámara,
repetidor o router según `Settings.role()`, persistido en NVS. También viven en
NVS el `nodeId`, el número de cámaras, la red de malla, WiFi, destinos de nube,
MQTT y credenciales de cámara.

No existen `NODE_ROLE`, `NODE_ID`, `NODE_CAMERAS`, `node_config.h` ni
`secrets.h` en la compilación. Esto evita dos fuentes de verdad y permite
cambiar el rol desde la app sin reflashear; el cambio requiere reinicio.

## Estado sin inicializar

Una placa recién flasheada tiene:

- rol `ROLE_UNSET` (255) e ID 0;
- LoRa y criptografía apagados;
- ninguna clave o credencial de instalación en el binario;
- un código aleatorio de alta visible en el OLED;
- BLE/WiFi de configuración disponibles para `op:"enroll"`.

El alta es atómica: deriva la clave de malla, asigna ID, rol y cámaras, guarda
NVS y devuelve el código de emparejamiento antes de reiniciar.

Si una actualización encuentra el antiguo flag `initialized` pero no una
identidad completa y una clave propia en NVS, vuelve de forma segura al estado
de alta. Nunca arranca la malla con una clave nula o de ceros.

## Cambio de rol

`set.settings` acepta `role` y `cameras`. Cámara exige 1..4; repetidor y router
usan 0. La respuesta marca `rebootNeeded:true`. Tras el reinicio, la misma
fuente de verdad alimenta:

- tipo de las tramas LoRa;
- comportamiento de mesh y uplink;
- anuncio BLE;
- estado JSON, OLED y nombre del nodo;
- lectura de relés y enlace con cámaras.

## Secretos

El firmware no incluye secretos de instalación. Se provisionan en NVS y el
contrato sólo devuelve `"***"` o cadena vacía para contraseñas y tokens.
Incluye WiFi principal/secundario, token y URL HTTP, MQTT y hasta cuatro hosts
de cámara con sus credenciales.

La consecuencia de migración es deliberada: un nodo antiguo que dependía de
una clave compilada debe enrolarse de nuevo una vez instalado este firmware.

## Reset

El reset de fábrica borra configuración, identidad, red, provisión y ficha del
emplazamiento, pero conserva el namespace `rcr` con `msglim`, `evtlim` y
`epoch`. Esos contadores evitan reutilizar nonces AES-CTR después de un nuevo
alta con la misma red e ID.

“Restaurar ajustes” es distinto: sólo repone cadencias, potencia, pantalla,
gestos y TTL; conserva identidad, rol, red y credenciales.

## Compilación

```powershell
cd firmware
pio run -e fabrica
pio run -e fabrica -t upload -t monitor
```

El flasher local (`flasher/`, `npm start`) ofrece únicamente este
flujo y no genera plantillas ni cabeceras.
