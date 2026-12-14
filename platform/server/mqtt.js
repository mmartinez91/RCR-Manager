'use strict';
// =====================================================================
// Puente MQTT opcional.
//
// AVISO IMPORTANTE PARA EL MULTI-TENANT
//
// Los topics del firmware son constantes de compilacion
// (include/config.h: rcr/alert, /telemetry, /gateway/<id>/status) y
// applyProv NO acepta reescribir el host del broker, asi que con el firmware
// actual un mensaje MQTT NO TRAE NINGUNA IDENTIDAD DE CLIENTE: ni en el
// topic ni en la credencial. Con varios clientes publicando en el mismo
// broker, los mensajes son indistinguibles.
//
// Por eso este puente exige que se le diga a QUE CLIENTE pertenece todo lo
// que entra por el, con MQTT_TENANT_SLUG. Es un puente de un solo cliente,
// y se niega a arrancar si no se declara: aceptar mensajes que no se pueden
// atribuir significaria escribir alarmas de incendio en el cliente
// equivocado, y eso no se ve hasta que alguien va al monte.
//
// La via multi-cliente de verdad necesita firmware nuevo: topic por cliente
// (rcr/t/<slug>/...), un usuario de broker por cliente y ACL, y el puente
// derivando el cliente del USUARIO conectado y verificandolo contra el
// topic; nunca solo del topic, que es auto-declarado.
//
// Mientras eso no exista, lo recomendado en el SaaS es HTTP: /api/t/<slug>/
// ingest con un token por router, que si identifica.
// =====================================================================
const mqtt = require('mqtt');
const { handleMessage } = require('./ingest');
const T = require('./tenants');

// Oculta las credenciales embebidas en la URL: el formato documentado es
// mqtt://usuario:pass@host, asi que loguear la URL tal cual escribia la
// contrasena del broker en stdout y en journald.
function urlSegura(url) {
  return String(url).replace(/\/\/[^@/]*@/, '//***:***@');
}

function validaConfiguracion({ url, user, pass, allowAnon, nodeEnv, singleTenantAck }) {
  let enUrl = false;
  try {
    const u = new URL(url);
    enUrl = !!(u.username && u.password);
  } catch {
    return { ok: false, error: 'MQTT_URL no es una URL valida' };
  }

  // Este puente no deriva el cliente del emisor: todo se atribuye al tenant
  // configurado. Exigir una confirmacion explicita evita activarlo como si
  // fuera una entrada multi-tenant cuando el firmware aun no lo permite.
  if (singleTenantAck !== '1') {
    return {
      ok: false,
      error: 'falta MQTT_SINGLE_TENANT_ACK=1 (el broker debe ser exclusivo de ese cliente)',
    };
  }

  const anonSolicitado = allowAnon === '1';
  const entornoBanco = nodeEnv === 'development' || nodeEnv === 'test';
  if (anonSolicitado && !entornoBanco) {
    return {
      ok: false,
      error: 'MQTT_ALLOW_ANON=1 solo se admite con NODE_ENV=development o test',
    };
  }

  const anon = anonSolicitado && entornoBanco;
  if (!enUrl && !(user && pass) && !anon) {
    return {
      ok: false,
      error: 'el broker no esta autenticado: define MQTT_USER y MQTT_PASSWORD',
    };
  }
  return { ok: true, anon };
}

async function startMqtt() {
  const url = process.env.MQTT_URL;
  if (!url) {
    console.log('[mqtt] desactivado (MQTT_URL no definido)');
    return;
  }

  const slug = process.env.MQTT_TENANT_SLUG;
  if (!slug) {
    console.error('[mqtt] NO se arranca el puente: falta MQTT_TENANT_SLUG.');
    console.error('[mqtt] Los topics del firmware no llevan cliente, asi que hay que');
    console.error('[mqtt] declarar a quien pertenece lo que entre por esta via. Sin ello,');
    console.error('[mqtt] una alarma podria guardarse en el cliente equivocado.');
    return;
  }
  const tenant = await T.buscarTenant(slug);
  if (!tenant) {
    console.error('[mqtt] NO se arranca: no existe ningun cliente con slug "%s"', slug);
    return;
  }
  if (tenant.status !== 'active') {
    console.error('[mqtt] NO se arranca: el cliente %s esta %s', slug, tenant.status);
    return;
  }

  // La red concreta: si el cliente tiene varias, hay que decir cual, porque
  // el nodo 1 puede existir en las dos.
  const redSlug = process.env.MQTT_NETWORK_SLUG || null;
  let networkId = null;
  if (redSlug) {
    const pg = require('./pg');
    const red = await pg.withTenant(tenant.id, (t) =>
      t.one('SELECT id FROM networks WHERE slug = $1', [redSlug]), { readOnly: true });
    if (!red) {
      console.error('[mqtt] NO se arranca: el cliente %s no tiene la red %s', slug, redSlug);
      return;
    }
    networkId = red.id;
  }

  // ---------------------------------------------------------------------
  // La via MQTT no pasa por la credencial de ingesta: llama a handleMessage
  // directamente. Si el broker acepta publicaciones anonimas, cualquiera
  // puede inyectar alarmas falsas y, peor, emitir un rearme para apagar una
  // real. Asi que el broker ES la frontera de confianza y se exige que este
  // autenticado: sin credenciales, el puente no arranca.
  //
  // Para un banco de pruebas deliberadamente abierto, MQTT_ALLOW_ANON=1.
  // ---------------------------------------------------------------------
  const user = process.env.MQTT_USER || '';
  const pass = process.env.MQTT_PASSWORD || '';
  const cfg = validaConfiguracion({
    url, user, pass,
    allowAnon: process.env.MQTT_ALLOW_ANON,
    nodeEnv: process.env.NODE_ENV,
    singleTenantAck: process.env.MQTT_SINGLE_TENANT_ACK,
  });
  if (!cfg.ok) {
    console.error('[mqtt] NO se arranca el puente: %s.', cfg.error);
    return;
  }
  if (cfg.anon) {
    console.warn('[mqtt] AVISO: broker sin autenticar (MQTT_ALLOW_ANON=1).');
    console.warn('[mqtt] Cualquiera que publique puede inyectar o APAGAR alarmas de %s.', slug);
  }

  const opts = { reconnectPeriod: 5000 };
  if (user) opts.username = user;
  if (pass) opts.password = pass;
  const client = mqtt.connect(url, opts);

  client.on('connect', () => {
    console.log('[mqtt] conectado a %s · TODO lo que entre se atribuye a "%s"%s',
                urlSegura(url), slug, redSlug ? ' / red ' + redSlug : '');
    client.subscribe('rcr/alert');
    client.subscribe('rcr/telemetry');
    client.subscribe('rcr/gateway/#');
  });

  client.on('message', async (topic, buf) => {
    let msg;
    try {
      msg = JSON.parse(buf.toString());
    } catch {
      console.warn('[mqtt] JSON invalido en', topic);
      return;
    }
    // gatewayAddr null: por esta via no hay identidad de emisor, asi que un
    // rearme quedara avisado como no autenticado (ver ingest.js). Es
    // deliberado: apagar una alarma deberia exigir una credencial que
    // identifique, y el broker solo identifica al cliente.
    const r = await handleMessage(msg, {
      tenantId: tenant.id, tenantSlug: tenant.slug, networkId,
      gatewayAddr: null, source: 'mqtt',
    });
    if (r.status >= 400) console.warn('[mqtt] mensaje rechazado:', r.body);
  });

  client.on('error', (err) => console.warn('[mqtt] error:', err.message));
}

module.exports = { startMqtt, validaConfiguracion };
