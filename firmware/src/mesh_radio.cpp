#include "mesh_radio.h"
#include "settings.h"
#include "config.h"
#include "board_pins.h"
#include "duty_cycle.h"
#include <Arduino.h>
#include <SPI.h>
#include <RadioLib.h>

MeshRadio Radio;

namespace {

SPIClass loraSpi(FSPI);
SX1262   radio = new Module(PIN_LORA_NSS, PIN_LORA_DIO1, PIN_LORA_RST,
                           PIN_LORA_BUSY, loraSpi);

// Bandera que levanta el hardware. Solo se toca aqui y en el loop.
volatile bool  g_radioEvent = false;
volatile bool  g_scanning   = false;

// Margen sobre el airtime teorico antes de dar una TX por colgada.
constexpr uint32_t TX_TIMEOUT_MARGIN_MS = 2000;

// Silencio total tolerado antes de rearmar la escucha / reiniciar el chip.
// Referencia: todos los nodos emiten telemetria cada 5 min.
constexpr uint32_t RX_SILENCE_REARM_MS  = 12UL * 60UL * 1000UL;
constexpr uint32_t RX_SILENCE_REINIT_MS = 35UL * 60UL * 1000UL;

void IRAM_ATTR onRadioIrq() {
    if (!g_scanning) g_radioEvent = true;
}

} // namespace

bool MeshRadio::begin() {
    loraSpi.begin(PIN_LORA_SCK, PIN_LORA_MISO, PIN_LORA_MOSI, PIN_LORA_NSS);

    int state = radio.begin(LORA_FREQ_MHZ, LORA_BW_KHZ, LORA_SF, LORA_CR,
                            LORA_SYNC_WORD, LORA_TX_POWER_DBM,
                            LORA_PREAMBLE_LEN, LORA_TCXO_VOLTAGE, false);
    if (state != RADIOLIB_ERR_NONE) {
        Serial.printf("[radio] begin() fallo, codigo %d\n", state);
        return false;
    }

    // En la Heltec V3 el conmutador de RF lo controla DIO2 del SX1262
    radio.setDio2AsRfSwitch(true);
    radio.setCurrentLimit(140.0f);
    if (LORA_RX_BOOSTED_GAIN) radio.setRxBoostedGainMode(true);

    radio.setPacketReceivedAction(onRadioIrq);
    radio.setPacketSentAction(onRadioIrq);

    state = radio.startReceive();
    if (state != RADIOLIB_ERR_NONE) {
        Serial.printf("[radio] startReceive() fallo, codigo %d\n", state);
        return false;
    }

    _ready = true;
    Serial.printf("[radio] SX1262 OK  %.3f MHz  SF%d  BW%.1f kHz  CR4/%d  %d dBm\n",
                  LORA_FREQ_MHZ, LORA_SF, LORA_BW_KHZ, LORA_CR, LORA_TX_POWER_DBM);
    return true;
}

bool MeshRadio::poll(uint8_t* buf, size_t bufCap, size_t& outLen, RxInfo& info) {
    if (!_ready || !g_radioEvent) return false;
    g_radioEvent = false;

    // DIO1 es UN pin con UNA sola ISR de flanco, y setPacketReceivedAction()
    // y setPacketSentAction() son la MISMA setDio1Action() en RadioLib
    // (SX126x_config.cpp:20-31). Un unico bit no puede distinguir "he
    // recibido" de "he acabado de transmitir", asi que hay que preguntarle
    // al chip.
    //
    // Por que importa: si una trama termina de llegar justo entre este
    // poll() y el startTx() de la misma vuelta, el flanco de ese RX deja
    // g_radioEvent a true. En la vuelta siguiente, con _txInProgress ya a
    // true, se llamaba a finishTransmit(), que es clearIrqStatus() +
    // standby() (SX126x.cpp:450-456): eso apaga el PA y ABORTA la trama
    // dentro del preambulo. Y encima txCount, el airtime y la liberacion
    // del hueco de la cola ya se habian contabilizado, asi que la trama
    // desaparecia sin reintento y sin contador de error. Con dos nodos
    // apenas se nota; con seis repitiendo, se dispara constantemente.
    const uint32_t irq = radio.getIrqFlags();

    if (_txInProgress) {
        if (!(irq & RADIOLIB_SX126X_IRQ_TX_DONE)) {
            // El flanco no era el fin de NUESTRA transmision: salir sin
            // tocar la radio. La TX sigue en el aire.
            irqMismatch++;
            return false;
        }
        radio.finishTransmit();
        _txInProgress = false;
        if (radio.startReceive() != RADIOLIB_ERR_NONE) reinit();
        return false;
    }

    if (!(irq & RADIOLIB_SX126X_IRQ_RX_DONE)) {
        // Flanco sin trama detras (CAD, timeout, evento ya consumido): no
        // se intenta leer nada, que es lo que antes sumaba rxErrors sin
        // motivo real.
        irqMismatch++;
        if (radio.startReceive() != RADIOLIB_ERR_NONE) reinit();
        return false;
    }

    const size_t len = radio.getPacketLength();
    if (len == 0 || len > bufCap) {
        rxErrors++;
        if (radio.startReceive() != RADIOLIB_ERR_NONE) rxArmFails++;
        return false;
    }

    const int state = radio.readData(buf, len);
    if (state != RADIOLIB_ERR_NONE) {
        rxErrors++;              // CRC hardware invalido: ruido en la banda
        if (radio.startReceive() != RADIOLIB_ERR_NONE) rxArmFails++;
        return false;
    }

    lastRssi  = radio.getRSSI();
    lastSnr   = radio.getSNR();
    _lastRxMs = millis();
    rxCount++;

    outLen        = len;
    info.rssi     = lastRssi;
    info.snr      = lastSnr;
    info.rxTimeMs = millis();

    if (radio.startReceive() != RADIOLIB_ERR_NONE) rxArmFails++;
    return true;
}

bool MeshRadio::startTx(const uint8_t* data, size_t len) {
    if (!_ready || _txInProgress) return false;

    _txInProgress = true;
    _txStartMs    = millis();
    // Techo generoso: airtime teorico de la trama mas margen
    _txExpectMs   = DutyCycleGuard::airtimeMs(len) + TX_TIMEOUT_MARGIN_MS;
    const int state = radio.startTransmit((uint8_t*)data, len);
    if (state != RADIOLIB_ERR_NONE) {
        Serial.printf("[radio] startTransmit() fallo, codigo %d\n", state);
        _txInProgress = false;
        if (radio.startReceive() != RADIOLIB_ERR_NONE) rxArmFails++;
        return false;
    }
    txCount++;
    // stageMode(TX) ya limpio los flags del chip y dejo DIO1 mapeado solo a
    // TX_DONE (SX126x.cpp:1032 y :1089): a partir de aqui el unico flanco
    // posible es el fin de ESTA transmision, asi que cualquier evento
    // anterior que quedara pendiente es obsoleto y se descarta. Cinturon y
    // tirantes junto a la comprobacion de getIrqFlags() en poll().
    g_radioEvent = false;
    return true;
}

bool MeshRadio::channelBusy() {
    if (!_ready) return false;

    // scanChannel() de RadioLib espera de forma BLOQUEANTE dentro del driver,
    // asi que no se le puede poner un plazo desde aqui. Lo que si se puede es
    // acotar el dano: se mide cuanto ha bloqueado y, si se pasa varias veces,
    // se desactiva el LBT solo. Vale mas arriesgar una colision que dejar el
    // bucle principal parado -- y con el, las alarmas.
    const uint32_t scanT0 = millis();
    g_scanning = true;
    const int state = radio.scanChannel();
    g_scanning   = false;
    const uint32_t scanMs = (uint32_t)(millis() - scanT0);
    if (scanMs > LBT_MAX_BLOCK_MS) {
        lbtSlow++;
        Serial.printf("[radio] el CAD ha bloqueado %lu ms (limite %u)\n",
                      (unsigned long)scanMs, (unsigned)LBT_MAX_BLOCK_MS);
        if (lbtSlow >= 3 && Settings.v.useLbt) {
            Settings.v.useLbt = false;
            Settings.markDirty();
            Serial.println("[radio] *** LBT DESACTIVADO solo: bloqueaba el bucle ***");
        }
    }
    g_radioEvent = false;          // el CAD tambien dispara DIO1
    if (radio.startReceive() != RADIOLIB_ERR_NONE) rxArmFails++;

    // A prueba de fallos: SOLO se considera ocupado si el chip dice
    // explicitamente que ha detectado actividad. Antes se comparaba contra
    // RADIOLIB_CHANNEL_FREE (-15) y cualquier codigo de error caia del lado
    // "ocupado", con lo que un fallo del CAD silenciaba el nodo entero.
    // Preferimos arriesgar una colision antes que dejar de emitir.
    if (state == RADIOLIB_LORA_DETECTED || state == RADIOLIB_PREAMBLE_DETECTED) {
        return true;
    }
    if (state != RADIOLIB_CHANNEL_FREE) {
        cadErrors++;               // el CAD fallo: se emite igualmente
    }
    return false;
}

bool MeshRadio::setTxPower(int8_t dBm) {
    if (!_ready) return false;
    if (dBm < 2)  dBm = 2;
    if (dBm > 22) dBm = 22;      // techo del SX1262 en la Heltec V3
    const int state = radio.setOutputPower(dBm);
    if (state != RADIOLIB_ERR_NONE) {
        Serial.printf("[radio] setOutputPower(%d) fallo, codigo %d\n", dBm, state);
        return false;
    }
    Serial.printf("[radio] potencia de salida: %d dBm\n", dBm);
    return true;
}

void MeshRadio::sleep() {
    if (_ready) radio.sleep();
}

void MeshRadio::resumeRx() {
    if (_ready && radio.startReceive() != RADIOLIB_ERR_NONE) rxArmFails++;
}

bool MeshRadio::reinit() {
    radio.reset();
    const int state = radio.begin(LORA_FREQ_MHZ, LORA_BW_KHZ, LORA_SF, LORA_CR,
                                  LORA_SYNC_WORD, LORA_TX_POWER_DBM,
                                  LORA_PREAMBLE_LEN, LORA_TCXO_VOLTAGE, false);
    if (state != RADIOLIB_ERR_NONE) {
        Serial.printf("[radio] reinicio FALLIDO, codigo %d\n", state);
        _ready = false;
        return false;
    }
    radio.setDio2AsRfSwitch(true);
    radio.setCurrentLimit(140.0f);
    if (LORA_RX_BOOSTED_GAIN) radio.setRxBoostedGainMode(true);
    radio.setPacketReceivedAction(onRadioIrq);
    radio.setPacketSentAction(onRadioIrq);
    if (radio.startReceive() != RADIOLIB_ERR_NONE) rxArmFails++;

    _ready        = true;
    _txInProgress = false;
    g_radioEvent  = false;
    radioReinits++;
    Serial.printf("[radio] chip reiniciado (reinicios=%lu)\n",
                  (unsigned long)radioReinits);
    return true;
}

void MeshRadio::health(uint32_t nowMs) {
    if (!_ready) {
        // La radio esta caida: intentar recuperarla una vez por minuto
        if ((uint32_t)(nowMs - _lastRearmMs) > 60000UL) {
            _lastRearmMs = nowMs;
            reinit();
        }
        return;
    }

    // 1. Transmision que no termina nunca
    if (_txInProgress && (uint32_t)(nowMs - _txStartMs) > _txExpectMs) {
        txTimeouts++;
        Serial.printf("[radio] TX colgada tras %lu ms: forzando salida "
                      "(timeouts=%lu)\n",
                      (unsigned long)(nowMs - _txStartMs),
                      (unsigned long)txTimeouts);
        radio.finishTransmit();
        _txInProgress = false;
        g_radioEvent  = false;
        if (radio.startReceive() != RADIOLIB_ERR_NONE) reinit();
        return;
    }

    // 1b. La escucha no se pudo rearmar: no esperamos 12 minutos a que lo
    //     note el vigilante de silencio, se reinicia el chip ya.
    if (rxArmFails > 0) {
        // Con freno. Antes se reiniciaba el chip en CADA vuelta del bucle
        // mientras la escucha no se rearmase, asi que un SX1262 o un bus SPI
        // averiado dejaba el nodo dando vueltas a reinit() sin hacer nada
        // mas. El freno sube de 1 s a 60 s y, pasados varios intentos, se
        // marca la radio como no lista para que health() deje de insistir y
        // el fallo se vea en el estado en lugar de esconderse en un bucle.
        static uint32_t lastReinitMs = 0;
        static uint32_t reinitBackoffMs = 1000;
        static uint8_t  reinitStreak = 0;
        if (lastReinitMs != 0 &&
            (uint32_t)(nowMs - lastReinitMs) < reinitBackoffMs) return;
        lastReinitMs = nowMs;
        if (reinitBackoffMs < 60000) reinitBackoffMs *= 2;
        if (reinitStreak < 255) reinitStreak++;
        Serial.printf("[radio] %lu rearmes fallidos: reinit %u (proximo intento "
                      "en %lu ms)\n", (unsigned long)rxArmFails, reinitStreak,
                      (unsigned long)reinitBackoffMs);
        rxArmFails = 0;
        reinit();
        if (reinitStreak >= 5) {
            _ready = false;        // se rinde: que se vea en el estado
            Serial.println("[radio] *** la radio no responde tras 5 reinicios ***");
        }
        return;
    }

    // 2. Silencio anormalmente largo: la escucha puede haberse caido
    const uint32_t silence = (uint32_t)(nowMs - _lastRxMs);
    if (silence < RX_SILENCE_REARM_MS) return;
    if ((uint32_t)(nowMs - _lastRearmMs) < RX_SILENCE_REARM_MS) return;

    _lastRearmMs = nowMs;
    if (silence >= RX_SILENCE_REINIT_MS) {
        Serial.printf("[radio] %lu min sin oir nada: reiniciando el chip\n",
                      (unsigned long)(silence / 60000UL));
        reinit();
    } else {
        rxRearms++;
        Serial.printf("[radio] %lu min sin oir nada: rearmando escucha "
                      "(rearmes=%lu)\n",
                      (unsigned long)(silence / 60000UL),
                      (unsigned long)rxRearms);
        if (radio.startReceive() != RADIOLIB_ERR_NONE) reinit();
    }
}
