# Controles regulatorios del firmware

Estado: 2026-08-30. Esta matriz documenta decisiones de diseño; no sustituye
los ensayos, el expediente técnico ni la evaluación de conformidad del producto.

## Espectro radioeléctrico

Fuente aplicable: Decisión de Ejecución (UE) 2025/105, tabla 2, banda 54, y
CNAF español UN-39. Para 869,4-869,65 MHz se permiten hasta 500 mW ERP y se
exigen técnicas de acceso/mitigación o, alternativamente, un ciclo de trabajo
máximo del 10 % en una ventana continua de una hora.

El perfil compilado usa 869,525 MHz, BW 125 kHz, SF9 y 22 dBm conducidos. La
señal ocupa aproximadamente 869,4625-869,5875 MHz. El cálculo estático limita
la antena autorizada a 3 dBi: 22 dBm conducidos equivalen aproximadamente a
193 mW ERP con esa ganancia, por debajo de 500 mW.

El tráfico ordinario se corta al 8 % para reservar el 2 % a alarmas y ACK. El
10 % es absoluto: una emergencia permanece en cola hasta recuperar presupuesto
y ya no existe el antiguo envío «fuera de duty cycle». La cuenta se reinicia
al perder alimentación; el comportamiento del equipo completo ante reinicios
repetidos debe incluirse en el análisis de riesgo y en el ensayo de ocupación.

## Actualizaciones

El firmware no enlaza librerías OTA/FUOTA y el servidor embebido no registra
una ruta de carga de binarios. LoRa, BLE y WiFi sólo transportan configuración
y operación autenticadas; ninguna interfaz de radio acepta código ejecutable.
La app Android tampoco contiene selector ni cliente de subida de firmware.

El único canal admitido es el flasher local por USB. La versión está definida
en `include/firmware_version.h` y se anuncia con `update: "usb-flasher"` y
`ota: false`. Tras una instalación correcta, el flasher guarda un manifiesto
local con versión, commit, fecha, puerto, tamaño y SHA-256 del binario.

Este flujo permite distribuir correcciones, pero todavía no autentica una
imagen firmada en el propio ESP32-S3. Antes de producción deben decidirse y
validarse Secure Boot v2, firma de artefactos, flash encryption y la ceremonia
de eFuses; activar eFuses es una operación física potencialmente irreversible.

## Comunicaciones IP

La ingesta del router sólo admite `https://`, requiere una CA PEM provisionada
y falla cerrada hasta disponer de hora válida para verificar el certificado.
El cliente MQTT sin TLS y su dependencia ya no forman parte del binario.

## Verificación automatizada

`tools/test_compliance_guards.py` impide reintroducir OTA, TLS inseguro, MQTT
sin TLS o el desbordamiento deliberado del duty cycle, y comprueba que la señal
completa cabe en la subbanda. `platformio run -e fabrica` valida que las guardas
estáticas y el firmware completo compilan para la Heltec WiFi LoRa 32 V3.

## Pendiente antes de declarar conformidad

- ensayo RF/EMC y emisiones no deseadas con la placa, caja, alimentación,
  cableado y antena finales, incluyendo ETSI EN 300 220;
- medida física de ERP, ancho ocupado, alcance y ciclo de trabajo con carga y
  reinicios representativos;
- prueba de campo de la reserva de alarmas y de una malla con varios nodos;
- validación real del flasher, HTTPS y CA con hardware y plataforma de destino;
- evaluación de riesgos, SBOM, política de divulgación coordinada, periodo de
  soporte, gestión y notificación de vulnerabilidades y expediente CRA/RED;
- firma de actualizaciones, Secure Boot y protección de secretos en flash.

## Fuentes oficiales consultadas

- https://eur-lex.europa.eu/eli/dec_impl/2025/105/oj/eng
- https://www.boe.es/buscar/act.php?id=BOE-A-2021-21346
- https://eur-lex.europa.eu/eli/dir/2014/53/oj/eng
- https://eur-lex.europa.eu/eli/reg/2024/2847/2024-11-20/eng
- https://digital-strategy.ec.europa.eu/en/policies/cra-manufacturers
