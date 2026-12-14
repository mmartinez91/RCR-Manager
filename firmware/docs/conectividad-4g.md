# Conectividad del router: WiFi y 4G

Estado a 2026-10-19. Decisión del equipo: **los dos caminos**.

- **Ahora**: router 4G externo; la Heltec sale a él por WiFi.
- **Línea de trabajo**: módem 4G integrado en el router.

LoRaWAN queda aparcado hasta que haya un caso de cliente.

## Lo que hay

El router sale a Internet por **WiFi** con dos perfiles, `ssid` y `ssid2`,
conmutando entre ellos (`uplink.cpp`):

- si el perfil en uso falla, pasa al de respaldo;
- desde el respaldo, vuelve a probar el principal cada 10 min;
- va siempre por HTTPS validando la CA, y sin CA no transmite;
- sin red, guarda en una cola offline de 24 tramas.

La V3 tiene **una sola radio WiFi**: la redundancia es por conmutación, no
simultánea.

### Tipo de enlace (nuevo)

Cada perfil declara qué tiene detrás: `wifi` (la WiFi de la instalación) o
`4g` (un router 4G externo).

| Dónde | Cómo |
|---|---|
| Consola | `set tipo1 4g`, `set tipo2 wifi`, y después `guardar` |
| App (enlace de configuración) | `prov.linkKind1` / `prov.linkKind2` con `"wifi"` o `"4g"` |
| Plataforma | campo `linkType` en la envoltura de cada mensaje que sube el router, incluida su propia telemetría |

Sirve para dos cosas: saber que un router está gastando datos móviles, y no
confundir un 4G lento con una avería.

**No cambia cómo se conecta**, que sigue siendo WiFi. Tampoco cambia la
lógica de conmutación: si el principal es 4G y el respaldo WiFi, se comporta
igual que con dos WiFi. Una mejora natural es preferir la WiFi y dejar el 4G
como respaldo para ahorrar datos. Hoy eso se consigue poniendo la WiFi como
perfil 1.

## Línea de trabajo: módem integrado

### Recomendación: PPP, no comandos HTTP del módem

| | PPP (`PPP` de Arduino-ESP32 3.x, sobre `esp_modem`) | HTTP/TLS por comandos AT del módem |
|---|---|---|
| TLS y validación de la CA | En el ESP32, **el mismo código de hoy** | En el módem: la CA se carga en el módem y cada fabricante lo hace distinto |
| Cambio en `uplink.cpp` | Mínimo: el 4G es una interfaz de red más | Un camino de envío aparte por fabricante |
| Cambiar de módulo | Cambiar el modelo en la inicialización | Reescribir el camino de envío |

Con PPP siguen valiendo, sin tocarlas, las guardas de cumplimiento
(`setCACert`, rechazo de `http://`).

### Lo que cuesta

1. **Migrar al core 3.x de Arduino-ESP32.** Hoy compilamos con el 2.0.17
   (plataforma `espressif32` 6.12 de PlatformIO), que no tiene PPP. El 3.x
   no está en la plataforma oficial de PlatformIO: hay que pasar a
   `pioarduino`. Es un trabajo en sí mismo:
   - comprobar RadioLib, U8g2, ArduinoJson y el BLE con el core nuevo;
   - repasar las API que cambian: `WiFiClientSecure` y `HTTPClient` sobre
     `Network*`, LEDC y el watchdog;
   - volver a pasar las guardas y el banco.

   Va en una rama propia, antes de tocar nada del módem.
2. **Hardware**:
   - **Alimentación propia para el módem**, con picos de unos 2 A en la
     transmisión. La salida de 3,3 V de la Heltec no da, y un pico mal
     alimentado reinicia el ESP32 (brownout), es decir, el router entero.
   - **Pines**: UART (TX/RX) más PWRKEY, y RESET si se puede. Los GPIO 2–5
     (cámaras), 6, 7 y 42 (RS-485) están ocupados. Los demás libres hay que
     confirmarlos en el esquemático de la V3, sin usar pines de arranque
     (strapping) como el 45 y el 46.
   - Antena 4G y SIM. En armario al aire libre, conviene una SIM industrial
     con rango de temperatura.
3. **Elegir el módulo**:

   | | LTE Cat-1 (p. ej. A7670E) | Cat-M / NB-IoT (p. ej. SIM7080G) |
   |---|---|---|
   | Cobertura | Donde haya 4G | Depende del operador y de la zona: comprobar en cada sitio |
   | Consumo | Mayor | Bastante menor: mejor con placa solar |
   | Caudal | De sobra | Suficiente para JSON de 1 KB |

   La decisión depende de la cobertura real en los emplazamientos. Lo
   prudente es medirla antes de comprar en volumen.

### Cambio en el firmware cuando llegue

- **Tipo de enlace propio** `LINK_KIND_MODEM`, distinto del `4g` de hoy, que
  significa router externo por WiFi.
- **Conmutación entre enlaces con tipo.** Hoy son dos perfiles WiFi; pasaría
  a algo como «WiFi principal, módem de respaldo», con la misma lógica de
  vuelta al principal para no gastar datos.
- **Ficha del módem en NVS:** APN, PIN de la SIM y operador, provisionables
  desde la app como el resto de credenciales, y nunca devueltos en claro.
- **Telemetría del módem:** RSSI/RSRP, operador, tecnología (LTE, Cat-M o
  NB) y datos consumidos. Es lo primero que se pregunta cuando un router 4G
  deja de subir.

### Plan propuesto

1. Rama `core3`: migrar sin módem y comprobar que todo lo de hoy sigue
   igual (guardas, banco RS-485, malla, túnel con acuse).
2. Módem de desarrollo en el banco (placa de evaluación del módulo elegido,
   con su fuente): `PPP` hasta tener IP y un POST de prueba a la plataforma.
3. Integrarlo en `uplink.cpp` como enlace con tipo, con la conmutación.
4. Medir el consumo real (reposo y transmisión) para dimensionar la placa
   solar.
