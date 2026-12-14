'use strict';
// =====================================================================
// Freno de caudal de la ingesta, por cliente.
//
// No existia: /api/auth/login sí tenía freno y /api/ingest no ninguno, con
// lo que un nodo enloquecido (o alguien con un token válido) podía inundar
// el único hilo de Node y con él tumbar la entrada de alarmas de TODOS los
// clientes. Cada mensaje cuesta varias escrituras en una transacción.
//
// DOS CUBOS SEPARADOS, Y LA SEPARACIÓN ES LA REGLA DE NEGOCIO:
//
//   · EMERGENCIAS (alarma y rearme): cubo enorme, y al desbordarse la
//     respuesta es 503, no 429. 503 significa "reintenta", que es lo que
//     tiene que hacer un router con una alarma en la cola. Un límite de plan
//     NO BLOQUEA JAMÁS un aviso de incendio: la telemetría se factura, el
//     fuego no. Cobrar o cortar por avisar de un fuego es un incentivo
//     perverso y, en la práctica, la razón por la que existe el sistema.
//
//   · TELEMETRÍA y el resto: cubo modesto, 429 al desbordarse.
//
// AVISO SOBRE EL 429 Y EL FIRMWARE ACTUAL: src/uplink.cpp solo considera
// éxito 200 y 201, así que lee cualquier otra cosa como línea caída y
// dispara la conmutación al enlace de respaldo. Por eso el cubo de
// telemetría se dimensiona MUY por encima del caudal normal (un nodo emite
// un latido cada 5 min): que se llene tiene que significar que algo va mal
// de verdad, no que el sistema esté ocupado.
// =====================================================================

// Cubo de fichas: capacidad y recarga por segundo. Se cuenta por CLIENTE,
// no por IP: los routers de un cliente pueden compartir IP de salida 4G, y
// dos clientes distintos no deben poder gastarse el presupuesto del otro.
const CLASES = {
  emergencia: {
    capacidad: Number(process.env.INGEST_BURST_ALARMA || 600),
    porSegundo: Number(process.env.INGEST_RATE_ALARMA || 10),
    estado: 503,
    error: 'plataforma saturada, reintentar',
  },
  normal: {
    capacidad: Number(process.env.INGEST_BURST_TELEMETRIA || 300),
    porSegundo: Number(process.env.INGEST_RATE_TELEMETRIA || 5),
    estado: 429,
    error: 'demasiados mensajes, reduce la cadencia',
  },
};

const MAX_CLAVES = Number(process.env.INGEST_TRACK_MAX || 10000);
// Map conserva el orden de inserción: la primera clave es la más antigua.
const cubos = new Map();

function poda() {
  const ahora = Date.now();
  for (const [k, v] of cubos) {
    // Un cubo lleno y sin tocar en cinco minutos no aporta nada.
    if (ahora - v.ts > 300000) cubos.delete(k);
  }
  while (cubos.size > MAX_CLAVES) {
    const vieja = cubos.keys().next();
    if (vieja.done) break;
    cubos.delete(vieja.value);
  }
}

// MSG_FIRE_ALARM = 1, MSG_ALARM_CLEAR = 2. El rearme entra en el cubo de
// emergencias a propósito: apaga una alarma, así que llegar tarde deja un
// incendio pintado en el mapa que ya no existe.
function claseDe(msgType) {
  return (msgType === 1 || msgType === 2) ? 'emergencia' : 'normal';
}

// Devuelve null si se acepta, o {status, body} si hay que rechazar.
function consume(tenantId, msgType) {
  const clase = claseDe(msgType);
  const cfg = CLASES[clase];
  const clave = tenantId + '|' + clase;
  const ahora = Date.now();

  if (cubos.size > MAX_CLAVES) poda();

  let b = cubos.get(clave);
  if (!b) {
    b = { fichas: cfg.capacidad, ts: ahora };
    cubos.set(clave, b);
  }
  // Recarga proporcional al tiempo transcurrido.
  const recarga = ((ahora - b.ts) / 1000) * cfg.porSegundo;
  b.fichas = Math.min(cfg.capacidad, b.fichas + recarga);
  b.ts = ahora;

  if (b.fichas < 1) {
    return { status: cfg.estado, body: { error: cfg.error, clase } };
  }
  b.fichas -= 1;
  return null;
}

// Para el panel del proveedor y para diagnosticar: cuánto presupuesto le
// queda a cada cliente ahora mismo.
function estado() {
  const out = [];
  for (const [clave, b] of cubos) {
    const [tenantId, clase] = clave.split('|');
    out.push({ tenantId, clase, fichas: Math.round(b.fichas),
               capacidad: CLASES[clase].capacidad });
  }
  return out;
}

module.exports = { consume, estado, claseDe, CLASES };
