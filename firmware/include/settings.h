#pragma once
#include <stdint.h>
#include <stddef.h>
#include "config.h"

// =====================================================================
// Ajustes modificables en caliente, desde el menu del nodo
//
// Regla de reparto con config.h:
//
//   config.h  -> hardware y protocolo: banda, SF, ancho de banda y pines.
//
//   Settings  -> lo que un tecnico puede querer tocar en el monte sin un
//                portatil, y que no rompe la interoperabilidad: cadencias,
//                potencia, escucha previa, pantalla, sensibilidad del boton.
//
// Los valores viven en NVS (espacio "cfg"). Se escriben UNA vez, al salir
// del menu, no en cada cambio: asi no se castiga la flash por girar una
// opcion arriba y abajo.
//
// Si NVS esta vacio o corrupto, se cae a los valores de config.h, que son
// los que se han probado.
// =====================================================================

// Modo de red del nodo
//
// Prefijo RCR_ obligatorio: WIFI_OFF, WIFI_STA y WIFI_AP son MACROS del core
// Arduino (libraries/WiFi/src/WiFiType.h los define como WIFI_MODE_NULL,
// WIFI_MODE_STA y WIFI_MODE_AP). Sin prefijo, cualquier .cpp que incluya
// <WiFi.h> ANTES de settings.h convierte estos enumeradores en
// WIFI_MODE_NULL / WIFI_MODE_AP y el compilador los rechaza por
// redeclaracion. Hoy no rompe solo porque ningun fichero incluye las dos
// cosas, y eso deja de ser cierto en cuanto el codigo de red lea wifiMode.
enum WifiMode : uint8_t {
    RCR_WIFI_OFF    = 0,   // sin WiFi: ahorra unos 80 mA
    RCR_WIFI_CLIENT = 1,   // se une a una red (routers: uplink; camaras: ISAPI)
    RCR_WIFI_AP     = 2,   // levanta su propio punto de acceso, para configurar
};

struct NodeSettings {
    // --- red de malla -------------------------------------------------
    // La clave de la malla se provisiona desde el movil sin reflashear. Se
    // DERIVA de un
    // nombre de red y una frase de paso, de forma que el tecnico teclee lo
    // mismo en los seis nodos y a todos les salga la misma clave.
    //
    // Consecuencia que hay que tener presente: el codigo de emparejamiento
    // del movil se deriva de esta clave. Cambiarla cambia el codigo, y un
    // nodo cuyo codigo nuevo nadie ha guardado solo se recupera por el
    // puerto serie o reflasheando. Por eso la operacion devuelve el codigo
    // nuevo y exige confirmacion explicita.
    char     netName[17];       // "RCR Pirineo" - solo para reconocerla
    uint8_t  meshKey[16];       // todo ceros = nodo sin red

    // --- estado de vida del dispositivo ---
    // initialized es un FLAG PROPIO Y EXPLICITO, nunca una inferencia sobre
    // otro campo. Inferirlo de hasCustomMeshKey() (que solo significa "hay
    // clave en NVS") desinicializaria la flota entera en la primera
    // actualizacion de firmware.
    bool     initialized;
    uint8_t  role;              // ROLE_CAMERA/REPEATER/ROUTER, o ROLE_UNSET
    uint8_t  cameras;           // camaras CABLEADAS en este poste (0..4)

    // Codigo que el nodo muestra en su pantalla para poder ser enrolado.
    // Son 8 bytes ALEATORIOS (esp_fill_random) generados en el primer
    // arranque, en formato "A1B2-C3D4-E5F6-7809".
    //
    // No se deriva de la MAC a proposito: la MAC viaja en el anuncio BLE, asi
    // que un codigo derivado de ella lo calcularia cualquiera a distancia de
    // radio y la pantalla no aportaria nada. El valor de este esquema es que
    // exige estar DELANTE del aparato.
    char     enrollCode[20];

    // --- identidad ---
    // El ID viaja en CADA trama como originId, asi que cambiarlo en caliente
    // dejaria mensajes a medio camino con el ID viejo y entradas de
    // deduplicacion ajenas apuntando a nosotros. Se aplica con un reinicio.
    uint16_t nodeId;
    char     name[16];          // nombre legible, solo local (no viaja)

    // --- red ---
    uint8_t  wifiMode;          // WifiMode
    // DOS perfiles de red, para la salida a Internet redundante de los
    // routers. La V3 tiene UNA sola radio WiFi: no puede estar en las dos
    // redes a la vez, asi que la redundancia es por CONMUTACION, no
    // simultanea. El perfil 1 es el principal de ese nodo (p. ej. el router
    // con 4G) y el 2 el de respaldo (p. ej. un enlace WiFi de largo
    // alcance). Que cada nodo tenga su principal distinto es justo lo que
    // hace que la red sobreviva a la caida de una infraestructura entera.
    char     ssid[33];
    char     pass[65];
    char     ssid2[33];
    char     pass2[65];
    char     apPass[65];        // clave del AP propio (minimo 8 caracteres)

    // Margen antes de dar por caida la linea y conmutar al respaldo
    uint16_t uplinkTimeoutMs;
    // 0 = automatico (principal y respaldo si falla), 1 = solo principal,
    // 2 = solo respaldo
    uint8_t  linkPref;
    // Que hay detras de cada perfil, para la plataforma y el diagnostico.
    // La V3 sale SIEMPRE por WiFi: "4g" es un router 4G externo al que se
    // conecta, no un modem propio. Sirve para saber que un router esta
    // gastando datos moviles y para no confundir un 4G lento con una averia.
    // Indice 0 = perfil 1 (ssid), 1 = perfil 2 (ssid2). Valores LinkKind.
    uint8_t  linkKind[2];

    uint32_t helloIntervalMs;   // descubrimiento de vecinos
    uint32_t telemetryMs;       // latido de salud
    uint8_t  txPowerDbm;        // 17 / 20 / 22
    bool     useLbt;            // escucha antes de transmitir
    uint32_t autoRotateMs;      // 0 = pantallas quietas
    uint8_t  contrast;          // 0 bajo, 1 medio, 2 alto
    uint16_t gestShortMs;       // techo de lo que cuenta como TOQUE. Por
                                // encima y por debajo de la larga, la
                                // suelta no hace nada: es la via de escape
                                // de un toque no deseado.
    uint16_t gestPairMs;        // hueco maximo SUELTA->PULSA para que dos
                                // toques cuenten como par (aceptar). Solo
                                // se espera dentro del menu.
    uint8_t  ttl;               // saltos maximos de los mensajes propios
    bool     bleOn;             // anuncio BLE para la app movil

    // --- Provision desde la app (bloque "prov" del contrato) ----------
    // No hay respaldo de compilacion: un binario distribuible no contiene
    // credenciales de ninguna instalacion.
    char     provIngestToken[65];
    char     provHttpUrl[97];
    // Ancla de confianza PEM para el HTTPS de ingesta. No es secreta, pero
    // es especifica del despliegue y se provisiona junto con la URL.
    char     provHttpCaPem[2049];
    char     provCamUser[25];
    char     provCamPass[33];
    char     mqttHost[64];
    char     mqttUser[33];
    char     mqttPass[65];
    char     camHost[CAMERA_COUNT][64];
};

enum LinkKind : uint8_t {
    LINK_KIND_WIFI = 0,   // WiFi de la instalacion
    LINK_KIND_4G   = 1,   // router 4G externo, alcanzado por WiFi
};

class SettingsStore {
public:
    NodeSettings v;

    // Carga de NVS con los valores de config.h como respaldo. Debe llamarse
    // ANTES de Radio.begin() y Mesh.begin(), que ya usan algunos valores.
    void begin();

    // Persiste solo si algo ha cambiado desde la ultima escritura.
    void save();

    // Vuelve a los valores de config.h (no persiste hasta save()).
    // OJO: borra tambien la red de malla, asi que solo lo usa el arranque.
    // Para la accion "valores de fabrica" del menu y de la app esta
    // resetTunables(), que conserva la red y la identidad: "de fabrica" no
    // puede significar "olvida en que red estas".
    void resetDefaults();
    void resetTunables();

    bool dirty() const { return _dirty; }
    void markDirty() { _dirty = true; }

    // Aplica al hardware lo que se pueda aplicar en caliente (potencia de
    // radio, contraste del OLED). Se llama tras cada cambio.
    void applyLive();

    void dump() const;

    // Nombre para mostrar: el configurado o, si esta vacio, ROL-ID
    const char* displayName() const;

    // SSID del punto de acceso propio, derivado de la identidad
    const char* apSsid() const;

    // ---------------------------------------------------------------
    // Clave del punto de acceso. NUNCA hay una por defecto, y esa es la
    // parte importante.
    //
    // Con una clave de fabrica ("rcr12345") y un SSID predecible
    // ("RCR-CAM3"), cualquiera que tuviera la clave de MALLA podia mandar
    // el comando de acceso remoto, esperar a que el poste levantara el AP
    // y meterse en su pila TCP/IP sin conocer la configKey. Eso convertia
    // "puedo inyectar alarmas falsas por radio" en "tengo un pie dentro
    // del nodo", que es una capacidad distinta y mucho peor.
    //
    // Ahora: si no hay clave propia puesta a mano, se usa una DERIVADA de
    // la configKey del nodo. La app autorizada ya conoce esa clave, asi
    // que puede calcular la del WiFi y unirse sola; quien solo tiene la
    // clave de malla, no.
    // ---------------------------------------------------------------
    const char* apPassword() const;
    void        setDerivedApPass(const char* p);   // la calcula cfglink

    // Levanta o apaga el WiFi segun v.wifiMode. La llaman los modulos que
    // necesitan red (uplink en los routers, ISAPI en las camaras) en lugar
    // de que cada uno haga su WiFi.begin() por separado.
    // ---------------------------------------------------------------
    // Modo TEMPORAL de red, para el acceso remoto de configuracion.
    //
    // No se persiste NUNCA, y esa es toda la razon de que exista como capa
    // aparte. Antes, encender el punto de acceso escribia directamente en
    // v.wifiMode, que SI va a NVS: cualquier guardado posterior (cerrar el
    // menu, un set con save, un reinicio pedido por la app) fijaba el AP en
    // la flash. El nodo volvia del reinicio con un punto de acceso abierto,
    // en un poste, sin nadie delante y sin plazo de caducidad.
    //
    // Ahora hay dos capas: el modo CONFIGURADO (v.wifiMode, persistente) y
    // el modo EFECTIVO (este override si esta activo). save() solo escribe
    // el primero.
    // ---------------------------------------------------------------
    void    setTempWifiMode(uint8_t mode);   // 0xFF = quitar el override
    void    setTempBle(uint8_t force);       // 0xFF ninguno, 0 apagado, 1 encendido
    uint8_t effectiveWifiMode() const;   // intencion: configurado + override
    // Modo que applyNetwork() ha aplicado de verdad a la radio. No es lo
    // mismo que la intencion: girar el ajuste en el menu cambia el campo
    // pero NO aplica nada (a proposito, para no tirar la conexion por la
    // que estas configurando). Quien decida si hay red que consultar debe
    // mirar esto, no la intencion, o levantara un servidor HTTP y un mDNS
    // anunciando un nodo al que no se puede llegar.
    uint8_t activeWifiMode() const { return _appliedMode; }
    bool    effectiveBleOn() const;

    // Valores de provision guardados en NVS.
    const char* ingestToken() const;
    const char* httpPostUrl() const;
    const char* httpCaPem() const;
    const char* camUser() const;
    const char* camPass() const;
    const char* cameraHost(uint8_t cameraId) const;
    const char* mqttHost() const { return v.mqttHost; }
    const char* mqttUser() const { return v.mqttUser; }
    const char* mqttPass() const { return v.mqttPass; }
    bool    tempOverrideActive() const;

    // link: 0 principal, 1 respaldo
    void applyNetwork(uint8_t link = 0);
    const char* ssidFor(uint8_t link) const { return link ? v.ssid2 : v.ssid; }
    // "wifi" o "4g" del perfil en uso (ver linkKind)
    const char* linkKindName(uint8_t link) const {
        return v.linkKind[link ? 1 : 0] == LINK_KIND_4G ? "4g" : "wifi";
    }
    const char* passFor(uint8_t link) const { return link ? v.pass2 : v.pass; }
    bool hasSecondary() const { return v.ssid2[0] != 0; }
    void netStatus(char* out, size_t cap) const;
    bool netIsClient() const { return v.wifiMode == RCR_WIFI_CLIENT; }

    // --- red de malla -------------------------------------------------
    // Clave en uso. Devuelve nullptr si el nodo no tiene clave en NVS.
    const uint8_t* meshKey() const;
    bool     hasCustomMeshKey() const;

    // --- estado de vida ---
    bool        initialized() const { return v.initialized; }
    uint8_t     role() const        { return v.role; }
    uint8_t     camCount() const    { return isRole(ROLE_CAMERA) ? v.cameras : 0; }
    bool        isRole(uint8_t r) const { return v.initialized && v.role == r; }
    const char* roleName() const;          // "CAM"/"REP"/"RTR"/"S/I"
    const char* enrollCode() const  { return v.enrollCode; }

    // Enrolamiento: aplica red, identidad y rol de una vez. Todo o nada.
    // Devuelve false y no toca nada si algun campo es invalido.
    bool enroll(const char* netName, const char* passphrase, uint16_t nodeId,
                uint8_t role, uint8_t cameras);

    // Vuelve al estado sin inicializar. CONSERVA los contadores del nonce
    // (namespace "rcr": msglim, evtlim, epoch), que no son identidad ni
    // secreto sino el libro de "nunca reutilizar un nonce" del nodo.
    void factoryReset();

    // Deriva la clave de malla de un nombre de red y una frase de paso:
    //   PBKDF2-HMAC-SHA256(frase, "RCR-MESH:" || nombre, 10000, 16 bytes)
    // Reproducible en cualquier lenguaje: en Android es PBKDF2WithHmacSHA256.
    // No se aplica en caliente; exige reiniciar.
    bool     deriveMeshKey(const char* netName, const char* passphrase);

    // Huella de 4 caracteres de la red, para poder VER en la pantalla y en
    // la app en que red esta cada nodo sin ensenar la clave. Es lo que
    // permite detectar el nodo que se quedo en la red vieja.
    const char* netFingerprint() const;

    // Cambios que solo pueden aplicarse reiniciando (hoy: el ID)
    bool needsReboot() const { return _needsReboot; }
    void markNeedsReboot() { _needsReboot = true; }

    // Escritura de campos de texto (desde la consola serie)
    bool setName(const char* v);
    bool setSsid(const char* v);
    bool setPass(const char* v);
    bool setSsid2(const char* v);
    bool setPass2(const char* v);
    bool setApPass(const char* v);
    bool setNodeId(uint32_t v);

private:
    bool _dirty = false;
    bool _needsReboot = false;
    mutable char _nameBuf[24] = {0};
    mutable char _apBuf[24] = {0};
    mutable char _fpBuf[8] = {0};
    // Overrides temporales. Fuera de NodeSettings a proposito: lo que esta
    // en NodeSettings es lo que se guarda, y esto no se guarda jamas.
    uint8_t _tempMode = 0xFF;
    uint8_t _tempBle  = 0xFF;
    uint8_t _appliedMode = 0xFF;   // 0xFF = applyNetwork aun no ha corrido
    char    _derivedApPass[20] = {0};   // solo RAM: se deriva al arrancar
};

extern SettingsStore Settings;
