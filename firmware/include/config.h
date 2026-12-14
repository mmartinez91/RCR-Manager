#pragma once
#include <stdint.h>

// =====================================================================
// RCR - Configuracion global
// Aqui solo viven constantes del hardware y del protocolo. La identidad,
// el rol y las credenciales son configuracion persistente en NVS.
// =====================================================================

// --- Roles ------------------------------------------------------------
#define ROLE_CAMERA    0   // Nodo poste con 1..4 camaras termicas
#define ROLE_REPEATER  1   // Solo repite trafico (soporte de cobertura)
#define ROLE_ROUTER    2   // Nodo frontera: repite + saca a Internet

// Rol "sin asignar". Un nodo con este rol esta SIN INICIALIZAR: no enciende
// la radio, no tiene clave de malla y solo acepta el enrolamiento. Vale 0xFF
// para no chocar con NodeType del protocolo (0 camara, 1 repetidor, 2 router),
// que es lo que viaja en la trama.
#define ROLE_UNSET     0xFF

// =====================================================================
// RADIO
// =====================================================================
// PERFIL RADIO PARA ESPANA/UE: 869.400-869.650 MHz, 500 mW ERP. La Decision
// de Ejecucion (UE) 2025/105 exige tecnicas de acceso/mitigacion o,
// alternativamente, ciclo de trabajo <= 10 %; usamos esta segunda opcion.
//
// Por que esta y no 868.x al 1%: en una mesh por inundacion cada nodo
// repite el trafico de sus vecinos, asi que el presupuesto de aire se
// consume mucho antes que en LoRaWAN. Con tramas de ~250 ms, el 1% da
// ~144 tramas/hora por nodo y se agota alrededor de la docena de nodos;
// el 10% da ~1440 y aguanta un despliegue de ~100.
//
// Por que 869.525 exactamente: la sub-banda solo tiene 250 kHz de ancho.
// Con BW = 125 kHz la portadora debe quedar entre 869.4625 y 869.5875 para
// que la senal entera caiga dentro; 869.525 es el centro y deja igual margen.
//
// Aviso: 869.525 es tambien el canal RX2 de bajada de LoRaWAN EU868. Con
// nuestro sync word (0x2B) no nos entendemos con ese trafico en ninguno
// de los dos sentidos, pero la energia de RF si colisiona. En monte no
// hay problema; en un banco de pruebas junto a un gateway LoRaWAN activo,
// puede aparecer perdida de paquetes que no es culpa de la mesh.
//
// Potencia: 22 dBm conducidos = 158 mW. Con una antena de 2-3 dBi el ERP
// queda sobre 193 mW ERP, por debajo del limite de 500 mW de la sub-banda.
#define LORA_FREQ_MHZ         869.525f
#define DUTY_CYCLE_PERCENT    10.0f
// El trafico ordinario solo puede usar el 8 %. El 2 % restante queda
// reservado a alarmas y ACK; ni siquiera una emergencia supera el 10 %.
#define DUTY_ROUTINE_PERCENT  8.0f

#define LORA_BW_KHZ           125.0f
#define LORA_SF               9        // 7..12. SF9 = equilibrio alcance/airtime
#define LORA_CR               5        // 5..8 => 4/5 .. 4/8
#define LORA_PREAMBLE_LEN     8
#define LORA_TX_POWER_DBM     22       // Maximo del SX1262 en la Heltec V3
#define LORA_SYNC_WORD        0x2Bu    // Red privada (0x12 = privado LoRa, 0x34 = LoRaWAN)
#define LORA_TCXO_VOLTAGE     1.8f     // La V3 alimenta el TCXO por DIO3
#define LORA_RX_BOOSTED_GAIN  true     // +~2 dB de sensibilidad (nodo con solar, no importa el consumo)

// ---------------------------------------------------------------------
// Guarda de coherencia radio <-> legalidad.
//
// El error facil es cambiar la frecuencia y olvidar el duty cycle (o al
// reves): el contador seguiria dejando emitir 360 s/hora en una sub-banda
// que solo permite 36 s. Esto lo caza en tiempo de compilacion, no en el
// monte. Si cambias de sub-banda, actualiza AMBOS valores.
// ---------------------------------------------------------------------
#define RCR_BAND_G3_LOW   869.400f   // 500 mW ERP, duty <= 10%
#define RCR_BAND_G3_HIGH  869.650f
#define RCR_HALF_BW_MHZ   (LORA_BW_KHZ / 2000.0f)
#define RCR_MAX_ERP_DBM   26.9897f   // 500 mW ERP
#define RCR_MAX_ANT_GAIN_DBI 3.0f    // antena autorizada en el expediente
#define RCR_ERP_DBM (LORA_TX_POWER_DBM + RCR_MAX_ANT_GAIN_DBI - 2.15f)

static_assert(
    LORA_FREQ_MHZ - RCR_HALF_BW_MHZ >= RCR_BAND_G3_LOW &&
    LORA_FREQ_MHZ + RCR_HALF_BW_MHZ <= RCR_BAND_G3_HIGH &&
    DUTY_CYCLE_PERCENT <= 10.0f &&
    DUTY_ROUTINE_PERCENT < DUTY_CYCLE_PERCENT,
    "Perfil radio no conforme con 869.400-869.650 MHz: la senal completa "
    "debe caber, duty total <= 10% y debe existir reserva de emergencia");

static_assert(RCR_ERP_DBM <= RCR_MAX_ERP_DBM,
              "La potencia conducida mas la antena supera 500 mW ERP");

// El SX1262 de la Heltec V3 cubre 150-960 MHz; la placa esta filtrada para
// 863-928 MHz. Fuera de ahi el PA y el filtro no acompanan.
static_assert(LORA_FREQ_MHZ >= 863.0f && LORA_FREQ_MHZ <= 928.0f,
              "LORA_FREQ_MHZ fuera del rango de la Heltec V3 (863-928 MHz)");

// Escucha antes de transmitir (CAD). Reduce colisiones y es acceso
// "polite" al espectro. Cuesta ~10 ms por intento.
// DESACTIVADO a proposito hasta validarlo con hardware. RadioLib implementa
// scanChannel() como una ESPERA ACTIVA SIN TIMEOUT sobre el pin de IRQ
// (SX126x.cpp:426-438): si el CAD no termina, el bucle principal se queda
// colgado hasta que lo reinicia el watchdog. Y sus codigos de retorno son
// todos negativos (RADIOLIB_CHANNEL_FREE = -15), asi que cualquier ERROR se
// interpretaba como "canal ocupado" y, tras los reintentos, la trama se
// descartaba: un nodo mudo sin un solo mensaje de error.
//
// El anticolision ya lo cubren el jitter aleatorio de la repeticion y el
// control de duty cycle. LBT es una mejora, no un requisito.
#define MESH_USE_LBT          false
#define MESH_LBT_MAX_RETRIES  3

// =====================================================================
// PROTOCOLO MESH (flooding controlado)
// =====================================================================
#define MESH_DEFAULT_TTL          4       // Saltos maximos
#define MESH_DEDUP_ENTRIES        64      // Tabla de mensajes ya vistos
#define MESH_DEDUP_LIFETIME_MS    600000UL // 10 min: cuanto recordamos un msg

// Jitter anticolision antes de repetir (ms). Nunca es un delay(): se
// programa el envio en la cola de TX y el loop sigue corriendo.
#define MESH_RELAY_JITTER_MIN_MS  30
#define MESH_RELAY_JITTER_MAX_MS  400

// Si mientras esperamos para repetir oimos el MISMO mensaje repetido por
// N vecinos, cancelamos nuestra repeticion (gossip / counter-based
// flooding). Evita que en zonas densas todos repitan lo mismo.
#define MESH_RELAY_SUPPRESS_COUNT 3

#define MESH_TX_QUEUE_SLOTS       8

// Tabla de vecinos RADIO (enlaces directos que oimos). Es la herramienta
// principal para la caminata de cobertura: quien nos llega, con que RSSI y
// cuando fue la ultima vez.
#define MESH_NEIGHBOR_SLOTS       8
#define MESH_NEIGHBOR_LIFETIME_MS 1800000UL   // 30 min (6 telemetrias perdidas)

// Historial de recepciones para ver la evolucion del RSSI en la caminata
// de cobertura. 16 x 20 B = 320 B de RAM.
#define MESH_RX_HISTORY           16

// --- Fiabilidad de las alarmas propias -------------------------------
// El nodo origen reemite la alarma hasta recibir un ACK de cualquier
// router confirmando que llego a Internet. Cada reintento viaja con un
// seq NUEVO (si no, la deduplicacion de los vecinos lo tiraria) pero
// con el MISMO eventId, que es lo que deduplica la plataforma.
#define ALARM_MAX_ATTEMPTS        5
#define ALARM_RETRY_BASE_MS       20000UL  // 20s, 40s, 60s, 80s...
#define ALARM_PENDING_SLOTS       4

// =====================================================================
// TELEMETRIA / LATIDO
// =====================================================================
// Un nodo que no reporta es un nodo sospechoso: la plataforma vigila la
// ausencia de latidos para detectar postes caidos o vandalizados.
#define TELEMETRY_INTERVAL_MS     300000UL  // 5 min
// El PRIMER latido sale poco despues de arrancar. Con solo el intervalo de
// 5 min, dos nodos recien encendidos no emiten NADA durante cinco minutos y
// eso se confunde con una red que no funciona.
#define TELEMETRY_FIRST_MS        15000UL
#define TELEMETRY_JITTER_MS       20000UL

// =====================================================================
// DESCUBRIMIENTO DE VECINOS (MSG_HELLO)
// =====================================================================
// El descubrimiento ordinario se separa a 120 s para dejar margen a la malla
// dentro del presupuesto reservado del 8 %. Los HELLO ajenos no se repiten.
//
// Los primeros salen en rafaga para que dos nodos recien encendidos se vean
// en segundos y no en minutos.
#define HELLO_INTERVAL_MS         120000UL
#define HELLO_JITTER_MS           15000UL
#define HELLO_TTL                 1
// Instantes del arranque (ms) en los que se emite un HELLO temprano
#define HELLO_FAST_1              3000UL
#define HELLO_FAST_2              9000UL
#define HELLO_FAST_3              20000UL

// =====================================================================
// ENTRADAS DE CAMARA (contacto seco / alarm out)
// =====================================================================
#define CAMERA_COUNT              4        // Camaras por poste (360 deg)
#define CAMERA_ACTIVE_LOW         true     // Relé cierra a GND
#define CAMERA_DEBOUNCE_MS        300
// Tiempo minimo entre dos eventos de la MISMA camara (anti-rebote de alarma)
#define CAMERA_REARM_MS           60000UL

// GPIO libres de la Heltec V3 usados como entradas digitales
static const uint8_t CAMERA_PINS[CAMERA_COUNT] = { 2, 3, 4, 5 };

// Enlace RS-485 / UART con la camara (alternativa a ISAPI, ver docs/protocol.md)
#define PIN_RS485_TX   6
#define PIN_RS485_RX   7
#define PIN_RS485_DE   42

// =====================================================================
// ENRIQUECIMIENTO POR API DE LA CAMARA (ISAPI Hikvision / compatible)
//
// El relé dispara la alarma; la API aporta el pixel del foco y la
// temperatura. Esto obliga a que el nodo tenga IP con la camara (WiFi en
// la PoC, switch/PoE en el poste real).
//
// OJO: los nombres de los endpoints y de las etiquetas XML cambian entre
// modelos y firmwares de Hikvision. Estan parametrizados aqui a proposito
// para poder ajustarlos cuando se sepa la camara exacta, sin recompilar
// el resto del firmware. Verificar contra la camara real con:
//   curl --digest -u user:pass http://IP/ISAPI/Thermal/channels/1/thermometry/1/rulesTemperatureInfo
// =====================================================================
#ifndef CAMERA_ENRICH_ENABLED
#define CAMERA_ENRICH_ENABLED     1        // 0 = PoC solo con contacto seco
#endif

#ifndef CAMERA_HTTP_PORT
#define CAMERA_HTTP_PORT          80
#endif
// Techo de la respuesta de la camara. Es entrada NO confiable: la camara es
// un dispositivo de terceros en la misma red del poste y todo va por HTTP en
// claro, asi que puede estar suplantada. Sin techo, la lectura crece hasta
// que la camara cierre la conexion: una respuesta enorme agota el heap y
// reinicia el nodo, y con el se cae su tramo de la malla. Las respuestas
// ISAPI reales son de cientos de bytes; 4 KB es holgado.
#ifndef CAMERA_MAX_RESPONSE
#define CAMERA_MAX_RESPONSE       4096
#endif

#ifndef CAMERA_HTTP_TIMEOUT_MS
#define CAMERA_HTTP_TIMEOUT_MS    2500
#endif
#ifndef CAMERA_ENRICH_MAX_TRIES
#define CAMERA_ENRICH_MAX_TRIES   2
#endif

// Endpoint de temperaturas. %u = numero de canal (1 con camara directa;
// distinto si cuelga de un NVR).
#ifndef ISAPI_THERMO_PATH
#define ISAPI_THERMO_PATH  "/ISAPI/Thermal/channels/%u/thermometry/1/rulesTemperatureInfo"
#endif
#ifndef ISAPI_CHANNEL
#define ISAPI_CHANNEL             1
#endif

// Etiquetas XML de las que sacamos el dato (primera aparicion)
#ifndef ISAPI_TAG_TEMP
#define ISAPI_TAG_TEMP            "maxTemperature"
#endif
#ifndef ISAPI_TAG_X
#define ISAPI_TAG_X               "positionX"
#endif
#ifndef ISAPI_TAG_Y
#define ISAPI_TAG_Y               "positionY"
#endif

// Resolucion del sensor termico y escala de coordenadas. Hikvision suele
// devolver coordenadas normalizadas 0..1000 en vez de pixeles.
#ifndef THERMAL_WIDTH
#define THERMAL_WIDTH             640
#endif
#ifndef THERMAL_HEIGHT
#define THERMAL_HEIGHT            512
#endif
#ifndef THERMAL_COORD_NORMALIZED
#define THERMAL_COORD_NORMALIZED  1
#endif
#ifndef THERMAL_COORD_FULLSCALE
#define THERMAL_COORD_FULLSCALE   1000
#endif

// Las IP y credenciales de cada camara se provisionan en NVS desde la app.

// =====================================================================
// SALIDA A INTERNET (solo ROLE_ROUTER)
// =====================================================================
// ---------------------------------------------------------------------
// TRANSPORTE BLE DEL ENLACE DE CONFIGURACION
//
// Se compila si BLE_ENABLED, y en tiempo de EJECUCION solo se levanta cuando
// Settings.effectiveBleOn() lo pide (menu > Acceso remoto > Abrir BLE, o el
// comando por LoRa). La pila Bluedroid cuesta unos 600-700 KB de flash y
// 40-60 KB de heap mientras esta arriba, asi que no se deja encendida.
//
// Se puede desactivar la compilacion con -D BLE_ENABLED=0 si algun dia hace
// falta el flash para otra cosa: el nodo sigue configurandose por WiFi.
#ifndef BLE_ENABLED
#define BLE_ENABLED               1
#endif

// Cuanto se acepta que el CAD (escucha antes de transmitir) bloquee el bucle
// principal. RadioLib espera dentro del driver, asi que esto no lo interrumpe:
// sirve para DETECTARLO y desactivar el LBT antes de que enmudezca al nodo.
#ifndef LBT_MAX_BLOCK_MS
#define LBT_MAX_BLOCK_MS          40
#endif

#define UPLINK_MQTT_PORT           1883
#define UPLINK_TOPIC_ALERT         "rcr/alert"
#define UPLINK_TOPIC_TELEMETRY     "rcr/telemetry"
#define UPLINK_TOPIC_GW_STATUS     "rcr/gateway"   // + "/<id>/status"
#define UPLINK_RECONNECT_MS        5000UL
#define UPLINK_QUEUE_SLOTS         24       // Alertas guardadas si no hay red
// Medido, no estimado. Con SSID de 32 caracteres y nombre de nodo de 16, el
// peor caso son 463 B (telemetria) y 433 B (alarma), y la telemetria TIPICA
// son 399 B: solo los nombres de las claves del contrato ocupan 307. Con los
// 320 B que habia, el router serializaba TRUNCADO y enviaba JSON invalido en
// cada mensaje, y no se notaba porque la guarda no podia dispararse (ver
// uplink.cpp). 640 dejaba 176 B de holgura sobre el peor caso.
//
// 1024 desde el tunel serie recompuesto (serie_lora.h): una trama de 256 B
// son 512 caracteres de hex mas la envolvente (~300 B con nombres largos).
//
// Coste: la cola offline son UPLINK_QUEUE_SLOTS ranuras de este tamano
// (24 x 1024 = 24 KB de RAM).
#define UPLINK_PAYLOAD_MAX         1024

// El router tambien repite por LoRa. Con dos routers redundantes esto
// importa: uno puede ser el unico puente hacia el otro.
#define ROUTER_RELAYS_MESH         true

// El router confirma por LoRa (ACK) lo que ha subido a la nube.
#define ROUTER_SENDS_CLOUD_ACK     true

// =====================================================================
// BATERIA (divisor interno de la V3)
// =====================================================================
#define BATT_ADC_FACTOR       4.9f    // Calibrar con multimetro por placa
#define BATT_FULL_MV          4200
#define BATT_EMPTY_MV         3300
#define BATT_SAMPLE_MS        30000UL

// =====================================================================
// INTERFAZ / DEBUG
// =====================================================================
#define DISPLAY_ENABLED       true
#define DISPLAY_REFRESH_MS    500

// Rotacion automatica de pantallas cuando nadie toca el boton, en ms.
// 0 = desactivada (las pantallas se quedan donde las dejas, que es lo que
// conviene para diagnosticar). Ponlo en 4000 si prefieres dejar el nodo en
// la mesa y verlo todo pasar sin tocarlo. La pantalla PRUEBA se salta
// siempre en la rotacion: no debe quedarse a la vista sola.
#define DISPLAY_AUTO_ROTATE_MS 0
#define SERIAL_BAUD           115200
#define BUTTON_LONG_PRESS_MS  1200    // PRG largo = alarma de prueba

// =====================================================================
// SUPERVISION (watchdog)
// =====================================================================
// Si el bucle principal se queda colgado mas de esto, el hardware
// reinicia el nodo. Es la ultima red de seguridad: un nodo reiniciado
// vuelve a escuchar en 3 s y delata el motivo por telemetria
// (resetReason = TASK_WDT). Un nodo colgado no hace ninguna de las dos.
//
// El margen es amplio a proposito: la consulta ISAPI de la consola puede
// bloquear el bucle varios segundos.
#define WDT_TIMEOUT_S         30

// La tarea de red (ISAPI, nucleo 0) NO se vigila con el watchdog: si un
// HTTP se atasca queremos perder el refinamiento del pixel, no reiniciar
// un nodo que esta avisando de un incendio.
