#include "serie_lora.h"
#include "config.h"
#include "duty_cycle.h"
#include "mesh_frame.h"
#include "mesh_node.h"
#include "settings.h"
#include "uplink.h"

#include <Arduino.h>
#include <string.h>

namespace {

uint8_t todos(uint8_t total) { return (uint8_t)((1u << total) - 1); }

uint8_t largoFrag(uint16_t n, uint8_t total, uint8_t idx) {
    return (idx + 1 < total) ? SERIE_DATOS_FRAG
                             : (uint8_t)(n - (uint16_t)idx * SERIE_DATOS_FRAG);
}

uint32_t aireFrag(uint8_t datos) {
    return DutyCycleGuard::airtimeMs(sizeof(MeshHeader) + SERIE_CABECERA + datos + RCR_MIC_LEN);
}

uint32_t aireAcuse() {
    return DutyCycleGuard::airtimeMs(sizeof(MeshHeader) + SERIE_ACK_LEN + RCR_MIC_LEN);
}

uint8_t g_perder = 0;   // % de descarte simulado (banco)

bool descarteSimulado() {
    return g_perder && (uint8_t)random(100) < g_perder;
}

// --- Emisor -------------------------------------------------------------
constexpr uint8_t SALIENTES = 3;
// Hueco que se deja libre en la cola de la malla para las repeticiones de
// los vecinos: el tunel no puede ser el motivo de que la malla deje de
// repetir una alarma ajena.
constexpr uint8_t COLA_LIBRE = MESH_TX_QUEUE_SLOTS / 2;

enum Estado : uint8_t { LIBRE, ENVIANDO, ESPERANDO };

struct Saliente {
    Estado   estado = LIBRE;
    uint32_t orden = 0;        // FIFO entre las encoladas
    uint8_t  puerto = 0;
    uint8_t  seq = 0;
    uint8_t  total = 0;
    uint16_t destino = 0;
    uint16_t n = 0;
    uint8_t  pendiente = 0;    // fragmentos por (re)enviar
    uint8_t  acusados = 0;     // confirmados por el destino
    uint8_t  intentos = 0;     // plazos de acuse vencidos
    uint8_t  emitidos = 0;     // fragmentos puestos en el aire, reenvios incluidos
    uint32_t plazo = 0;        // fin de la espera de acuse
    uint32_t inicio = 0;
    uint8_t  datos[SERIE_MAX_TRAMA];
};

Saliente g_out[SALIENTES];
uint8_t  g_seq   = 0;
uint32_t g_orden = 0;
// Cuando puede salir el proximo fragmento. Sin esta pausa, el repetidor
// esta reemitiendo el fragmento anterior justo cuando llega el siguiente, y
// como la radio no escucha mientras transmite, lo pierde.
uint32_t g_proximoFrag = 0;
uint32_t g_txAcusadas = 0, g_txSinAcuse = 0, g_txFrags = 0, g_txReenvios = 0,
         g_txRechazadas = 0;

uint32_t esperaAcuse(uint8_t intentos) {
    uint32_t t = SERIE_ESPERA_ACUSE_MS;
    for (uint8_t i = 0; i < intentos; ++i) t = t * 3 / 2;
    return t;
}

uint8_t bitsPuestos(uint8_t m) {
    uint8_t c = 0;
    for (; m; m &= (uint8_t)(m - 1)) ++c;
    return c;
}

void plazosDeAcuse(uint32_t now) {
    for (auto& s : g_out) {
        if (s.estado != ESPERANDO || (int32_t)(now - s.plazo) < 0) continue;
        s.intentos++;
        if (s.intentos >= SERIE_MAX_INTENTOS) {
            g_txSinAcuse++;
            Serial.printf("[rs485] LORA SIN ACUSE seq=%u destino=%u acusados=%u/%u tras %u intentos: "
                          "se abandona\n", s.seq, s.destino, bitsPuestos(s.acusados), s.total,
                          s.intentos);
            s.estado = LIBRE;
            continue;
        }
        // Sin noticias del destino. Si ya confirmo el ultimo fragmento, lo
        // que falta es conocido y se reenvia; si no, se reenvia SOLO el
        // ultimo como sondeo: el destino contesta con lo que tiene y no se
        // gasta aire en fragmentos que quiza ya llegaron.
        const uint8_t ultimo = (uint8_t)(1u << (s.total - 1));
        const bool conocido = (s.acusados & ultimo) != 0;
        s.pendiente = conocido ? (uint8_t)(todos(s.total) & ~s.acusados) : ultimo;
        s.estado = ENVIANDO;
        Serial.printf("[rs485] LORA sin acuse seq=%u (intento %u/%u): reenvio %s\n", s.seq,
                      s.intentos + 1, SERIE_MAX_INTENTOS,
                      conocido ? "lo que falta" : "el ultimo fragmento como sondeo");
    }
}

void soltarFragmento(uint32_t now) {
    if (Mesh.queueDepth() >= COLA_LIBRE) return;
    if ((int32_t)(now - g_proximoFrag) < 0) return;

    // La mas antigua primero: los fragmentos de una trama salen seguidos
    Saliente* s = nullptr;
    for (auto& c : g_out) {
        if (c.estado == ENVIANDO && (!s || (int32_t)(c.orden - s->orden) < 0)) s = &c;
    }
    if (!s) return;

    uint8_t idx = 0;
    while (!(s->pendiente & (1u << idx))) ++idx;
    const uint8_t largo = largoFrag(s->n, s->total, idx);
    // Tambien por fragmento: la cola de la malla descarta en silencio una
    // trama ordinaria sin presupuesto. Si no cabe ahora, espera.
    const uint32_t aire = aireFrag(largo);
    if (!Mesh.duty().allowsRoutine(aire, now)) return;

    uint8_t pl[SERIE_CABECERA + SERIE_DATOS_FRAG];
    pl[0] = s->puerto;
    pl[1] = s->seq;
    pl[2] = (uint8_t)((idx << 4) | s->total);
    pl[3] = (uint8_t)(s->destino & 0xFF);
    pl[4] = (uint8_t)(s->destino >> 8);
    memcpy(pl + SERIE_CABECERA, s->datos + (size_t)idx * SERIE_DATOS_FRAG, largo);
    if (!Mesh.sendSerial(pl, (uint8_t)(SERIE_CABECERA + largo))) return;   // se reintenta

    g_txFrags++;
    if (s->emitidos >= s->total) g_txReenvios++;
    s->emitidos++;
    s->pendiente &= (uint8_t)~(1u << idx);
    // Pausa: el aire de este fragmento, la espera maxima de un vecino antes
    // de repetirlo y el aire de esa repeticion, con margen. Medido en banco:
    // con los fragmentos seguidos, un repetidor a un salto perdia uno de cada
    // dos (2/24 tramas largas completas).
    g_proximoFrag = now + 2 * aire + MESH_RELAY_JITTER_MAX_MS + 300;

    if (s->pendiente == 0) {
        s->estado = ESPERANDO;
        s->plazo  = now + esperaAcuse(s->intentos);
    }
}

void recibirAcuse(const MeshHeader& h, const uint8_t* p) {
    if (h.payloadLen < SERIE_ACK_LEN) return;
    const uint16_t para = (uint16_t)(p[0] | (p[1] << 8));
    if (para != Settings.v.nodeId) return;
    if (descarteSimulado()) {
        Serial.printf("[rs485] (perdida simulada) acuse de %u seq=%u\n", h.originId, p[3]);
        return;
    }
    const uint8_t puerto = p[2], seq = p[3], total = p[4], mascara = p[5];

    for (auto& s : g_out) {
        if (s.estado == LIBRE || s.puerto != puerto || s.seq != seq || s.total != total) continue;
        if (s.destino != h.originId && s.destino != SERIE_DESTINO_ROUTER) continue;
        s.acusados |= (uint8_t)(mascara & todos(total));
        if (s.acusados == todos(total)) {
            g_txAcusadas++;
            Serial.printf("[rs485] LORA acusada seq=%u frags=%u emitidos=%u intentos=%u ms=%lu\n",
                          s.seq, s.total, s.emitidos, s.intentos + 1,
                          (unsigned long)(millis() - s.inicio));
            s.estado = LIBRE;
        } else {
            // Acuse parcial: se reenvia solo lo que falta, ya
            s.pendiente |= (uint8_t)(todos(total) & ~s.acusados);
            s.estado = ENVIANDO;
            Serial.printf("[rs485] LORA acuse parcial seq=%u: faltan %u de %u\n", s.seq,
                          bitsPuestos(s.pendiente), s.total);
        }
        return;
    }
    // Acuse de una trama ya cerrada (copia tardia): no hay nada que hacer
}

// --- Receptor -------------------------------------------------------------
constexpr uint8_t  ENTRANTES     = 4;
constexpr uint8_t  HECHAS        = 8;
constexpr uint32_t HECHA_VIDA_MS = 120000;

struct Entrante {
    bool     usado = false;
    uint16_t origen = 0;
    uint8_t  puerto = 0;
    uint8_t  seq = 0;
    uint8_t  total = 0;
    uint8_t  mascara = 0;      // bit i = fragmento i recibido
    uint8_t  largoUltimo = 0;
    uint32_t inicio = 0;
    float    rssi = 0, snr = 0;
    uint8_t  saltos = 0;
    MeshHeader ultimo{};       // cabecera del ultimo fragmento, para el uplink
    uint8_t  datos[SERIE_MAX_TRAMA];
};

// Tramas ya entregadas: si llega otra vez un fragmento suyo es que el
// origen no oyo el acuse. Se vuelve a acusar, pero NO se entrega otra vez.
struct Hecha {
    bool     usado = false;
    uint16_t origen = 0;
    uint8_t  puerto = 0;
    uint8_t  seq = 0;
    uint32_t t = 0;
};

Entrante g_in[ENTRANTES];
Hecha    g_hechas[HECHAS];
uint8_t  g_hechaSig = 0;
uint32_t g_rxTramas = 0, g_rxIncompletas = 0, g_rxMalformadas = 0, g_rxDuplicadas = 0,
         g_acusesTx = 0, g_simuladas = 0;

void enviarAcuse(uint16_t para, uint8_t puerto, uint8_t seq, uint8_t total, uint8_t mascara) {
    uint8_t pl[SERIE_ACK_LEN] = { (uint8_t)(para & 0xFF), (uint8_t)(para >> 8), puerto, seq,
                                  total, mascara };
    if (!Mesh.duty().allowsRoutine(aireAcuse(), millis())) {
        Serial.println("[rs485] acuse retenido por el duty cycle: el origen reintentara");
        return;
    }
    if (Mesh.sendSerialAck(pl, sizeof(pl))) g_acusesTx++;
}

void volcarCompleta(const Entrante& e) {
    const size_t n = (size_t)(e.total - 1) * SERIE_DATOS_FRAG + e.largoUltimo;
    g_rxTramas++;
    // Mismo formato que sin fragmentos: el comprobador del PC
    // (tools/banco/rs485_prueba.py) no tiene que distinguir.
    Serial.printf("[rs485] LORA de=%u puerto=%u saltos=%u rssi=%.1f snr=%.1f n=%u hex=",
                  e.origen, e.puerto, e.saltos, e.rssi, e.snr, (unsigned)n);
    for (size_t i = 0; i < n; ++i) Serial.printf("%02x", e.datos[i]);
    Serial.print(" txt=\"");
    for (size_t i = 0; i < n; ++i) {
        const uint8_t c = e.datos[i];
        Serial.write((c >= 0x20 && c < 0x7F && c != '"') ? (char)c : '.');
    }
    Serial.printf("\" frags=%u\n", e.total);

    // En un router, entregar es subirla. El acuse LoRa sale igual aunque no
    // haya Internet en este momento: significa "ha llegado al router", y la
    // cola offline del uplink la reintenta hasta la nube.
    if (Settings.isRole(ROLE_ROUTER)) {
        RxInfo rx{};
        rx.rssi = e.rssi;
        rx.snr  = e.snr;
        const uint8_t st = Uplink.publishSerial(e.ultimo, rx, e.puerto, e.seq, e.total,
                                                e.datos, n);
        Serial.printf("[rs485] trama seq=%u de %u %s\n", e.seq, e.origen,
                      st == 0 ? "subida a la plataforma" : "en la cola del uplink");
    }
}

void descartarIncompleta(Entrante& e, const char* motivo) {
    g_rxIncompletas++;
    Serial.printf("[rs485] LORA incompleta de=%u puerto=%u seq=%u tiene=", e.origen,
                  e.puerto, e.seq);
    for (uint8_t i = 0; i < e.total; ++i) Serial.print((e.mascara & (1u << i)) ? '1' : '0');
    Serial.printf(" (%s)\n", motivo);
    e.usado = false;
}

bool yaEntregada(uint16_t origen, uint8_t puerto, uint8_t seq, uint32_t now) {
    for (auto& h : g_hechas) {
        if (h.usado && (int32_t)(now - h.t) > (int32_t)HECHA_VIDA_MS) h.usado = false;
        if (h.usado && h.origen == origen && h.puerto == puerto && h.seq == seq) return true;
    }
    return false;
}

void recibirFragmento(const MeshHeader& h, const uint8_t* p, const RxInfo& rx) {
    const uint32_t now = millis();
    if (h.payloadLen <= SERIE_CABECERA) { g_rxMalformadas++; return; }

    const uint16_t destino = (uint16_t)(p[3] | (p[4] << 8));
    const bool paraMi = destino == Settings.v.nodeId ||
                        (destino == SERIE_DESTINO_ROUTER && Settings.isRole(ROLE_ROUTER));
    if (!paraMi) return;   // la malla ya se encarga de repetirlo

    const uint8_t puerto = p[0];
    const uint8_t seq    = p[1];
    const uint8_t idx    = p[2] >> 4;
    const uint8_t total  = p[2] & 0x0F;
    const uint8_t largo  = (uint8_t)(h.payloadLen - SERIE_CABECERA);

    if (descarteSimulado()) {
        g_simuladas++;
        Serial.printf("[rs485] (perdida simulada) fragmento %u/%u seq=%u\n", idx + 1, total, seq);
        return;
    }
    // Un fragmento que no es el ultimo tiene el tamano exacto: si no, no se
    // sabria donde va el siguiente.
    if (total == 0 || total > SERIE_MAX_FRAG || idx >= total || largo > SERIE_DATOS_FRAG ||
        (idx + 1 < total && largo != SERIE_DATOS_FRAG)) {
        g_rxMalformadas++;
        Serial.printf("[rs485] LORA fragmento malformado de=%u (%u/%u, %u B)\n",
                      h.originId, idx, total, largo);
        return;
    }

    if (yaEntregada(h.originId, puerto, seq, now)) {
        g_rxDuplicadas++;
        enviarAcuse(h.originId, puerto, seq, total, todos(total));
        return;
    }

    Entrante* e = nullptr;
    for (auto& c : g_in) {
        if (c.usado && c.origen == h.originId && c.puerto == puerto && c.seq == seq) { e = &c; break; }
    }
    if (e && e->total != total) {
        descartarIncompleta(*e, "el total de fragmentos no coincide");
        e = nullptr;
    }
    if (!e) {
        for (auto& c : g_in) if (!c.usado) { e = &c; break; }
        if (!e) {
            // Sin hueco: se sacrifica la recomposicion mas antigua, diciendolo
            e = &g_in[0];
            for (auto& c : g_in) if ((int32_t)(c.inicio - e->inicio) < 0) e = &c;
            descartarIncompleta(*e, "sin hueco para otra trama");
        }
        *e = Entrante{};
        e->usado  = true;
        e->origen = h.originId;
        e->puerto = puerto;
        e->seq    = seq;
        e->total  = total;
        e->inicio = now;
    }

    memcpy(e->datos + (size_t)idx * SERIE_DATOS_FRAG, p + SERIE_CABECERA, largo);
    if (idx + 1 == total) e->largoUltimo = largo;
    e->mascara |= (uint8_t)(1u << idx);
    e->rssi   = rx.rssi;
    e->snr    = rx.snr;
    e->saltos = h.hopCount;
    e->ultimo = h;

    if (e->mascara == todos(total)) {
        volcarCompleta(*e);
        g_hechas[g_hechaSig] = Hecha{ true, e->origen, e->puerto, e->seq, now };
        g_hechaSig = (uint8_t)((g_hechaSig + 1) % HECHAS);
        enviarAcuse(e->origen, e->puerto, e->seq, e->total, e->mascara);
        e->usado = false;
    } else if (idx + 1 == total) {
        // Ha llegado el ultimo y faltan otros: acuse parcial, para que el
        // origen reenvie ya lo que falta en vez de esperar a su plazo.
        enviarAcuse(e->origen, e->puerto, e->seq, e->total, e->mascara);
    }
}

} // namespace

namespace serielora {

bool enviar(uint8_t puerto, uint16_t destino, const uint8_t* datos, size_t n) {
    const uint32_t now = millis();
    if (!Settings.initialized()) {
        Serial.println("[rs485] no se reenvia: nodo sin alta (la radio esta apagada)");
        return false;
    }
    if (n == 0 || n > SERIE_MAX_TRAMA) {
        g_txRechazadas++;
        Serial.printf("[rs485] LORA no cabe: %u B, maximo %u\n", (unsigned)n, SERIE_MAX_TRAMA);
        return false;
    }

    Saliente* libre = nullptr;
    for (auto& s : g_out) if (s.estado == LIBRE) { libre = &s; break; }
    if (!libre) {
        g_txRechazadas++;
        Serial.println("[rs485] LORA retenida: ya hay 3 tramas esperando turno o acuse");
        return false;
    }

    // La trama ENTERA tiene que caber en el presupuesto ordinario, sumando lo
    // que ya espera en el tunel: si no, se aceptarian tramas que despues se
    // quedarian a medias.
    const uint8_t total = (uint8_t)((n + SERIE_DATOS_FRAG - 1) / SERIE_DATOS_FRAG);
    uint32_t aire = 0;
    for (uint8_t i = 0; i < total; ++i) aire += aireFrag(largoFrag((uint16_t)n, total, i));
    for (const auto& s : g_out) {
        if (s.estado == LIBRE) continue;
        for (uint8_t i = 0; i < s.total; ++i) {
            if (s.pendiente & (1u << i)) aire += aireFrag(largoFrag(s.n, s.total, i));
        }
    }
    if (!Mesh.duty().allowsRoutine(aire, now)) {
        g_txRechazadas++;
        Serial.printf("[rs485] LORA retenida: %u fragmentos (%lu ms de aire) no caben en el duty cycle\n",
                      total, (unsigned long)aire);
        return false;
    }

    libre->estado    = ENVIANDO;
    libre->orden     = g_orden++;
    libre->puerto    = puerto;
    libre->seq       = g_seq++;
    libre->total     = total;
    libre->destino   = destino;
    libre->n         = (uint16_t)n;
    libre->pendiente = todos(total);
    libre->acusados  = 0;
    libre->intentos  = 0;
    libre->emitidos  = 0;
    libre->inicio    = now;
    memcpy(libre->datos, datos, n);
    return true;
}

void servicio(uint32_t) {
    // millis() y no el 'now' del principio del bucle: recibir() sella el
    // inicio con millis() DESPUES, en la misma vuelta (desde Mesh.loop), y
    // now - inicio sin signo daba la vuelta. Cada trama caducaba al llegar su
    // primer fragmento: solo pasaban las de un fragmento.
    const uint32_t now = millis();
    for (auto& e : g_in) {
        if (e.usado && (int32_t)(now - e.inicio) > (int32_t)SERIE_PLAZO_MS) {
            descartarIncompleta(e, "plazo agotado");
        }
    }
    if (!Settings.initialized()) return;
    plazosDeAcuse(now);
    soltarFragmento(now);
}

void recibir(const MeshHeader& h, const uint8_t* p, const RxInfo& rx) {
    if (h.msgType == MSG_SERIAL)          recibirFragmento(h, p, rx);
    else if (h.msgType == MSG_SERIAL_ACK) recibirAcuse(h, p);
}

void perder(uint8_t porcentaje) {
    g_perder = porcentaje > 100 ? 100 : porcentaje;
    Serial.printf("[rs485] perdida simulada: %u %% de lo que llega al tunel%s\n", g_perder,
                  g_perder ? " (solo banco; se borra al reiniciar)" : "");
}

void estado() {
    uint8_t esperando = 0, enCurso = 0;
    for (const auto& s : g_out) if (s.estado != LIBRE) esperando++;
    for (const auto& e : g_in) if (e.usado) enCurso++;
    Serial.printf("[rs485] lora TX: acusadas=%lu sinAcuse=%lu fragmentos=%lu reenvios=%lu "
                  "rechazadas=%lu enCurso=%u\n",
                  (unsigned long)g_txAcusadas, (unsigned long)g_txSinAcuse,
                  (unsigned long)g_txFrags, (unsigned long)g_txReenvios,
                  (unsigned long)g_txRechazadas, esperando);
    Serial.printf("[rs485] lora RX: tramas=%lu duplicadas=%lu incompletas=%lu malformadas=%lu "
                  "acuses=%lu recomponiendo=%u perdidaSimulada=%u%% (%lu)\n",
                  (unsigned long)g_rxTramas, (unsigned long)g_rxDuplicadas,
                  (unsigned long)g_rxIncompletas, (unsigned long)g_rxMalformadas,
                  (unsigned long)g_acusesTx, enCurso, g_perder, (unsigned long)g_simuladas);
}

} // namespace serielora
