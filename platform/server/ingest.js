'use strict';
// =====================================================================
// Ingesta multi-tenant de mensajes de nodos LoRa.
// Contrato de la envoltura: docs/platform-api.md
//
// TRES REGLAS QUE NO SE NEGOCIAN
//
//  1. EL TENANT SALE DE LA CREDENCIAL, NUNCA DEL CUERPO. El token de
//     ingesta resuelve (cliente, red, gateway) contra la BD. El slug de la
//     URL /api/t/<slug>/ingest sirve para enrutar y para leer los logs; si
//     no coincide con el que dice la credencial, 403. Un campo networkId en
//     el JSON seria auto-declarado y por tanto inutil como frontera.
//
//  2. LA DEDUPLICACION ES POR NODO, Y EL NODO ES (red, node_addr). El
//     eventId del firmware es un contador POR NODO que arranca en 1 en cada
//     red. Con la clave global anterior, el nodo 1 del segundo cliente con
//     eventId 42 se consolidaba en la alerta del primero: la plataforma
//     respondia 200, el router daba el mensaje por entregado y lo sacaba de
//     su cola (src/uplink.cpp), y el incendio no quedaba registrado en
//     ningun sitio ni se reintentaba. Es el fallo mas caro de todos porque
//     no da error.
//
//  3. NO DEGRADAR. Si una alerta ya tiene posicion calculada con el pixel
//     real de la camara, una entrega posterior sin pixel (el mismo aviso por
//     el otro router, o un reintento) NO la sobreescribe. Por la malla el
//     orden de llegada no esta garantizado.
//
// Todo el procesamiento de un mensaje ocurre dentro de UNA transaccion con
// contexto de tenant (pg.withTenant). Eso arregla de paso una carrera que
// tenia la version anterior: los dos routers podian leer "no existe" a la
// vez y crear dos alertas del mismo evento.
// =====================================================================
const pg = require('./pg');
const D = require('./decoders');
const alerting = require('./alerting');
const { estimateFirePosition, estimateFromOpticalAxis } = require('./geo');
const DC = require('./datacore');

// ---------------------------------------------------------------------
// Ventana de deduplicacion.
//
// eventId es un uint16 en el firmware y vuelve a 1 al desbordar
// (reserveEventBlock, src/main.cpp). Sin acotar la deduplicacion en el
// tiempo, un evento NUEVO que reutiliza un numero viejo haria UPDATE sobre
// la alerta antigua: una alarma sobreescribiendo otra en silencio. Con la
// etapa 2 de la hoja de ruta (rele, entradas digitales), un nodo a un evento
// por minuto agota los 65.535 ids en unas seis semanas.
//
// La calcula el servidor, no el nodo: asi no hay que tocar el contrato JSON
// ni el firmware. Las dos entregas del mismo evento fisico llegan con
// segundos de diferencia y caen en la misma ventana; si una cae justo en el
// cambio, sale una alerta duplicada, que es un fallo visible y trivial. Lo
// que no puede pasar es perder una.
const VENTANA_DEDUP_MS = 30 * 24 * 3600 * 1000;

function ventanaDedup() {
  return Math.floor(Date.now() / VENTANA_DEDUP_MS);
}

// ---------------------------------------------------------------------
// Validacion de la envoltura comun
// ---------------------------------------------------------------------
function envolturaValida(m) {
  return (
    m && typeof m === 'object' &&
    Number.isInteger(m.msgType) &&
    Number.isInteger(m.originId) && m.originId >= 1 && m.originId <= 65534 &&
    Number.isInteger(m.msgId) &&
    m.payload && typeof m.payload === 'object'
  );
}

// ---------------------------------------------------------------------
// Punto de entrada. Devuelve {status, body} y NO lanza: un fallo aqui es
// una alarma de incendio que no entra, asi que se responde siempre algo que
// el router pueda interpretar (y un 5xx hace que lo reintente).
//
// ctx = {
//   tenantId, tenantSlug, networkId, gatewayAddr,  <- los pone la credencial
//   source: 'http'|'mqtt'|'sim', ip, settings
// }
// ---------------------------------------------------------------------
async function handleMessage(m, ctx) {
  if (!ctx || !ctx.tenantId) {
    // No deberia pasar: significa que una via de ingesta llamo aqui sin
    // resolver la credencial. Se rechaza en vez de escribir sin atribuir.
    return { status: 500, body: { error: 'ingesta sin contexto de cliente' } };
  }
  if (!envolturaValida(m)) {
    await registraRechazo(ctx, m, 'envoltura invalida');
    return { status: 400, body: { error: 'envoltura invalida' } };
  }

  // La credencial dice de que gateway es. Si el cuerpo dice otro, alguien
  // habla en nombre de un nodo que no es el suyo.
  if (ctx.gatewayAddr != null && Number.isInteger(m.gatewayId) &&
      m.gatewayId !== ctx.gatewayAddr) {
    await registraRechazo(ctx, m, `credencial del gateway ${ctx.gatewayAddr}, cuerpo dice ${m.gatewayId}`);
    return {
      status: 403,
      body: { error: `la credencial es del gateway ${ctx.gatewayAddr}, no del ${m.gatewayId}` },
    };
  }

  try {
    return await pg.withTenant(ctx.tenantId, (t) => procesa(t, m, ctx));
  } catch (err) {
    console.error('[ingest] fallo procesando mensaje de %s/%s: %s',
                  ctx.tenantSlug, m.originId, err.message);
    // 5xx a proposito: el router reintenta. Un 4xx le diria "no insistas",
    // y lo que se estaria descartando es una alarma.
    return { status: 503, body: { error: 'error interno al procesar el mensaje' } };
  }
}

async function procesa(t, m, ctx) {
  const gatewayAddr = ctx.gatewayAddr != null ? ctx.gatewayAddr
                    : (Number.isInteger(m.gatewayId) ? m.gatewayId : null);

  // --- resolver la red -------------------------------------------------
  // La credencial deberia traerla. Si no (credencial de cliente, no de red)
  // se usa la unica red del cliente; con varias, el mensaje es AMBIGUO y se
  // rechaza en lugar de adivinar: el nodo 1 puede existir en las dos.
  let networkId = ctx.networkId || null;
  if (!networkId) {
    const redes = await t.all('SELECT id FROM networks WHERE archived_at IS NULL LIMIT 2');
    if (redes.length === 1) {
      networkId = redes[0].id;
    } else {
      await registraRechazo(ctx, m, 'credencial sin red y el cliente tiene varias');
      return { status: 409, body: {
        error: 'la credencial no dice a que red pertenece y el cliente tiene varias. ' +
               'Emite una credencial por red (tools/tenant.js token issue --red=...)' } };
    }
  }

  // --- la red tiene que seguir viva ------------------------------------
  // Archivar una red es dar de baja un despliegue. Si la ingesta siguiera
  // aceptando, el operador creeria haber apagado algo que sigue emitiendo,
  // contando cuota y llenando el historico.
  const red = await t.one(
    'SELECT id, slug, archived_at FROM networks WHERE id = $1', [networkId]);
  if (!red || red.archived_at) {
    await t.query(
      `INSERT INTO uplink_log (tenant_id, network_id, received_at, node_addr, gateway_addr,
                               msg_type, msg_id, transport, accepted, reject_reason, body)
       VALUES ($1,$2,now(),$3,$4,$5,$6,$7,false,'red archivada',$8::jsonb)`,
      [ctx.tenantId, networkId, m.originId, gatewayAddr, m.msgType, m.msgId,
       ctx.source || 'http', JSON.stringify(m)]);
    await cuenta(t, ctx.tenantId, 'rejected');
    return { status: 410, body: { error: 'esa red esta archivada' } };
  }

  // --- resolver el nodo ------------------------------------------------
  const nodo = await t.one(
    `SELECT n.*, COALESCE(p.decoder, 'rcr-v3') AS decoder, p.slug AS perfil
       FROM nodes n
       LEFT JOIN device_profiles p ON p.id = n.profile_id
      WHERE n.network_id = $1 AND n.node_addr = $2`,
    [networkId, m.originId]
  );

  // Auditoria cruda: se escribe DESPUES de resolver cliente y red, para que
  // toda fila del log este atribuida. En la version anterior se escribia
  // antes de comprobar el nodo, asi que un token valido de un cliente podia
  // dejar filas con ids de nodo de otro.
  await t.query(
    `INSERT INTO uplink_log (tenant_id, network_id, received_at, node_addr, gateway_addr,
                             msg_type, msg_id, transport, accepted, reject_reason, body)
     VALUES ($1,$2,now(),$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
    [ctx.tenantId, networkId, m.originId, gatewayAddr, m.msgType, m.msgId,
     ctx.source || 'http', !!nodo, nodo ? null : 'nodo no registrado', JSON.stringify(m)]
  );
  await cuenta(t, ctx.tenantId, nodo ? 'uplinks' : 'rejected');

  if (!nodo) {
    // Misma respuesta para "no existe" y para "es de otro cliente" (que con
    // RLS aqui es indistinguible de no existir). Diferenciarlas convertiria
    // la ruta en un oraculo para enumerar la infraestructura del SaaS.
    return { status: 404, body: { error: `nodo ${m.originId} no registrado en esta red` } };
  }

  const dec = D.decodificar(nodo.decoder, m);
  if (dec.tipo === 'invalido') {
    return { status: 400, body: { error: dec.error } };
  }

  // Cualquier mensaje es senal de vida del nodo.
  await t.query(
    `INSERT INTO node_state (node_id, tenant_id, last_seen, gateway_addr, last_msg_id)
     VALUES ($1,$2,now(),$3,$4)
     ON CONFLICT (node_id) DO UPDATE SET
       last_seen = now(), gateway_addr = EXCLUDED.gateway_addr,
       last_msg_id = EXCLUDED.last_msg_id, updated_at = now()`,
    [nodo.id, ctx.tenantId, gatewayAddr, m.msgId]
  );

  // Despues de la senal de vida: si el mensaje es del propio router (su
  // telemetria), su fila de estado ya existe aunque sea el primero.
  await anotaEnlace(t, networkId, gatewayAddr, m.linkType);

  // UN NODO RETIRADO QUE HABLA ES UNA CONTRADICCION, PERO SU ALARMA ENTRA.
  //
  // Alguien lo dio de baja en el panel y el hierro sigue en el monte
  // emitiendo. Rechazar el mensaje ahorraria cuota y perderia alarmas de
  // incendio de un poste que existe: entre las dos, no se pierde la alarma.
  // Se acepta, se deja constancia y el panel lo ensena para que se resuelva
  // la contradiccion (o se restaura el nodo, o se baja del poste).
  if (nodo.status === 'retired') {
    console.warn('[ingest] %s: el nodo %d esta RETIRADO y sigue emitiendo (msgType %d)',
                 ctx.tenantSlug, m.originId, m.msgType);
    await t.query(
      `UPDATE uplink_log SET reject_reason = 'nodo retirado que sigue emitiendo'
        WHERE id = (SELECT max(id) FROM uplink_log
                     WHERE tenant_id = $1 AND network_id = $2 AND node_addr = $3)`,
      [ctx.tenantId, networkId, m.originId]);
  }

  // Un nodo PLANIFICADO pasa a ACTIVO con su primer mensaje, y solo asi: el
  // unico hecho comprobable de que un poste esta instalado y la malla lo oye
  // es que hable. Quien lo da de alta en el panel no puede saberlo.
  if (nodo.status === 'planned') {
    await t.query(
      `UPDATE nodes SET status = 'active', activated_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'planned'`, [nodo.id]);
    console.log('[ingest] %s: el nodo %d pasa de planificado a activo (primer mensaje)',
                ctx.tenantSlug, m.originId);
  }

  if (dec.tipo === 'alarma' || dec.tipo === 'rearme') {
    return manejaAlarma(t, m, ctx, nodo, dec, gatewayAddr);
  }
  if (dec.tipo === 'telemetria') {
    return manejaTelemetria(t, m, ctx, nodo, dec, gatewayAddr);
  }
  if (dec.tipo === 'datos') {
    return manejaDatos(t, m, ctx, nodo, dec, gatewayAddr);
  }
  if (dec.tipo === 'serie') {
    return manejaSerie(t, m, ctx, nodo, dec, gatewayAddr);
  }
  if (dec.tipo === 'serie-trama') {
    return manejaTramaSerie(t, m, ctx, nodo, dec, gatewayAddr);
  }
  return { status: 200, body: { ok: true, action: 'ignored', msgType: m.msgType } };
}

// ---------------------------------------------------------------------
// Alarmas y rearmes
// ---------------------------------------------------------------------
async function manejaAlarma(t, m, ctx, nodo, dec, gatewayAddr) {
  if (dec.tipo === 'rearme') {
    // El rearme NO se acota a la ventana de deduplicacion: una alarma puede
    // llevar semanas activa y su rearme tiene que alcanzarla. Se apaga la mas
    // reciente que siga encendida con ese eventId, no todas: si el numero se
    // ha reutilizado, apagar una alarma vieja ademas de la nueva seria peor.
    const r = await t.query(
      `UPDATE events SET status = 'cleared', cleared_at = now(), last_seen = now()
        WHERE id = (SELECT id FROM events
                     WHERE node_id = $1 AND source_event_id = $2 AND status <> 'cleared'
                     ORDER BY first_seen DESC LIMIT 1)
       RETURNING id`,
      [nodo.id, dec.eventId]
    );
    if (r.rows[0]) {
      // Un clear siempre cancela los pasos futuros. `stop_on_ack` solo
      // gobierna el acuse humano; una alarma que ya no esta activa no debe
      // seguir escalando aunque esa politica mantenga avisos tras el acuse.
      await alerting.suppressPending(t, ctx.tenantId, r.rows[0].id, 'cleared', false);
    }
    // Nota heredada y todavia valida: un ALARM_CLEAR apaga una alarma real,
    // asi que deberia exigir una credencial que IDENTIFIQUE al emisor. Ya se
    // puede: si la credencial no trae gateway, se avisa. Convertirlo en
    // rechazo es un cambio de una linea el dia que todos los routers lleven
    // su propio token (tools/tenant.js emite uno por gateway).
    if (ctx.gatewayAddr == null) {
      console.warn('[ingest] %s: ALARM_CLEAR del nodo %d con credencial que NO identifica ' +
                   'al emisor', ctx.tenantSlug, m.originId);
    }
    return { status: 200, body: { ok: true, action: 'cleared', eventId: dec.eventId,
                                  changed: r.rowCount > 0 } };
  }

  // --- estimacion de la posicion del foco (perfil de camara termica) ----
  let est = { lat: null, lon: null, bearing: null, distanceM: null, uncertaintyM: null };
  let calibVersion = null;
  let ejeOptico = false;
  const camId = dec.extension.camera_id;
  if (camId) {
    const cam = await t.one(
      'SELECT * FROM cameras WHERE node_id = $1 AND camera_id = $2', [nodo.id, camId]
    );
    if (cam && nodo.lat != null && nodo.lon != null) {
      const hayPixel = dec.enriched && dec.extension.pixel_x != null && dec.extension.pixel_y != null;
      // El pixel tiene que caber en la resolucion con la que esta calibrada
      // ESTA camara. El nodo escala las coordenadas normalizadas de la API
      // con la resolucion de su ficha, y si no tiene ficha cae a la de
      // compilacion (640x512): dos fuentes distintas de la misma cifra.
      // Cuando no coinciden, geo.js reparte el desfase sobre fov/res_x y
      // devuelve un rumbo fuera del propio cono de la camara -- con toda la
      // pinta de dato medido. Preferimos el eje optico: menos preciso, pero
      // honesto, y el panel ya lo rotula. La alarma no se pierde nunca.
      const cabe = hayPixel &&
        dec.extension.pixel_x < cam.res_x && dec.extension.pixel_y < cam.res_y;
      if (hayPixel && !cabe) {
        console.warn('[ingest] %s: nodo %d camara %d: pixel (%d,%d) fuera de la ' +
                     'resolucion calibrada %dx%d. Se estima por eje optico; ' +
                     'revisa la ficha del nodo y la calibracion de la camara.',
                     ctx.tenantSlug, m.originId, camId,
                     dec.extension.pixel_x, dec.extension.pixel_y, cam.res_x, cam.res_y);
      }
      est = cabe
        ? estimateFirePosition(cam, nodo, dec.extension.pixel_x, dec.extension.pixel_y)
        : estimateFromOpticalAxis(cam, nodo);
      calibVersion = cam.calib_version;
      ejeOptico = !cabe;
    }
  }

  // Insercion atomica. ON CONFLICT DO NOTHING + RETURNING distingue "la he
  // creado yo" de "ya existia" sin una lectura previa, asi que los dos
  // routers subiendo el mismo evento a la vez no pueden crear dos filas.
  const epoca = ventanaDedup();
  const creada = await t.one(
    `INSERT INTO events (tenant_id, node_id, source_event_id, dedup_epoch, kind, severity,
                         status, simulated, flags, first_seen, last_seen, deliveries, gateways,
                         hops, rssi, snr, duty_remaining_s, payload)
     VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,now(),now(),1,$9,$10,$11,$12,$13,$14::jsonb)
     ON CONFLICT (node_id, source_event_id, dedup_epoch) DO NOTHING
     RETURNING id`,
    [ctx.tenantId, nodo.id, dec.eventId, epoca, dec.kind, dec.severity,
     dec.simulated, dec.flags,
     Number.isInteger(gatewayAddr) ? [gatewayAddr] : [],
     D.ent(m.hopCount, 0, 255), D.num(m.rxRssi, -200, 20), D.num(m.rxSnr, -100, 100),
     dec.dutyRemainingS,
     JSON.stringify({ battery_pct: dec.batteryPct ?? null, duty_override: dec.dutyOverride })]
  );

  if (creada) {
    await guardaEstimacion(t, ctx.tenantId, creada.id, dec, est, calibVersion, ejeOptico);
    await alerting.enqueueEvent(t, ctx.tenantId, creada.id);
    await cuenta(t, ctx.tenantId, 'events_new');
    if (dec.batteryPct != null) await tocaBateria(t, nodo.id, dec.batteryPct);
    return { status: 201, body: { ok: true, action: 'created', eventId: dec.eventId } };
  }

  // --- entrega duplicada: se consolida en la misma fila -----------------
  // FOR UPDATE serializa a los dos routers: sin el, ambos leerian el mismo
  // estado y el segundo pisaria la decision del primero.
  const ev = await t.one(
    `SELECT e.*, f.pixel_x, f.pixel_y, f.max_temp_c, f.fire_lat, f.fire_lon,
            f.fire_dist_m, f.fire_bearing, f.fire_unc_m, f.calib_version
       FROM events e LEFT JOIN fire_estimates f ON f.event_id = e.id
      WHERE e.node_id = $1 AND e.source_event_id = $2 AND e.dedup_epoch = $3
        FOR UPDATE OF e`,
    [nodo.id, dec.eventId, epoca]
  );
  if (!ev) {
    // Carrera perdida por los dos lados (borrado entre medias). Es
    // irrelevante en la practica, pero devolver 503 hace que el router
    // reintente en vez de dar por buena una alarma que no se guardo.
    return { status: 503, body: { error: 'conflicto al consolidar, reintentar' } };
  }

  const yaEnriquecida = (Number(ev.flags) & D.FLAG_ENRICHED) !== 0;
  // REGLA DE NO-DEGRADACION.
  const mantenerGeo = yaEnriquecida && !dec.enriched;

  await t.query(
    `UPDATE events SET
       last_seen = now(),
       deliveries = deliveries + 1,
       gateways = CASE WHEN $2::int IS NULL OR $2 = ANY(gateways)
                       THEN gateways ELSE array_append(gateways, $2::int) END,
       hops = $3, rssi = $4, snr = $5,
       flags = $6,
       duty_remaining_s = COALESCE($7, duty_remaining_s),
       -- Si estaba rearmada y vuelve a dispararse, pasa de nuevo a activa.
       status = CASE WHEN status = 'cleared' THEN 'active' ELSE status END,
       cleared_at = CASE WHEN status = 'cleared' THEN NULL ELSE cleared_at END,
       payload = payload || $8::jsonb
     WHERE id = $1`,
    [ev.id, Number.isInteger(gatewayAddr) ? gatewayAddr : null,
     D.ent(m.hopCount, 0, 255), D.num(m.rxRssi, -200, 20), D.num(m.rxSnr, -100, 100),
     // Se conserva el bit ENRICHED ya ganado: la entrega sin pixel no puede
     // borrar la marca de que esta alerta si tuvo pixel real.
     mantenerGeo ? (dec.flags | D.FLAG_ENRICHED) : dec.flags,
     dec.dutyRemainingS,
     JSON.stringify({ battery_pct: dec.batteryPct ?? null })]
  );

  if (!mantenerGeo) {
    await guardaEstimacion(t, ctx.tenantId, ev.id, dec, est, calibVersion, ejeOptico);
  }
  if (dec.batteryPct != null) await tocaBateria(t, nodo.id, dec.batteryPct);

  const action = (dec.enriched && !yaEnriquecida) ? 'enriched' : 'deduplicated';
  return { status: 200, body: { ok: true, action, eventId: dec.eventId } };
}

async function guardaEstimacion(t, tenantId, eventId, dec, est, calibVersion, ejeOptico) {
  const e = dec.extension;
  await t.query(
    `INSERT INTO fire_estimates (event_id, tenant_id, camera_id, alarm_type, pixel_x, pixel_y,
                                 max_temp_c, fire_lat, fire_lon, fire_dist_m, fire_bearing,
                                 fire_unc_m, calib_version, optical_axis_only)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (event_id) DO UPDATE SET
       camera_id = EXCLUDED.camera_id, alarm_type = EXCLUDED.alarm_type,
       pixel_x = EXCLUDED.pixel_x, pixel_y = EXCLUDED.pixel_y,
       max_temp_c = EXCLUDED.max_temp_c, fire_lat = EXCLUDED.fire_lat,
       fire_lon = EXCLUDED.fire_lon, fire_dist_m = EXCLUDED.fire_dist_m,
       fire_bearing = EXCLUDED.fire_bearing, fire_unc_m = EXCLUDED.fire_unc_m,
       calib_version = EXCLUDED.calib_version, optical_axis_only = EXCLUDED.optical_axis_only`,
    [eventId, tenantId, e.camera_id, e.alarm_type, e.pixel_x, e.pixel_y, e.max_temp_c,
     est.lat, est.lon, est.distanceM, est.bearing, est.uncertaintyM, calibVersion, ejeOptico]
  );
}

async function tocaBateria(t, nodeId, pct) {
  await t.query('UPDATE node_state SET battery_pct = $2 WHERE node_id = $1', [nodeId, pct]);
}

// ---------------------------------------------------------------------
// Telemetria
// ---------------------------------------------------------------------
async function manejaTelemetria(t, m, ctx, nodo, dec, gatewayAddr) {
  await t.query(
    `INSERT INTO node_state (node_id, tenant_id, last_seen, last_telemetry, battery_pct,
                             last_rssi_dbm, gateway_addr, last_msg_id, duty_remaining_s,
                             duty_permille, state)
     VALUES ($1,$2,now(),now(),$3,$4,$5,$6,$7,$8,$9::jsonb)
     ON CONFLICT (node_id) DO UPDATE SET
       last_seen = now(), last_telemetry = now(),
       battery_pct = EXCLUDED.battery_pct, last_rssi_dbm = EXCLUDED.last_rssi_dbm,
       gateway_addr = EXCLUDED.gateway_addr, last_msg_id = EXCLUDED.last_msg_id,
       duty_remaining_s = EXCLUDED.duty_remaining_s, duty_permille = EXCLUDED.duty_permille,
       -- Fusion, no reemplazo: un perfil puede mandar solo parte de sus
       -- metricas en un latido y no debe perder las demas.
       state = node_state.state || EXCLUDED.state,
       updated_at = now()`,
    [nodo.id, ctx.tenantId, dec.batteryPct, dec.lastRssiDbm, gatewayAddr, m.msgId,
     dec.dutyRemainingS, dec.dutyPermille, JSON.stringify(dec.metricas)]
  );

  // Serie temporal: una fila por mensaje. Es lo que permite dibujar la
  // bateria de los ultimos 30 dias, que el esquema anterior no guardaba (solo
  // tenia el ultimo valor).
  await t.query(
    `INSERT INTO telemetry_samples (tenant_id, node_id, gateway_addr, rssi, snr, payload)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [ctx.tenantId, nodo.id, gatewayAddr, D.num(m.rxRssi, -200, 20), D.num(m.rxSnr, -100, 100),
     JSON.stringify({
       battery_pct: dec.batteryPct, duty_permille: dec.dutyPermille,
       duty_remaining_s: dec.dutyRemainingS, ...dec.metricas,
     })]
  );

  return { status: 200, body: { ok: true, action: 'telemetry' } };
}

// ---------------------------------------------------------------------
// Eventos por canal a partir de ALARM_STATE (firmware 92af0f3)
//
// El nodo evalua los umbrales de sus canales y, al entrar o salir, mete en la
// trama un elemento ALARM_STATE junto al valor que lo provoca. Aqui:
//
//  · ENTRADA: abre un evento 'umbral-canal' con la gravedad que trae la trama
//    y lanza los avisos, como una alarma de fuego. Si ya hay uno abierto para
//    ese canal (una entrada repetida), se consolida en el.
//  · SALIDA: cierra el abierto de ese canal y cancela los avisos pendientes.
//  · SALIDA REPETIDA: el nodo reenvia el estado actual con FRAME_ID nuevo
//    tras agotar los intentos. Si el ultimo evento del canal se cerro hace
//    menos de 10 min, se anota en el (salidas_repetidas) y no se crea nada.
//  · SALIDA SIN ENTRADA: pasa si el canal entra y sale antes de que salga la
//    trama, o si la entrada se perdio (hoy un MSG_DATA critico sale una sola
//    vez, sin acuse). Se registra como evento ya cerrado y sin avisos: mejor
//    que descartarla, porque es la unica constancia de que algo cruzo.
//
// La deduplicacion de la trama (dos routers) ya ha ocurrido antes de llegar
// aqui, asi que source_event_id no tiene que hacer de clave de dedup: es
// sintetico y NEGATIVO para no chocar nunca con los eventId del firmware
// (0..65535), que comparten la restriccion UNIQUE.
// ---------------------------------------------------------------------
const GRAVEDAD = { critica: 'critical', aviso: 'warning', info: 'info' };

async function eventosDeCanal(t, tenantId, nodeId, gatewayAddr, rssi, snr, elementos) {
  let abiertos = 0;
  let cerrados = 0;
  for (const e of elementos) {
    if (!e.alarma) continue;
    const canal = e.canal;
    const valor = elementos.find((x) => x.canal === canal && x.valor !== undefined);
    // Geovalla (datos-genericos.md §3.7): el canal que alarma es la DISTANCIA,
    // pero lo que necesita quien sale a buscar al animal es DONDE esta. Si la
    // misma trama trae una posicion GPS, va con el evento.
    const gps = elementos.find((x) => x.tipo === 'POSITION' && x.valor);
    const detalle = {
      canal, umbral: e.alarma.umbral, prioridad: e.alarma.prioridad,
      valor: valor ? valor.valor : null, unidad: valor ? valor.unidad : null,
      tipo: valor ? valor.tipo : null,
      ...(gps ? { posicion: gps.valor } : {}),
    };
    const abierto = await t.one(
      `SELECT id FROM events
        WHERE node_id = $1 AND kind = 'umbral-canal' AND status <> 'cleared'
          AND payload->>'canal' = $2
        ORDER BY first_seen DESC LIMIT 1 FOR UPDATE`, [nodeId, String(canal)]);

    if (e.alarma.activa) {
      if (abierto) {
        await t.query(
          `UPDATE events SET last_seen = now(), deliveries = deliveries + 1,
                  payload = payload || $2::jsonb
            WHERE id = $1`, [abierto.id, JSON.stringify({
              ultimo_valor: detalle.valor, ...(gps ? { posicion: gps.valor } : {}) })]);
        continue;
      }
      const ev = await t.one(
        `INSERT INTO events (tenant_id, node_id, source_event_id, dedup_epoch, kind, severity,
                             status, simulated, flags, first_seen, last_seen, deliveries,
                             gateways, rssi, snr, payload)
         VALUES ($1,$2,$3,$4,'umbral-canal',$5,'active',false,0,now(),now(),1,$6,$7,$8,$9::jsonb)
         RETURNING id`,
        [tenantId, nodeId, -(Date.now() * 256 + (canal & 0xff)), ventanaDedup(),
         GRAVEDAD[e.alarma.prioridad] || 'critical',
         Number.isInteger(gatewayAddr) ? [gatewayAddr] : [], rssi, snr, JSON.stringify(detalle)]);
      await alerting.enqueueEvent(t, tenantId, ev.id);
      await cuenta(t, tenantId, 'events_new');
      abiertos++;
    } else if (abierto) {
      await t.query(
        `UPDATE events SET status = 'cleared', cleared_at = now(), last_seen = now(),
                payload = payload || $2::jsonb
          WHERE id = $1`, [abierto.id, JSON.stringify({ valor_salida: detalle.valor })]);
      await alerting.suppressPending(t, tenantId, abierto.id, 'cleared', false);
      cerrados++;
    } else {
      // ¿SALIDA REPETIDA? El nodo, si no oye acuse en sus 5 intentos, vuelve
      // a enviar el estado ACTUAL con un FRAME_ID nuevo: una trama nueva para
      // la dedup, pero la misma salida. Medido en banco (perdiendo el 70 % de
      // los acuses): la primera cerraba el evento y la segunda quedaba como
      // "salida sin entrada", un evento FALSO. Si el ULTIMO evento del canal
      // esta cerrado hace poco -- y por tanto no ha habido entrada despues,
      // que lo habria abierto --, se anota en el y no se crea nada.
      const reciente = await t.one(
        `SELECT id, status, cleared_at FROM events
          WHERE node_id = $1 AND kind = 'umbral-canal' AND payload->>'canal' = $2
          ORDER BY first_seen DESC LIMIT 1 FOR UPDATE`, [nodeId, String(canal)]);
      if (reciente && reciente.status === 'cleared' && reciente.cleared_at &&
          Date.now() - new Date(reciente.cleared_at).getTime() < 10 * 60 * 1000) {
        await t.query(
          `UPDATE events SET last_seen = now(), deliveries = deliveries + 1,
                  payload = payload || jsonb_build_object(
                    'salidas_repetidas', COALESCE((payload->>'salidas_repetidas')::int, 0) + 1)
            WHERE id = $1`, [reciente.id]);
        continue;
      }
      await t.query(
        `INSERT INTO events (tenant_id, node_id, source_event_id, dedup_epoch, kind, severity,
                             status, simulated, flags, first_seen, last_seen, cleared_at,
                             deliveries, gateways, rssi, snr, payload)
         VALUES ($1,$2,$3,$4,'umbral-canal',$5,'cleared',false,0,now(),now(),now(),1,$6,$7,$8,$9::jsonb)`,
        [tenantId, nodeId, -(Date.now() * 256 + (canal & 0xff)), ventanaDedup(),
         GRAVEDAD[e.alarma.prioridad] || 'critical',
         Number.isInteger(gatewayAddr) ? [gatewayAddr] : [], rssi, snr,
         JSON.stringify({ ...detalle, salida_sin_entrada: true,
           nota: 'salida de umbral sin entrada registrada: la entrada no llego o el canal ' +
                 'entro y salio antes de enviarse la trama' })]);
      cerrados++;
    }
  }
  return { abiertos, cerrados };
}

// ---------------------------------------------------------------------
// Guardado de elementos de canal: comun a MSG_DATA de la malla y a los
// uplinks LoRaWAN (server/lorawan.js). Ultimo valor por canal en
// node_state.state.canales y una muestra en telemetry_samples
// (payload.kind = 'datos', mas lo que traiga `extra`).
// ---------------------------------------------------------------------
async function guardaElementos(t, tenantId, nodeId, gatewayAddr, rssi, snr, elementos, extra) {
  const ahora = new Date().toISOString();
  const valores = {};
  const errores = {};
  const alarmas = {};
  const estado = {};
  for (const e of elementos) {
    if (e.alarma) {
      // Entrada o salida de umbral de ESTE canal (tipo ALARM_STATE). Se
      // fusiona con el valor del mismo canal, que viaja en la misma trama.
      alarmas[e.canal] = e.alarma;
      estado[e.canal] = { ...(estado[e.canal] || {}), alarma: { ...e.alarma, at: ahora } };
    } else if (e.error != null) {
      // Un sensor que no contesta NO es un 0: se guarda como error.
      errores[e.canal] = e.error;
      estado[e.canal] = { ...(estado[e.canal] || {}), error: e.error, texto: e.texto, at: ahora };
    } else {
      // Un valor bueno borra el error anterior del canal (null = quitar).
      valores[e.canal] = e.valor;
      estado[e.canal] = { ...(estado[e.canal] || {}), valor: e.valor, unidad: e.unidad,
                          tipo: e.tipo, at: ahora, error: null, texto: null };
    }
  }

  // Ultimo valor por canal en state.canales, fusionando CANAL A CANAL y
  // dentro de cada canal: una trama lleva solo lo que cupo (el seleccionador
  // reparte), y reemplazar el objeto entero borraria los canales que no
  // venian. Un canal en error conserva asi su ultimo valor bueno junto al
  // fallo. jsonb_strip_nulls quita las claves que se pidieron borrar.
  await t.query(
    `UPDATE node_state SET
       state = jsonb_set(state, '{canales}',
         COALESCE(state->'canales', '{}'::jsonb) || (
           SELECT COALESCE(jsonb_object_agg(
                    x.k, jsonb_strip_nulls(COALESCE(state->'canales'->x.k, '{}'::jsonb) || x.v)),
                    '{}'::jsonb)
             FROM jsonb_each($2::jsonb) AS x(k, v))),
       updated_at = now()
     WHERE node_id = $1`,
    [nodeId, JSON.stringify(estado)]);

  await t.query(
    `INSERT INTO telemetry_samples (tenant_id, node_id, gateway_addr, rssi, snr, payload)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [tenantId, nodeId, gatewayAddr, rssi, snr,
     JSON.stringify({ kind: 'datos', ...extra, canales: valores, errores, alarmas })]);

  return eventosDeCanal(t, tenantId, nodeId, gatewayAddr, rssi, snr, elementos);
}

// ---------------------------------------------------------------------
// Datos genericos de canales (MSG_DATA)
// ---------------------------------------------------------------------
async function manejaDatos(t, m, ctx, nodo, dec, gatewayAddr) {
  // DOS DUPLICADOS DISTINTOS, DOS CLAVES.
  //
  //  · Con FRAME_ID (tramas CRITICAL o ALARM, firmware con acuse): el nodo
  //    REINTENTA hasta que un router acusa, y cada reintento lleva msgId
  //    nuevo (el msgId es parte del nonce del cifrado, no se puede repetir).
  //    La clave es (nodo, FRAME_ID) y ademas el CONTENIDO: el contador empieza
  //    en un valor aleatorio en cada arranque, asi que el mismo FRAME_ID con
  //    otros bytes tras un reinicio es otra trama. Sin esto, el reintento de
  //    una SALIDA de alarma se registraba como una "salida sin entrada" falsa.
  //  · Sin FRAME_ID: solo hay la copia del segundo router, que es la misma
  //    trama con el mismo msgId. Como el msgId da la vuelta tras 65.535
  //    tramas, se mira solo una ventana corta.
  //
  // El candado serializa las entregas simultaneas: sin el, las dos leerian
  // "no existe" y se guardarian dos muestras de la misma lectura.
  const hex = String(m.payload.hex).toLowerCase();
  const conId = dec.frameId !== null && dec.frameId !== undefined;
  await t.query('SELECT pg_advisory_xact_lock(hashtext($1))',
                [conId ? `datos:${nodo.id}:f${dec.frameId}` : `datos:${nodo.id}:${m.msgId}`]);
  const dup = conId
    ? await t.one(
      `SELECT 1 AS si FROM telemetry_samples
        WHERE tenant_id = $1 AND node_id = $2 AND ts > now() - interval '10 minutes'
          AND payload->>'kind' = 'datos' AND payload->>'frame_id' = $3 AND payload->>'hex' = $4
        LIMIT 1`, [ctx.tenantId, nodo.id, String(dec.frameId), hex])
    : await t.one(
      `SELECT 1 AS si FROM telemetry_samples
        WHERE tenant_id = $1 AND node_id = $2 AND ts > now() - interval '10 minutes'
          AND payload->>'kind' = 'datos' AND payload->>'msg_id' = $3
        LIMIT 1`, [ctx.tenantId, nodo.id, String(m.msgId)]);
  if (dup) return { status: 200, body: { ok: true, action: 'deduplicated' } };

  const ev = await guardaElementos(t, ctx.tenantId, nodo.id, gatewayAddr,
                                   D.num(m.rxRssi, -200, 20), D.num(m.rxSnr, -100, 100),
                                   dec.elementos,
                                   { msg_id: m.msgId, flags: dec.flags, alarma: dec.alarma,
                                     critica: dec.critica, hex,
                                     ...(conId ? { frame_id: dec.frameId } : {}) });

  // FRAME_FLAG_ALARM sin ningun ALARM_STATE: firmware anterior a 92af0f3, que
  // no dice que canal cruzo. No hay de que crear un evento; queda en el log.
  if (dec.alarma && !dec.elementos.some((e) => e.alarma)) {
    console.warn('[ingest] %s: nodo %d informa de un cambio de umbral sin decir el canal ' +
                 '(firmware sin ALARM_STATE, msgId %d)', ctx.tenantSlug, m.originId, m.msgId);
  }
  return { status: 200, body: { ok: true, action: 'data', items: dec.elementos.length,
                                ...(ev.abiertos || ev.cerrados ? { events: ev } : {}) } };
}

// ---------------------------------------------------------------------
// Por donde sale a Internet el router (envoltura.linkType, firmware 9789f6c)
//
// "4g" es un router 4G EXTERNO al que la Heltec sale por WiFi: el dato que
// interesa es que ese router gasta datos moviles. Se anota en el estado del
// ROUTER, no del nodo que origina el mensaje. Es opcional: el firmware
// anterior no lo envia, y entonces no se toca nada.
// ---------------------------------------------------------------------
const TIPOS_ENLACE = ['wifi', '4g'];

async function anotaEnlace(t, networkId, gatewayAddr, linkType) {
  if (!Number.isInteger(gatewayAddr) || !TIPOS_ENLACE.includes(linkType)) return;
  await t.query(
    `UPDATE node_state s SET
       state = s.state || jsonb_build_object('link_type', $3::text, 'link_type_at', now()),
       updated_at = now()
      FROM nodes n
     WHERE s.node_id = n.id AND n.network_id = $1 AND n.node_addr = $2
       AND s.state->>'link_type' IS DISTINCT FROM $3`,
    [networkId, gatewayAddr, linkType]);
}

// ---------------------------------------------------------------------
// Tunel serie recompuesto por el router (MSG_SERIAL, firmware ed6d9d6)
// ---------------------------------------------------------------------
async function manejaTramaSerie(t, m, ctx, nodo, dec, gatewayAddr) {
  // Con dos routers llegan dos copias. La clave es (nodo, puerto, seq) -- el
  // msgId es el del ULTIMO fragmento y no identifica la trama --, acotada en
  // el tiempo porque seq es de 8 bits. Y se compara el CONTENIDO: el seq
  // vuelve a 0 cuando el nodo reinicia, asi que el mismo seq con otros bytes
  // a los pocos minutos es una trama nueva, no un duplicado.
  // El candado serializa las dos copias simultaneas.
  await t.query('SELECT pg_advisory_xact_lock(hashtext($1))',
                [`serie:${nodo.id}:${dec.puerto}:${dec.seq}`]);
  const previa = await t.one(
    `SELECT id, data, gateways FROM serial_frames
      WHERE node_id = $1 AND port = $2 AND seq = $3
        AND completed_at > now() - interval '5 minutes'`,
    [nodo.id, dec.puerto, dec.seq]);
  const gw = Number.isInteger(gatewayAddr) ? gatewayAddr : null;

  if (previa && previa.data && Buffer.compare(previa.data, dec.datos) === 0) {
    if (gw !== null && !(previa.gateways || []).includes(gw)) {
      await t.query(
        `UPDATE serial_frames SET gateways = array_append(gateways, $2::int), updated_at = now()
          WHERE id = $1`, [previa.id, gw]);
    }
    return { status: 200, body: { ok: true, action: 'serial-duplicate', seq: dec.seq } };
  }

  await t.query(
    `INSERT INTO serial_frames (tenant_id, node_id, port, seq, total, fragments, gateways,
                                started_at, completed_at, data)
     VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,$6::int[],now(),now(),$7)
     ON CONFLICT (node_id, port, seq) DO UPDATE SET
       total = EXCLUDED.total, fragments = '{}'::jsonb, gateways = EXCLUDED.gateways,
       started_at = now(), completed_at = now(), data = EXCLUDED.data, updated_at = now()`,
    [ctx.tenantId, nodo.id, dec.puerto, dec.seq, dec.frags, gw === null ? [] : [gw], dec.datos]);

  await guardaTramaSerie(t, m, ctx, nodo, gatewayAddr, {
    puerto: dec.puerto, seq: dec.seq, frags: dec.frags, datos: dec.datos,
    gateways: gw === null ? [] : [gw],
  });
  return { status: 200, body: { ok: true, action: 'serial-frame', seq: dec.seq,
                                bytes: dec.datos.length, frags: dec.frags } };
}

// Historico de la trama y ultimo estado por puerto: comun a las dos vias.
async function guardaTramaSerie(t, m, ctx, nodo, gatewayAddr, tr) {
  const texto = DC.textoLegible(tr.datos);
  await t.query(
    `INSERT INTO telemetry_samples (tenant_id, node_id, gateway_addr, rssi, snr, payload)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [ctx.tenantId, nodo.id, gatewayAddr, D.num(m.rxRssi, -200, 20), D.num(m.rxSnr, -100, 100),
     JSON.stringify({
       kind: 'serie', port: tr.puerto, seq: tr.seq, frags: tr.frags, bytes: tr.datos.length,
       hex: tr.datos.toString('hex'), texto, gateways: tr.gateways,
     })]);
  await t.query(
    `UPDATE node_state SET
       state = jsonb_set(state, '{serie}',
                         COALESCE(state->'serie', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb)),
       updated_at = now()
     WHERE node_id = $1`,
    [nodo.id, String(tr.puerto),
     JSON.stringify({ seq: tr.seq, bytes: tr.datos.length, texto: texto.slice(0, 120),
                      at: new Date().toISOString() })]);
}

// ---------------------------------------------------------------------
// Tunel serie (MSG_SERIAL): recomposicion de fragmentos sueltos, como los
// subia el firmware anterior a ed6d9d6
// ---------------------------------------------------------------------

// Una fila de mas de 5 minutos, o con otro total, es otra trama que reutiliza
// el seq (ver migrations/012-tunel-serie.sql): se empieza de cero en vez de
// mezclar fragmentos de dos tramas distintas.
const REUSO = `(serial_frames.started_at < now() - interval '5 minutes'
               OR serial_frames.total <> EXCLUDED.total)`;

async function manejaSerie(t, m, ctx, nodo, dec, gatewayAddr) {
  // Fusion atomica del fragmento. ON CONFLICT bloquea la fila, asi que los
  // dos routers se turnan en vez de pisarse.
  const gw = Number.isInteger(gatewayAddr) ? [gatewayAddr] : [];
  const fila = await t.one(
    `INSERT INTO serial_frames (tenant_id, node_id, port, seq, total, fragments, gateways)
     VALUES ($1,$2,$3,$4,$5, jsonb_build_object($6::text, $7::text), $8::int[])
     ON CONFLICT (node_id, port, seq) DO UPDATE SET
       fragments    = CASE WHEN ${REUSO} THEN EXCLUDED.fragments
                           ELSE serial_frames.fragments || EXCLUDED.fragments END,
       gateways     = CASE WHEN ${REUSO} THEN EXCLUDED.gateways
                           ELSE ARRAY(SELECT DISTINCT unnest(serial_frames.gateways ||
                                                             EXCLUDED.gateways)) END,
       completed_at = CASE WHEN ${REUSO} THEN NULL ELSE serial_frames.completed_at END,
       data         = CASE WHEN ${REUSO} THEN NULL ELSE serial_frames.data END,
       started_at   = CASE WHEN ${REUSO} THEN now() ELSE serial_frames.started_at END,
       total        = EXCLUDED.total,
       updated_at   = now()
     RETURNING id, total, fragments, completed_at, gateways`,
    [ctx.tenantId, nodo.id, dec.puerto, dec.seq, dec.total, String(dec.indice),
     dec.datos.toString('hex'), gw]);

  if (fila.completed_at) {
    // Ya entregada: es el segundo router o un reenvio por falta de acuse.
    return { status: 200, body: { ok: true, action: 'serial-duplicate', seq: dec.seq } };
  }
  const recibidos = Object.keys(fila.fragments).length;
  if (recibidos < fila.total) {
    return { status: 200, body: { ok: true, action: 'serial-fragment', seq: dec.seq,
                                  have: recibidos, total: fila.total } };
  }

  // Completa: se ordena por indice y se sella UNA vez. Si otro router la ha
  // sellado entre medias, el UPDATE no devuelve fila y no se entrega dos veces.
  const datos = Buffer.concat(
    Array.from({ length: fila.total }, (_, i) => Buffer.from(fila.fragments[String(i)], 'hex')));
  const sellada = await t.one(
    `UPDATE serial_frames SET completed_at = now(), data = $2
      WHERE id = $1 AND completed_at IS NULL RETURNING id`, [fila.id, datos]);
  if (!sellada) return { status: 200, body: { ok: true, action: 'serial-duplicate', seq: dec.seq } };

  await guardaTramaSerie(t, m, ctx, nodo, gatewayAddr, {
    puerto: dec.puerto, seq: dec.seq, frags: fila.total, datos, gateways: fila.gateways,
  });

  return { status: 200, body: { ok: true, action: 'serial-frame', seq: dec.seq,
                                bytes: datos.length, frags: fila.total } };
}

// ---------------------------------------------------------------------
// Contadores de uso: la base de la facturacion y de las cuotas. Se cuenta
// en la misma transaccion que el dato, porque un contador que se lleva
// aparte se desincroniza el primer dia que algo falla a medias.
// ---------------------------------------------------------------------
async function cuenta(t, tenantId, columna) {
  const cols = { uplinks: 'uplinks', events_new: 'events_new', rejected: 'rejected' };
  const c = cols[columna];
  if (!c) return;
  await t.query(
    `INSERT INTO usage_daily (tenant_id, day, ${c}) VALUES ($1, current_date, 1)
     ON CONFLICT (tenant_id, day) DO UPDATE SET ${c} = usage_daily.${c} + 1`,
    [tenantId]
  );
}

// Rechazo antes de tener nodo/red: se registra igual, porque un chorro de
// mensajes invalidos con credencial valida es una senal y no puede no
// dejar rastro.
async function registraRechazo(ctx, m, razon) {
  if (!ctx || !ctx.tenantId) return;
  try {
    await pg.withTenant(ctx.tenantId, async (t) => {
      await t.query(
        `INSERT INTO uplink_log (tenant_id, network_id, node_addr, gateway_addr, msg_type,
                                 msg_id, transport, accepted, reject_reason, body)
         VALUES ($1,$2,$3,$4,$5,$6,$7,false,$8,$9::jsonb)`,
        [ctx.tenantId, ctx.networkId || null,
         m && Number.isInteger(m.originId) ? m.originId : null,
         ctx.gatewayAddr ?? null,
         m && Number.isInteger(m.msgType) ? m.msgType : null,
         m && Number.isInteger(m.msgId) ? m.msgId : null,
         ctx.source || 'http', razon,
         JSON.stringify(m === undefined ? null : m)]
      );
      await cuenta(t, ctx.tenantId, 'rejected');
    });
  } catch (err) {
    console.warn('[ingest] no se pudo registrar el rechazo: %s', err.message);
  }
}

module.exports = { handleMessage, guardaElementos, cuenta, registraRechazo };
