#pragma once
#include <stdint.h>
#include <stddef.h>

// =====================================================================
// Interfaz de usuario del OLED (SSD1306 128x64) - depuracion en campo
//
// En el monte, esta pantalla y el boton PRG son las UNICAS herramientas
// de diagnostico: no hay portatil, no hay red, y muchas veces el nodo
// esta subido en un poste.
//
// ---------------------------------------------------------------------
// ENTRADA: un solo boton (PRG, GPIO0).
//
// GESTOS. Con un solo pulsador hay exactamente tres, y ninguno se
// solapa con otro:
//
//   un toque      siguiente pantalla; dentro del menu, siguiente opcion
//   dos toques    acepta la opcion marcada con >...< (solo dentro del menu)
//   mantener 3 s  abre el menu de la pantalla; si ya estaba, lo cierra
//
// Y una via de escape: soltar tarde (por encima de gestShortMs y antes de
// los 3 s) no hace nada. Si has apretado sin querer, aguanta y suelta.
//
// La larga se emite AL CRUZAR los 3 s, no al soltar. Es deliberado y es el
// arreglo de raiz del bug que motivo el rediseno: con un gesto que solo se
// resuelve en la suelta, el tecnico tiene que adivinar el intervalo a
// ciegas, y el que aguantaba tres segundos caia en la vieja zona de
// "demasiado largo" y no abria nada. La franja inferior lleva la cuenta
// atras para que el gesto sea "manten hasta que aparezca el menu".
//
// Eso NO le devuelve a un boton aplastado en una mochila la capacidad de
// ejecutar acciones, que es la garantia que habia que conservar: la larga
// esta enclavada a una por pulsacion, abre un menu cuyo cursor descansa en
// "Atras", y a los 30 s el menu se cierra solo. Abrir un menu no es
// ejecutar una accion.
//
// El par solo se espera DENTRO del menu, porque fuera no hay nada que
// aceptar. Consecuencia buscada: pasar de pantalla tiene latencia cero y
// solo se paga la espera del par donde el tecnico esta eligiendo.
//
// El menu SI es jerarquico (pila de MENU_MAX_DEPTH niveles). El comentario
// que habia aqui decia lo contrario porque describia un diseno anterior.
//
// La alarma de prueba solo se alcanza desde la pantalla PRUEBA, esta la
// ultima del menu de pagina y el auto-retorno por inactividad abandona esa
// pantalla. NO tiene confirmacion en dos pasos, y conviene saberlo: este
// bloque prometia un cerrojo de "la primera pulsacion arma, la segunda
// emite" que el codigo NUNCA implemento. El miembro que existia para ello,
// _lastTestEvent, estaba declarado y sin una sola referencia en el arbol;
// se ha quitado. Si se quiere el cerrojo, hay que escribirlo.
// =====================================================================

// Datos que viven en main.cpp (bateria, arranques, estado de los relés) y
// que la UI necesita. Se pasan por aqui en lugar de con variables globales
// externas: asi queda explicito que consume la pantalla.
struct HostState {
    uint8_t  batteryPct   = 0;
    uint16_t batteryMv    = 0;
    uint8_t  resetReason  = 0;
    uint32_t bootCount    = 0;
    uint8_t  crashStreak  = 0;
    bool     safeMode     = false;

    uint8_t  camRelayMask = 0;      // bit i = rele de la camara i+1 cerrado
    uint16_t camEventId[4] = {0, 0, 0, 0};

    // Ultimo refinamiento recibido de la camara (ISAPI)
    bool     isapiValid   = false;
    uint8_t  isapiCam     = 0;
    uint16_t isapiPixelX  = 0;
    uint16_t isapiPixelY  = 0;
    int16_t  isapiTempDeci = 0;
    uint16_t isapiLatency = 0;
    uint32_t isapiAtMs    = 0;
    uint8_t  isapiNextCam = 1;      // a que camara toca preguntar
};

class DisplayUI {
public:
    HostState host;

    void begin();

    // Pantalla de arranque: identidad del nodo y configuracion de radio.
    // Es lo que permite comprobar que el nodo que tienes en la mano lleva
    // el firmware y la banda que crees.
    void splash();

    // Refresca si toca. No bloquea. Llamar en cada vuelta del loop.
    void tick(uint32_t now);

    // ---------------------------------------------------------------
    // El boton se muestrea en una TAREA propia anclada al nucleo 0, no en
    // el bucle principal.
    //
    // Por que: un refresco del OLED bloquea el bucle unos 25 ms (98 ms
    // cuando el bus I2C iba a 100 kHz, que era el caso), y midiendo la
    // pulsacion desde el bucle esos parones se SUMABAN a la duracion
    // medida. Una pulsacion corta se media como larga y ejecutaba la
    // accion en lugar de pasar de pantalla; y si se perdia entera, el
    // temporizador de inactividad seguia corriendo y la pantalla saltaba
    // al inicio sola.
    //
    // La tarea mide con reloj propio cada 5 ms, clasifica el gesto y lo
    // deja en una cola. El bucle solo consume gestos ya decididos, asi que
    // ninguna accion se ejecuta desde otro nucleo.
    // ---------------------------------------------------------------
    void beginButton();
    void serviceButton(uint32_t now);

    // Milisegundos que lleva pulsado ahora mismo (0 = suelto). Lo usa la
    // franja inferior para decir que pasara al soltar.
    uint32_t buttonHeldMs() const;

    // Diagnostico: ultimos gestos con su duracion REAL medida
    void dumpGestures() const;

    // Aviso temporal superpuesto (confirmaciones, errores)
    void banner(const char* title, const char* detail, uint32_t ms);

    // Marcas visuales de actividad
    void noteTx();
    void noteRx();

    // Una alarma de otro nodo pasa por aqui: se avisa sin secuestrar la
    // pantalla que el tecnico esta mirando.
    void noteForeignAlarm(uint16_t originId, uint8_t cameraId);

    // Cadencia del ping: lo consulta la accion de la pantalla ENLACE
    bool        pingTooSoon(uint32_t now);

    // ---------------------------------------------------------------
    // Navegacion por consola serie. Con UN solo boton, tener la misma
    // navegacion por el puerto serie no es un lujo: mientras depuras
    // tienes el portatil delante, y en un nodo subido a un poste el
    // boton no siempre se alcanza.
    //   'p'        -> siguiente pantalla / siguiente opcion  (un toque)
    //   'p <n>'    -> ir a la pantalla n
    //   'accion'   -> acepta la opcion marcada, o abre el menu  (par)
    //   'cerrar'   -> cierra el menu entero                     (larga)
    //
    // 'cerrar' existe para que el que tiene el portatil delante no tenga
    // MENOS verbos que el que solo tiene el boton.
    // ---------------------------------------------------------------
    void        uiNext();
    void        uiGoto(uint8_t page);
    void        uiAction();
    void        uiClose();       // por consola: 'salir'

    // Dibuja YA, sin esperar la siguiente vuelta del bucle. Existe para los
    // carteles que preceden a algo que no vuelve (un reinicio): banner() solo
    // marca que hay que repintar, asi que el cartel "REINICIANDO" no llegaba a
    // verse nunca y un reinicio voluntario se confundia con un cuelgue.
    void        renderNow();
    void        listPages() const;

    // Menu contextual: se abre manteniendo 3 s en cualquier pantalla y
    // tiene submenus (Acceso remoto, Configuracion, Sistema). Mientras esta
    // abierto: un toque mueve, dos aceptan, mantener 3 s cierra todo.
    bool        menuOpen() const { return _menuDepth > 0; }

    uint8_t     pageIndex() const { return _page; }
    uint8_t     pageCount() const;
    const char* pageTitle() const;

private:
    void render(uint32_t now);
    void drawBand(uint32_t now);
    void drawTabs(uint32_t now);   // barra de pestanas / pista del gesto
    void nextPage();
    void runAction(uint32_t now);
    void resetIdle(uint32_t now);

    // Menu: lista navegable con el mismo boton, con pila de submenus
    void drawMenu(uint32_t now);
    void menuNext();
    void menuActivate(uint32_t now);
    void menuOpenId(uint8_t id, uint32_t now);
    void menuBack();
    void menuCloseAll();

    uint8_t  _page         = 0;
    uint32_t _nextRefresh  = 0;
    uint32_t _refreshEvery = 0;
    // Las dos banderas existen para no usar el 0 como centinela contra una
    // resta modular con signo: a partir de INT32_MAX ms (24,86 dias) el
    // centinela invierte el sentido de la comparacion.
    bool     _bannerOn     = false;
    bool     _refreshNow   = true;
    uint32_t _bannerUntil  = 0;
    uint32_t _txFlashUntil = 0;
    uint32_t _rxFlashUntil = 0;
    uint32_t _lastGesture  = 0;   // para el auto-retorno por inactividad
    uint32_t _lastAutoTurn = 0;   // rotacion automatica, si esta activada
    char _bannerBuf[2][26] = {};

    // --- historial de gestos, para poder depurarlo en campo ---
    // 'used' en lugar de comparar atMs con 0: millis() vale 0 de verdad
    // durante un milisegundo cada 49,7 dias y ese hueco no esta vacio.
    struct GestureLog { uint32_t heldMs; uint32_t atMs; uint8_t kind; bool used; };
    GestureLog _gestLog[8] = {};
    uint8_t    _gestHead   = 0;
    uint32_t   _gestCount  = 0;

    // --- menu contextual ---
    // Pila de navegacion: cada nivel guarda que menu es y que opcion esta
    // marcada, para poder volver atras dejando el cursor donde estaba.
    static constexpr uint8_t MENU_MAX_DEPTH = 4;
    uint8_t  _menuId[MENU_MAX_DEPTH]  = {};
    uint8_t  _menuSel[MENU_MAX_DEPTH] = {};
    uint8_t  _menuDepth   = 0;
    uint32_t _menuUntil   = 0;   // se cierra solo por inactividad

    // --- cerrojos de acciones que emiten ---
    uint32_t _lastPingMs   = 0;   // limite de un ping cada 10 s
};

extern DisplayUI Ui;
