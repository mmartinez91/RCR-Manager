#include "datos_acuse.h"
#include "config.h"
#include "duty_cycle.h"
#include "mesh_frame.h"
#include "mesh_node.h"
#include "settings.h"

#include "selector.h"
#include "tlv.h"
#include "value_types.h"

#include <Arduino.h>
#include <esp_random.h>
#include <string.h>

using namespace datacore;

namespace {

constexpr uint8_t  PENDIENTES   = 4;
constexpr uint32_t ESPERA_MS    = 4000;   // primer plazo, x1,5 por intento
constexpr uint8_t  MAX_INTENTOS = 5;
constexpr uint8_t  ACK_LEN      = 4;
constexpr uint8_t  PAYLOAD_MAX  = RCR_MAX_FRAME - sizeof(MeshHeader) - RCR_MIC_LEN;

uint8_t g_perder = 0;
bool descarteSimulado() { return g_perder && (uint8_t)random(100) < g_perder; }

// --- Emisor -------------------------------------------------------------
struct Pendiente {
    bool     usado = false;
    uint16_t id = 0;
    bool     critica = false;
    uint8_t  intentos = 0;     // plazos vencidos
    uint32_t plazo = 0;
    uint32_t inicio = 0;
    uint8_t  len = 0;
    uint8_t  payload[PAYLOAD_MAX];
    uint8_t  nCanales = 0;
    uint8_t  canales[16];
};

Pendiente g_pend[PENDIENTES];
// En memoria RTC: sobreviven al deep sleep del nodo dormido. Si el FRAME_ID
// volviera a empezar al azar en cada ciclo, alguno acabaria cayendo en la
// tabla de recientes del router y la trama se tomaria por un reintento.
RTC_DATA_ATTR uint16_t g_id = 0;
RTC_DATA_ATTR bool     g_idIniciado = false;
uint32_t  g_acusadas = 0, g_abandonadas = 0, g_reenvios = 0, g_sinHueco = 0;
void    (*g_reMarcar)(uint8_t) = nullptr;   // lo fija servicio()

void abandonar(Pendiente& p, const char* motivo) {
    g_abandonadas++;
    Serial.printf("[datos] DATOS SIN ACUSE id=%u (%s): %u canales de alarma vuelven a quedar "
                  "pendientes\n", p.id, motivo, p.nCanales);
    for (uint8_t i = 0; i < p.nCanales; ++i) if (g_reMarcar) g_reMarcar(p.canales[i]);
    p.usado = false;
}

uint32_t espera(uint8_t intentos) {
    uint32_t t = ESPERA_MS;
    for (uint8_t i = 0; i < intentos; ++i) t = t * 3 / 2;
    return t;
}

// --- Router ---------------------------------------------------------------
constexpr uint8_t  VISTAS        = 16;
constexpr uint32_t VISTA_VIDA_MS = 120000;

struct Vista {
    bool     usado = false;
    uint16_t origen = 0;
    uint16_t id = 0;
    uint32_t t = 0;
};

Vista    g_vistas[VISTAS];
uint8_t  g_vistaSig = 0;
uint32_t g_acusesTx = 0, g_duplicadas = 0, g_simuladas = 0;

bool frameId(const MeshHeader& h, const uint8_t* p, uint16_t& id) {
    // El FRAME_ID va el primero, justo detras de los flags: no hace falta
    // recorrer la trama entera.
    if (h.payloadLen < 1 + datosacuse::ITEM_FRAME_ID_LEN) return false;
    if (p[1] != 0 || p[2] != VT_FRAME_ID) return false;
    id = (uint16_t)(p[3] | (p[4] << 8));
    return true;
}

} // namespace

namespace datosacuse {

bool necesita(uint8_t flags) {
    return (flags & (FRAME_FLAG_CRITICAL | FRAME_FLAG_ALARM)) != 0;
}

uint8_t esperando() {
    uint8_t n = 0;
    for (const auto& p : g_pend) if (p.usado) n++;
    return n;
}

void abandonarTodo(void (*reMarcar)(uint8_t canal)) {
    g_reMarcar = reMarcar;
    for (auto& p : g_pend) if (p.usado) abandonar(p, "el nodo se va a dormir");
}

uint16_t nuevoId() {
    if (!g_idIniciado) {
        g_id = (uint16_t)esp_random();
        g_idIniciado = true;
    }
    return g_id++;
}

void registrar(uint16_t id, const uint8_t* payload, uint8_t len, bool critica,
               const uint8_t* canalesAlarma, uint8_t nCanales) {
    Pendiente* p = nullptr;
    for (auto& c : g_pend) if (!c.usado) { p = &c; break; }
    if (!p) {
        // Sin hueco: se deja de esperar la mas antigua, pero sus alarmas
        // vuelven a quedar pendientes, igual que si se agotaran los intentos.
        g_sinHueco++;
        p = &g_pend[0];
        for (auto& c : g_pend) if ((int32_t)(c.inicio - p->inicio) < 0) p = &c;
        abandonar(*p, "sin hueco para esperar mas tramas");
    }
    const uint32_t now = millis();
    *p = Pendiente{};
    p->usado    = true;
    p->id       = id;
    p->critica  = critica;
    p->inicio   = now;
    p->plazo    = now + espera(0);
    p->len      = len;
    memcpy(p->payload, payload, len);
    p->nCanales = nCanales > sizeof(p->canales) ? sizeof(p->canales) : nCanales;
    memcpy(p->canales, canalesAlarma, p->nCanales);
}

void servicio(void (*reMarcar)(uint8_t canal)) {
    g_reMarcar = reMarcar;
    const uint32_t now = millis();
    for (auto& p : g_pend) {
        if (!p.usado || (int32_t)(now - p.plazo) < 0) continue;
        p.intentos++;
        if (p.intentos >= MAX_INTENTOS) {
            abandonar(p, "intentos agotados");
            continue;
        }
        const uint32_t aire = DutyCycleGuard::airtimeMs(sizeof(MeshHeader) + p.len + RCR_MIC_LEN);
        const bool cabe = p.critica ? Mesh.duty().allows(aire, now)
                                    : Mesh.duty().allowsRoutine(aire, now);
        if (cabe && Mesh.sendData(p.payload, p.len, p.critica)) {
            g_reenvios++;
            Serial.printf("[datos] sin acuse id=%u: reintento %u/%u\n", p.id, p.intentos + 1,
                          MAX_INTENTOS);
        } else {
            Serial.printf("[datos] sin acuse id=%u: reintento retenido (%s)\n", p.id,
                          cabe ? "cola de la malla" : "duty cycle");
        }
        p.plazo = now + espera(p.intentos);
    }
}

void acuse(const MeshHeader& h, const uint8_t* pl) {
    if (h.payloadLen < ACK_LEN) return;
    const uint16_t para = (uint16_t)(pl[0] | (pl[1] << 8));
    if (para != Settings.v.nodeId) return;
    const uint16_t id = (uint16_t)(pl[2] | (pl[3] << 8));
    if (descarteSimulado()) {
        Serial.printf("[datos] (perdida simulada) acuse id=%u de %u\n", id, h.originId);
        return;
    }
    for (auto& p : g_pend) {
        if (!p.usado || p.id != id) continue;
        g_acusadas++;
        Serial.printf("[datos] acusada id=%u por %u intentos=%u ms=%lu\n", id, h.originId,
                      p.intentos + 1, (unsigned long)(millis() - p.inicio));
        p.usado = false;
        return;
    }
    // Acuse tardio de una trama ya cerrada (el otro router, o un reintento): nada
}

bool recibirDatos(const MeshHeader& h, const uint8_t* p) {
    if (!Settings.isRole(ROLE_ROUTER)) return false;
    uint16_t id;
    if (!frameId(h, p, id)) return false;   // trama sin acuse pedido: como siempre

    if (descarteSimulado()) {
        g_simuladas++;
        Serial.printf("[datos] (perdida simulada) trama id=%u de %u\n", id, h.originId);
        return true;   // como si no hubiera llegado: ni acuse, ni entrega, ni subida
    }

    // Acuse SIEMPRE, tambien a un reintento: si el origen reintenta es que
    // no oyo el acuse anterior.
    const uint8_t ack[ACK_LEN] = { (uint8_t)(h.originId & 0xFF), (uint8_t)(h.originId >> 8),
                                   (uint8_t)(id & 0xFF), (uint8_t)(id >> 8) };
    const uint32_t aire = DutyCycleGuard::airtimeMs(sizeof(MeshHeader) + ACK_LEN + RCR_MIC_LEN);
    if (Mesh.duty().allows(aire, millis()) && Mesh.sendDataAck(ack, ACK_LEN)) g_acusesTx++;

    const uint32_t now = millis();
    for (auto& v : g_vistas) {
        if (v.usado && (int32_t)(now - v.t) > (int32_t)VISTA_VIDA_MS) v.usado = false;
        if (v.usado && v.origen == h.originId && v.id == id) {
            g_duplicadas++;
            return true;   // reintento: ya entregada y subida
        }
    }
    g_vistas[g_vistaSig] = Vista{ true, h.originId, id, now };
    g_vistaSig = (uint8_t)((g_vistaSig + 1) % VISTAS);
    return false;
}

void perder(uint8_t porcentaje) {
    g_perder = porcentaje > 100 ? 100 : porcentaje;
    Serial.printf("[datos] perdida simulada: %u %% (MSG_DATA en el router, acuses en el emisor)%s\n",
                  g_perder, g_perder ? "; solo banco, se borra al reiniciar" : "");
}

void estado() {
    uint8_t esperando = 0;
    for (const auto& p : g_pend) if (p.usado) esperando++;
    Serial.printf("[datos] acuse TX: acusadas=%lu abandonadas=%lu reintentos=%lu sinHueco=%lu "
                  "esperando=%u | router: acuses=%lu duplicadas=%lu perdidaSimulada=%u%% (%lu)\n",
                  (unsigned long)g_acusadas, (unsigned long)g_abandonadas,
                  (unsigned long)g_reenvios, (unsigned long)g_sinHueco, esperando,
                  (unsigned long)g_acusesTx, (unsigned long)g_duplicadas, g_perder,
                  (unsigned long)g_simuladas);
}

} // namespace datosacuse
