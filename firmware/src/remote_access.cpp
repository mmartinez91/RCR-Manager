#include "remote_access.h"
#include "settings.h"
#include "config.h"
#include <Arduino.h>

namespace remote {
namespace {

uint8_t  g_iface   = IF_NONE;
uint32_t g_until   = 0;
uint16_t g_defMin  = 10;

// No se guarda ningun "modo previo", y eso es deliberado. Guardarlo obliga a
// un centinela para "no habia ninguno", y RCR_WIFI_OFF vale 0: un nodo con el
// WiFi apagado a proposito volveria como cliente al expirar el plazo y se
// quedaria consumiendo bateria. Aqui solo se pone y se quita un override; al
// quitarlo, manda el modo configurado, que es la unica verdad persistida.
// Por lo mismo, dos concesiones seguidas no pueden dejar nada colgado: la
// segunda sustituye a la primera.

void applyIface(uint8_t iface) {
    switch (iface) {
        case IF_AP:
            Settings.setTempWifiMode(RCR_WIFI_AP);
            Settings.setTempBle(0xFF);
            Settings.applyNetwork();
            break;
        case IF_STA:
            Settings.setTempWifiMode(RCR_WIFI_CLIENT);
            Settings.setTempBle(0xFF);
            Settings.applyNetwork();
            break;
        case IF_BLE:
            // BLE no toca el WiFi: se puede querer el anuncio BLE sin
            // levantar ninguna red. El transporte BLE lee este estado.
            Settings.setTempBle(1);
            break;
        default:
            break;
    }
}

} // namespace

void begin() {
    g_iface = IF_NONE;
    g_until = 0;
    // Al arrancar no hay ningun override: el nodo esta en su modo
    // configurado. Es lo que salva un reinicio a mitad de plazo.
    Settings.setTempWifiMode(0xFF);
    Settings.setTempBle(0xFF);
}

const char* ifaceName(uint8_t iface) {
    switch (iface) {
        case IF_AP:  return "punto de acceso";
        case IF_STA: return "WiFi cliente";
        case IF_BLE: return "BLE";
        default:     return "ninguno";
    }
}

// Identificador del contrato, para el JSON. ifaceName() es castellano para el
// OLED y la consola, y se estaba serializando tal cual: el contrato espera
// "ap"/"sta"/"ble" y la app recibia "punto de acceso". Cualquier cliente que
// implemente docs/config-link.md al pie de la letra no reconoce ese valor.
const char* ifaceId(uint8_t iface) {
    switch (iface) {
        case IF_AP:  return "ap";
        case IF_STA: return "sta";
        case IF_BLE: return "ble";
        default:     return "";
    }
}

uint16_t defaultMinutes() { return g_defMin; }

void setDefaultMinutes(uint16_t m) {
    if (m < MIN_MINUTES) m = MIN_MINUTES;
    if (m > MAX_MINUTES) m = MAX_MINUTES;
    g_defMin = m;
}

bool grant(uint8_t iface, uint16_t minutes, const char* who) {
    if (iface != IF_AP && iface != IF_STA && iface != IF_BLE) return false;
    if (minutes < MIN_MINUTES) minutes = MIN_MINUTES;
    if (minutes > MAX_MINUTES) minutes = MAX_MINUTES;

    // Si ya habia otro acceso concedido, se sustituye: dos interfaces
    // abiertas a la vez es mas superficie de la que hace falta para
    // configurar un nodo.
    if (g_iface != IF_NONE && g_iface != iface) {
        Serial.printf("[acceso] se cierra %s para abrir %s\n",
                      ifaceName(g_iface), ifaceName(iface));
    }

    g_iface = iface;
    g_until = millis() + (uint32_t)minutes * 60000UL;
    applyIface(iface);

    Serial.printf("[acceso] %s ABIERTO %u min (pedido por %s)\n",
                  ifaceName(iface), minutes, who ? who : "?");
    if (iface == IF_AP) {
        Serial.printf("[acceso] SSID %s, el nodo responde en 192.168.4.1\n",
                      Settings.apSsid());
        // Aqui no se repite la clave: en un nodo provisionado ya la imprime
        // cfglink::begin() al arrancar, y en uno virgen es el codigo de su
        // pantalla.
        Serial.printf("[acceso] clave WPA2: %s\n",
                      Settings.initialized() ? "apPass o la derivada de configKey"
                                             : "el codigo de alta de la pantalla");
    }
    if (iface == IF_BLE && !Settings.effectiveBleOn()) {
        Serial.println("[acceso] (el transporte BLE aun no esta compilado en");
        Serial.println("[acceso]  este firmware: el plazo corre pero no anuncia)");
    }
    return true;
}

void revoke(const char* why) {
    if (g_iface == IF_NONE) return;
    Serial.printf("[acceso] %s cerrado (%s)\n", ifaceName(g_iface),
                  why ? why : "sin motivo");
    g_iface = IF_NONE;
    g_until = 0;
    Settings.setTempWifiMode(0xFF);
    Settings.setTempBle(0xFF);
    // Se vuelve al modo configurado, que es el que esta en NVS
    Settings.applyNetwork();
}

// Semantica del reinicio, escrita a proposito: un reinicio CIERRA la ventana.
// Es lo unico seguro en un poste, y sale gratis porque la ventana no toca NVS.
// Si algun dia se quisiera que sobreviviera, habria que persistir un instante
// absoluto, y el nodo no tiene reloj: seria persistir una mentira.
void loop(uint32_t now) {
    if (g_iface == IF_NONE) return;
    if ((int32_t)(now - g_until) < 0) return;
    revoke("se agoto el plazo");
}

uint8_t active() { return g_iface; }

uint32_t leftS(uint32_t now) {
    if (g_iface == IF_NONE) return 0;
    if ((int32_t)(now - g_until) >= 0) return 0;
    return (uint32_t)(g_until - now) / 1000UL;
}

} // namespace remote
