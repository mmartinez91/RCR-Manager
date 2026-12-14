# Ficha de la cámara térmica

Estado: **pendiente de modelo**. Plantilla para rellenar en cuanto se conozca
el equipo. Cada campo dice dónde aterriza, porque ninguno es decorativo: hay
código que hoy asume un valor por defecto y que hay que confirmar o corregir.

## 1. Identificación

| Dato | Valor | Para qué |
|---|---|---|
| Fabricante y modelo | | Decide todo lo demás |
| Versión de firmware de la cámara | | Los endpoints ISAPI cambian entre versiones |
| ¿Cuelga de NVR o va directa? | | Fija `ISAPI_CHANNEL` (1 si es directa) |

## 2. Salida de alarma (contacto seco)

Es el camino de la alarma: el que dispara el aviso LoRa inmediato. No depende
de la red IP y no puede fallar.

| Dato | Valor | Para qué |
|---|---|---|
| ¿Tiene alarm out / relé? | | Sin él no hay alarma inmediata |
| ¿NA o NC en reposo? | | `CAMERA_ACTIVE_LOW` (hoy `true`: el relé cierra a GND) |
| Tensión en el contacto | | Las entradas del ESP32-S3 son de 3,3 V |
| Tiempo de mantenimiento del pulso | | Contrastar con `CAMERA_DEBOUNCE_MS` (300 ms) |

## 3. API de termometría (ISAPI o equivalente)

Es el camino del enriquecimiento: aporta píxel caliente y temperatura, y llega
**después** de la alarma. Verificar con la cámara delante:

```bash
curl --digest -u usuario:clave "http://IP_CAMARA/ISAPI/Thermal/channels/1/thermometry/1/rulesTemperatureInfo"
```

| Dato | Valor | Dónde va |
|---|---|---|
| Ruta real del endpoint | | `ISAPI_THERMO_PATH` |
| Etiqueta de temperatura máxima | | `ISAPI_TAG_TEMP` (hoy `maxTemperature`) |
| Etiquetas de coordenadas | | `ISAPI_TAG_X` / `ISAPI_TAG_Y` (hoy `positionX`/`positionY`) |
| ¿Coordenadas normalizadas o en píxeles? | | `THERMAL_COORD_NORMALIZED` / `_FULLSCALE` (hoy 0..1000) |
| Autenticación | | El firmware usa HTTP Digest |

## 4. Resolución térmica — **el campo que más daño hace si se equivoca**

La resolución vive en dos sitios y tienen que coincidir:

- **ficha del nodo** (NVS, se escribe desde la app): el firmware escala con
  ella las coordenadas normalizadas; si está vacía cae a `THERMAL_WIDTH` ×
  `THERMAL_HEIGHT` = 640×512;
- **fila de la cámara en la plataforma**: por defecto 384×288, y `geo.js`
  reparte el FOV sobre ella para calcular el rumbo.

Si no coinciden, el rumbo sale desviado y con aspecto de dato medido. La
ingesta ya detecta el píxel que no cabe y cae al eje óptico avisando por log,
pero eso es una red de seguridad, no un sustituto de poner el número bueno.

| Dato | Valor |
|---|---|
| Resolución del sensor térmico | |
| ¿Coincide con la del stream? | |

## 5. RS-485

| Dato | Valor | Para qué |
|---|---|---|
| ¿Qué protocolo habla el puerto? | | Si es solo PTZ (Pelco-D/P), no da temperatura |
| Velocidad y formato | | Configuración del UART |
| Si hay Modbus: mapa de registros | | Sin él no hay driver posible |

Hoy los pines están reservados (`PIN_RS485_TX/RX/DE`) y no se usan en ninguna
línea de `src/`. Módulos disponibles: TTL-RS485 de 3,3 V, compatibles con los
GPIO del S3 sin adaptador de nivel.

## 6. Óptica y calibración

| Dato | Valor | Dónde va |
|---|---|---|
| FOV horizontal | | `cameras.fov_h_deg` (defecto 37,5°) |
| FOV vertical | | `cameras.fov_v_deg` (defecto 28,1°) |
| Distancia focal / lente | | Contraste del FOV declarado |

El azimut y la inclinación no salen de la hoja de características: los mide el
técnico en el poste con la brújula del móvil, desde la app.
