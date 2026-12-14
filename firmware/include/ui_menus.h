#pragma once
#include <stdint.h>
#include "settings.h"
#include "remote_access.h"

// =====================================================================
// Arbol del menu contextual
//
// Se abre con pulsacion larga en CUALQUIER pantalla y admite submenus. La
// primera opcion es siempre Atras y viene marcada al abrir, asi que una
// pulsacion larga por descuido no dispara nada.
//
// Cuatro tipos de opcion:
//   IT_BACK     vuelve al nivel anterior (o cierra, si es el primero)
//   IT_ACTION   ejecuta algo y cierra el menu
//   IT_SUBMENU  entra en otro nivel
//   IT_SETTING  gira el valor de un ajuste EN EL SITIO, sin cerrar el
//               menu. Con un solo boton, girar el valor en la propia
//               linea es lo unico que resulta comodo: se ve el valor
//               nuevo al instante y se sigue girando si te has pasado.
//
// Las tablas viven aqui, separadas del codigo de dibujo, porque son datos:
// anadir una opcion de configuracion nueva es anadir una linea.
// =====================================================================

namespace ui {

enum MenuId : uint8_t {
    MENU_NONE = 0,
    MENU_PAGE,          // menu de la pantalla actual, se compone al abrirlo
    MENU_CONFIG,
    MENU_CFG_SCREEN,
    MENU_CFG_RADIO,
    MENU_CFG_RATES,
    MENU_CFG_BUTTON,
    MENU_ACCESS,
    MENU_CFG_NET,
    MENU_CFG_ID,
    MENU_SYSTEM,
    MENU_COUNT
};

enum ItemKind : uint8_t { IT_BACK, IT_ACTION, IT_SUBMENU, IT_SETTING };

enum ActionId : uint8_t {
    ACT_NONE = 0, ACT_PING, ACT_HELLO, ACT_REARME, ACT_ISAPI,
    ACT_DUMP_NEIGH, ACT_DUMP_DEDUP, ACT_TEST_ALARM, ACT_BEACON,
    ACT_REBOOT, ACT_SAVE, ACT_DEFAULTS, ACT_APPLY_NET, ACT_SHOWCODE,
    ACT_OPEN_AP, ACT_OPEN_STA, ACT_OPEN_BLE, ACT_CLOSE_ACCESS,
    ACT_FACTORY
};

enum SettingId : uint8_t {
    SET_ROT = 0, SET_CONTRAST, SET_TXPOWER, SET_LBT,
    SET_HELLO, SET_TELEM, SET_GEST, SET_PAIR, SET_TTL,
    SET_WIFIMODE, SET_NODEID, SET_LINKPREF, SET_UPTIMEOUT,
    SET_ACCESSMIN, SET_COUNT
};

struct MenuItem {
    uint8_t     kind;
    const char* label;    // en IT_SETTING es el prefijo: "Potencia: 22 dBm"
    uint8_t     arg;      // submenu, accion o ajuste, segun kind
};

struct MenuDef {
    const char*     title;
    const MenuItem* items;
    uint8_t         count;
};

// --- valores de cada ajuste, en el orden en el que giran --------------
static const uint32_t OPT_ROT[]      = { 0UL, 4000UL, 8000UL };
static const char* const LBL_ROT[]   = { "quieta", "4 s", "8 s" };
static const char* const LBL_CTR[]   = { "bajo", "medio", "alto" };
static const uint32_t OPT_PW[]       = { 17, 20, 22 };
static const char* const LBL_PW[]    = { "17 dBm", "20 dBm", "22 dBm" };
static const char* const LBL_LBT[]   = { "no", "si" };
static const uint32_t OPT_HELLO[]    = { 60000UL, 120000UL, 300000UL };
static const char* const LBL_HELLO[] = { "60 s", "2 min", "5 min" };
static const uint32_t OPT_TELEM[]    = { 60000UL, 300000UL, 900000UL };
static const char* const LBL_TELEM[] = { "1 min", "5 min", "15 min" };
static const uint32_t OPT_GEST[]     = { 400UL, 600UL, 900UL };
static const char* const LBL_GEST[]  = { "400 ms", "600 ms", "900 ms" };
static const uint32_t OPT_PAIR[]     = { 250UL, 320UL, 400UL };
static const char* const LBL_PAIR[]  = { "250 ms", "320 ms", "400 ms" };
static const uint32_t OPT_TTL[]      = { 2, 3, 4, 5 };
static const char* const LBL_TTL[]   = { "2", "3", "4", "5" };
static const char* const LBL_WIFI[]  = { "apagado", "cliente", "AP propio" };
// Rango del ID pensado para la PoC de 6 nodos, con dos de reserva. Para una
// red grande esto se configura por consola serie, no girando un menu.
static const uint32_t OPT_ID[]       = { 1, 2, 3, 4, 5, 6, 7, 8 };
static const char* const LBL_ID[]    = { "1", "2", "3", "4", "5", "6", "7", "8" };
static const char* const LBL_LPREF[] = { "auto", "solo 1", "solo 2" };
static const uint32_t OPT_UPTO[]     = { 2000UL, 2500UL, 3000UL, 5000UL };
static const char* const LBL_UPTO[]  = { "2 s", "2.5 s", "3 s", "5 s" };
// Plazo del acceso remoto. Nada de "siempre encendido": el caso de uso es
// "voy a subir al collado", y eso tiene principio y fin.
static const uint32_t OPT_AMIN[]     = { 5, 10, 30 };
static const char* const LBL_AMIN[]  = { "5 min", "10 min", "30 min" };

struct SettingDef { const char* const* labels; uint8_t count; };

// SIN tamano explicito, a proposito. Declarada como SETTINGS[SET_COUNT], una
// fila que falta se rellena con ceros EN SILENCIO y desplaza todas las de
// abajo: al anadir SET_PAIR sin su fila, SET_ACCESSMIN quedo en {nullptr, 0}
// y settingLabel() desreferenciaba un puntero nulo al dibujar "Acceso
// remoto". Sin tamano, el static_assert de debajo no compila si se olvida.
static const SettingDef SETTINGS[] = {
    { LBL_ROT,   3 }, { LBL_CTR,   3 }, { LBL_PW,    3 }, { LBL_LBT,   2 },
    { LBL_HELLO, 3 }, { LBL_TELEM, 3 }, { LBL_GEST,  3 }, { LBL_PAIR,  3 },
    { LBL_TTL,   4 }, { LBL_WIFI,  3 }, { LBL_ID,    8 }, { LBL_LPREF, 3 },
    { LBL_UPTO,  4 }, { LBL_AMIN,  3 },
};
static_assert(sizeof(SETTINGS) / sizeof(SettingDef) == SET_COUNT,
              "SETTINGS[] y el enum SettingId se han desalineado");

// Indice actual de un ajuste, para poder mostrarlo y girarlo
inline uint8_t settingIndex(uint8_t id) {
    switch (id) {
        case SET_ROT:
            for (uint8_t i = 0; i < 3; ++i)
                if (Settings.v.autoRotateMs == OPT_ROT[i]) return i;
            return 0;
        case SET_CONTRAST:
            return (Settings.v.contrast <= 2) ? Settings.v.contrast : 2;
        case SET_TXPOWER:
            for (uint8_t i = 0; i < 3; ++i)
                if (Settings.v.txPowerDbm == OPT_PW[i]) return i;
            return 2;
        case SET_LBT:
            return Settings.v.useLbt ? 1 : 0;
        case SET_HELLO:
            for (uint8_t i = 0; i < 3; ++i)
                if (Settings.v.helloIntervalMs == OPT_HELLO[i]) return i;
            return 1;
        case SET_TELEM:
            for (uint8_t i = 0; i < 3; ++i)
                if (Settings.v.telemetryMs == OPT_TELEM[i]) return i;
            return 1;
        case SET_GEST:
            for (uint8_t i = 0; i < 3; ++i)
                if (Settings.v.gestShortMs == OPT_GEST[i]) return i;
            return 1;
        case SET_PAIR:
            for (uint8_t i = 0; i < 3; ++i)
                if (Settings.v.gestPairMs == OPT_PAIR[i]) return i;
            return 1;
        case SET_TTL:
            for (uint8_t i = 0; i < 4; ++i)
                if (Settings.v.ttl == OPT_TTL[i]) return i;
            return 2;
        case SET_WIFIMODE:
            return (Settings.v.wifiMode <= 2) ? Settings.v.wifiMode : 1;
        case SET_NODEID:
            for (uint8_t i = 0; i < 8; ++i)
                if (Settings.v.nodeId == OPT_ID[i]) return i;
            return 0;
        case SET_LINKPREF:
            return (Settings.v.linkPref <= 2) ? Settings.v.linkPref : 0;
        case SET_UPTIMEOUT:
            for (uint8_t i = 0; i < 4; ++i)
                if (Settings.v.uplinkTimeoutMs == OPT_UPTO[i]) return i;
            return 1;
        case SET_ACCESSMIN:
            for (uint8_t i = 0; i < 3; ++i)
                if (remote::defaultMinutes() == OPT_AMIN[i]) return i;
            return 1;
        default:
            return 0;
    }
}

inline const char* settingLabel(uint8_t id) {
    if (id >= SET_COUNT || SETTINGS[id].labels == nullptr ||
        SETTINGS[id].count == 0) return "?";
    return SETTINGS[id].labels[settingIndex(id)];
}

inline void settingCycle(uint8_t id) {
    // Sin esta guarda, una tabla desalineada divide por cero unas lineas mas
    // abajo. El static_assert ya deberia impedirlo; esto es el cinturon.
    if (id >= SET_COUNT || SETTINGS[id].count == 0) return;
    const uint8_t next = (uint8_t)((settingIndex(id) + 1) % SETTINGS[id].count);
    switch (id) {
        case SET_ROT:       Settings.v.autoRotateMs    = OPT_ROT[next]; break;
        case SET_CONTRAST:  Settings.v.contrast        = next; break;
        case SET_TXPOWER:   Settings.v.txPowerDbm      = (uint8_t)OPT_PW[next]; break;
        case SET_LBT:       Settings.v.useLbt          = (next == 1); break;
        case SET_HELLO:     Settings.v.helloIntervalMs = OPT_HELLO[next]; break;
        case SET_TELEM:     Settings.v.telemetryMs     = OPT_TELEM[next]; break;
        case SET_GEST:      Settings.v.gestShortMs     = (uint16_t)OPT_GEST[next]; break;
        case SET_PAIR:      Settings.v.gestPairMs      = (uint16_t)OPT_PAIR[next]; break;
        case SET_TTL:       Settings.v.ttl             = (uint8_t)OPT_TTL[next]; break;
        case SET_WIFIMODE:
            // Se cambia el valor pero NO se aplica solo: aplicarlo tira la
            // conexion en marcha, y si estas configurando por WiFi te
            // quedarias fuera. Hay que elegir "Aplicar red" a proposito.
            Settings.v.wifiMode = next;
            break;
        case SET_NODEID:
            // setNodeId marca que hace falta reiniciar: el ID viaja en cada
            // trama y no puede cambiar a mitad de vuelo.
            Settings.setNodeId(OPT_ID[next]);
            break;
        case SET_LINKPREF:   Settings.v.linkPref = next; break;
        case SET_UPTIMEOUT:
            Settings.v.uplinkTimeoutMs = (uint16_t)OPT_UPTO[next];
            break;
        case SET_ACCESSMIN:
            // No se persiste: el plazo es una decision del momento, no un
            // ajuste del nodo.
            remote::setDefaultMinutes((uint16_t)OPT_AMIN[next]);
            return;
        default: return;
    }
    Settings.markDirty();
    Settings.applyLive();
}

// --- menus fijos ------------------------------------------------------
static const MenuItem ITEMS_CONFIG[] = {
    { IT_BACK,    "Atras",             0 },
    { IT_SUBMENU, "Pantalla",          MENU_CFG_SCREEN },
    { IT_SUBMENU, "Radio",             MENU_CFG_RADIO  },
    { IT_SUBMENU, "Cadencias",         MENU_CFG_RATES  },
    { IT_SUBMENU, "Boton",             MENU_CFG_BUTTON },
    { IT_SUBMENU, "Red",               MENU_CFG_NET },
    { IT_SUBMENU, "Identidad",         MENU_CFG_ID },
    { IT_ACTION,  "Guardar ya",        ACT_SAVE },
    { IT_ACTION,  "Valores de fabrica", ACT_DEFAULTS },
};

static const MenuItem ITEMS_SCREEN[] = {
    { IT_BACK,    "Atras",     0 },
    { IT_SETTING, "Rotacion",  SET_ROT },
    { IT_SETTING, "Contraste", SET_CONTRAST },
};

static const MenuItem ITEMS_RADIO[] = {
    { IT_BACK,    "Atras",    0 },
    { IT_SETTING, "Potencia", SET_TXPOWER },
    { IT_SETTING, "Escucha",  SET_LBT },
    { IT_SETTING, "TTL",      SET_TTL },
};

static const MenuItem ITEMS_RATES[] = {
    { IT_BACK,    "Atras",      0 },
    { IT_SETTING, "HELLO",      SET_HELLO },
    { IT_SETTING, "Telemetria", SET_TELEM },
};

static const MenuItem ITEMS_BUTTON[] = {
    { IT_BACK,    "Atras", 0 },
    { IT_SETTING, "Toque", SET_GEST },
    { IT_SETTING, "Par",   SET_PAIR },
};

// El SSID y las claves de los dos perfiles se ponen por consola serie
// (set ssid / set ssid2 / set clave / set clave2): no se pueden teclear con
// un solo boton. Aqui esta lo que se elige de una lista.
static const MenuItem ITEMS_NET[] = {
    { IT_BACK,    "Atras",       0 },
    { IT_SETTING, "WiFi",        SET_WIFIMODE },
    { IT_SETTING, "Enlace",      SET_LINKPREF },
    { IT_SETTING, "Timeout",     SET_UPTIMEOUT },
    { IT_ACTION,  "Aplicar red", ACT_APPLY_NET },
};

// El nombre y las credenciales no se pueden teclear con un solo boton: se
// ponen por consola serie (set nombre / set ssid / set clave). Aqui solo
// esta lo que se puede elegir de una lista.
static const MenuItem ITEMS_ID[] = {
    { IT_BACK,    "Atras",              0 },
    { IT_SETTING, "ID",                 SET_NODEID },
    { IT_ACTION,  "Aplicar y reiniciar", ACT_REBOOT },
};

// Acceso remoto: abrir una interfaz de configuracion durante un plazo. Se
// llega en dos gestos desde cualquier pantalla porque el caso de uso es
// llegar al poste y querer configurarlo ya.
static const MenuItem ITEMS_ACCESS[] = {
    { IT_BACK,    "Atras",           0 },
    { IT_SETTING, "Durante",         SET_ACCESSMIN },
    { IT_ACTION,  "Abrir AP WiFi",   ACT_OPEN_AP },
    { IT_ACTION,  "Abrir WiFi red",  ACT_OPEN_STA },
    { IT_ACTION,  "Abrir BLE",       ACT_OPEN_BLE },
    { IT_ACTION,  "Cerrar accesos",  ACT_CLOSE_ACCESS },
};

static const MenuItem ITEMS_SYSTEM[] = {
    { IT_BACK,   "Atras",          0 },
    { IT_ACTION, "Ver codigo app", ACT_SHOWCODE },
    { IT_ACTION, "Volcar vecinos", ACT_DUMP_NEIGH },
    { IT_ACTION, "Volcar dedup",   ACT_DUMP_DEDUP },
    { IT_ACTION, "Baliza 2 min",   ACT_BEACON },
    { IT_ACTION, "Reiniciar nodo", ACT_REBOOT },
    // La ultima de la lista a proposito: borra la identidad del nodo, la red
    // y la ficha del emplazamiento. Exige DOS activaciones seguidas (ver
    // ACT_FACTORY en display_ui.cpp), porque en un sistema de deteccion de
    // incendios un reset por descuido es un hueco de cobertura.
    { IT_ACTION, "Reset de fabrica", ACT_FACTORY },
};

// El menu de la pantalla se compone al abrirlo (primero lo propio de esa
// pantalla, despues lo comun), asi que su tabla es mutable.
static MenuItem PAGE_ITEMS[7];
static uint8_t  PAGE_COUNT_ITEMS = 0;

static const MenuDef MENUS[MENU_COUNT] = {
    { "",              nullptr,      0 },
    { "Menu",          PAGE_ITEMS,   0 },   // count se consulta aparte
    { "Configuracion", ITEMS_CONFIG, sizeof(ITEMS_CONFIG) / sizeof(MenuItem) },
    { "Pantalla",      ITEMS_SCREEN, sizeof(ITEMS_SCREEN) / sizeof(MenuItem) },
    { "Radio",         ITEMS_RADIO,  sizeof(ITEMS_RADIO)  / sizeof(MenuItem) },
    { "Cadencias",     ITEMS_RATES,  sizeof(ITEMS_RATES)  / sizeof(MenuItem) },
    { "Boton",         ITEMS_BUTTON, sizeof(ITEMS_BUTTON) / sizeof(MenuItem) },
    { "Acceso remoto", ITEMS_ACCESS, sizeof(ITEMS_ACCESS) / sizeof(MenuItem) },
    { "Red",           ITEMS_NET,    sizeof(ITEMS_NET)    / sizeof(MenuItem) },
    { "Identidad",     ITEMS_ID,     sizeof(ITEMS_ID)     / sizeof(MenuItem) },
    { "Sistema",       ITEMS_SYSTEM, sizeof(ITEMS_SYSTEM) / sizeof(MenuItem) },
};

// El indice de MENUS[] ES el MenuId: si alguien anade una entrada al enum y
// olvida la fila (o al reves), los submenus apuntarian al menu equivocado y el
// sintoma seria un titulo correcto con opciones de otro sitio. Esto lo caza al
// compilar.
static_assert(sizeof(MENUS) / sizeof(MenuDef) == MENU_COUNT,
              "MENUS[] y el enum MenuId se han desalineado");

// Guarda de indice en el punto UNICO por el que pasa todo. Los static_assert
// blindan la LONGITUD de las tablas, no el indice: una fila nueva mal puesta
// producia un cuelgue en campo en lugar de un error de compilacion, que es
// justo el modo de fallo que los static_assert querian eliminar (y que ya
// ocurrio una vez con SETTINGS[]).
inline uint8_t menuCount(uint8_t id) {
    if (id == MENU_PAGE) return PAGE_COUNT_ITEMS;
    if (id >= MENU_COUNT) return 0;
    return MENUS[id].count;
}

inline const MenuItem* menuItems(uint8_t id) {
    if (id == MENU_PAGE) return PAGE_ITEMS;
    if (id >= MENU_COUNT) return nullptr;
    return MENUS[id].items;
}

inline void pageMenuClear() { PAGE_COUNT_ITEMS = 0; }

inline void pageMenuAdd(uint8_t kind, const char* label, uint8_t arg) {
    if (PAGE_COUNT_ITEMS >= (sizeof(PAGE_ITEMS) / sizeof(MenuItem))) return;
    PAGE_ITEMS[PAGE_COUNT_ITEMS].kind  = kind;
    PAGE_ITEMS[PAGE_COUNT_ITEMS].label = label;
    PAGE_ITEMS[PAGE_COUNT_ITEMS].arg   = arg;
    PAGE_COUNT_ITEMS++;
}

} // namespace ui
