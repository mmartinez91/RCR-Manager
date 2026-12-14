'use strict';
// =====================================================================
// Transportes del worker de avisos.
//
// Este modulo no conoce PostgreSQL. Recibe una entrega ya reclamada y la
// lleva por SMTP o por un webhook HTTPS. La separacion permite probar la
// construccion del mensaje y las defensas SSRF sin una base arrancada.
// =====================================================================
const crypto = require('crypto');
const dns = require('dns');
const https = require('https');
const net = require('net');
const nodemailer = require('nodemailer');

function cabeceraSegura(v, max = 180) {
  return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

// Alarma de umbral de un canal de datos (ingest.js, eventosDeCanal).
function detalleEvento(kind, pl) {
  if (!pl || typeof pl !== 'object') return null;
  if (kind === 'umbral-canal') {
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const txt = (v) => (typeof v === 'string' ? cabeceraSegura(v, 32) : null);
    const p = pl.posicion;
    const pos = p && typeof p === 'object' && Number.isFinite(p.lat) && Number.isFinite(p.lon) &&
                Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180
      ? { lat: p.lat, lon: p.lon } : null;
    return {
      channel: Number.isInteger(pl.canal) ? pl.canal : null,
      measure: txt(pl.tipo),
      value: num(pl.valor),
      unit: txt(pl.unidad),
      threshold: pl.umbral === 'alto' || pl.umbral === 'bajo' ? pl.umbral : null,
      lastValue: num(pl.ultimo_valor),
      // Posicion GPS que trajo la trama (collar con geovalla). La del nodo
      // dado de alta es la de su ficha; esta es donde estaba al alarmar.
      position: pos,
    };
  }
  return null;
}

function payloadEntrega(d) {
  return {
    schema: 'rcr.notification.v1',
    deliveryId: d.id,
    event: {
      id: d.event_id,
      kind: d.event_kind,
      severity: d.event_severity,
      status: d.event_status,
      simulated: !!d.simulated,
      firstSeen: d.first_seen,
      lastSeen: d.last_seen,
    },
    // Solo lo que sirve para actuar, en una lista cerrada: el payload del
    // evento es JSON libre de la ingesta y no debe salir entero por un
    // webhook de terceros.
    detail: detalleEvento(d.event_kind, d.event_payload),
    installation: {
      tenant: d.tenant_slug,
      site: d.site_slug,
      siteName: d.site_name,
      network: d.network_slug,
      nodeAddress: d.node_addr,
      nodeName: d.node_name,
      lat: Number.isFinite(d.lat) ? d.lat : null,
      lon: Number.isFinite(d.lon) ? d.lon : null,
    },
    policy: d.policy_name,
    attempt: Number(d.attempts),
    generatedAt: new Date().toISOString(),
  };
}

function ipv4Privada(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    // Redes de documentacion, benchmarking y valores reservados. Un canal
    // operativo no debe apuntar a ellas y bloquearlas reduce sorpresas.
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

function ipPrivada(ip) {
  const version = net.isIP(ip);
  if (version === 4) return ipv4Privada(ip);
  if (version !== 6) return true;
  const s = ip.toLowerCase();
  if (s.startsWith('::ffff:')) return ipv4Privada(s.slice(7));
  return s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd') ||
    /^fe[89ab]/.test(s) || s.startsWith('ff');
}

function lookupPublico(hostname, opciones, callback) {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, direcciones) => {
    if (err) return callback(err);
    const publica = (direcciones || []).find((x) => !ipPrivada(x.address));
    if (!publica) {
      const e = new Error('el webhook resuelve solo a direcciones privadas o reservadas');
      e.code = 'webhook_private_address';
      return callback(e);
    }
    // https.request usara ESTA direccion ya validada, no resolvera otra vez:
    // evita que una segunda respuesta DNS cambie a una IP interna.
    callback(null, publica.address, publica.family);
  });
}

function enviaWebhook(url, payload, { timeoutMs = 10000, signingKey = '' } = {}) {
  return new Promise((resolve, reject) => {
    let destino;
    try { destino = new URL(url); } catch { return reject(new Error('URL de webhook invalida')); }
    if (destino.protocol !== 'https:' || destino.username || destino.password ||
        destino.search || destino.hash) {
      return reject(new Error('el webhook debe ser HTTPS y no llevar secretos ni query'));
    }
    const body = Buffer.from(JSON.stringify(payload));
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
      'User-Agent': 'RCR-Notifier/1',
      'X-RCR-Event-Id': cabeceraSegura(payload.event && payload.event.id, 80),
    };
    if (signingKey) {
      headers['X-RCR-Signature'] = 'sha256=' +
        crypto.createHmac('sha256', signingKey).update(body).digest('hex');
    }
    const req = https.request({
      protocol: 'https:', hostname: destino.hostname,
      port: destino.port || 443, path: destino.pathname || '/', method: 'POST',
      servername: net.isIP(destino.hostname) ? undefined : destino.hostname,
      headers, lookup: lookupPublico, timeout: timeoutMs,
    }, (res) => {
      let bytes = 0;
      res.on('data', (chunk) => { bytes += chunk.length; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve({ providerCode: `HTTP ${res.statusCode}`, detail: `${bytes} bytes` });
        }
        const e = new Error(`webhook respondio HTTP ${res.statusCode}`);
        e.code = `webhook_http_${res.statusCode}`;
        e.retryable = res.statusCode === 408 || res.statusCode === 429 || res.statusCode >= 500;
        reject(e);
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout del webhook'), {
      code: 'webhook_timeout', retryable: true,
    })));
    req.on('error', reject);
    req.end(body);
  });
}

let smtp = null;
let smtpUrlActual = null;
function transporteSmtp(smtpUrl) {
  if (!smtp || smtpUrlActual !== smtpUrl) {
    smtpUrlActual = smtpUrl;
    smtp = nodemailer.createTransport(smtpUrl, {
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }
  return smtp;
}

// Lo que se lee de guardia, en castellano y en este orden: que pasa, donde y
// cuando. El tipo y la severidad en crudo del esquema ("umbral-canal",
// "critical") y la fecha de Date.toString() obligaban a traducir de cabeza, y
// de una alarma de canal no se sabia ni que canal ni que valor.
const SEVERIDAD = { critical: 'CRITICA', warning: 'AVISO', info: 'INFO' };
const TIPO_EVENTO = {
  'fire-alarm': 'Fuego', 'high-temp': 'Temperatura alta', 'tamper': 'Sabotaje',
  'test-alarm': 'Prueba', 'low-battery': 'Bateria baja', 'umbral-canal': 'Umbral de canal',
};
const MEDIDA = {
  TEMPERATURE: 'Temperatura', HUMIDITY: 'Humedad', PRESSURE: 'Presion',
  ILLUMINANCE: 'Iluminancia', VOLTAGE: 'Tension', CURRENT: 'Corriente',
  SOIL_MOISTURE: 'Humedad del suelo', CONDUCTIVITY: 'Conductividad', PH: 'pH',
  LEVEL: 'Nivel', COUNTER: 'Contador', DIGITAL_IN: 'Entrada digital',
  DIGITAL_OUT: 'Salida digital', RAW_I16: 'Valor', RAW_I32: 'Valor',
  PERCENT: 'Porcentaje', ALTITUDE: 'Altitud', SPEED: 'Velocidad',
  DISTANCE: 'Distancia a la base', POSITION: 'Posicion', THERMAL_SPOT: 'Foco termico',
};
const UNIDAD = { C: '°C' };

function fechaLocal(v, zona) {
  const f = new Date(v);
  if (Number.isNaN(f.getTime())) return String(v);
  try {
    return new Intl.DateTimeFormat('es-ES', {
      timeZone: zona, day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
    }).format(f);
  } catch (_) {
    return f.toISOString();
  }
}

// "Canal 1 · Temperatura 34 °C" y "por encima del umbral alto".
function resumenCanal(det) {
  if (!det) return null;
  const medida = MEDIDA[det.measure] || det.measure || 'Valor';
  const unidad = det.unit ? ' ' + (UNIDAD[det.unit] || det.unit) : '';
  const valor = det.value === null ? '' : ` ${det.value}${unidad}`;
  const canal = det.channel === null ? 'Canal' : `Canal ${det.channel}`;
  const sentido = det.threshold === 'alto' ? 'por encima del umbral alto'
                : det.threshold === 'bajo' ? 'por debajo del umbral bajo' : null;
  return { corto: `${canal} · ${medida}${valor}`, sentido };
}

function componeEmail(payload, env = {}) {
  const ev = payload.event;
  const ins = payload.installation;
  const nombre = cabeceraSegura(ins.nodeName || `Nodo ${ins.nodeAddress}`);
  const sitio = cabeceraSegura(ins.siteName || ins.site || 'sin emplazamiento');
  const sev = SEVERIDAD[ev.severity] || cabeceraSegura(ev.severity).toUpperCase();
  const tipo = TIPO_EVENTO[ev.kind] || cabeceraSegura(ev.kind);
  const canal = ev.kind === 'umbral-canal' ? resumenCanal(payload.detail) : null;
  const que = canal ? canal.corto : tipo;

  const asunto = cabeceraSegura(
    `${ev.simulated ? '[SIMULACRO] ' : ''}[${sev}] ${que} · ${nombre} · ${sitio}`, 200);

  const zona = env.NOTIFY_TZ || 'Europe/Madrid';
  // (0,0) es la marca de "nadie la ha escrito" del firmware, no un punto.
  const hayPos = Number.isFinite(ins.lat) && Number.isFinite(ins.lon) &&
                 !(ins.lat === 0 && ins.lon === 0);
  const enlace = (lat, lon) => `${lat.toFixed(5)}, ${lon.toFixed(5)}  ` +
    `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}` +
    `#map=17/${lat.toFixed(6)}/${lon.toFixed(6)}`;
  const pos = hayPos ? enlace(ins.lat, ins.lon) : 'sin posicion registrada en la plataforma';
  const gps = canal && payload.detail.position;

  const lineas = [
    ev.simulated ? 'ATENCION: EVENTO SIMULADO, no es una alarma real.' : null,
    `${sev} · ${tipo}`,
    canal ? `${canal.corto}${canal.sentido ? ', ' + canal.sentido : ''}.` : null,
    '',
    `Nodo:          ${nombre} (red ${ins.network}, nodo ${ins.nodeAddress})`,
    `Emplazamiento: ${sitio}`,
    // Un nodo que se mueve (collar): manda donde estaba al alarmar, no su ficha.
    gps ? `Posicion GPS:  ${enlace(gps.lat, gps.lon)}` : `Posicion:      ${pos}`,
    `Cliente:       ${ins.tenant}`,
    '',
    `Detectada:     ${fechaLocal(ev.firstSeen, zona)}`,
    ev.lastSeen && String(ev.lastSeen) !== String(ev.firstSeen)
      ? `Ultima senal:  ${fechaLocal(ev.lastSeen, zona)}` : null,
    `Regla:         ${payload.policy || '-'}`,
    `Identificador: ${ev.id}`,
    '',
    'Acuse o resuelva la alarma desde la plataforma. Este mensaje no sustituye ' +
      'los procedimientos de emergencia del emplazamiento.',
  ];
  return { asunto, texto: lineas.filter((x) => x !== null).join('\n') };
}

async function enviaEmail(destino, payload, env) {
  if (!env.SMTP_URL || !env.NOTIFY_FROM) {
    const e = new Error('SMTP_URL y NOTIFY_FROM son obligatorios para enviar correo');
    e.code = 'email_transport_unconfigured';
    e.retryable = false;
    throw e;
  }
  const { asunto, texto } = componeEmail(payload, env);
  const info = await transporteSmtp(env.SMTP_URL).sendMail({
    from: env.NOTIFY_FROM,
    to: destino,
    subject: asunto,
    text: texto,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return { providerCode: cabeceraSegura(info.response || info.messageId || 'SMTP 250', 120) };
}

async function entregaPorCanal(d, env = process.env) {
  const payload = payloadEntrega(d);
  if (d.channel_kind === 'webhook') {
    return enviaWebhook(d.target_snapshot, payload, {
      timeoutMs: Number(env.NOTIFY_TIMEOUT_MS || 10000),
      signingKey: env.NOTIFY_WEBHOOK_SIGNING_KEY || '',
    });
  }
  if (d.channel_kind === 'email') return enviaEmail(d.target_snapshot, payload, env);
  const e = new Error(`canal no soportado: ${d.channel_kind}`);
  e.code = 'unsupported_channel';
  e.retryable = false;
  throw e;
}

// ---------------------------------------------------------------------
// Aviso de PRUEBA de un canal.
//
// No es una entrega de la cola: no hay evento, no hay fila en
// notification_deliveries y no debe parecerse a una alarma. Vive aqui, junto
// a los transportes, para no duplicar el guardia de SSRF (lookupPublico) ni
// la configuracion de SMTP.
//
// A PROPOSITO no reutiliza enviaEmail(): su asunto y su cuerpo estan escritos
// para un evento operativo real («RCR ha registrado un evento…»), y
// quien recibe esto es una persona de guardia que tiene que leer PRUEBA antes
// que nada. Un simulacro que se lee como un incendio es peor que no probar.
// ---------------------------------------------------------------------
async function enviaPrueba({ kind, target, tenantSlug, channelName, actorEmail }, env = process.env) {
  const payload = {
    schema: 'rcr.notification.test.v1',
    test: true,
    channel: { name: channelName, kind },
    installation: { tenant: tenantSlug },
    requestedBy: actorEmail,
    generatedAt: new Date().toISOString(),
    message: 'Prueba del canal de avisos solicitada desde la plataforma RCR. ' +
             'NO hay ninguna alarma en curso.',
  };

  if (kind === 'webhook') {
    return enviaWebhook(target, payload, {
      timeoutMs: Number(env.NOTIFY_TIMEOUT_MS || 10000),
      signingKey: env.NOTIFY_WEBHOOK_SIGNING_KEY || '',
    });
  }

  if (kind === 'email') {
    if (!env.SMTP_URL || !env.NOTIFY_FROM) {
      const e = new Error('SMTP_URL y NOTIFY_FROM son obligatorios para enviar correo');
      e.code = 'email_transport_unconfigured';
      e.retryable = false;
      throw e;
    }
    const info = await transporteSmtp(env.SMTP_URL).sendMail({
      from: env.NOTIFY_FROM,
      to: target,
      subject: `[PRUEBA] Canal de avisos "${cabeceraSegura(channelName)}" · ` +
               `${cabeceraSegura(tenantSlug)}`,
      text: [
        'PRUEBA DE CANAL. No hay ninguna alarma en curso.', '',
        `Cliente: ${tenantSlug}`,
        `Canal: ${channelName} (${kind})`,
        `Solicitada por: ${actorEmail}`,
        `Fecha: ${payload.generatedAt}`, '',
        'Si recibe este mensaje, este canal puede entregar avisos de la plataforma.',
        'Una alarma real llega con el asunto entre corchetes y la severidad en',
        'mayusculas, e identifica el nodo y el emplazamiento.',
      ].join('\n'),
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    return { providerCode: cabeceraSegura(info.response || info.messageId || 'SMTP 250', 120) };
  }

  const e = new Error(`canal no soportado: ${kind}`);
  e.code = 'unsupported_channel';
  e.retryable = false;
  throw e;
}

function esperaReintento(attempt) {
  return Math.min(3600, 15 * (2 ** Math.max(0, Number(attempt || 1) - 1)));
}

module.exports = {
  cabeceraSegura, payloadEntrega, componeEmail, ipPrivada, lookupPublico,
  enviaWebhook, enviaEmail, entregaPorCanal, enviaPrueba, esperaReintento,
};
