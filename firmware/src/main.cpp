// =====================================================================
// RCR - Firmware PoC Heltec WiFi LoRa 32 V3
//
// Punto de entrada. Orquesta los modulos:
//   - MeshNode: protocolo mesh (recepcion continua, flooding controlado,
//     reintentos de alarma, ACK de nube)
//   - UplinkManager (solo ROLE_ROUTER): puente HTTPS validado a la plataforma
//   - Camaras: relés de contacto seco con debounce y anti-rebote
//   - OLED: estado en campo sin portatil
//   - Consola serie: comandos de diagnostico
//
// Ninguna espera bloqueante: todo el estado avanza por millis() y la
// radio se atiende por interrupcion hardware (DIO1).
// =====================================================================

#include <Arduino.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include <esp_sleep.h>
#include <driver/gpio.h>
#include <driver/rtc_io.h>
#include <Preferences.h>
#include "config.h"
#include "board_pins.h"
#include "mesh_node.h"
#include "mesh_radio.h"
#include "mesh_crypto.h"
#include "uplink.h"
#include "camera_link.h"
#include "display_ui.h"
#include "settings.h"
#include "node_info.h"
#include "config_link.h"
#include "config_http.h"
#include "ble_link.h"
#include "remote_access.h"
#include "data_node.h"

// --- Camaras (contacto seco / alarm out) -----------------------------
struct CamState {
    bool     relayActive = false;
    uint8_t  stable      = 0;    // muestras consecutivas iguales
    uint16_t eventId     = 0;    // ultimo evento emitido (para el rearme)
    uint32_t rearmUntil  = 0;    // anti-rebote tras una alarma
};
CamState cams[CAMERA_COUNT];

constexpr uint32_t CAMERA_SCAN_MS = 10;

// --- Estado general ---------------------------------------------------
uint8_t  batteryPct  = 100;
uint16_t batteryMv   = 4000;
uint8_t  resetReason = 0;
uint32_t bootCount   = 0;
uint8_t  crashStreak = 0;    // reinicios anormales consecutivos
bool     safeMode    = false;// tras varios cuelgues: solo lo esencial
bool     crashCleared = false;
Preferences bootNvs;

uint32_t lastCamScan   = 0;
// Modo baliza: emite un ping cada 2 s durante un rato. Es la forma mas
// rapida de separar "no llega nada por radio" de "llega y se rechaza".
uint32_t beaconUntil   = 0;
uint32_t beaconNext    = 0;
// Descubrimiento de vecinos: rafaga al arrancar y luego cadencia fija
uint32_t nextHello     = 0;
uint8_t  helloStage    = 0;
// Informe diferido tras una presentacion bajo demanda: hay que dar tiempo a
// que los vecinos contesten (responden con 150-900 ms de retardo aleatorio).
uint32_t helloReportAt = 0;

// La usa el menu de la pantalla PRUEBA (display_ui.cpp) para poder lanzar la
// baliza sin que el modulo de pantalla tenga que conocer estas variables.
// --- 3.10  La baliza es un INTERRUPTOR, no un disparo -----------------
// Antes solo se podia encender: 60 pings sin forma de pararlos desde la
// pantalla, y en un nodo con el presupuesto de duty cycle justo eso se nota.
// Ahora la misma opcion del menu la apaga si esta encendida.
bool uiToggleBeacon() {
    if (beaconUntil != 0) {
        beaconUntil = 0;
        beaconNext  = 0;
        Serial.println("[baliza] OFF (cancelada desde el menu)");
        return false;
    }
    // Sin inicializar NO se arma. No es solo que la radio este apagada: el
    // bloque que sirve la baliza vive DESPUES del retorno temprano de loop(),
    // asi que en un nodo virgen no se ejecuta nunca. Armarla dejaba el
    // interruptor puesto anunciando "un ping cada 2 s" mientras no salia
    // ninguno y nada la cancelaba. Detectado en la primera prueba con
    // hardware, con el nodo contestando "baliza ON" y txCount clavado a 0.
    if (!Settings.initialized()) {
        Serial.println("[baliza] nodo SIN INICIALIZAR: la radio esta apagada, "
                       "no se arma");
        return false;
    }
    beaconUntil = millis() + 120000UL;
    beaconNext  = millis();
    Serial.println("[baliza] ON: un ping cada 2 s, 2 min");
    return true;
}

// Compatibilidad: quien solo quiera encenderla.
void uiStartBeacon() {
    if (beaconUntil == 0) uiToggleBeacon();
}

// --- 3.9  Alarma de prueba con su eventId REGISTRADO -----------------
// El menu y el comando 'alarm' llamaban a Mesh.raiseAlarm() directamente sin
// guardar el eventId en cams[], asi que 'clear' mandaba un rearme del evento
// 0 e informaba de exito sin hacer nada: la alarma de prueba se quedaba
// colgada para siempre. Ahora el estado vive en un solo sitio.
uint16_t uiRaiseTestAlarm(uint8_t cam) {
    if (cam < 1) cam = 1;
    if (cam > CAMERA_COUNT) cam = CAMERA_COUNT;
    const uint16_t ev = Mesh.raiseAlarm(cam, ALARM_TEST, 0, 0, 0,
                                        ALARM_FLAG_SIMULATED);
    if (ev) cams[cam - 1].eventId = ev;
    return ev;
}
uint32_t lastBatt      = 0;
uint32_t nextTelemetry = 0;
uint32_t lastLed       = 0;
bool     ledOn         = false;

// Boton PRG: corto = ping, largo = alarma de prueba

// Consola serie
// 128: las lineas de "datos canal ..." pasan de 64 caracteres
char    consoleBuf[128];
uint8_t consoleLen = 0;

// Se define SIEMPRE: una definicion de funcion no puede vivir dentro de un
// if. Lo que se condiciona es el REGISTRO en setup(), que solo ocurre si el
// rol de NVS es router.
uint8_t onUplink(const MeshHeader& hdr, const uint8_t* payload, const RxInfo& rx) {
    return Uplink.publish(hdr, payload, rx);
}

// =====================================================================
// Camaras
// =====================================================================

void scanCameras() {
    const uint32_t now = millis();

    for (uint8_t i = 0; i < Settings.v.cameras; ++i) {
        CamState& c = cams[i];
        const bool active =
            (digitalRead(CAMERA_PINS[i]) == (CAMERA_ACTIVE_LOW ? LOW : HIGH));

        if (active != c.relayActive) {
            if (++c.stable >= CAMERA_DEBOUNCE_MS / CAMERA_SCAN_MS) {
                c.stable = 0;
                c.relayActive = active;
                const uint8_t camId = i + 1;

                if (active) {
                    if ((int32_t)(now - c.rearmUntil) < 0) continue;
                    const uint16_t ev = Mesh.raiseAlarm(camId, ALARM_FIRE, 0, 0, 0, 0);
                    if (ev) {
                        c.eventId = ev;
                        c.rearmUntil = now + CAMERA_REARM_MS;
                        Serial.printf("[cam] ALARMA camara %u -> evento %u\n", camId, ev);
                        // El aviso ya ha salido con el eje optico. Ahora, en
                        // paralelo, le pedimos a la camara el pixel exacto.
                        if (Settings.isRole(ROLE_CAMERA) &&
                            !Camera.request(camId, ev)) {
                            Serial.printf("[cam] sin enriquecimiento cam %u "
                                          "(sin IP o cola llena)\n", camId);
                        }
                    }
                } else if (c.eventId) {
                    Mesh.sendAlarmClear(camId, c.eventId);
                    Serial.printf("[cam] rearme camara %u (evento %u)\n", camId, c.eventId);
                    c.eventId = 0;
                }
            }
        } else {
            c.stable = 0;
        }
    }
}

// =====================================================================
// Bateria y telemetria
// =====================================================================

void sampleBattery() {
    pinMode(PIN_ADC_CTRL, OUTPUT);
    digitalWrite(PIN_ADC_CTRL, LOW);          // conectar divisor de VBAT
    analogSetPinAttenuation(PIN_VBAT_ADC, ADC_11db);
    delayMicroseconds(300);

    uint32_t sum = 0;
    for (uint8_t i = 0; i < 8; ++i) {
        sum += analogReadMilliVolts(PIN_VBAT_ADC);
        delayMicroseconds(200);
    }
    digitalWrite(PIN_ADC_CTRL, HIGH);         // desconectar (ahorra corriente)

    batteryMv = (uint16_t)((sum / 8) * BATT_ADC_FACTOR);
    batteryPct = (uint8_t)constrain(
        map((long)batteryMv, BATT_EMPTY_MV, BATT_FULL_MV, 0L, 100L), 0L, 100L);
    Mesh.setBattery(batteryPct);
    datanode::setBateria(batteryMv, batteryPct);
}

void sendTelemetry() {
    // Politica de la red: sin presupuesto ordinario la salud no viaja. El
    // aire reservado queda disponible para alarmas, sin superar nunca el
    // limite legal total (ver duty_cycle.h).
    // La guarda de duty cycle se comprueba MAS ABAJO, y solo en la rama que
    // usa el aire. Estaba aqui arriba, antes de saber el rol, asi que un
    // router con el presupuesto agotado se callaba una telemetria que iba a
    // salir por WiFi y no gastaba ni un microsegundo de radio.
    TelemetryPayload t{};
    t.batteryPct = batteryPct;
    t.batteryMv  = batteryMv;
    if (Settings.isRole(ROLE_CAMERA)) {
        // Con ISAPI sabemos de verdad si la camara vive; con el relé a secas
        // no hay forma de saberlo, asi que se asume presente.
        if (CAMERA_ENRICH_ENABLED && Camera.online()) {
            // Lo sondeado se informa tal cual; lo que aun no se ha consultado
            // se PRESUME en linea. Solo se consulta al saltar una alarma o
            // desde el menu, asi que antes un nodo camara recien arrancado
            // subia la mascara a 0 y la plataforma escribia "camaras 1, 2, 3,
            // 4 sin conexion" en un nodo perfectamente sano. Y tras una sola
            // alarma quedaba un unico bit, dejando las otras tres por caidas.
            const uint8_t sondeadas = Camera.probedMask();
            t.cameraOnlineMask = (uint8_t)(Camera.onlineMask() |
                                           (Camera.configuredMask() & (uint8_t)~sondeadas));
        } else {
            t.cameraOnlineMask = (uint8_t)((1u << Settings.v.cameras) - 1);
        }
    } else {
        t.cameraOnlineMask = 0;
    }
    t.cameraAlarmMask = Mesh.alarmMask();
    t.lastRssiDbm     = (int8_t)(Mesh.lastRx().valid ? Mesh.lastRx().rssi : Radio.lastRssi);
    t.uptimeMin       = (uint16_t)(millis() / 60000UL);
    t.rxCount         = (uint16_t)min(Mesh.stats().rxValid, (uint32_t)0xFFFF);
    t.dutyPermille    = Mesh.duty().usedPermille(millis());
    t.resetReason     = resetReason;
    t.dutyRemainingS  = Mesh.duty().remainingSeconds(millis());
    {
        const uint32_t left = remote::leftS(millis()) / 60UL;
        const uint8_t  mins = (left > 63) ? 63 : (uint8_t)left;
        t.accessState = (uint8_t)((remote::active() & 0x03) | (mins << 2));
    }

    if (Settings.isRole(ROLE_ROUTER)) {
        // La telemetria del router no se inunda por la mesh: sube directa, y
        // por eso NO pasa por la guarda de duty cycle.
        //
        // reserveMsgId() y no nextMsgId(): el segundo solo mira, asi que se
        // publicaba con el id que iba a consumir la siguiente trama de malla.
        Uplink.publishDirect(MSG_TELEMETRY, &t, sizeof(t),
                             Mesh.reserveMsgId(), Settings.v.role);
    } else {
        const uint32_t airNeeded = DutyCycleGuard::airtimeMs(
            sizeof(MeshHeader) + sizeof(TelemetryPayload) + RCR_MIC_LEN);
        if (!Mesh.duty().allowsRoutine(airNeeded, millis())) {
            Serial.printf("[telem] omitida: presupuesto ordinario agotado (quedan %u s totales)\n",
                          Mesh.duty().remainingSeconds(millis()));
            return;
        }
        Mesh.sendTelemetry(t);
    }
}

// =====================================================================
// Boton PRG
// =====================================================================

void handleButton() {
    // El boton lo vigila una tarea en el nucleo 0 (ver display_ui.h): aqui
    // solo se recogen los gestos ya decididos y se ejecutan sus acciones en
    // este nucleo, que es donde vive la radio.
    Ui.serviceButton(millis());
}

// =====================================================================
// Consola serie (diagnostico de campo)
// =====================================================================

void printStatus();
void diagRadio();
void runSet(const char* args);
void runCommand(const char* cmd);

void handleConsole() {
    // 'consoleOverflow' existe porque el truncado silencioso es peligroso
    // aqui: 'set clavered <frase larga>' se aplicaba RECORTADO, el nodo
    // derivaba una clave de malla distinta de la que el tecnico creia y se
    // caia de la red sin un solo mensaje de error. Ahora la linea que no cabe
    // se descarta entera y se dice.
    static bool consoleOverflow = false;
    while (Serial.available()) {
        const char c = (char)Serial.read();
        if (c == '\n' || c == '\r') {
            if (consoleOverflow) {
                Serial.printf("[cli] linea de mas de %u caracteres: DESCARTADA, "
                              "no se ha aplicado nada\n",
                              (unsigned)(sizeof(consoleBuf) - 1));
                consoleOverflow = false;
                consoleLen = 0;
            } else if (consoleLen) {
                consoleBuf[consoleLen] = '\0';
                runCommand(consoleBuf);
                consoleLen = 0;
            }
        } else if (consoleLen < sizeof(consoleBuf) - 1) {
            consoleBuf[consoleLen++] = c;
        } else {
            consoleOverflow = true;
        }
    }
}

void runCommand(const char* cmd) {
    if (!strcmp(cmd, "help")) {
        Serial.println("help | status | ping | alarm [1-4] | clear [1-4] | "
                       "isapi [1-4] | vecinos | radio | baliza | dump | reboot");
        Serial.println("pantallas: p (siguiente) | p <n> | accion | salir | pantallas");
        Serial.println("alta: movil (codigo) | fabrica (reset de fabrica)");
        Serial.println("puesta en marcha: hola (presentarse y ver quien te oye)");
        Serial.println("diagnostico del boton: boton");
        Serial.println("configuracion: cfg | guardar | set <campo> <valor>");
        Serial.println("datos: datos | datos ayuda (canales Modbus/RS-485 -> MSG_DATA)");
        Serial.println("rs485: rs485 escucha [baudios] | parar | enviar <texto> | hex <bytes>");
        Serial.println("alta sin app: alta <red> <frase> <id> <campo|repetidor|router> [camaras]");
        Serial.println("movil: movil (codigo de emparejamiento) | ficha");
        Serial.println("acceso: abrir <nodo|aqui> <ap|sta|ble> [min] | cerrar");
        Serial.println("  campos: id, nombre, ssid, clave, ssid2, clave2, tipo1, tipo2,");
        Serial.println("          appass, wifi, timeout, red, clavered");
        Serial.println("  red/clavered: red de MALLA (afecta a los 6 nodos)");
        Serial.println("  wifi: off | cliente | ap   (ssid2 = red de respaldo)");
    } else if (!strcmp(cmd, "status")) {
        printStatus();
    } else if (!strcmp(cmd, "ping")) {
        // Se RESPETA el retorno. emitOwn() devuelve false en un nodo sin
        // inicializar -- la radio esta apagada -- y con la cola de TX llena.
        // Antes se descartaba y se informaba de "ping enviado" siempre: el
        // mismo defecto que la auditoria encontro en el menu del OLED,
        // sobrevivido aqui porque este verbo no pasa por runActionId().
        // Detectado en la primera prueba con hardware: la consola decia
        // "enviado" mientras txCount seguia a 0.
        if (Mesh.sendPing()) {
            Serial.println("[cli] ping enviado");
        } else if (!Settings.initialized()) {
            Serial.println("[cli] nodo SIN INICIALIZAR: la radio esta apagada, "
                           "no se ha emitido nada");
        } else {
            Serial.println("[cli] no se pudo encolar el ping");
        }
    } else if (!strncmp(cmd, "alarm", 5)) {
        uint8_t cam = (uint8_t)atoi(cmd + 5);
        if (cam == 0) cam = 1;
        if (cam > CAMERA_COUNT) cam = CAMERA_COUNT;
        const uint16_t ev = uiRaiseTestAlarm(cam);
        if (ev != 0) {
            Serial.printf("[cli] alarma de prueba cam %u -> evento %u\n", cam, ev);
        } else if (!Settings.initialized()) {
            Serial.println("[cli] nodo SIN INICIALIZAR: la radio esta apagada, "
                           "no se ha emitido ninguna alarma");
        } else {
            Serial.printf("[cli] cam %u: no se pudo generar la alarma de prueba\n",
                          cam);
        }
    } else if (!strncmp(cmd, "clear", 5)) {
        uint8_t cam = (uint8_t)atoi(cmd + 5);
        if (cam == 0) cam = 1;
        if (cam > CAMERA_COUNT) cam = CAMERA_COUNT;
        // Se dice la verdad: antes informaba de "rearme" siempre, incluso
        // cuando no habia ningun evento que rearmar y no se enviaba nada util.
        const uint16_t ev = cams[cam - 1].eventId;
        if (ev == 0) {
            Serial.printf("[cli] la camara %u no tiene ninguna alarma activa: "
                          "no hay nada que rearmar\n", cam);
        } else {
            Mesh.sendAlarmClear(cam, ev);
            cams[cam - 1].eventId = 0;
            Serial.printf("[cli] rearme cam %u (evento %u)\n", cam, ev);
        }
    } else if (!strncmp(cmd, "isapi", 5)) {
      if (!Settings.initialized()) {
        Serial.println("[cli] nodo SIN INICIALIZAR: enrolalo primero");
      } else if (!Settings.isRole(ROLE_CAMERA)) {
        Serial.println("[cli] solo disponible en nodos CAM");
      } else {
        uint8_t cam = (uint8_t)atoi(cmd + 5);
        if (cam == 0) cam = 1;
        // ENCOLA, no consulta aqui. Camera.probe() es sincrona y este verbo
        // corre en loop(), o sea en el mismo nucleo que el bucle de radio: con
        // una camara muda paraba la malla varios segundos por intento. El
        // resultado lo imprime el propio camino de Camera.poll() unas lineas
        // mas tarde, con el mismo detalle que antes.
        if (!Camera.request(cam, 0)) {
            Serial.printf("[cli] cam %u: cola de consultas llena, reintenta\n", cam);
        } else {
            Serial.printf("[cli] consultando camara %u en segundo plano...\n", cam);
        }
      }
    } else if (cmd[0] == 'p' && (cmd[1] == 0 || cmd[1] == ' ')) {
        // Navegacion por serie: el equivalente al boton, sin el boton
        if (cmd[1] == ' ' && atoi(cmd + 2) > 0) Ui.uiGoto((uint8_t)(atoi(cmd + 2) - 1));
        else                                    Ui.uiNext();
    } else if (!strcmp(cmd, "accion")) {
        Ui.uiAction();
    } else if (!strcmp(cmd, "fabrica")) {
        // Por consola se pide la palabra completa: "fabrica si". Tener acceso
        // al puerto serie ya implica acceso fisico, pero un reset de fabrica
        // por un dedo en el teclado equivocado no deberia ser posible.
        Serial.println("[cli] esto BORRA identidad, red y ficha del "
                       "emplazamiento. Escribe 'fabrica si' para confirmar.");
    } else if (!strcmp(cmd, "fabrica si")) {
        Settings.factoryReset();   // no vuelve: reinicia
    } else if (!strcmp(cmd, "salir")) {
        // 'salir' y no 'cerrar': 'cerrar' ya existia mas abajo para revocar
        // los accesos remotos, y anadir otro caso con el mismo nombre antes
        // en la cadena lo dejaba como codigo muerto.
        Ui.uiClose();
    } else if (!strncmp(cmd, "abrir", 5)) {
        // abrir <nodo> <ap|sta|ble> [minutos]   -> por LoRa a otro nodo
        // abrir aqui <ap|sta|ble> [minutos]     -> en este nodo
        char what[8] = {0};
        int  target = 0, mins = 0;
        const char* p2 = cmd + 5;
        while (*p2 == ' ') p2++;
        const bool local = (!strncmp(p2, "aqui", 4));
        if (!local) target = atoi(p2);
        while (*p2 && *p2 != ' ') p2++;
        while (*p2 == ' ') p2++;
        for (int i = 0; i < 7 && p2[i] && p2[i] != ' '; ++i) what[i] = p2[i];
        while (*p2 && *p2 != ' ') p2++;
        mins = atoi(p2);
        if (mins <= 0) mins = remote::defaultMinutes();

        uint8_t iface = remote::IF_NONE;
        if      (!strcmp(what, "ap"))  iface = remote::IF_AP;
        else if (!strcmp(what, "sta")) iface = remote::IF_STA;
        else if (!strcmp(what, "ble")) iface = remote::IF_BLE;

        if (iface == remote::IF_NONE) {
            Serial.println("[cli] uso: abrir <nodo|aqui> <ap|sta|ble> [minutos]");
        } else if (local) {
            remote::grant(iface, (uint16_t)mins, "consola");
        } else if (target <= 0) {
            Serial.println("[cli] falta el nodo destino (no se admite difusion)");
        } else if (Mesh.sendAccessCmd((uint16_t)target, iface, (uint8_t)mins)) {
            Serial.println("[cli] orden enviada. El nodo destino no contesta:");
            Serial.println("[cli] se ve porque su interfaz aparece.");
        } else {
            Serial.println("[cli] no se pudo enviar (destino invalido o cola)");
        }
    } else if (!strcmp(cmd, "cerrar")) {
        remote::revoke("orden por consola");
    } else if (!strcmp(cmd, "movil")) {
        Serial.println("=== EMPAREJAMIENTO CON LA APP MOVIL ===");
        Serial.printf("  codigo: %s\n", cfglink::pairingCode());
        Serial.println("  Se deriva de la clave de malla, asi que es distinto en");
        Serial.println("  cada nodo: un movil con SOLO estos codigos expone la");
        Serial.println("  configuracion de sus nodos, no la malla. Pero el movil");
        Serial.println("  que da altas guarda la FRASE de la red, y con ella la");
        Serial.println("  clave de la malla (docs/config-link.md 4.2).");
        Serial.printf("  sesion activa: %s\n", cfglink::sessionActive() ? "SI" : "no");
        Serial.printf("  servidor HTTP: %s (%lu peticiones)\n",
                      cfghttp::running() ? "escuchando" : "parado",
                      (unsigned long)cfghttp::requests());
    } else if (!strcmp(cmd, "rs485") || !strncmp(cmd, "rs485 ", 6)) {
        datanode::rs485Command(cmd + 5);
    } else if (!strcmp(cmd, "datos") || !strncmp(cmd, "datos ", 6)) {
        datanode::command(cmd + 5);
    } else if (!strncmp(cmd, "alta ", 5)) {
        // Alta por consola: lo mismo que op:"enroll" de la app, para el banco
        // de taller. El puerto serie ya exige acceso fisico, igual que
        // 'set clavered'. Solo en un nodo sin inicializar: re-enrolar uno en
        // servicio pasa por 'fabrica si', que es explicito.
        char red[17] = {0}, frase[64] = {0}, rol[12] = {0};
        unsigned id = 0, camaras = 0;
        const int n = sscanf(cmd + 5, "%16s %63s %u %11s %u", red, frase, &id, rol, &camaras);
        uint8_t r = ROLE_UNSET;
        if      (!strcmp(rol, "campo"))     r = ROLE_CAMERA;
        else if (!strcmp(rol, "repetidor")) r = ROLE_REPEATER;
        else if (!strcmp(rol, "router"))    r = ROLE_ROUTER;
        if (r == ROLE_CAMERA && n < 5) camaras = 1;
        if (r != ROLE_CAMERA) camaras = 0;
        if (Settings.initialized()) {
            Serial.println("[cli] el nodo ya esta en servicio: 'fabrica si' antes de darlo de alta otra vez");
        } else if (n < 4 || r == ROLE_UNSET) {
            Serial.println("[cli] uso: alta <red> <frase> <id> <campo|repetidor|router> [camaras]");
        } else if (Settings.enroll(red, frase, (uint16_t)id, r, (uint8_t)camaras)) {
            Serial.println("[cli] alta hecha. Reiniciando...");
            delay(200);
            ESP.restart();
        } else {
            Serial.println("[cli] alta rechazada: id 1..65534, frase de 8 a 63 caracteres,"
                           " camaras 1..4 en un nodo de campo");
        }
    } else if (!strcmp(cmd, "ficha")) {
        NodeInfo.dump();
    } else if (!strcmp(cmd, "cfg")) {
        Settings.dump();
    } else if (!strcmp(cmd, "guardar")) {
        Settings.save();
        if (Settings.needsReboot()) {
            Serial.println("[cli] hay cambios que exigen reiniciar: usa 'reboot'");
        }
    } else if (!strncmp(cmd, "set ", 4)) {
        runSet(cmd + 4);
    } else if (!strcmp(cmd, "boton")) {
        Ui.dumpGestures();
    } else if (!strcmp(cmd, "pantallas")) {
        Ui.listPages();
    } else if (!strcmp(cmd, "hola")) {
        // Presentacion bajo demanda: es el "conectar este nodo a la red" de
        // cuando llegas al monte con una placa nueva.
        if (Mesh.sendHello(true)) {
            helloReportAt = millis() + 2500;
            Serial.println("[cli] presentacion enviada, pidiendo respuesta.");
            Serial.println("[cli] informe en 2.5 s (los vecinos contestan con");
            Serial.println("[cli] retardo aleatorio para no colisionar).");
        } else {
            Serial.println("[cli] no se pudo encolar: mira 'radio'");
        }
    } else if (!strcmp(cmd, "baliza")) {
        // Pasa por uiToggleBeacon(), que es el unico dueno del interruptor.
        // Antes este verbo duplicaba el armado, y por eso se salto la guarda
        // que el menu si respetaba: dos sitios que arman, uno solo protegido.
        if (uiToggleBeacon()) {
            Serial.println("[cli] baliza ON: un ping cada 2 s durante 2 min.");
            Serial.println("[cli] en el OTRO nodo mira 'radio': si sube rxCount pero");
            Serial.println("[cli] no sube rxValid, el problema es de clave o version.");
        }
    } else if (!strcmp(cmd, "radio")) {
        diagRadio();
    } else if (!strcmp(cmd, "vecinos")) {
        Serial.printf("-- vecinos de radio (%u activos) --\n",
                      Mesh.neighborCount(millis()));
        Mesh.dumpNeighbors([](const char* s) { Serial.println(s); });
    } else if (!strcmp(cmd, "dump")) {
        Serial.println("-- tabla de deduplicacion --");
        Mesh.dedup().dump([](const char* s) { Serial.println(s); });
    } else if (!strcmp(cmd, "reboot")) {
        Serial.println("[cli] reiniciando...");
        ESP.restart();
    } else {
        Serial.println("[cli] comando desconocido (help)");
    }
}

// Escritura de ajustes por consola. Existe porque hay campos que NO se
// pueden teclear con un solo boton: el nombre del nodo, el SSID y las
// claves. El menu del OLED cubre lo que se elige de una lista; esto cubre
// el texto libre.
void runSet(const char* args) {
    // "campo resto de la linea": el valor puede llevar espacios (un SSID
    // como "Casa de Manuel" es perfectamente legal).
    char field[16] = {0};
    const char* sp = strchr(args, ' ');
    if (sp == nullptr || sp == args) {
        Serial.println("[cli] uso: set <campo> <valor>");
        return;
    }
    const size_t flen = (size_t)(sp - args);
    if (flen >= sizeof(field)) { Serial.println("[cli] campo desconocido"); return; }
    memcpy(field, args, flen);
    const char* val = sp + 1;
    while (*val == ' ') val++;

    bool ok = false;
    if (!strcmp(field, "id")) {
        ok = Settings.setNodeId((uint32_t)atoi(val));
        if (ok) Serial.println("[cli] ID cambiado: hace falta reiniciar");
    } else if (!strcmp(field, "nombre")) {
        ok = Settings.setName(val);
    } else if (!strcmp(field, "ssid")) {
        ok = Settings.setSsid(val);
    } else if (!strcmp(field, "clave")) {
        ok = Settings.setPass(val);
    } else if (!strcmp(field, "red")) {
        // Solo la etiqueta: la clave se deriva al poner la frase de paso
        if (strlen(val) > 0 && strlen(val) < 17) {
            strncpy(Settings.v.netName, val, sizeof(Settings.v.netName) - 1);
            Settings.v.netName[sizeof(Settings.v.netName) - 1] = 0;
            Settings.markDirty();
            ok = true;
            Serial.println("[cli] nombre de red anotado. Ahora la frase:");
            Serial.println("[cli]   set clavered <frase de 8 caracteres o mas>");
        }
    } else if (!strcmp(field, "clavered")) {
        if (Settings.v.netName[0] == 0) {
            Serial.println("[cli] primero el nombre: set red <nombre>");
        } else if (Settings.deriveMeshKey(Settings.v.netName, val)) {
            char future[40];
            cfglink::codeFor(Settings.v.meshKey, Settings.v.nodeId, future);
            Serial.println("[cli] ---------------------------------------------");
            Serial.printf("[cli] red %s   huella %s\n",
                          Settings.v.netName, Settings.netFingerprint());
            Serial.printf("[cli] codigo NUEVO de emparejamiento: %s\n", future);
            Serial.println("[cli] APUNTALO. Tras reiniciar, el codigo viejo ya");
            Serial.println("[cli] no vale y sin este no se entra desde la app.");
            Serial.println("[cli] Los demas nodos necesitan la MISMA red y frase.");
            Serial.println("[cli] ---------------------------------------------");
            ok = true;
        } else {
            Serial.println("[cli] frase de 8 a 63 caracteres");
        }
    } else if (!strcmp(field, "ssid2")) {
        ok = Settings.setSsid2(val);
    } else if (!strcmp(field, "clave2")) {
        ok = Settings.setPass2(val);
    } else if (!strcmp(field, "tipo1") || !strcmp(field, "tipo2")) {
        // Que hay detras del perfil: WiFi de la instalacion o router 4G
        const uint8_t i = (field[4] == '2') ? 1 : 0;
        if      (!strcmp(val, "wifi")) { Settings.v.linkKind[i] = LINK_KIND_WIFI; ok = true; }
        else if (!strcmp(val, "4g"))   { Settings.v.linkKind[i] = LINK_KIND_4G;   ok = true; }
        if (ok) Settings.markDirty();
        else Serial.println("[cli] tipo1/tipo2: wifi | 4g");
    } else if (!strcmp(field, "timeout")) {
        const int ms = atoi(val);
        if (ms >= 1000 && ms <= 8000) {
            Settings.v.uplinkTimeoutMs = (uint16_t)ms;
            Settings.markDirty();
            ok = true;
        } else {
            Serial.println("[cli] timeout entre 1000 y 8000 ms");
        }
    } else if (!strcmp(field, "appass")) {
        ok = Settings.setApPass(val);
        if (!ok) Serial.println("[cli] la clave del AP necesita 8 caracteres o mas");
    } else if (!strcmp(field, "wifi")) {
        if      (!strcmp(val, "off"))     { Settings.v.wifiMode = RCR_WIFI_OFF;    ok = true; }
        else if (!strcmp(val, "cliente")) { Settings.v.wifiMode = RCR_WIFI_CLIENT; ok = true; }
        else if (!strcmp(val, "ap"))      { Settings.v.wifiMode = RCR_WIFI_AP;     ok = true; }
        if (ok) {
            Settings.markDirty();
            Settings.applyNetwork();
        } else {
            Serial.println("[cli] wifi: off | cliente | ap");
        }
    } else {
        Serial.println("[cli] campos: id, nombre, ssid, clave, ssid2, clave2,");
        Serial.println("[cli]          tipo1, tipo2 (wifi|4g), appass, wifi, timeout");
        return;
    }

    if (ok) {
        Serial.printf("[cli] %s cambiado. Recuerda 'guardar'\n", field);
    } else {
        Serial.println("[cli] valor no valido (vacio o demasiado largo)");
    }
}

// Arbol de diagnostico en una pantalla: separa capa fisica de capa de
// protocolo, que es la primera pregunta que hay que resolver.
void diagRadio() {
    const uint32_t now = millis();
    const MeshStats& st = Mesh.stats();

    Serial.println("=== DIAGNOSTICO DE RADIO ===");
    Serial.printf("config : %.3f MHz  SF%d  BW%.0f  CR4/%d  sync 0x%02X  %d dBm\n",
                  LORA_FREQ_MHZ, LORA_SF, LORA_BW_KHZ, LORA_CR,
                  (unsigned)LORA_SYNC_WORD, LORA_TX_POWER_DBM);
    Serial.printf("proto  : v%u   nodo %s-%d   TTL %u   LBT %s\n",
                  RCR_VERSION, Settings.roleName(), Settings.v.nodeId, Settings.v.ttl,
                  Settings.v.useLbt ? "SI" : "no");
    Serial.printf("fisica : txCount=%lu  rxCount=%lu  rxErr=%lu  cadErr=%lu\n",
                  (unsigned long)Radio.txCount, (unsigned long)Radio.rxCount,
                  (unsigned long)Radio.rxErrors, (unsigned long)Radio.cadErrors);
    Serial.printf("radio  : txTimeout=%lu rearmes=%lu reinicios=%lu "
                  "irqRaro=%lu armFail=%lu\n",
                  (unsigned long)Radio.txTimeouts, (unsigned long)Radio.rxRearms,
                  (unsigned long)Radio.radioReinits, (unsigned long)Radio.irqMismatch,
                  (unsigned long)Radio.rxArmFails);
    Serial.printf("proto  : rxValid=%lu  ajenas=%lu  versionMix=%lu  idDup=%lu\n",
                  (unsigned long)st.rxValid, (unsigned long)st.rxForeign,
                  (unsigned long)frame::versionMismatches(),
                  (unsigned long)st.idConflicts);
    Serial.printf("salida : generadas=%lu dropQ=%lu dropDuty=%lu dropLbt=%lu "
                  "dropRadio=%lu\n",
                  (unsigned long)st.generated, (unsigned long)st.txDropQueue,
                  (unsigned long)st.txDropDuty, (unsigned long)st.txDropLbt,
                  (unsigned long)st.txDropRadio);
    Serial.printf("aire   : usado %u%%  quedan %u s\n",
                  Mesh.duty().usedPermille(now) / 10,
                  Mesh.duty().remainingSeconds(now));

    Serial.println("-- lectura --");
    if (Radio.txCount == 0) {
        Serial.println("NADA TRANSMITIDO. Si acabas de arrancar, espera al primer");
        Serial.println("latido o lanza 'baliza'. Si con baliza sigue en 0, la radio");
        Serial.println("no inicializo: revisa pines y TCXO.");
    }
    if (Radio.rxCount == 0) {
        Serial.println("NADA RECIBIDO en capa fisica: o el otro nodo no emite, o");
        Serial.println("no coinciden frecuencia/SF/BW/syncword, o hay un problema");
        Serial.println("de antena. Lanza 'baliza' en el otro nodo y vuelve a mirar.");
    } else if (st.rxValid == 0) {
        Serial.println("LLEGAN TRAMAS PERO SE RECHAZAN TODAS. La capa fisica esta");
        Serial.println("BIEN. Causas: clave de malla distinta entre nodos, o");
        Serial.println("firmware de version distinta (mira versionMix).");
    } else {
        Serial.printf("OK: %lu tramas validas. Ultima hace %s\n",
                      (unsigned long)st.rxValid,
                      Mesh.lastRx().valid ? "poco" : "nunca");
    }
}

void printStatus() {
    const MeshStats& st = Mesh.stats();
    Serial.printf("[cli] %s-%d | rx=%lu tx=%lu dup=%lu relay=%lu supp=%lu\n",
                  Settings.roleName(), Settings.v.nodeId, (unsigned long)st.rxValid,
                  (unsigned long)st.generated, (unsigned long)st.dupDropped,
                  (unsigned long)st.relayed, (unsigned long)st.relaySuppressed);
    Serial.printf("[cli] pendientes=%u acks=%lu retries=%lu | colaTX=%u | duty=%u%%\n",
                  Mesh.pendingAlarms(), (unsigned long)st.alarmsAcked,
                  (unsigned long)st.alarmRetries,
                  Mesh.queueDepth(), Mesh.duty().usedPermille(millis()) / 10);
    Serial.printf("[cli] bateria=%u%% (%u mV) | uptime=%lu min | reset=%u\n",
                  batteryPct, batteryMv, (unsigned long)(millis() / 60000UL), resetReason);
    Serial.printf("[cli] radio: txTimeout=%lu rearmes=%lu reinicios=%lu "
                  "rxErr=%lu | ultimaRX hace %lu s\n",
                  (unsigned long)Radio.txTimeouts, (unsigned long)Radio.rxRearms,
                  (unsigned long)Radio.radioReinits, (unsigned long)Radio.rxErrors,
                  (unsigned long)((millis() - Radio.lastRxMs()) / 1000UL));
    Serial.printf("[cli] arranque #%lu | cuelgues seguidos=%u | modo=%s\n",
                  (unsigned long)bootCount, crashStreak,
                  safeMode ? "SEGURO" : "normal");
    Serial.printf("[cli] eco=%lu (mensajes propios que un vecino repitio) | "
                  "vecinos=%u\n",
                  (unsigned long)st.echoHeard, Mesh.neighborCount(millis()));
    // Los CINCO sumandos de txDropped, y solo esos. "canal" (txDropLbt) sale
    // de esta linea: esa trama se transmite igualmente tras agotar los
    // reintentos de escucha, asi que contarla entre los descartes hacia que
    // la suma no cuadrase con txDrop y mandaba a buscar una averia que no
    // existia. Se informa aparte, con el nombre de lo que de verdad es.
    Serial.printf("[cli] descartes: cola=%lu duty=%lu build=%lu radio=%lu "
                  "desalojos=%lu\n",
                  (unsigned long)st.txDropQueue, (unsigned long)st.txDropDuty,
                  (unsigned long)st.txDropBuild, (unsigned long)st.txDropRadio,
                  (unsigned long)st.txEvicted);
    Serial.printf("[cli] canal ocupado al emitir (se emitio igual): %lu\n",
                  (unsigned long)st.txDropLbt);
    if (Mesh.idsUnsafe() || st.nvsWriteFails) {
        Serial.printf("[cli] *** CONTADORES NO PERSISTIDOS: %lu fallos de NVS. "
                      "La unicidad de msgId NO esta garantizada. ***\n",
                      (unsigned long)st.nvsWriteFails);
    }
    Serial.printf("[cli] robustez: idConflict=%lu versionMix=%lu ajenas=%lu "
                  "dutyOverride=%lu txDrop=%lu reenvios=%lu\n",
                  (unsigned long)st.idConflicts,
                  (unsigned long)frame::versionMismatches(),
                  (unsigned long)st.rxForeign, (unsigned long)st.dutyOverrides,
                  (unsigned long)st.txDropped,
                  (unsigned long)st.rxStale);
    if (Settings.isRole(ROLE_ROUTER)) {
        char net[24];
        Uplink.status(net, sizeof(net));
        Serial.printf("[cli] uplink: %s | cola=%u | enviados=%lu perdidos=%lu"
                      " nocaben=%lu rechazados=%lu\n",
                      net, Uplink.queueDepth(), (unsigned long)Uplink.delivered(),
                      (unsigned long)Uplink.dropped(),
                      (unsigned long)Uplink.tooBig(),
                      (unsigned long)Uplink.rejected());
    }
}


// =====================================================================
// Estado que la pantalla necesita y que vive aqui
// =====================================================================

void updateUiState() {
    Ui.host.batteryPct  = batteryPct;
    Ui.host.batteryMv   = batteryMv;
    Ui.host.crashStreak = crashStreak;
    Ui.host.safeMode    = safeMode;

    uint8_t relayMask = 0;
    for (uint8_t i = 0; i < Settings.camCount(); ++i) {
        if (cams[i].relayActive) relayMask |= (uint8_t)(1u << i);
        if (i < 4) Ui.host.camEventId[i] = cams[i].eventId;
    }
    Ui.host.camRelayMask = relayMask;

    // Parpadeo de actividad: se detecta por el salto de los contadores de
    // la radio, sin tocar la capa fisica.
    static uint32_t prevTx = 0, prevRx = 0;
    if (Radio.txCount != prevTx) { prevTx = Radio.txCount; Ui.noteTx(); }
    if (Radio.rxCount != prevRx) { prevRx = Radio.rxCount; Ui.noteRx(); }

    // Alarma de OTRO nodo: se avisa con un banner, sin cambiar de pantalla.
    // El tecnico puede estar mirando otra cosa a proposito.
    static uint16_t notifiedEvent = 0;
    const LastRx& lr = Mesh.lastRx();
    if (lr.valid && lr.msgType == MSG_FIRE_ALARM && lr.originId != Settings.v.nodeId &&
        lr.eventId != 0 && lr.eventId != notifiedEvent) {
        notifiedEvent = lr.eventId;
        Ui.noteForeignAlarm(lr.originId, 0);
    }
}

// =====================================================================
// setup / loop
// =====================================================================

// Nodo dormido (el collar): este arranque viene del temporizador del deep
// sleep. Lee, envia y vuelve a dormir, sin pantalla ni WiFi ni BLE: la
// configuracion solo se abre con el boton PRG, que es un arranque normal.
bool cicloDormido = false;

void dormir() {
    const uint32_t ciclo = datanode::cicloDormidoS();
    datanode::antesDeDormir();
    Serial.printf("[main] a dormir %lu s. PRG despierta con la ventana de configuracion\n",
                  (unsigned long)ciclo);
    Serial.flush();
    Radio.sleep();
    // Vext apaga pantalla y perifericos (el GPS). El pin se retiene durante
    // el sueno: suelto, el transistor podria quedar a medias.
    digitalWrite(PIN_VEXT_CTRL, VEXT_OFF);
    gpio_hold_en((gpio_num_t)PIN_VEXT_CTRL);
    gpio_deep_sleep_hold_en();
    esp_sleep_enable_timer_wakeup((uint64_t)ciclo * 1000000ULL);
    rtc_gpio_pullup_en((gpio_num_t)PIN_BUTTON);
    esp_sleep_enable_ext0_wakeup((gpio_num_t)PIN_BUTTON, 0);
    esp_deep_sleep_start();
}

void setup() {
    Serial.begin(SERIAL_BAUD);
    resetReason = (uint8_t)esp_reset_reason();
    randomSeed(esp_random());
    delay(300);

    // ------------------------------------------------------------------
    // Contabilidad de arranques y modo seguro.
    //
    // Un nodo que se reinicia en bucle es peor que un nodo caido: parece
    // vivo entre reinicios. Si tres arranques seguidos vienen de un cuelgue
    // (watchdog, panic, brownout), el nodo arranca en MODO SEGURO: solo
    // mesh LoRa, sin WiFi ni consultas ISAPI. Prefiere perder el pixel
    // exacto antes que perder la capacidad de avisar y de repetir.
    //
    // El contador se limpia tras STABLE_UPTIME_MIN minutos en pie.
    // ------------------------------------------------------------------
    bootNvs.begin("boot", false);
    bootCount   = bootNvs.getUInt("count", 0) + 1;
    crashStreak = bootNvs.getUChar("crash", 0);
    bootNvs.putUInt("count", bootCount);

    const bool abnormal = (resetReason == ESP_RST_TASK_WDT ||
                           resetReason == ESP_RST_INT_WDT  ||
                           resetReason == ESP_RST_WDT      ||
                           resetReason == ESP_RST_PANIC    ||
                           resetReason == ESP_RST_BROWNOUT);
    if (abnormal) {
        if (crashStreak < 255) crashStreak++;
        bootNvs.putUChar("crash", crashStreak);
    }
    safeMode = (crashStreak >= 3);

    gpio_hold_dis((gpio_num_t)PIN_VEXT_CTRL);   // retenido si venimos de dormir
    pinMode(PIN_VEXT_CTRL, OUTPUT);
    digitalWrite(PIN_VEXT_CTRL, VEXT_ON);        // alimentar perifericos/OLED
    pinMode(PIN_LED, OUTPUT);
    digitalWrite(PIN_LED, LOW);
    pinMode(PIN_BUTTON, INPUT_PULLUP);

    // Los ajustes van PRIMERO: antes del OLED, y antes de la radio y la malla,
    // que ya los usan. DisplayUI::begin() lee Settings.v.contrast y llama a
    // applyRolePage(), que necesita el rol de NVS. Con el orden invertido -- que
    // es como estaba -- el objeto Settings seguia a cero, asi que initialized()
    // era falso y TODOS los nodos, tambien los ya provisionados, arrancaban con
    // la pagina "ALTA" en el hueco de rol y al contraste mas bajo. Los dos
    // comentarios de display_ui.cpp exigen este orden y avisan de que el fallo
    // ya habia ocurrido una vez: habia vuelto.
    Settings.begin();
    cicloDormido = Settings.initialized() &&
                   esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_TIMER;

    if (!cicloDormido) {
        Ui.begin();
        Ui.beginButton();
    }
    Ui.host.resetReason = resetReason;
    Ui.host.bootCount   = bootCount;
    Ui.host.crashStreak = crashStreak;
    Ui.host.safeMode    = safeMode;
    if (!cicloDormido) Ui.splash();

    // Se configuran los CUATRO pines de rele, no solo los cableados: son
    // entradas con pull-up, asi que no cuesta nada, y un nodo que se enrole
    // luego como camara con cuatro camaras las tiene ya listas.
    //
    // Con CAMERA_ACTIVE_LOW y pull-up, un pin sin nada conectado lee HIGH =
    // sin alarma: es a prueba de fallos, y por eso un rol equivocado no puede
    // inventarse un incendio.
    for (uint8_t i = 0; i < CAMERA_COUNT; ++i) {
        pinMode(CAMERA_PINS[i], INPUT_PULLUP);
    }

    // ---------------------------------------------------------------
    // Un nodo SIN INICIALIZAR queda EN ESPERA: no enciende la radio, no se
    // une a ninguna red y no arranca la criptografia. Solo levanta la via de
    // configuracion (WiFi/BLE) para poder ser enrolado.
    //
    // No es solo prudencia operativa: meshKey() devuelve nullptr cuando no hay
    // clave en NVS, asi que llamar a mesh_crypto::begin() aqui seria
    // desreferenciar un puntero nulo. Y aunque no lo fuera, emitir sin clave
    // significaria emitir en claro o con una clave de ceros.
    //
    // Lo que se gana ademas: sin emision no hay nodeType viajando que los
    // vecinos puedan fichar mal, ni msgId consumidos que puedan colisionar al
    // enrolar. Ver docs/firmware-unico-diseno.md.
    // ---------------------------------------------------------------
    const bool enServicio = Settings.initialized();

    Serial.printf("\n[main] RCR | %s-%d | reset=%u | arranque #%lu\n",
                  Settings.roleName(), Settings.v.nodeId, resetReason,
                  (unsigned long)bootCount);

    if (!enServicio) {
        Serial.println("[main] ==================================================");
        Serial.println("[main]  NODO SIN INICIALIZAR");
        Serial.printf("[main]  codigo para la app: %s\n", Settings.enrollCode());
        Serial.println("[main]  la radio LoRa queda APAGADA hasta enrolarlo");
        Serial.println("[main] ==================================================");
    } else {
        mesh_crypto::begin(Settings.meshKey());
    }
    if (safeMode) {
        Serial.printf("[main] *** MODO SEGURO: %u cuelgues seguidos. Solo mesh "
                      "LoRa, sin WiFi ni ISAPI ***\n", crashStreak);
    }

    if (enServicio) {
        if (!Radio.begin()) {
            Serial.println("[main] ERROR: radio SX1262 no responde");
            for (;;) {
                digitalWrite(PIN_LED, !digitalRead(PIN_LED));
                delay(200);
            }
        }
        Mesh.begin();
        Settings.applyLive();     // potencia de radio segun los ajustes
    }

    // Ficha de instalacion (posicion y calibracion) y enlace con el movil
    // Un unico dueno del arranque de la red, para los TRES roles. Antes lo
    // hacian uplink (routers) y camera_link (camaras) cada uno por su
    // cuenta, asi que en un repetidor el WiFi no se levantaba nunca aunque
    // el modo configurado dijera cliente, y en una camara sin IPs de camara
    // tampoco, porque su begin() salia antes de llegar ahi.
    NodeInfo.begin();

    // cfglink::begin() va ANTES de applyNetwork(): es el UNICO sitio que
    // deriva la clave del punto de acceso (setDerivedApPass). Con el orden
    // invertido, un nodo guardado en modo AP levantaba su punto de acceso con
    // la clave derivada todavia vacia, y softAP() con clave vacia crea una red
    // ABIERTA. En un nodo ya provisionado eso deja al aire la superficie de
    // configuracion de un equipo que lleva en NVS la clave de malla, el WiFi,
    // el token de ingesta y las credenciales de las camaras.
    //
    // No tiene dependencias de red: solo deriva claves y escribe por Serial.
    cfglink::begin();

    // En un ciclo del nodo dormido no hay red: solo la malla LoRa
    if (!cicloDormido) {
        Settings.applyNetwork();
        remote::begin();
    }

    // isRole() ya exige initialized(), asi que un nodo en espera no arranca
    // ninguno de los dos.
    if (Settings.isRole(ROLE_ROUTER)) {
        Mesh.setUplink(onUplink);
        Uplink.begin();
    }
    if (Settings.isRole(ROLE_CAMERA) && !safeMode && !cicloDormido) {
        // CameraLink::begin() no tiene guarda de reentrada: crea dos colas y
        // lanza la tarea "isapi" sin comprobar si ya existen. Por eso el
        // cambio de rol exige REINICIO en lugar de arrancarse en caliente.
        Camera.begin();
    }

    // Nodo de datos: canales Modbus por RS-485 y volcado de MSG_DATA
    datanode::begin(cicloDormido);

    sampleBattery();
    // Primer latido a los ~15 s: da senal de vida inmediata al encender dos
    // nodos, en lugar de cinco minutos de silencio que parecen una averia.
    nextTelemetry = millis() + TELEMETRY_FIRST_MS + random(0, 3000);
    // Y el descubrimiento de vecinos arranca en 3 s
    nextHello = millis() + HELLO_FAST_1 + random(0, 800);
    // Watchdog: a partir de aqui, si el bucle no vuelve a pasar por
    // esp_task_wdt_reset() en WDT_TIMEOUT_S segundos, el nodo se reinicia.
    // El core ya inicializa el TWDT a 5 s; esta llamada lo reconfigura
    // (asi lo documenta el SDK) y suscribe el bucle principal. Si algo de
    // esto falla hay que saberlo: un watchdog que no esta armado da una
    // falsa sensacion de seguridad.
    const esp_err_t wdtInit = esp_task_wdt_init(WDT_TIMEOUT_S, true);
    const esp_err_t wdtAdd  = esp_task_wdt_add(NULL);
    if (wdtInit == ESP_OK && wdtAdd == ESP_OK) {
        Serial.printf("[main] watchdog armado a %u s\n", WDT_TIMEOUT_S);
    } else {
        Serial.printf("[main] AVISO: watchdog NO armado (init=%d add=%d)\n",
                      (int)wdtInit, (int)wdtAdd);
    }
    Serial.println("[main] listo. 'help' para comandos.");
}

void loop() {
    const uint32_t now = millis();

    esp_task_wdt_reset();      // el bucle sigue vivo
    // En espera no hay radio que vigilar ni malla que bombear. La via de
    // configuracion (mas abajo) si corre: es la unica forma de enrolarlo.
    if (!Settings.initialized()) {
        // Tambien en espera: sin esto, Ui.host se quedaba con sus valores por
        // defecto y la pantalla de un nodo pendiente de enrolar mostraba la
        // bateria al 0 % para siempre. No toca la radio -- solo lee
        // contadores y camCount() vale 0 aqui -- asi que es seguro.
        updateUiState();
        Ui.tick(now);
        handleButton();
        handleConsole();
        datanode::loop(now);       // monitor RS-485: prueba de cableado sin alta
        cfghttp::loop(now);
        blelink::loop(now, batteryPct);
        cfglink::loop(now);
        remote::loop(now);
        if ((int32_t)(now - lastBatt) >= 0) {
            lastBatt = now + BATT_SAMPLE_MS;
            sampleBattery();
        }
        return;
    }

    Radio.health(now);         // TX colgada / RX sorda

    if (cicloDormido) {
        // Solo malla, datos y consola. Sin latidos ni HELLO: un collar se ve
        // en la plataforma por sus tramas de datos.
        Mesh.loop();
        datanode::loop(now);
        handleConsole();
        if (digitalRead(PIN_BUTTON) == LOW) {
            // Boton durante el ciclo: reinicio normal, con ventana
            Serial.println("[main] PRG: reinicio con ventana de configuracion");
            datanode::antesDeDormir();
            Serial.flush();
            esp_restart();
        }
        if (datanode::puedeDormir(now)) dormir();
        return;
    }

    Mesh.loop();
    // Despues de Mesh.loop() a proposito: handleFrame llama a la callback de
    // uplink y encola, y este loop es el que entrega.
    if (Settings.isRole(ROLE_ROUTER)) Uplink.loop();
    datanode::loop(now);

    if (Settings.isRole(ROLE_CAMERA) && (int32_t)(now - lastCamScan) >= 0) {
        lastCamScan = now + CAMERA_SCAN_MS;
        scanCameras();
    }

    if ((int32_t)(now - lastBatt) >= 0) {
        lastBatt = now + BATT_SAMPLE_MS;
        sampleBattery();
    }

    // Respuesta de la camara: refina la alarma que ya viaja por la mesh
    if (Settings.isRole(ROLE_CAMERA)) {
    CameraReading rd;
    while (Camera.poll(rd)) {
        if (rd.ok) {
            Serial.printf("[isapi] cam %u ev %u: pixel (%u,%u) %.1f C en %u ms\n",
                          rd.cameraId, rd.eventId, rd.pixelX, rd.pixelY,
                          rd.maxTempDeciC / 10.0f, rd.latencyMs);
            // eventId 0 = consulta de diagnostico pedida desde el menu, no
            // hay ninguna alarma a la que pegarle el pixel.
            // Solo se refina si hay pixel DE VERDAD. Con temperatura pero sin
            // coordenadas, el (0,0) por defecto viajaba con
            // ALARM_FLAG_ENRICHED, o sea sellado como medido, y la plataforma
            // lo usaba para sobreescribir la estimacion por eje optico, que
            // era la buena. Mejor quedarse con el eje optico que cambiarlo por
            // un punto inventado con pinta de medido.
            if (rd.eventId != 0 && rd.hasPixel) {
                Mesh.enrichAlarm(rd.cameraId, rd.eventId, rd.pixelX, rd.pixelY,
                                 rd.maxTempDeciC);
            } else if (rd.eventId != 0) {
                Serial.printf("[isapi] cam %u ev %u: temperatura sin pixel, la "
                              "alerta se queda con el eje optico\n",
                              rd.cameraId, rd.eventId);
            }
            Ui.host.isapiValid    = true;
            Ui.host.isapiCam      = rd.cameraId;
            Ui.host.isapiPixelX   = rd.pixelX;
            Ui.host.isapiPixelY   = rd.pixelY;
            Ui.host.isapiTempDeci = rd.maxTempDeciC;
            Ui.host.isapiLatency  = rd.latencyMs;
            Ui.host.isapiAtMs     = millis();
        } else {
            Serial.printf("[isapi] cam %u ev %u: sin dato, la alerta se queda "
                          "con el eje optico\n", rd.cameraId, rd.eventId);
            // Y se DICE que la camara no contesta, en lugar de dejar a la
            // central esperando un refinamiento que no va a llegar.
            if (rd.eventId != 0) {
                Mesh.markCameraOffline(rd.cameraId, rd.eventId);
            }
        }
    }
    }

    // Anuncio de vecindad: rafaga al principio (3 s, 9 s, 20 s) y despues
    // cada HELLO_INTERVAL_MS. Sin esto, dos nodos recien encendidos tardaban
    // hasta 5 minutos en verse, que era el siguiente latido de telemetria.
    if ((int32_t)(now - nextHello) >= 0) {
        Mesh.sendHello();
        switch (helloStage) {
            case 0:  nextHello = now + (HELLO_FAST_2 - HELLO_FAST_1); break;
            case 1:  nextHello = now + (HELLO_FAST_3 - HELLO_FAST_2); break;
            default: nextHello = now + Settings.v.helloIntervalMs +
                                 random(0, HELLO_JITTER_MS); break;
        }
        if (helloStage < 2) helloStage++;
    }

    if ((int32_t)(now - nextTelemetry) >= 0) {
        nextTelemetry = now + Settings.v.telemetryMs + random(0, TELEMETRY_JITTER_MS);
        sendTelemetry();
    }

    // Uptime suficiente = el problema no se repite: se limpia la racha
    if (!crashCleared && crashStreak > 0 && now > 10UL * 60UL * 1000UL) {
        crashCleared = true;
        crashStreak  = 0;
        bootNvs.putUChar("crash", 0);
        Serial.println("[main] 10 min en pie: racha de cuelgues reiniciada");
    }

    // Informe de la presentacion: quien ha contestado y como nos oye
    if (helloReportAt != 0 && (int32_t)(now - helloReportAt) >= 0) {
        helloReportAt = 0;
        const uint8_t oigo   = Mesh.neighborCount(now);
        const uint8_t me_oyen = Mesh.neighborsHearingMe(now);
        Serial.printf("=== PRESENTACION: oigo a %u, me confirman %u ===\n",
                      oigo, me_oyen);
        Mesh.dumpNeighbors([](const char* s) { Serial.println(s); });
        if (oigo == 0) {
            Serial.println("Nadie. Lanza 'baliza' en otro nodo y mira 'radio'.");
        } else if (me_oyen == 0) {
            Serial.println("Los oyes pero ninguno confirma que te oiga: enlace");
            Serial.println("asimetrico (antena, potencia u obstaculo) o aun no");
            Serial.println("han contestado. Repite 'hola' pasados unos segundos.");
        }
    }

    // Baliza de puesta en marcha
    if (beaconUntil != 0) {
        if ((int32_t)(now - beaconUntil) >= 0) {
            beaconUntil = 0;
            Serial.println("[baliza] fin");
        } else if ((int32_t)(now - beaconNext) >= 0) {
            beaconNext = now + 2000;
            // Mismo criterio que el verbo 'ping': no se anuncia un envio que
            // no ha ocurrido. La baliza es una herramienta de puesta en
            // marcha, y ahi un mensaje falso es peor que ninguno.
            if (Mesh.sendPing()) {
                Serial.printf("[baliza] ping enviado (txCount=%lu)\n",
                              (unsigned long)Radio.txCount);
            } else {
                beaconUntil = 0;
                Serial.println("[baliza] cancelada: no se puede emitir "
                               "(nodo sin inicializar o cola llena)");
            }
        }
    }

    // Enlace de configuracion con el movil: caducidad de sesion, apagado
    // automatico del AP y atencion de peticiones HTTP.
    remote::loop(now);      // caduca el acceso remoto temporizado
    cfglink::loop(now);
    cfghttp::loop(now);
    // El segundo camino al mismo motor de configuracion. Solo levanta la pila
    // cuando Settings.effectiveBleOn() lo pide, y la baja al expirar la
    // ventana de acceso remoto.
    blelink::loop(now, batteryPct);

    handleButton();
    handleConsole();

    updateUiState();
    Ui.tick(now);

    // LED: encendido mientras hay una camara en alarma
    const bool alarmOn = Mesh.alarmMask() != 0;
    if (alarmOn != ledOn) {
        ledOn = alarmOn;
        digitalWrite(PIN_LED, ledOn ? HIGH : LOW);
    }

    // Nodo dormido: acabada la ventana de configuracion, a dormir
    if (datanode::puedeDormir(now)) dormir();
}
