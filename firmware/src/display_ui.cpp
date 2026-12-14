#include "display_ui.h"
#include "config.h"
#include "board_pins.h"
#include "ui_icons.h"
#include "ui_menus.h"
#include "settings.h"
#include "config_link.h"
#include "remote_access.h"
#include "mesh_node.h"
#include "mesh_radio.h"
#include <Arduino.h>
#include <Wire.h>
#include <U8g2lib.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>

// Los dos siempre: con un solo firmware cualquier nodo puede ser camara o
// router sin recompilar.
#include "camera_link.h"
#include "uplink.h"

// Definida en main.cpp: la usa la opcion Baliza del menu Sistema
extern void uiStartBeacon();
extern bool uiToggleBeacon();
extern uint16_t uiRaiseTestAlarm(uint8_t cam);

DisplayUI Ui;

namespace {

// Los pines los fija Wire.begin() en DisplayUI::begin(); pasarlos tambien
// aqui reconfiguraria el bus por detras.
U8G2_SSD1306_128X64_NONAME_F_HW_I2C oled(U8G2_R0, PIN_OLED_RST,
                                         U8X8_PIN_NONE, U8X8_PIN_NONE);

// =====================================================================
// GEOMETRIA
//
// Estructura tomada del interfaz de Meshtastic, que resuelve bien el
// problema de una pantalla diminuta:
//
//   0..10   BANDA superior invertida: identidad | titulo | tiempo en pie
//   12..52  CUERPO
//              normal 5x7: 5 renglones (20, 28, 36, 44, 52), 25 columnas
//              densa  4x6: 6 renglones (18..48 cada 6), 32 columnas
//   53      separador
//   54..63  BARRA DE PESTANAS: 8 iconos de 8x8, el activo en negativo
//
// La barra de pestanas cuesta un renglon de cuerpo y lo vale: sustituye a
// "en que pantalla estoy" por algo que se ve sin leer. Mientras el boton
// esta pulsado, esa franja se usa para decir que va a pasar al soltar.
// =====================================================================
constexpr uint8_t BAND_H     = 11;
constexpr uint8_t BAND_BASE  = 9;
constexpr uint8_t SEP_Y      = 53;
constexpr uint8_t TAB_Y      = 54;
constexpr uint8_t TAB_H      = 10;
constexpr uint8_t TAB_W      = 16;   // 8 pestanas x 16 px = 128
constexpr uint8_t BODY_LINES = 5;
constexpr uint8_t DENSE_LINES = 6;

inline uint8_t lineY(uint8_t i)  { return (uint8_t)(20 + i * 8); }  // 20..52
inline uint8_t denseY(uint8_t i) { return (uint8_t)(18 + i * 6); }  // 18..48

// Auto-retorno: un nodo dejado en el poste no se queda en la pantalla
// peligrosa, y de paso baja la cadencia de refresco.
// Inactividad. Antes eran 90 s y, al cumplirse, la pantalla saltaba a
// ESTADO: mirando un contador un rato, la pantalla se te cambiaba sola. Ahora
// son 3 minutos y NO cambia de pagina: solo cierra el menu y abandona la
// pantalla PRUEBA, que es lo unico que no debe quedarse a la vista sola.
constexpr uint32_t UI_IDLE_MS        = 180000;
constexpr uint32_t UI_REFRESH_ACTIVE = DISPLAY_REFRESH_MS;
constexpr uint32_t UI_REFRESH_IDLE   = 1500;
constexpr uint32_t MODAL_TIMEOUT_MS  = 30000;

// Gestos (ms). El contrato completo esta en display_ui.h
constexpr uint32_t GEST_DEBOUNCE_MS = 20;
constexpr uint32_t GEST_SAMPLE_MS   = 5;
constexpr uint32_t GEST_HOLD_MS     = 3000;   // abre el menu AL CRUZARLO
constexpr uint32_t GEST_STUCK_MS    = 10000;  // por encima: boton aplastado
constexpr uint32_t GEST_BOOT_IGNORE = 800;   // GPIO0 es strapping: al enchufar
                                             // suele estar pulsado
constexpr uint32_t PING_MIN_GAP_MS  = 10000;

// El muestreo de 5 ms solo es cierto si el tick del sistema llega a 200 Hz:
// por debajo, pdMS_TO_TICKS(5) se redondea a CERO y la tarea giraria sin
// ceder nunca el nucleo 0.
static_assert(configTICK_RATE_HZ >= 200,
              "el boton necesita un tick de 200 Hz o mas");

char buf[40];

// --- estado compartido con la tarea del boton (nucleo 0) --------------
enum GestureKind : uint8_t {
    GEST_NONE = 0,
    GEST_TAP,       // un toque: pasa de pantalla, o de opcion en el menu
    GEST_PAIR,      // dos toques seguidos: acepta la opcion marcada
    GEST_HOLD,      // mantenida 3 s: abre el menu, o lo cierra si ya estaba
    GEST_ABORT,     // soltada tarde sin llegar a los 3 s: no hace nada
    GEST_STUCK,     // sigue pulsada pasados 10 s: se avisa y no se actua
    GEST_HOLD_END,  // suelta tras una larga ya emitida: solo se registra
};

const char* gestureName(uint8_t k) {
    switch (k) {
        case GEST_TAP:      return "TOQUE";
        case GEST_PAIR:     return "PAR (aceptar)";
        case GEST_HOLD:     return "LARGA (menu)";
        case GEST_ABORT:    return "anulada";
        case GEST_STUCK:    return "atascada";
        case GEST_HOLD_END: return "fin de larga";
        default:            return "?";
    }
}

// La duracion Y EL INSTANTE viajan EN la cola. El instante lo pone el nucleo
// 0, que es el unico con un reloj que no se para: si el bucle principal llega
// tarde, una decision tardia sigue teniendo la fecha correcta. Antes se
// fechaba con el 'now' de llegada al bucle, que es justo el numero que miente
// cuando el OLED o una consulta a la camara han tenido el bucle parado.
// inMenu se sella en el canto de BAJADA, no al emitir. Es lo que permite
// decidir bien cuando el menu se cierra a mitad del gesto: mantener 3 s para
// cerrar tiene que cerrar, aunque el cierre por inactividad se haya
// adelantado mientras el dedo seguia encima.
struct Gesture { uint8_t kind; uint32_t heldMs; uint32_t atMs; bool inMenu; };

QueueHandle_t g_gestures = nullptr;

// Pulsacion en curso. Se publica con una BANDERA y no con el centinela 0:
// millis() vale 0 de verdad durante un milisegundo cada 49,7 dias, y ese
// milisegundo no puede significar "el boton esta suelto". El orden de
// escritura importa: primero el instante, despues la bandera, para que quien
// vea la bandera en alto encuentre ya el instante bueno.
volatile bool     g_btnDown   = false;
volatile uint32_t g_btnDownAt = 0;

// Espejo de "hay algo que aceptar", que escribe el nucleo 1 al abrir y al
// cerrar el menu. Es el UNICO acoplamiento de la tarea con el estado de la
// UI, y esta acotado a proposito: solo decide si un toque se aplaza, nunca
// cuanto mide. Un valor rancio, como mucho, resuelve un toque como toque en
// lugar de esperar un par; no puede falsear ninguna duracion.
volatile bool     g_pairArmed = false;

// Diagnostico. La cola se llena en silencio con xQueueSend(..., 0), asi que
// hay que contar lo que se cae o "no se pierde ningun gesto" es una promesa
// sin respaldo. Y la tarea se mide a si misma porque comparte el nucleo 0
// con WiFi y BLE, que corren a prioridad 18-23: el momento de mas carga es
// exactamente cuando el tecnico esta tocando el boton con el AP levantado.
volatile uint32_t g_gestLost = 0;
volatile uint32_t g_worstGap = 0;

// Hay un toque en deposito esperando el segundo. Solo se publica para que la
// franja pueda decir la verdad: con deposito abierto, el siguiente toque
// ACEPTA, no mueve.
volatile bool g_pairPend = false;

void emitGesture(uint8_t kind, uint32_t held, uint32_t at, bool inMenu) {
    if (g_gestures == nullptr) return;
    Gesture g{ kind, held, at, inMenu };
    if (xQueueSend(g_gestures, &g, 0) != pdTRUE) g_gestLost++;
}

// ---------------------------------------------------------------------
// LA MAQUINA DE GESTOS, entera y en el nucleo 0
//
//   un toque         -> siguiente pantalla, o siguiente opcion del menu
//   dos toques       -> acepta la opcion marcada (solo dentro del menu)
//   mantener 3 s     -> abre el menu; si ya estaba abierto, lo cierra
//   soltar tarde     -> nada: es la via de escape de un toque no deseado
//
// Tres decisiones que no son obvias:
//
// 1. La larga se emite AL CRUZAR los 3 s, con el dedo todavia encima, y no
//    al soltar. Es el arreglo de RAIZ del bug que motivo esto: con un gesto
//    que solo se resuelve en la suelta, el tecnico tiene que adivinar el
//    intervalo y suelta a ciegas, y el que aguantaba tres segundos caia en
//    "demasiado largo" y no abria nada. Al cruzar, el gesto pasa a ser
//    "manten hasta que aparezca el menu", que no se puede hacer mal.
//
// 2. Eso NO le devuelve a un boton aplastado en una mochila la capacidad de
//    ejecutar acciones, que es la garantia que habia que conservar. La larga
//    esta ENCLAVADA: se emite una sola vez por pulsacion y no se rearma
//    hasta ver el boton suelto. Un boton aplastado abre el menu una vez, el
//    cursor se queda en "Atras", nada emite, y a los 30 s el menu se cierra
//    solo por inactividad. Abrir un menu no es ejecutar una accion.
//
// 3. El par SOLO se espera dentro del menu. Fuera no hay ninguna opcion que
//    aceptar, asi que no hay nada que desambiguar y el toque se resuelve en
//    la suelta con latencia cero: barrer las pantallas no cuesta ni un
//    milisegundo de espera. Dentro del menu un toque se queda en deposito
//    hasta que vence la ventana del par, y eso si cuesta ~320 ms, pero es
//    donde el tecnico esta eligiendo despacio y mirando la pantalla, y
//    ademas queda por debajo de la propia cadencia de refresco del OLED.
// ---------------------------------------------------------------------
void buttonTask(void*) {
    bool     stable   = false;   // estado confirmado
    bool     raw      = false;   // ultima lectura
    bool     armed    = false;   // ver el bloque de armado, mas abajo
    bool     bootDone = false;
    uint32_t rawSince = 0;       // desde cuando se repite esa lectura
    uint32_t downAt   = 0;
    const uint32_t bootAt = millis();
    uint32_t lastSample   = bootAt;

    // Umbrales CONGELADOS al empezar cada pulsacion. La app puede cambiarlos
    // por HTTP en cualquier instante y cfghttp::loop() corre unas lineas
    // antes que la UI: sin congelarlos, una pulsacion en vuelo se mediria
    // con una regla al bajar y con otra al subir.
    uint32_t shortMs = 600, pairMs = 320;

    bool     pend      = false;  // hay un toque en deposito
    uint32_t pendHeld  = 0;
    uint32_t pendUntil = 0;
    bool     fired     = false;  // la larga ya salio en esta pulsacion
    bool     stuck     = false;
    bool     downMenu  = false;  // habia menu abierto al empezar la pulsacion
    bool     warnedJam = false;  // ya se avisado de que no se puede armar

    for (;;) {
        const uint32_t now = millis();

        // Autovigilancia: cuanto ha tardado en volverme a tocar el turno.
        // Es la unica forma de contestar en campo a "cuanto me desaloja el
        // WiFi mientras el tecnico esta con el punto de acceso levantado".
        const uint32_t gap = (uint32_t)(now - lastSample);
        if (gap > g_worstGap) g_worstGap = gap;
        lastSample = now;

        const bool level = (digitalRead(PIN_BUTTON) == LOW);

        if (level != raw) {
            raw = level;
            rawSince = now;
        }

        // GPIO0 es strapping: al enchufar el nodo suele estar pulsado. Se
        // ignora la ventana inicial y, ademas, no se arma la maquina hasta
        // haber visto el boton SUELTO. Sin esto, la pulsacion con la que se
        // enchufa el nodo generaba un gesto al soltarla.
        //
        // El pestillo bootDone no es adorno: la comparacion tiene que ser
        // por DIFERENCIA contra el instante de arranque. Escrita en absoluto
        // ("now < GEST_BOOT_IGNORE", que es como estaba) vuelve a ser cierta
        // durante 800 ms cada 49,7 dias, y dentro se machaca downAt y se
        // baja la bandera: falsearia una pulsacion en curso mes y medio
        // despues de encender el nodo.
        if (!bootDone) {
            if ((uint32_t)(now - bootAt) < GEST_BOOT_IGNORE) {
                stable    = raw;
                downAt    = now;
                g_btnDown = false;
                vTaskDelay(pdMS_TO_TICKS(GEST_SAMPLE_MS));
                continue;
            }
            bootDone = true;
        }
        if (!armed) {
            if (!raw && !stable) armed = true;
            else {
                // Un boton atascado DESDE el arranque no armaba nunca la
                // maquina, y el nodo se quedaba sin ninguna entrada y sin
                // decirlo. Se avisa una sola vez: es la diferencia entre
                // "el boton no va" y "no entiendo por que no responde".
                if (!warnedJam && (uint32_t)(now - bootAt) >= GEST_STUCK_MS) {
                    warnedJam = true;
                    Serial.println("[ui] el boton lleva pulsado desde el "
                                   "arranque: no hay entrada por boton");
                }
                stable    = raw;
                g_btnDown = false;
                vTaskDelay(pdMS_TO_TICKS(GEST_SAMPLE_MS));
                continue;
            }
        }

        // Antirrebote por TIEMPO, no por numero de muestras: no depende de
        // con que regularidad se llegue a muestrear. Un tactil de estos
        // rebota bastante menos de 5 ms, asi que 20 ms de confirmacion no
        // pueden partir un toque en dos y fabricar un par que nadie hizo.
        if (raw != stable && (uint32_t)(now - rawSince) >= GEST_DEBOUNCE_MS) {
            stable = raw;
            if (stable) {
                downAt      = rawSince;      // el instante REAL de la bajada
                g_btnDownAt = rawSince;
                g_btnDown   = true;
                fired    = false;
                stuck    = false;
                shortMs  = Settings.v.gestShortMs;
                pairMs   = Settings.v.gestPairMs;
                // Solo en el PRIMER toque: el segundo toque de un par no
                // debe resellar, o perderia el contexto del par.
                if (!pend) downMenu = g_pairArmed;
            } else {
                const uint32_t held = (uint32_t)(rawSince - downAt);
                g_btnDown = false;

                if (fired) {
                    // La larga ya actuo al cruzar el umbral. La suelta se
                    // registra para poder calibrar cuanto aguanta la gente
                    // de verdad, pero no vuelve a hacer nada.
                    emitGesture(GEST_HOLD_END, held, rawSince, downMenu);
                } else if (held > shortMs) {
                    // La via de escape gana SIEMPRE, incluso con un toque en
                    // deposito, y ese orden importa: al reves, un segundo
                    // toque largo ACEPTABA la opcion marcada, o sea que la
                    // via de escape desaparecia exactamente donde vive lo
                    // peligroso (el cursor sobre "Reiniciar nodo"). Si habia
                    // deposito, el primer toque si contaba: sale como toque.
                    if (pend) {
                        pend = false;
                        g_pairPend = false;
                        emitGesture(GEST_TAP, pendHeld, rawSince, downMenu);
                    }
                    emitGesture(GEST_ABORT, held, rawSince, downMenu);
                } else if (pend) {
                    // Segundo toque del par, corto como el primero.
                    pend = false;
                    g_pairPend = false;
                    emitGesture(GEST_PAIR, held, rawSince, downMenu);
                } else if (g_pairArmed) {
                    pend       = true;
                    pendHeld   = held;
                    pendUntil  = rawSince + pairMs;
                    g_pairPend = true;
                } else {
                    emitGesture(GEST_TAP, held, rawSince, downMenu);
                }
            }
        }

        // Vence la ventana del par: el deposito sale como toque suelto.
        //
        // La condicion mira 'raw' y no solo 'stable': con el dedo YA encima
        // pero dentro de los 20 ms del antirrebote, 'stable' sigue en falso
        // y la ventana seguia venciendo. Eso recortaba el hueco util a
        // pairMs - GEST_DEBOUNCE_MS, o sea que con la opcion de 250 ms un
        // par legitimo a 235 ms salia como dos toques. Ahora el hueco
        // anunciado en el menu es el hueco de verdad.
        if (pend && !raw && !stable && (int32_t)(now - pendUntil) >= 0) {
            pend = false;
            g_pairPend = false;
            emitGesture(GEST_TAP, pendHeld, now, downMenu);
        }

        // La larga, al cruzar. Enclavada con fired: una por pulsacion.
        if (stable && !fired && (uint32_t)(now - downAt) >= GEST_HOLD_MS) {
            fired = true;
            pend  = false;               // el deposito se cae, no se acumula
            g_pairPend = false;
            emitGesture(GEST_HOLD, (uint32_t)(now - downAt), now, downMenu);
        }

        // Techo generoso: 10 s y no 5. Con 5 s, un tecnico al que le han
        // dicho "manten unos tres a cinco segundos" y aguanta cinco y medio
        // veria el aviso justo despues de abrir el menu, y eso reproduce la
        // queja original de forma intermitente, que es mucho peor de
        // diagnosticar. A los 10 s la hipotesis ya no es "alguien
        // manteniendo" sino "boton aplastado". No se cierra el menu: de eso
        // ya se encarga el cierre por inactividad, que es el mecanismo que
        // existe para esto.
        if (stable && !stuck && (uint32_t)(now - downAt) >= GEST_STUCK_MS) {
            stuck = true;
            emitGesture(GEST_STUCK, (uint32_t)(now - downAt), now, downMenu);
        }

        vTaskDelay(pdMS_TO_TICKS(GEST_SAMPLE_MS));
    }
}


// u8g2 no permite consultar la fuente activa, asi que se lleva la cuenta:
// los helpers necesitan poder bajar a 4x6 y RESTAURAR la que hubiera.
const uint8_t* g_font = u8g2_font_5x7_tf;
void useFont(const uint8_t* f) { g_font = f; oled.setFont(f); }

// Los valores son de longitud variable, asi que en lugar de fiarse de una
// cuenta de caracteres hecha a mano se mide la cadena de verdad: si se sale
// de los 128 px se pinta en 4x6. Antes texto mas pequeno que un dato
// cortado a medias, que en depuracion enganaria.
void drawFit(uint8_t x, uint8_t y, const char* text) {
    if ((int)x + oled.getStrWidth(text) > 128) {
        oled.setFont(u8g2_font_4x6_tf);
        oled.drawStr(x, y, text);
        oled.setFont(g_font);
    } else {
        oled.drawStr(x, y, text);
    }
}

void putAt(uint8_t x, uint8_t y, const char* text) { drawFit(x, y, text); }

// Par etiqueta/valor: etiqueta pegada a la izquierda, valor a la derecha.
// Es el patron de "0 online / Up: 0m" de Meshtastic y se lee de un barrido.
void pair(uint8_t y, const char* left, const char* right) {
    oled.drawStr(0, y, left);
    const int w = oled.getStrWidth(right);
    oled.drawStr((uint8_t)(w >= 128 ? 0 : 128 - w), y, right);
}

void centered(uint8_t y, const char* text) {
    const int w = oled.getStrWidth(text);
    oled.drawStr((uint8_t)(w >= 128 ? 0 : (128 - w) / 2), y, text);
}

void drawBar(uint8_t x, uint8_t y, uint8_t w, uint8_t h, uint8_t pct) {
    if (pct > 100) pct = 100;
    oled.drawFrame(x, y, w, h);
    const uint8_t inner = (uint8_t)((w - 2) * pct / 100);
    if (inner) oled.drawBox((uint8_t)(x + 1), (uint8_t)(y + 1), inner, (uint8_t)(h - 2));
}

// Barra con etiqueta y valor, al estilo "ChUtil: [====] 2%"
void labeledBar(uint8_t y, const char* label, uint8_t pct, const char* value) {
    oled.drawStr(0, y, label);
    drawBar(38, (uint8_t)(y - 6), 62, 7, pct);
    const int w = oled.getStrWidth(value);
    oled.drawStr((uint8_t)(w >= 26 ? 102 : 128 - w), y, value);
}

// Contador compacto: 128 px no dan para 10 digitos, y en campo "1234k" dice
// lo mismo que "1234567" y deja sitio a la etiqueta.
const char* n2s(uint32_t v) {
    static char pool[6][8];
    static uint8_t idx = 0;
    char* out = pool[idx];
    idx = (uint8_t)((idx + 1) % 6);
    if (v < 100000UL)         snprintf(out, 8, "%lu",  (unsigned long)v);
    else if (v < 100000000UL) snprintf(out, 8, "%luk", (unsigned long)(v / 1000UL));
    else                      snprintf(out, 8, "%luM", (unsigned long)(v / 1000000UL));
    return out;
}

// Antiguedad en pocos caracteres. Distingue "nunca" de "hace 0 s": un nodo
// que jamas recibio un ACK no puede mostrar "0 s", que se lee como "ahora
// mismo" y es el diagnostico contrario.
const char* agoShort(uint32_t thenMs, uint32_t now) {
    static char pool[4][8];
    static uint8_t idx = 0;
    char* out = pool[idx];
    idx = (uint8_t)((idx + 1) & 3);
    if (thenMs == 0) { snprintf(out, 8, "nunca"); return out; }
    const uint32_t s = (uint32_t)(now - thenMs) / 1000UL;
    if (s < 100)        snprintf(out, 8, "%lus", (unsigned long)s);
    else if (s < 6000)  snprintf(out, 8, "%lum", (unsigned long)(s / 60UL));
    else if (s < 86400) snprintf(out, 8, "%luh", (unsigned long)(s / 3600UL));
    else                snprintf(out, 8, "+%lud", (unsigned long)(s / 86400UL));
    return out;
}

// Anade "etiqueta+valor" solo si el valor no es cero: una fila de ceros es
// ruido, y en 128 px lo que no ha pasado no ocupa sitio.
size_t appendIfSet(char* out, size_t cap, size_t len, const char* label, uint32_t v) {
    if (v == 0 || len + 8 >= cap) return len;
    return len + (size_t)snprintf(out + len, cap - len, "%s%s%s",
                                  len ? " " : "", label, n2s(v));
}

void drawSignalBars(uint8_t x, uint8_t baseY, float rssi) {
    static const int8_t TH[5] = { -110, -103, -96, -89, -82 };
    for (uint8_t i = 0; i < 5; ++i) {
        const uint8_t h  = (uint8_t)(3 + i * 2);
        const uint8_t bx = (uint8_t)(x + i * 8);
        if (rssi >= (float)TH[i]) oled.drawBox(bx, (uint8_t)(baseY - h), 6, h);
        else                      oled.drawFrame(bx, (uint8_t)(baseY - 2), 6, 2);
    }
}

// Cifra dominante. Las fuentes _tn solo tienen digitos, '-' y '.': las
// letras (dBm, C, %) van aparte con la 7x13B.
void drawBigNumber(uint8_t x, uint8_t baseY, const char* digits) {
    useFont(u8g2_font_logisoso18_tn);
    oled.drawStr(x, baseY, digits);
    useFont(u8g2_font_5x7_tf);
}

void drawMedium(uint8_t x, uint8_t baseY, const char* text) {
    useFont(u8g2_font_7x13B_tf);
    oled.drawStr(x, baseY, text);
    useFont(u8g2_font_5x7_tf);
}

const char* resetName(uint8_t r) {
    switch (r) {
        case ESP_RST_POWERON:   return "power";
        case ESP_RST_SW:        return "sw";
        case ESP_RST_PANIC:     return "PANIC";
        case ESP_RST_TASK_WDT:  return "WDT";
        case ESP_RST_INT_WDT:   return "INTWDT";
        case ESP_RST_WDT:       return "WDTo";
        case ESP_RST_BROWNOUT:  return "BROWN";
        case ESP_RST_DEEPSLEEP: return "sleep";
        default:                return "otro";
    }
}

// Etiqueta de 3 letras del problema mas grave, para la banda superior. El
// orden es el de gravedad: lo que sale es lo que hay que atender primero.
const char* alertTag(uint32_t now) {
    if (Mesh.alarmMask() != 0)             return "ALM";
    if (Ui.host.safeMode)                  return "SEG";
    if (remote::active() != remote::IF_NONE) return "NET";
    if (Mesh.stats().idConflicts != 0)     return "!ID";
    if (!Mesh.lastRx().valid)              return "SOR";
    if (Mesh.duty().remainingMs(now) == 0) return "AIR";
    return nullptr;
}

// =====================================================================
// PANTALLAS
// =====================================================================

// --- 1. ESTADO: la pantalla de reposo, al estilo de la home de Meshtastic
void pageEstado(uint32_t now) {
    snprintf(buf, sizeof(buf), "%u vecinos", Mesh.neighborCount(now));
    char right[16];
    snprintf(right, sizeof(right), "me oyen %u", Mesh.neighborsHearingMe(now));
    pair(lineY(0), buf, right);

    const uint16_t permille = Mesh.duty().usedPermille(now);
    snprintf(buf, sizeof(buf), "%u.%u%%", permille / 10, permille % 10);
    labeledBar(lineY(1), "Aire:", (uint8_t)(permille / 10), buf);

    snprintf(buf, sizeof(buf), "%u%%", Ui.host.batteryPct);
    labeledBar(lineY(2), "Bat:", Ui.host.batteryPct, buf);

    snprintf(buf, sizeof(buf), "%s", Settings.displayName());
    centered(lineY(3), buf);

    // Una sola frase, por prioridad. Nunca una lista de numeros.
    const uint8_t mask = Mesh.alarmMask();
    if (mask) {
        snprintf(buf, sizeof(buf), "ALARMA cam%s%s%s%s",
                 (mask & 1) ? " 1" : "", (mask & 2) ? " 2" : "",
                 (mask & 4) ? " 3" : "", (mask & 8) ? " 4" : "");
    } else if (remote::active() != remote::IF_NONE) {
        // Que hay una interfaz abierta y cuanto le queda: es consumo y es
        // superficie expuesta, tiene que verse sin buscarlo.
        const uint32_t s = remote::leftS(now);
        snprintf(buf, sizeof(buf), "%s %lu:%02lu",
                 remote::ifaceName(remote::active()),
                 (unsigned long)(s / 60), (unsigned long)(s % 60));
    } else if (Ui.host.safeMode) {
        snprintf(buf, sizeof(buf), "MODO SEGURO: sin ISAPI");
    } else if (Mesh.stats().idConflicts != 0) {
        snprintf(buf, sizeof(buf), "ID DUPLICADO en la red");
    } else if (!Mesh.lastRx().valid) {
        snprintf(buf, sizeof(buf), "SIN RADIO desde arranque");
    } else if (Mesh.duty().remainingMs(now) == 0) {
        snprintf(buf, sizeof(buf), "SOLO EMERGENCIAS");
    } else {
        snprintf(buf, sizeof(buf), "%u mV  ult RX %s", Ui.host.batteryMv,
                 agoShort(Mesh.lastRx().atMs, now));
    }
    centered(lineY(4), buf);
}

// --- 2. ENLACE: la pantalla de la caminata de cobertura ---------------
void pageEnlace(uint32_t now) {
    const LastRx& lr = Mesh.lastRx();

    if (!lr.valid) {
        drawMedium(0, 30, "SIN RADIO");
        // rxCount subiendo con rxValid a 0 = hay RF, pero de otra red o con
        // MIC invalido. Es un diagnostico completamente distinto.
        snprintf(buf, sizeof(buf), "fis rx%s err%s %s", n2s(Radio.rxCount),
                 n2s(Radio.rxErrors), agoShort(Radio.lastRxMs(), now));
        putAt(0, lineY(4), buf);
        return;
    }

    snprintf(buf, sizeof(buf), "%d", (int)lr.rssi);
    drawBigNumber(0, 34, buf);
    putAt(42, 34, "dBm");
    drawSignalBars(70, 34, lr.rssi);

    snprintf(buf, sizeof(buf), "SNR %.1f", lr.snr);
    char right[16];
    snprintf(right, sizeof(right), "ECO %s", n2s(Mesh.stats().echoHeard));
    pair(lineY(3), buf, right);

    snprintf(buf, sizeof(buf), "via n%u h%u %s %s", lr.lastRelay, lr.hops,
             agoShort(lr.atMs, now), frame::msgTypeName(lr.msgType));
    putAt(0, lineY(4), buf);
}

// --- 3. VECINOS: rejilla densa, posicion fija por slot ----------------
void pageVecinos(uint32_t now) {
    useFont(u8g2_font_4x6_tf);
    // ELL = con que RSSI dice EL VECINO que nos oye (lo publica en su HELLO).
    // Un enlace puede ser bueno de ida y malo de vuelta: es la columna que
    // decide de verdad si el poste esta bien puesto.
    snprintf(buf, sizeof(buf), "OYE %u/%u", Mesh.neighborsHearingMe(now),
             Mesh.neighborCount(now));
    oled.drawStr(0, denseY(0), buf);
    oled.drawStr(44, denseY(0), "yo   MEJ  PEO  ELL HACE");

    uint8_t line = 1;
    for (uint8_t i = 0; i < MeshNode::neighborSlots() && line < DENSE_LINES; ++i) {
        const Neighbor& nb = Mesh.neighborSlot(i);
        if (!nb.valid) continue;
        const uint8_t y = denseY(line++);
        const bool alive = Mesh.neighborAlive(i, now);
        char rev[6];
        if (nb.theyHearMe) snprintf(rev, sizeof(rev), "%d", (int)nb.reverseRssi);
        else               snprintf(rev, sizeof(rev), "--");
        snprintf(buf, sizeof(buf), "%cn%-3u %4d %4d %4d %4s %4s",
                 alive ? ' ' : 'X', nb.nodeId, (int)nb.rssi, (int)nb.bestRssi,
                 (int)nb.worstRssi, rev, agoShort(nb.lastSeenMs, now));
        if (!alive) {
            oled.drawBox(0, (uint8_t)(y - 5), 128, 6);
            oled.setDrawColor(0);
            oled.drawStr(0, y, buf);
            oled.setDrawColor(1);
        } else {
            oled.drawStr(0, y, buf);
        }
    }
    if (line == 1) {
        useFont(u8g2_font_5x7_tf);
        centered(lineY(2), "ningun vecino todavia");
        centered(lineY(3), "menu > Presentarse");
    }
    useFont(u8g2_font_5x7_tf);
}

// --- 4. ALARMAS: evento en curso y camino de vuelta del ACK -----------
void pageAlarmas(uint32_t now) {
    snprintf(buf, sizeof(buf), "%u", Mesh.pendingAlarms());
    drawBigNumber(0, 36, buf);
    putAt(20, 26, "pendientes");
    snprintf(buf, sizeof(buf), "ACK %s", n2s(Mesh.stats().alarmsAcked));
    putAt(20, 36, buf);

    // Cajas de camara: lo mismo que enciende el LED del nodo
    const uint8_t mask = Mesh.alarmMask();
    for (uint8_t i = 0; i < 4; ++i) {
        const uint8_t x = (uint8_t)(84 + i * 11);
        if (mask & (1u << i)) oled.drawBox(x, 26, 9, 10);
        else                  oled.drawFrame(x, 26, 9, 10);
    }

    // Reintentos altos con ACK bajo = camino de vuelta del ACK roto
    snprintf(buf, sizeof(buf), "reint %s", n2s(Mesh.stats().alarmRetries));
    char right[16];
    snprintf(right, sizeof(right), "ACK %s", agoShort(Mesh.lastAckMs(), now));
    pair(lineY(3), buf, right);

    const PendingView pv = Mesh.pendingSlot(0);
    if (pv.used) {
        const uint32_t inS = ((int32_t)(pv.nextAt - now) > 0)
                                 ? (uint32_t)(pv.nextAt - now) / 1000UL : 0;
        snprintf(buf, sizeof(buf), "ev%u int%u en %lus", pv.eventId, pv.attempts,
                 (unsigned long)inS);
    } else {
        snprintf(buf, sizeof(buf), "sin alarmas pendientes");
    }
    putAt(0, lineY(4), buf);
}

// --- 5a. CAMARA -------------------------------------------------------
void pageCamara(uint32_t now) {
    (void)now;
    if (Ui.host.isapiValid) {
        const int t = Ui.host.isapiTempDeci;
        snprintf(buf, sizeof(buf), "%d.%d", t / 10, (t < 0 ? -t : t) % 10);
        drawBigNumber(0, 34, buf);
        drawMedium(54, 34, "C");
        snprintf(buf, sizeof(buf), "px %u,%u", Ui.host.isapiPixelX,
                 Ui.host.isapiPixelY);
        putAt(72, 26, buf);
        snprintf(buf, sizeof(buf), "%u ms", Ui.host.isapiLatency);
        putAt(72, 34, buf);
    } else {
        drawMedium(0, 32, "-- C");
        putAt(48, 32, "sin lectura");
    }

    // Tres estados por camara: ha contestado / configurada y muda / no esta
    for (uint8_t i = 0; i < 4; ++i) {
        const uint8_t x = (uint8_t)(i * 11);
        if (Camera.onlineMask() & (1u << i))          oled.drawBox(x, 38, 9, 8);
        else if (Camera.configured((uint8_t)(i + 1))) oled.drawFrame(x, 38, 9, 8);
    }
    snprintf(buf, sizeof(buf), "ok%s er%s", n2s(Camera.okCount()),
             n2s(Camera.failCount()));
    putAt(50, lineY(3), buf);

    if (Ui.host.safeMode) {
        putAt(0, lineY(4), "MODO SEGURO: sin ISAPI");
    } else {
        char st[26];
        Camera.status(st, sizeof(st));
        putAt(0, lineY(4), st);
    }
}
// --- 5b. MALLA. Justifica que el poste este ahi -----------------------
void pageMalla(uint32_t now) {
    const MeshStats& st = Mesh.stats();
    drawBigNumber(0, 34, n2s(st.relayed));
    putAt(50, 26, "repetidas");
    snprintf(buf, sizeof(buf), "supr %s", n2s(st.relaySuppressed));
    putAt(50, 36, buf);

    const size_t used = Mesh.dedup().used(now);
    const size_t cap  = Mesh.dedup().capacity();
    snprintf(buf, sizeof(buf), "%u/%u", (unsigned)used, (unsigned)cap);
    labeledBar(lineY(3), "Tabla:", cap ? (uint8_t)(used * 100 / cap) : 0, buf);

    snprintf(buf, sizeof(buf), "ttl%s dup%s aje%s", n2s(st.ttlExpired),
             n2s(st.dupDropped), n2s(st.rxForeign));
    putAt(0, lineY(4), buf);
}
// --- 5c. INTERNET -----------------------------------------------------
void pageInternet(uint32_t now) {
    char st[26];
    Uplink.status(st, sizeof(st));
    char right[16];
    snprintf(right, sizeof(right), "%d dBm", Uplink.wifiRssi());
    pair(lineY(0), st, right);
    // Por que enlace se esta saliendo, y cuantas veces ha conmutado: es lo
    // que dice si la red esta aguantando por el principal o por el respaldo.
    snprintf(buf, sizeof(buf), "L%u %s", Uplink.activeLink() + 1, Uplink.linkName());
    char sw[12];
    snprintf(sw, sizeof(sw), "sw%s", n2s(Uplink.linkSwitches()));
    pair(lineY(1), buf, sw);

    snprintf(buf, sizeof(buf), "%u/%u", Uplink.queueDepth(), UPLINK_QUEUE_SLOTS);
    labeledBar(lineY(2), "Cola:",
               (uint8_t)((uint32_t)Uplink.queueDepth() * 100UL / UPLINK_QUEUE_SLOTS),
               buf);

    const uint32_t oldest = Uplink.oldestQueuedMs(now);
    if (oldest > 0) snprintf(buf, sizeof(buf), "mas viejo %lus",
                             (unsigned long)(oldest / 1000UL));
    else            snprintf(buf, sizeof(buf), "rec%u sin red %lus",
                             Uplink.reconnects(),
                             (unsigned long)(Uplink.offlineMs(now) / 1000UL));
    putAt(0, lineY(3), buf);

    snprintf(buf, sizeof(buf), "sub%s perd%s red%s", n2s(Uplink.delivered()),
             n2s(Uplink.dropped()), n2s(Mesh.stats().uplinked));
    putAt(0, lineY(4), buf);
}

// --- 6. AIRE: por que un nodo se calla --------------------------------
void pageAire(uint32_t now) {
    DutyCycleGuard& d = Mesh.duty();
    const uint16_t permille = d.usedPermille(now);
    const uint32_t used   = d.usedMsLastHour(now);
    const uint32_t budget = d.budgetMs();
    const uint8_t  pct    = budget ? (uint8_t)(used * 100UL / budget) : 0;

    snprintf(buf, sizeof(buf), "%u.%u", permille / 10, permille % 10);
    drawBigNumber(0, 34, buf);
    drawMedium(48, 34, "%");

    snprintf(buf, sizeof(buf), "%u s", d.remainingSeconds(now));
    putAt(72, 26, "quedan");
    putAt(72, 34, buf);

    snprintf(buf, sizeof(buf), "%u%%", pct);
    labeledBar(lineY(3), "Cupo:", pct, buf);

    // cQ/cD/cL: cola llena, sin presupuesto, canal ocupado. Solo se listan
    // los que han pasado de verdad.
    const MeshStats& st = Mesh.stats();
    size_t n = 0;
    buf[0] = 0;
    n = appendIfSet(buf, sizeof(buf), n, "fuera", st.dutyOverrides);
    n = appendIfSet(buf, sizeof(buf), n, "cQ",    st.txDropQueue);
    n = appendIfSet(buf, sizeof(buf), n, "cD",    st.txDropDuty);
    n = appendIfSet(buf, sizeof(buf), n, "cL",    st.txDropLbt);
    if (n == 0) snprintf(buf, sizeof(buf), "sin descartes  cola %u",
                         Mesh.queueDepth());
    putAt(0, lineY(4), buf);
}

// --- 7. SISTEMA: salud del nodo ---------------------------------------
void pageSistema(uint32_t now) {
    if (Ui.host.safeMode) {
        drawMedium(0, 26, "MODO SEGURO");
        putAt(0, 34, "sin WiFi ni ISAPI");
    } else if (Ui.host.crashStreak > 0) {
        snprintf(buf, sizeof(buf), "%u", Ui.host.crashStreak);
        drawBigNumber(0, 34, buf);
        putAt(26, 26, "cuelgues");
        putAt(26, 34, "seguidos");
    } else {
        drawBigNumber(0, 34, n2s(Ui.host.bootCount));
        putAt(40, 26, "arranques");
        snprintf(buf, sizeof(buf), "%s RX%s", resetName(Ui.host.resetReason),
                 agoShort(Radio.lastRxMs(), now));
        putAt(40, 34, buf);
    }

    useFont(u8g2_font_4x6_tf);
    // Dos datos por linea y no cinco: con los peores valores posibles, cinco
    // no caben en las 32 columnas de la 4x6 y se cortarian.
    snprintf(buf, sizeof(buf), "red %s [%s]",
             Settings.v.netName[0] ? Settings.v.netName : "compilacion",
             Settings.netFingerprint());
    oled.drawStr(0, denseY(4), buf);
    snprintf(buf, sizeof(buf), "RAM %lu/%luKB  v%u ep%u",
             (unsigned long)(ESP.getFreeHeap() / 1024),
             (unsigned long)(esp_get_minimum_free_heap_size() / 1024),
             RCR_VERSION, Mesh.epoch());
    oled.drawStr(0, denseY(5), buf);
    useFont(u8g2_font_5x7_tf);

    // Ultima linea: SOLO las incidencias que han ocurrido. Cualquiera de
    // estas distinta de cero es hardware o provisionamiento, no
    // propagacion: son averias de otra familia.
    const MeshStats& st = Mesh.stats();
    size_t k = 0;
    buf[0] = 0;
    k = appendIfSet(buf, sizeof(buf), k, "tmo", Radio.txTimeouts);
    k = appendIfSet(buf, sizeof(buf), k, "rea", Radio.rxRearms);
    k = appendIfSet(buf, sizeof(buf), k, "rei", Radio.radioReinits);
    k = appendIfSet(buf, sizeof(buf), k, "idc", st.idConflicts);
    k = appendIfSet(buf, sizeof(buf), k, "ver", frame::versionMismatches());
    if (k == 0) snprintf(buf, sizeof(buf), "sin incidencias");
    putAt(0, lineY(4), buf);
}

// --- 8. PRUEBA: la unica pantalla que puede emitir una alarma ---------
void pagePrueba(uint32_t now) {
    centered(lineY(0), "PRUEBAS DE CAMPO");
    centered(lineY(1), "larga = abrir menu");

    const bool cabe = Mesh.duty().allows(
        DutyCycleGuard::airtimeMs(sizeof(MeshHeader) + sizeof(FireAlarmPayload) +
                                  RCR_MIC_LEN), now);
    snprintf(buf, sizeof(buf), "aire %us  cabe:%c",
             Mesh.duty().remainingSeconds(now), cabe ? 'S' : 'N');
    centered(lineY(3), buf);
    centered(lineY(4), "la alarma es SIMULADA");
}

// =====================================================================
// ACCIONES (pulsacion de 0.6 a 2.5 s, resuelta AL SOLTAR)
// =====================================================================
void actionPing(uint32_t now) {
    // Dos guardas: cadencia y presupuesto. Un ping que muere en un
    // txDropped silencioso es peor que no lanzarlo.
    if (Ui.pingTooSoon(now)) {
        Ui.banner("espera", "1 ping cada 10 s", 1200);
        return;
    }
    if (!Mesh.duty().allows(
            DutyCycleGuard::airtimeMs(sizeof(MeshHeader) + sizeof(PingPayload) +
                                      RCR_MIC_LEN), now)) {
        Ui.banner("SIN AIRE", "no se emite", 1800);
        return;
    }
    Mesh.sendPing();
    Ui.banner("PING enviado", "mira el RSSI aqui", 1500);
}

// Presentacion bajo demanda: emite un HELLO pidiendo respuesta. En uno o dos
// segundos la columna ELL se rellena con el RSSI al que cada vecino nos
// recibe. Es el gesto de "conectar" un nodo nuevo al llegar al monte.
void actionSolicitHello(uint32_t now) {
    (void)now;
    if (Mesh.sendHello(true)) {
        Ui.banner("PRESENTANDOSE", "mira la columna ELL", 2000);
    } else {
        Ui.banner("no se pudo emitir", "sin aire o cola llena", 1800);
    }
    Serial.println("[ui] presentacion enviada (HELLO con peticion de respuesta)");
}

void actionRearme(uint32_t now) {
    (void)now;
    // Tapa un agujero real: un disparo accidental solo se cortaba
    // reiniciando el nodo. MSG_ALARM_CLEAR no es emergencia, respeta el duty
    // cycle y no entra en reintentos: es seguro darle accion directa.
    for (uint8_t i = 0; i < 4; ++i) {
        if (Ui.host.camEventId[i] != 0) {
            Mesh.sendAlarmClear((uint8_t)(i + 1), Ui.host.camEventId[i]);
            snprintf(buf, sizeof(buf), "cam%u ev%u", i + 1, Ui.host.camEventId[i]);
            Ui.banner("REARME enviado", buf, 1800);
            return;
        }
    }
    Ui.banner("sin alarma abierta", "no se toca la radio", 1500);
}

// ASINCRONA. Antes llamaba a Camera.probe(), que es sincrona y podia dejar el
// bucle principal -y con el la malla y los reintentos de alarma- parado varios
// segundos, justo cuando la camara esta apagada o el WiFi caido, que es cuando
// el tecnico pulsa esta opcion. La via asincrona ya existia
// (Camera.request/poll) y la usa el camino de las alarmas: aqui se usa la
// misma y el resultado lo pinta la pantalla CAMARA cuando llega.
void actionProbeCamera(uint32_t now) {
    (void)now;
    const uint8_t cam = Ui.host.isapiNextCam;
    // eventId 0: es una consulta de diagnostico, no enriquece ninguna alarma.
    if (Camera.request(cam, 0)) {
        snprintf(buf, sizeof(buf), "camara %u", cam);
        Ui.banner("consultando...", buf, 1500);
        // Rotar la siguiente camara aqui, igual que hacia la version
        // sincrona: sin esto, repetir la accion consultaba siempre la misma.
        const uint8_t n = Settings.v.cameras ? Settings.v.cameras : 1;
        Ui.host.isapiNextCam = (uint8_t)(cam % n + 1);
    } else {
        Ui.banner("cola de consultas", "llena, reintenta", 1500);
    }
}


// --- 5d. ALTA: el nodo esta SIN INICIALIZAR ---------------------------
//
// No es una pantalla de relleno: es la unica via para poner el nodo en
// servicio. Ensena el codigo que hay que teclear en la app, y lo ensena AQUI
// -en la pantalla del aparato- a proposito: es lo que obliga a estar delante
// del nodo para enrolarlo, en lugar de que baste con estar a distancia de
// radio. Ver docs/firmware-unico-diseno.md.
void pageSinIniciar(uint32_t now) {
    (void)now;
    useFont(u8g2_font_6x13B_tf);
    centered(lineY(0), "SIN INICIALIZAR");
    useFont(u8g2_font_5x7_tf);
    // El mismo codigo es la clave WPA2 del AP del nodo virgen (settings.cpp,
    // applyNetwork): conviene que la pantalla lo diga.
    centered(lineY(1), "codigo app / clave WiFi:");
    useFont(u8g2_font_6x13B_tf);
    centered(lineY(2), Settings.enrollCode());
    useFont(u8g2_font_5x7_tf);
    centered(lineY(3), "radio apagada");
}

// =====================================================================
// Registro de pantallas. Numeracion identica en los cuatro estados: solo el
// hueco 5 cambia, y lo fija el ROL EN EJECUCION.
//
// Por eso el array NO es const: antes el hueco 5 se elegia con #if y el rol
// era de compilacion. Con un solo firmware hay que poder reescribirlo al
// arrancar, y mantener el array del mismo tamano es lo que deja intacta la
// barra de pestanas (y su static_assert de 8 huecos).
// =====================================================================
// La pulsacion larga abre SIEMPRE el menu de la pantalla. Cada pantalla
// aporta su accion propia como primera opcion util; el resto (Configuracion,
// Sistema) es comun y se anade al componer el menu.
struct PageDef {
    const char*    title;
    const uint8_t* icon;
    void (*render)(uint32_t now);
    uint8_t        ownAction;     // ui::ACT_* propio, 0 = ninguno
    const char*    ownLabel;
};

PageDef PAGES[] = {
    { "ESTADO",  ICON_HOME,  pageEstado,   ui::ACT_NONE,       nullptr },
    { "ENLACE",  ICON_LINK,  pageEnlace,   ui::ACT_PING,       "Enviar ping" },
    { "VECINOS", ICON_NODES, pageVecinos,  ui::ACT_HELLO,      "Presentarse" },
    { "ALARMAS", ICON_ALARM, pageAlarmas,  ui::ACT_REARME,     "Rearmar alarma" },
    // Hueco 5: lo reescribe applyRolePage() al arrancar. Este valor es solo
    // el de partida por si alguien lo lee antes.
    { "MALLA",   ICON_CAM,   pageMalla,    ui::ACT_DUMP_DEDUP, "Volcar dedup" },
    { "AIRE",    ICON_AIR,   pageAire,     ui::ACT_NONE,       nullptr },
    { "SISTEMA", ICON_SYS,   pageSistema,  ui::ACT_NONE,       nullptr },
    { "PRUEBA",  ICON_TEST,  pagePrueba,   ui::ACT_TEST_ALARM, "Alarma simulada" },
};

constexpr uint8_t PAGE_ROLE_SLOT = 4;

// Fija el contenido del hueco 5 segun el rol de NVS. Se llama desde
// DisplayUI::begin(), despues de Settings.begin(). No hace falta llamarla en
// caliente: cambiar de rol exige reinicio (CameraLink::begin() no es
// reentrante y el registro de la callback de uplink se hace en setup()).
void applyRolePage() {
    const uint8_t r = Settings.initialized() ? Settings.role() : ROLE_UNSET;
    switch (r) {
        case ROLE_CAMERA:
            PAGES[PAGE_ROLE_SLOT] = { "CAMARA", ICON_CAM, pageCamara,
                                      ui::ACT_ISAPI, "Consultar camara" };
            break;
        case ROLE_REPEATER:
            PAGES[PAGE_ROLE_SLOT] = { "MALLA", ICON_CAM, pageMalla,
                                      ui::ACT_DUMP_DEDUP, "Volcar dedup" };
            break;
        case ROLE_ROUTER:
            PAGES[PAGE_ROLE_SLOT] = { "INTERNET", ICON_CAM, pageInternet,
                                      ui::ACT_NONE, nullptr };
            break;
        default:
            PAGES[PAGE_ROLE_SLOT] = { "ALTA", ICON_SYS, pageSinIniciar,
                                      ui::ACT_NONE, nullptr };
            break;
    }
}

// Ejecuta una accion del menu por su id. Todo pasa por aqui, asi que
// anadir una opcion es anadir una linea en ui_menus.h y un caso aqui.
void runActionId(uint8_t id, uint32_t now) {
    // Un nodo sin inicializar tiene la radio apagada, asi que las acciones que
    // emiten no pueden hacer nada -- y antes CONFIRMABAN exito: "PING enviado"
    // sobre un transceptor que nunca se configuro. Peor aun, la alarma de
    // prueba dejaba _alarmMask puesto y la pagina ESTADO mostraba "ALARMA
    // cam 1" en un nodo que no ha emitido nada y que solo se limpia por el
    // puerto serie. Se corta en el unico punto por el que pasan el menu y el
    // verbo 'accion' de la consola, siguiendo el precedente de ACT_ISAPI.
    if (!Settings.initialized() &&
        (id == ui::ACT_PING || id == ui::ACT_HELLO || id == ui::ACT_REARME ||
         id == ui::ACT_TEST_ALARM || id == ui::ACT_BEACON)) {
        Ui.banner("SIN INICIALIZAR", "radio apagada", 1800);
        return;
    }
    switch (id) {
        case ui::ACT_PING:   actionPing(now); break;
        case ui::ACT_HELLO:  actionSolicitHello(now); break;
        case ui::ACT_REARME: actionRearme(now); break;
        case ui::ACT_ISAPI:
            if (Settings.isRole(ROLE_CAMERA)) actionProbeCamera(now);
            else Ui.banner("no aplica", "este nodo no es CAM", 1500);
            break;
        case ui::ACT_DUMP_NEIGH:
            Serial.printf("-- vecinos (%u activos) --\n",
                          Mesh.neighborCount(now));
            Mesh.dumpNeighbors([](const char* t) { Serial.println(t); });
            Ui.banner("volcado", "por puerto serie", 1200);
            break;
        case ui::ACT_DUMP_DEDUP:
            Serial.println("-- tabla de deduplicacion --");
            Mesh.dedup().dump([](const char* t) { Serial.println(t); });
            Ui.banner("volcado", "por puerto serie", 1200);
            break;
        case ui::ACT_BEACON:
            if (uiToggleBeacon()) {
                Ui.banner("BALIZA 2 min", "pulsa otra vez p/ parar", 2000);
            } else {
                Ui.banner("baliza parada", "", 1500);
            }
            break;
        case ui::ACT_TEST_ALARM: {
            // Por el camino unico, que registra el eventId en cams[]: si no,
            // el rearme desde consola no encuentra nada que rearmar.
            const uint16_t ev = uiRaiseTestAlarm(1);
            Serial.printf("[ui] alarma de PRUEBA emitida (evento %u)\n", ev);
            char det[26];
            snprintf(det, sizeof(det), "evento %u", ev);
            Ui.banner("ALARMA DE PRUEBA", det, 2500);
            break;
        }
        case ui::ACT_APPLY_NET: {
            Settings.applyNetwork();
            char st[26];
            Settings.netStatus(st, sizeof(st));
            Ui.banner("red aplicada", st, 2500);
            break;
        }
        case ui::ACT_OPEN_AP:
        case ui::ACT_OPEN_STA:
        case ui::ACT_OPEN_BLE: {
            const uint8_t iface = (id == ui::ACT_OPEN_AP)  ? remote::IF_AP
                                : (id == ui::ACT_OPEN_STA) ? remote::IF_STA
                                                           : remote::IF_BLE;
            const uint16_t mins = remote::defaultMinutes();
            if (remote::grant(iface, mins, "menu")) {
                char det[26];
                if (iface == remote::IF_AP) {
                    snprintf(det, sizeof(det), "%s", Settings.apSsid());
                } else {
                    snprintf(det, sizeof(det), "%u min", mins);
                }
                Ui.banner(remote::ifaceName(iface), det, 3000);
            } else {
                Ui.banner("no se pudo abrir", "revisa la consola", 2000);
            }
            break;
        }
        case ui::ACT_CLOSE_ACCESS:
            remote::revoke("cerrado desde el menu");
            Ui.banner("accesos cerrados", "vuelve al modo normal", 1800);
            break;
        case ui::ACT_SHOWCODE:
            // Se muestra en la propia pantalla del nodo a proposito: quien
            // tiene acceso fisico al poste puede reflashearlo de todas
            // formas, asi que ocultarselo no protege de nada y si estorba al
            // que va a trabajar.
            //
            // Riesgo residual ASUMIDO, anotado para que sea una decision y no
            // un descuido: esto tambien lo lee quien tenga acceso VISUAL sin
            // acceso fisico (un teleobjetivo desde fuera del vallado). Se
            // acorta la exposicion de 15 s a 8 s: sigue sobrando para
            // teclearlo en el movil y es la mitad de tiempo para fotografiarlo
            // de lejos. Si algun emplazamiento no es de confianza, la salida
            // es ensenar solo una mitad y exigir la otra por el puerto serie,
            // que obliga a abrir la caja.
            Ui.banner(cfglink::pairingCodeHalf(0), cfglink::pairingCodeHalf(1),
                      8000);
            Serial.printf("[ui] codigo de emparejamiento: %s\n",
                          cfglink::pairingCode());
            break;
        case ui::ACT_SAVE:
            Settings.save();
            Ui.banner("guardado", "ajustes en NVS", 1500);
            break;
        case ui::ACT_DEFAULTS:
            Settings.resetTunables();
            Settings.applyLive();
            Ui.banner("valores de fabrica", "recuerda Guardar", 2000);
            break;
        case ui::ACT_FACTORY: {
            // Confirmacion en DOS pasos, con ventana corta. Es la unica
            // accion del menu que destruye la identidad del nodo: dejarla con
            // la misma ergonomia que "cambiar el contraste" seria un hueco de
            // cobertura esperando a ocurrir.
            // El armado se lleva en un flag PROPIO, no en el centinela 0 de
            // armadoHasta. Con el centinela, "(int32_t)(now - 0) < 0" pasa a
            // ser cierto en cuanto millis() supera 0x7FFFFFFF (~24,86 dias en
            // pie), y entonces la PRIMERA activacion borraba el nodo sin pedir
            // confirmacion: la segunda comprobacion se evaporaba justo en el
            // equipo que llevaba mas tiempo en el poste.
            static bool     armado      = false;
            static uint32_t armadoHasta = 0;
            if (armado && (int32_t)(now - armadoHasta) < 0) {
                armado = false;
                Serial.println("[ui] RESET DE FABRICA confirmado desde el menu");
                Ui.banner("BORRANDO TODO", "vuelve a estado virgen", 800);
                Ui.renderNow();
                Settings.factoryReset();   // no vuelve: reinicia
            } else {
                armado      = true;
                armadoHasta = now + 6000;
                Ui.banner("RESET DE FABRICA?", "repite para confirmar", 6000);
            }
            break;
        }
        case ui::ACT_REBOOT:
            Ui.banner("REINICIANDO", "espera unos segundos", 600);
            Ui.renderNow();        // sin esto el cartel no se veia nunca
            Settings.save();
            Serial.println("[ui] reinicio pedido desde el menu");
            delay(300);
            ESP.restart();
            break;
        default: break;
    }
}

constexpr uint8_t PAGE_COUNT = sizeof(PAGES) / sizeof(PAGES[0]);
static_assert(PAGE_COUNT == 8, "La barra de pestanas esta dimensionada para 8");

} // namespace

// =====================================================================
// DisplayUI
// =====================================================================

// OJO al orden de arranque: main.cpp tiene que llamar a Settings.begin()
// ANTES de esto, porque aqui ya se lee Settings.v.contrast. Cuando estaba al
// reves, el OLED arrancaba siempre con el contraste por defecto y el valor
// guardado no se aplicaba hasta el primer cambio de ajuste.
void DisplayUI::begin() {
    if (!DISPLAY_ENABLED) return;
    applyRolePage();   // el hueco 5 depende del rol de NVS

    // Una placa virgen arranca YA en la pagina de alta. Antes arrancaba en
    // ESTADO (_page = 0) y, con la rotacion automatica desactivada de fabrica,
    // el codigo de enrolamiento no se veia hasta pulsar el boton cuatro veces.
    // Todo el modelo de alta depende de que ese codigo este a la vista al
    // encender: es la credencial con la que la app da de alta el nodo.
    if (!Settings.initialized()) _page = PAGE_ROLE_SLOT;
    Wire.begin(PIN_OLED_SDA, PIN_OLED_SCL);
    // Sin timeout, un OLED con el bus tomado bloquea el bucle en cada
    // refresco. 50 ms es de sobra para 128x64 por I2C.
    // 400 kHz en lugar del 100 kHz por defecto de Arduino: el refresco del
    // framebuffer baja de ~98 ms a ~25 ms de bucle bloqueado. Con 98 ms se
    // perdian pulsaciones enteras y se falseaba la duracion de las demas.
    Wire.setClock(400000);
    Wire.setTimeOut(50);
    oled.begin();
    useFont(u8g2_font_5x7_tf);
    oled.setContrast(Settings.v.contrast == 0 ? 60
                     : (Settings.v.contrast == 1 ? 150 : 255));
    _refreshEvery = UI_REFRESH_ACTIVE;
    _lastGesture  = millis();
}

void DisplayUI::splash() {
    if (!DISPLAY_ENABLED) return;
    oled.clearBuffer();
    oled.drawBox(0, 0, 128, BAND_H);
    oled.setDrawColor(0);
    useFont(u8g2_font_6x13B_tf);
    oled.drawStr(2, BAND_BASE, "RCR");
    oled.setDrawColor(1);
    useFont(u8g2_font_5x7_tf);
    snprintf(buf, sizeof(buf), "%s   proto v%u", Settings.displayName(),
             RCR_VERSION);
    oled.drawStr(0, 22, buf);
    // Banda y regimen legal a la vista: en campo es la unica forma de
    // comprobar que el nodo que tienes en la mano lleva lo que crees.
    snprintf(buf, sizeof(buf), "%.3f MHz  SF%d", (double)LORA_FREQ_MHZ, LORA_SF);
    oled.drawStr(0, 32, buf);
    snprintf(buf, sizeof(buf), "duty %d%%  TTL %d", (int)DUTY_CYCLE_PERCENT,
             MESH_DEFAULT_TTL);
    oled.drawStr(0, 42, buf);
    oled.drawStr(0, 52, "1x pasa 2x acepta 3s menu");
    // La barra de pestanas ya desde el arranque, para que se vea el mapa
    for (uint8_t i = 0; i < PAGE_COUNT; ++i) {
        oled.drawXBM((uint8_t)(i * TAB_W + 4), 55, 8, 8, PAGES[i].icon);
    }
    oled.sendBuffer();
}

uint8_t DisplayUI::pageCount() const { return PAGE_COUNT; }
const char* DisplayUI::pageTitle() const { return PAGES[_page % PAGE_COUNT].title; }

bool DisplayUI::pingTooSoon(uint32_t now) {
    if (_lastPingMs != 0 && (uint32_t)(now - _lastPingMs) < PING_MIN_GAP_MS) return true;
    _lastPingMs = now;
    return false;
}

// ---------------------------------------------------------------------
// Navegacion por consola serie: el equivalente del boton, sin el boton.
// Con un solo pulsador no es un lujo: mientras depuras tienes el portatil
// delante, y en un nodo subido a un poste el boton no siempre se alcanza.
// ---------------------------------------------------------------------
void DisplayUI::uiNext() {
    resetIdle(millis());
    if (menuOpen()) menuNext(); else nextPage();
}

void DisplayUI::uiAction() {
    const uint32_t now = millis();
    resetIdle(now);
    if (menuOpen()) menuActivate(now); else runAction(now);
}

// Equivalente por consola de la larga dentro del menu.
void DisplayUI::uiClose() {
    const uint32_t now = millis();
    resetIdle(now);
    if (!menuOpen()) { Serial.println("[ui] el menu ya estaba cerrado"); return; }
    menuCloseAll();
    Serial.println("[ui] menu cerrado");
}

void DisplayUI::uiGoto(uint8_t page) {
    if (page >= PAGE_COUNT) {
        Serial.printf("[ui] solo hay %u pantallas\n", PAGE_COUNT);
        return;
    }
    resetIdle(millis());
    menuCloseAll();
    _page        = page;
    _bannerOn = false;
    _refreshNow = true;
    Serial.printf("[ui] %u/%u %s\n", _page + 1, PAGE_COUNT, pageTitle());
}

void DisplayUI::listPages() const {
    Serial.printf("-- %u pantallas (%s) --\n", PAGE_COUNT, Settings.displayName());
    Serial.println("   1 toque = siguiente | 2 toques = aceptar | 3 s = menu");
    Serial.println("   el menu se abre igual en TODAS las pantallas");
    for (uint8_t i = 0; i < PAGE_COUNT; ++i) {
        // El orden se escribe UNA vez, aqui y en runAction. Antes este
        // listado ponia la accion propia en el segundo puesto y se comia
        // "Acceso remoto": contradecia por consola el cambio que movio la
        // accion que EMITE por radio al ultimo puesto.
        const char* own = PAGES[i].ownLabel ? PAGES[i].ownLabel : "(ninguna)";
        Serial.printf("  %u  %-9s  Atras | Acceso remoto > | Configuracion > | "
                      "Sistema > | %s\n", i + 1, PAGES[i].title, own);
    }
    if (menuOpen()) {
        const uint8_t lv = (uint8_t)(_menuDepth - 1);
        Serial.printf("  menu abierto: %s (opcion %u, nivel %u)\n",
                      ui::MENUS[_menuId[lv]].title, _menuSel[lv], _menuDepth);
    }
}

void DisplayUI::resetIdle(uint32_t now) {
    _lastGesture  = now;
    _refreshEvery = UI_REFRESH_ACTIVE;
}

void DisplayUI::nextPage() {
    _page = (uint8_t)((_page + 1) % PAGE_COUNT);
    _bannerOn = false;
    _refreshNow = true;          // repinta ya: el boton debe responder al instante
    Serial.printf("[ui] %u/%u %s\n", _page + 1, PAGE_COUNT, pageTitle());
}

void DisplayUI::runAction(uint32_t now) {
    // La larga abre SIEMPRE el menu de la pantalla: es la puerta unica a
    // acciones y configuracion, para no tener que recordar que hace la larga
    // en cada sitio.
    const PageDef& p = PAGES[_page % PAGE_COUNT];
    ui::pageMenuClear();
    ui::pageMenuAdd(ui::IT_BACK, "Atras", 0);
    ui::pageMenuAdd(ui::IT_SUBMENU, "Acceso remoto", ui::MENU_ACCESS);
    ui::pageMenuAdd(ui::IT_SUBMENU, "Configuracion", ui::MENU_CONFIG);
    ui::pageMenuAdd(ui::IT_SUBMENU, "Sistema", ui::MENU_SYSTEM);
    // La accion propia va la ULTIMA, y no pegada a "Atras" como estaba. Las
    // acciones propias EMITEN por radio (ping, HELLO, alarma de prueba) y
    // antes quedaban en el indice 1, a un solo toque del cursor en reposo,
    // en el unico menu en el que siempre estas al abrirlo. Con el par
    // aceptando en dos toques eso era demasiado facil de hacer sin querer.
    if (p.ownAction != ui::ACT_NONE) {
        ui::pageMenuAdd(ui::IT_ACTION, p.ownLabel, p.ownAction);
    }
    menuOpenId(ui::MENU_PAGE, now);
}

// ---------------------------------------------------------------------
// Menu contextual con pila de submenus
// ---------------------------------------------------------------------
void DisplayUI::menuOpenId(uint8_t id, uint32_t now) {
    if (_menuDepth >= MENU_MAX_DEPTH) return;
    _menuId[_menuDepth]  = id;
    _menuSel[_menuDepth] = 0;        // Atras: nada peligroso por descuido
    _menuDepth++;
    _menuUntil   = now + MODAL_TIMEOUT_MS;
    _refreshNow  = true;
    _bannerOn    = false;        // el menu no se abre debajo de un cartel
    g_pairArmed  = true;         // ya hay algo que aceptar: se espera el par
    Serial.printf("[ui] menu %s (nivel %u)\n", ui::MENUS[id].title, _menuDepth);
}

void DisplayUI::menuBack() {
    if (_menuDepth == 0) return;
    _menuDepth--;
    _refreshNow = true;
    g_pairArmed  = (_menuDepth > 0);
    // Al salir del menu se persiste UNA vez: girar una opcion arriba y abajo
    // no debe castigar la flash.
    if (_menuDepth == 0) Settings.save();
}

void DisplayUI::menuCloseAll() {
    if (_menuDepth > 0) Settings.save();
    _menuDepth   = 0;
    _refreshNow = true;
    g_pairArmed  = false;        // fuera del menu no hay nada que aceptar
}

void DisplayUI::menuNext() {
    if (_menuDepth == 0) return;
    const uint8_t lvl = (uint8_t)(_menuDepth - 1);
    const uint8_t n = ui::menuCount(_menuId[lvl]);
    if (n == 0) { menuCloseAll(); return; }
    _menuSel[lvl] = (uint8_t)((_menuSel[lvl] + 1) % n);
    _menuUntil    = millis() + MODAL_TIMEOUT_MS;
    _bannerOn     = false;   // moverse por la lista destapa la lista
    _refreshNow  = true;
}

void DisplayUI::menuActivate(uint32_t now) {
    if (_menuDepth == 0) return;
    // Aqui y no en cada rama: antes IT_BACK era la unica opcion que no
    // refrescaba el cierre por inactividad, asi que volver de un submenu
    // tras un rato girando ajustes cerraba el menu en la cara del tecnico.
    _menuUntil = now + MODAL_TIMEOUT_MS;
    const uint8_t lvl = (uint8_t)(_menuDepth - 1);
    const uint8_t id  = _menuId[lvl];
    const uint8_t sel = _menuSel[lvl];
    const ui::MenuItem* items = ui::menuItems(id);
    if (items == nullptr || sel >= ui::menuCount(id)) { menuCloseAll(); return; }
    const ui::MenuItem& it = items[sel];

    switch (it.kind) {
        case ui::IT_BACK:
            menuBack();
            break;
        case ui::IT_SUBMENU:
            menuOpenId(it.arg, now);
            break;
        case ui::IT_SETTING:
            // El valor se gira EN EL SITIO y el menu sigue abierto: con un
            // solo boton es lo unico comodo, porque se ve el valor nuevo al
            // instante y se puede seguir girando si te has pasado.
            ui::settingCycle(it.arg);
            // El contraste se ve al instante; el resto lo aplica applyLive()
            if (it.arg == ui::SET_CONTRAST) {
                oled.setContrast(Settings.v.contrast == 0 ? 60
                                 : (Settings.v.contrast == 1 ? 150 : 255));
            }
            // Cambiar el ID exige reiniciar: se avisa en el momento, no
            // cuando el tecnico ya se ha ido del poste.
            if (it.arg == ui::SET_NODEID && Settings.needsReboot()) {
                banner("ID cambiado", "usa Aplicar y reiniciar", 2500);
            }
            _menuUntil   = now + MODAL_TIMEOUT_MS;
            _refreshNow = true;
            break;
        case ui::IT_ACTION:
        default: {
            const uint8_t act = it.arg;
            // Guardar y Valores de fabrica no cierran el menu: se sigue
            // configurando. El resto de acciones si lo cierran.
            //
            // ACT_FACTORY tampoco lo cierra, y no por comodidad: su segunda
            // confirmacion tiene una ventana de 6 s, y cerrando el menu habia
            // que volver a abrirlo (pulsacion larga de 3 s) y recorrer siete
            // filas del submenu SISTEMA a golpe de par de ~320 ms para llegar
            // otra vez a la opcion. No se llegaba, asi que la unica accion que
            // destruye la identidad del nodo era en la practica imposible de
            // confirmar desde el boton. Dejando el menu abierto, el cursor se
            // queda sobre 'Reset de fabrica' y la segunda activacion es un par.
            const bool stay = (act == ui::ACT_SAVE || act == ui::ACT_DEFAULTS ||
                               act == ui::ACT_FACTORY);
            if (!stay) menuCloseAll();
            runActionId(act, now);
            if (stay) { _menuUntil = now + MODAL_TIMEOUT_MS; _refreshNow = true; }
            break;
        }
    }
}

void DisplayUI::drawMenu(uint32_t now) {
    (void)now;
    const uint8_t lvl = (uint8_t)(_menuDepth - 1);
    const uint8_t id  = _menuId[lvl];
    const uint8_t n   = ui::menuCount(id);
    const ui::MenuItem* items = ui::menuItems(id);
    const uint8_t sel = _menuSel[lvl];

    // Cuadro con marco y titulo en negativo, sobre la pantalla de fondo
    oled.setDrawColor(0);
    oled.drawBox(4, 12, 120, 51);
    oled.setDrawColor(1);
    oled.drawFrame(4, 12, 120, 51);
    oled.drawBox(5, 13, 118, 11);
    oled.setDrawColor(0);
    useFont(u8g2_font_6x13B_tf);
    const char* title = ui::MENUS[id].title;
    const int tw = oled.getStrWidth(title);
    oled.drawStr((uint8_t)(64 - tw / 2), 22, title);
    oled.setDrawColor(1);
    useFont(u8g2_font_5x7_tf);

    // Cuatro opciones visibles; con mas, se desplaza y sale la barra
    const uint8_t visible = 4;
    const uint8_t first = (sel >= visible) ? (uint8_t)(sel - visible + 1) : 0;
    for (uint8_t i = 0; i < visible && (first + i) < n; ++i) {
        const uint8_t idx = (uint8_t)(first + i);
        const uint8_t y   = (uint8_t)(34 + i * 9);
        const ui::MenuItem& it = items[idx];

        char body[30];
        if (it.kind == ui::IT_SETTING) {
            snprintf(body, sizeof(body), "%s: %s", it.label,
                     ui::settingLabel(it.arg));
        } else if (it.kind == ui::IT_SUBMENU) {
            snprintf(body, sizeof(body), "%s >", it.label);
        } else {
            snprintf(body, sizeof(body), "%s", it.label);
        }

        if (idx == sel) snprintf(buf, sizeof(buf), ">%s<", body);
        else            snprintf(buf, sizeof(buf), "%s", body);

        int w = oled.getStrWidth(buf);
        if (w > 112) {                      // no cabe: se aprieta la fuente
            useFont(u8g2_font_4x6_tf);
            w = oled.getStrWidth(buf);
            oled.drawStr((uint8_t)(64 - w / 2), y, buf);
            useFont(u8g2_font_5x7_tf);
        } else {
            oled.drawStr((uint8_t)(64 - w / 2), y, buf);
        }
    }
    if (n > visible) {
        const uint8_t h = (uint8_t)(36 / n);
        oled.drawVLine(119, 26, 36);
        oled.drawBox(118, (uint8_t)(26 + sel * h), 3, h ? h : 1);
    }
}

void DisplayUI::banner(const char* title, const char* detail, uint32_t ms) {
    if (title  != _bannerBuf[0]) strncpy(_bannerBuf[0], title  ? title  : "", 25);
    if (detail != _bannerBuf[1]) strncpy(_bannerBuf[1], detail ? detail : "", 25);
    _bannerBuf[0][25] = 0;
    _bannerBuf[1][25] = 0;
    _bannerUntil = millis() + ms;
    _bannerOn    = true;
    _refreshNow = true;
}

void DisplayUI::noteTx() { _txFlashUntil = millis() + 250; }
void DisplayUI::noteRx() { _rxFlashUntil = millis() + 250; }

void DisplayUI::noteForeignAlarm(uint16_t originId, uint8_t cameraId) {
    // Aviso sin secuestrar la pantalla: el tecnico puede estar mirando otra
    // cosa a proposito.
    snprintf(_bannerBuf[1], sizeof(_bannerBuf[1]), "nodo %u cam %u", originId,
             cameraId);
    banner("ALARMA EN LA RED", _bannerBuf[1], 6000);
}

// ---------------------------------------------------------------------
// Boton: tarea propia en el nucleo 0
//
// Mide con su propio reloj cada GEST_SAMPLE_MS y clasifica el gesto al
// soltar. El bucle principal solo consume gestos ya decididos, asi que un
// paron del bucle (refresco del OLED, consulta ISAPI, volcado por serie) no
// puede alterar la duracion medida ni perder una pulsacion.
// ---------------------------------------------------------------------
void DisplayUI::beginButton() {
    // Ocho huecos y no seis: una sola pulsacion puede encolar TRES eventos
    // (larga al cruzar los 3 s, atascada a los 10 s y fin de larga al
    // soltar), y una suelta tardia con deposito encola dos (toque y
    // anulada). El margen esta calculado sobre eso.
    g_gestures = xQueueCreate(8, sizeof(Gesture));
    if (g_gestures == nullptr) {
        Serial.println("[ui] ERROR: sin memoria para la cola del boton");
        return;
    }
    // Prioridad 5 y no 2: comparte el nucleo 0 con WiFi y BLE, que corren
    // entre 18 y 23. No se puede ganar a esas, pero si se puede dejar de
    // perder contra cualquier tarea de fondo del propio proyecto.
    xTaskCreatePinnedToCore(buttonTask, "boton", 2048, nullptr, 5, nullptr, 0);
    Serial.println("[ui] boton vigilado en el nucleo 0 cada 5 ms");
    Serial.println("[ui] 1 toque = siguiente | 2 toques = aceptar | 3 s = menu");
}

uint32_t DisplayUI::buttonHeldMs() const {
    // La bandera se lee DESPUES de que el nucleo 0 haya publicado el
    // instante, asi que si esta en alto el instante ya es el bueno.
    if (!g_btnDown) return 0;
    return (uint32_t)(millis() - g_btnDownAt);
}

// El vencimiento de una ventana NUNCA dispara una accion: solo puede
// convertir un toque en deposito en el toque que ya era. Si algun dia
// alguien anade aqui "un temporizador de confirmacion", habra abierto la
// puerta a que el nodo haga cosas sin que nadie toque nada.
void DisplayUI::serviceButton(uint32_t now) {
    if (g_gestures == nullptr) return;
    Gesture g{};
    while (xQueueReceive(g_gestures, &g, 0) == pdTRUE) {
        _gestLog[_gestHead] = { g.heldMs, g.atMs, g.kind, true };
        _gestHead = (uint8_t)((_gestHead + 1) & 7);
        _gestCount++;

        // Se registra y no se actua: la larga ya hizo su trabajo al cruzar.
        if (g.kind == GEST_HOLD_END) continue;

        resetIdle(now);
        _refreshNow = true;

        switch (g.kind) {
            case GEST_TAP:
                // Si el toque se deposito con el menu abierto y el menu ya
                // no lo esta, se descarta. Sin esto cambiaba de PANTALLA:
                // exactamente el "cambio que nadie pidio" que el par de
                // abajo se molesta en evitar.
                if (g.inMenu && !menuOpen()) {
                    Serial.println("[ui] toque de un menu ya cerrado: descartado");
                } else if (menuOpen()) {
                    menuNext();
                } else {
                    nextPage();
                }
                break;

            case GEST_PAIR:
                // El par solo se arma con el menu abierto. Si llega con el
                // menu ya cerrado (se agoto el cierre por inactividad
                // mientras corria la ventana) se descarta: es mas predecible
                // que convertirlo en un cambio de pantalla que nadie pidio.
                if (menuOpen()) menuActivate(now);
                else Serial.println("[ui] par sin menu abierto: descartado");
                break;

            case GEST_HOLD:
                // Se decide con el sello del inicio del gesto, no con el
                // estado de ahora. Si no, mantener para CERRAR volvia a
                // ABRIR cuando el cierre por inactividad se adelantaba a
                // mitad del gesto: el tecnico veia el menu reaparecer.
                if (g.inMenu) menuCloseAll();
                else          runAction(now);
                break;

            case GEST_ABORT:
                // Soltada fuera de tiempo. Se avisa de que se ha visto,
                // porque un boton que no da senal de vida es exactamente la
                // queja de la que venimos.
                banner("sin efecto", "toca corto o manten", 1100);
                break;

            case GEST_STUCK:
                banner("boton atascado", "no se ha hecho nada", 1500);
                break;

            default:
                break;
        }
    }
}

void DisplayUI::dumpGestures() const {
    Serial.printf("-- gestos (%lu en total) --\n", (unsigned long)_gestCount);
    Serial.printf("   toque <=%u ms | par con hueco <=%u ms | larga %lu ms\n",
                  Settings.v.gestShortMs, Settings.v.gestPairMs,
                  (unsigned long)GEST_HOLD_MS);
    Serial.printf("   se espera el par: %s\n",
                  g_pairArmed ? "si, el menu esta abierto" : "no");
    for (uint8_t k = 0; k < 8; ++k) {
        const uint8_t i = (uint8_t)((_gestHead + 7 - k) & 7);
        const GestureLog& gl = _gestLog[i];
        if (!gl.used) continue;
        Serial.printf("  hace %6lu ms: %4lu ms -> %s\n",
                      (unsigned long)(millis() - gl.atMs),
                      (unsigned long)gl.heldMs, gestureName(gl.kind));
    }
    Serial.printf("   pulsado ahora: %lu ms\n",
                  (unsigned long)buttonHeldMs());
    Serial.printf("   perdidos por cola llena: %lu\n",
                  (unsigned long)g_gestLost);
    Serial.printf("   peor hueco entre muestras: %lu ms (nominal %lu)\n",
                  (unsigned long)g_worstGap, (unsigned long)GEST_SAMPLE_MS);
}

void DisplayUI::renderNow() {
    if (!DISPLAY_ENABLED) return;
    render(millis());
}

void DisplayUI::tick(uint32_t now) {
    if (!DISPLAY_ENABLED) return;

    // El menu se cierra solo: no debe quedarse abierto en un poste.
    //
    // No se cierra mientras el boton este pulsado, porque caducarlo debajo del
    // dedo del que lo esta usando es la definicion de sorpresa. Pero eso no
    // puede ser indefinido: un boton aplastado -- agua, hielo, un tornillo de
    // la caja apretado de mas -- es una condicion PERMANENTE, y con ella el
    // menu no se cerraba a los 30 s prometidos sino a los ~190 s, cuando lo
    // rescataba el auto-retorno de mas abajo. Con el boton trabado mas de
    // GEST_STUCK_MS ya no se le concede la cortesia: la maquina de gestos ya
    // ha emitido GEST_STUCK y ha dejado de actuar, asi que lo que hay al otro
    // lado no es un dedo.
    const bool dedoVivo = g_btnDown &&
                          (uint32_t)(now - g_btnDownAt) < GEST_STUCK_MS;
    if (menuOpen() && !dedoVivo && (int32_t)(now - _menuUntil) >= 0) {
        menuCloseAll();
    }

    // Auto-retorno: baja la cadencia y vuelve a ESTADO.
    //
    // Resta CON SIGNO, y no es cosmetico: los verbos de consola llaman a
    // resetIdle(millis()) mientras tick() esta trabajando con un 'now'
    // capturado antes en la misma vuelta del bucle. Con _lastGesture por
    // delante de now, la resta sin signo se desbordaba a ~4.000 millones,
    // superaba UI_IDLE_MS y cerraba el menu en la misma vuelta en la que
    // acababas de abrirlo desde el puerto serie.
    if (_refreshEvery == UI_REFRESH_ACTIVE &&
        (int32_t)(now - _lastGesture) > (int32_t)UI_IDLE_MS) {
        _refreshEvery = UI_REFRESH_IDLE;
        menuCloseAll();
        // Solo se abandona la pantalla PRUEBA: dejar un nodo en el poste
        // mostrando "emitir alarma" es lo unico realmente indeseable. El
        // resto se queda donde el tecnico lo dejo.
        if (_page == PAGE_COUNT - 1) {
            _page = 0;
            Serial.println("[ui] inactividad: se abandona PRUEBA");
        }
    }

    // Rotacion automatica, configurable desde el menu. Solo en reposo, y
    // nunca se detiene en PRUEBA.
    if (Settings.v.autoRotateMs > 0 && buttonHeldMs() == 0 && !menuOpen() &&
        (int32_t)(now - _lastGesture) > (int32_t)UI_IDLE_MS &&
        (int32_t)(now - _lastAutoTurn) > (int32_t)Settings.v.autoRotateMs) {
        _lastAutoTurn = now;
        _page = (uint8_t)((_page + 1) % PAGE_COUNT);
        if (_page == PAGE_COUNT - 1) _page = 0;
        _refreshNow = true;
    }

    // Bandera explicita en lugar de "_nextRefresh == 0". Con el centinela,
    // pasados los 24,86 dias que caben en un int32 la resta con signo se
    // volvia negativa y tick() salia antes de dibujar: el primer gesto del
    // dia 25 congelaba la pantalla hasta el siguiente reinicio. En un poste
    // que lleva meses encendido eso no es un caso raro, es el caso normal.
    if (!_refreshNow && (int32_t)(now - _nextRefresh) < 0) return;
    _refreshNow  = false;
    _nextRefresh = now + _refreshEvery;
    render(now);
}

void DisplayUI::drawBand(uint32_t now) {
    oled.drawBox(0, 0, 128, BAND_H);
    oled.setDrawColor(0);
    useFont(u8g2_font_6x13B_tf);

    // Izquierda: identidad. Responde de forma permanente a "el nodo que
    // tengo en la mano, es el que creo?"
    snprintf(buf, sizeof(buf), "%s%u", Settings.roleName(), Settings.v.nodeId);
    oled.drawStr(2, BAND_BASE, buf);

    // Centro: titulo de la pantalla
    const char* t = pageTitle();
    const int tw = oled.getStrWidth(t);
    oled.drawStr((uint8_t)(64 - tw / 2), BAND_BASE, t);

    useFont(u8g2_font_5x7_tf);
    // Derecha: aviso mas grave si hay alguno, si no el tiempo en pie
    const char* tag = alertTag(now);
    if (tag && ((now / 500) & 1)) {
        oled.drawStr(108, 8, tag);
    } else if (!tag) {
        snprintf(buf, sizeof(buf), "%lum", (unsigned long)(now / 60000UL));
        const int w = oled.getStrWidth(buf);
        oled.drawStr((uint8_t)(126 - w), 8, buf);
    }
    oled.setDrawColor(1);
}

void DisplayUI::drawTabs(uint32_t now) {
    oled.drawHLine(0, SEP_Y, 128);

    // Mientras el boton esta pulsado, la franja dice CUANTO QUEDA. Con la
    // larga disparandose al cruzar los 3 s, lo que hace falta no es "que
    // pasara al soltar" sino la cuenta atras: es lo que convierte el gesto
    // en "manten hasta que aparezca el menu", que no se puede hacer mal.
    const uint32_t held = buttonHeldMs();
    if (held > 0) {
        oled.drawBox(0, TAB_Y, 128, TAB_H);
        oled.setDrawColor(0);
        // Por drawFit y no por drawStr: era la unica linea del modulo sin
        // la red de rescate a 4x6, y "SUELTA: SIGUIENTE PANTALLA" ya se
        // salia de los 128 px de verdad, hoy, con la fuente 5x7.
        if (held >= GEST_HOLD_MS) {
            drawFit(2, 62, "YA PUEDES SOLTAR");
        } else if (held > Settings.v.gestShortMs) {
            // Cuenta atras hacia los 3 s. Es lo que hace que el gesto sea
            // "manten hasta que aparezca el menu" y no una adivinanza.
            const uint32_t pc = (held * 100UL) / GEST_HOLD_MS;
            if (menuOpen()) snprintf(buf, sizeof(buf), "MANTEN: CERRAR %lu%%",
                                     (unsigned long)pc);
            else            snprintf(buf, sizeof(buf), "MANTEN: MENU %lu%%",
                                     (unsigned long)pc);
            drawFit(2, 62, buf);
        } else if (g_pairPend) {
            // Con un toque en deposito, la siguiente suelta ACEPTA. Decir
            // "SIG. OPCION" aqui seria mentir en el momento exacto en el que
            // el tecnico decide si sigue apretando.
            drawFit(2, 62, "SUELTA: ACEPTAR");
        } else if (menuOpen()) {
            drawFit(2, 62, "SUELTA: SIG. OPCION");
        } else {
            drawFit(2, 62, "SUELTA: SIG. PANTALLA");
        }
        oled.setDrawColor(1);
        return;
    }

    // Con el menu abierto la barra de pestanas no aporta nada: se aprovecha
    // la franja para recordar el gesto de forma permanente. Con un solo
    // boton, la unica pista fiable es la que esta siempre a la vista.
    if (menuOpen()) {
        oled.drawBox(0, TAB_Y, 128, TAB_H);
        oled.setDrawColor(0);
        drawFit(2, 62, "1x mover  2x aceptar");
        oled.setDrawColor(1);
        return;
    }

    for (uint8_t i = 0; i < PAGE_COUNT; ++i) {
        const uint8_t x = (uint8_t)(i * TAB_W);
        if (i == _page) {
            oled.drawBox(x, TAB_Y, TAB_W, TAB_H);
            oled.setDrawColor(0);
            oled.drawXBM((uint8_t)(x + 4), 55, 8, 8, PAGES[i].icon);
            oled.setDrawColor(1);
        } else {
            oled.drawXBM((uint8_t)(x + 4), 55, 8, 8, PAGES[i].icon);
        }
    }
}

void DisplayUI::render(uint32_t now) {
    oled.clearBuffer();
    useFont(u8g2_font_5x7_tf);

    // Igual que con el refresco: sin la bandera, "_bannerUntil == 0" (que
    // era "no hay cartel") pasaba a ser "el cartel aun no ha caducado" a
    // partir del dia 24,86 y el nodo se quedaba pintando un cartel rancio
    // para siempre, tapando la pantalla de estado.
    if (_bannerOn && (int32_t)(now - _bannerUntil) >= 0) _bannerOn = false;
    if (_bannerOn) {
        drawBand(now);
        oled.setDrawColor(0);
        oled.drawBox(4, 18, 120, 34);
        oled.setDrawColor(1);
        oled.drawFrame(4, 18, 120, 34);
        useFont(u8g2_font_6x13B_tf);
        const int w0 = oled.getStrWidth(_bannerBuf[0]);
        oled.drawStr((uint8_t)(64 - w0 / 2), 33, _bannerBuf[0]);
        useFont(u8g2_font_5x7_tf);
        const int w1 = oled.getStrWidth(_bannerBuf[1]);
        oled.drawStr((uint8_t)(64 - w1 / 2), 46, _bannerBuf[1]);
        drawTabs(now);
        oled.sendBuffer();
        return;
    }

    drawBand(now);
    PAGES[_page % PAGE_COUNT].render(now);
    if (menuOpen()) drawMenu(now);
    drawTabs(now);

    useFont(u8g2_font_5x7_tf);   // setFont es estado global: restaurar
    oled.sendBuffer();
}
