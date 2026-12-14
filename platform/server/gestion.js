'use strict';
// =====================================================================
// Gestion del inventario de un cliente: sitios, redes, nodos, camaras y
// credenciales de ingesta.
//
// UNA COSA QUE HAY QUE TENER CLARA ANTES DE LEER NADA MAS
//
// Aqui se configura la FICHA de un nodo, no el nodo. La plataforma no tiene
// ningun camino de bajada hacia el hierro: el firmware solo sube
// (src/uplink.cpp) y su configuracion se escribe en el monte por BLE o por
// el punto de acceso (src/config_link.cpp). O sea que cambiar la posicion
// aqui NO mueve el nodo, y cambiar la URL de ingesta aqui NO reprovisiona
// nada.
//
// Eso importa porque la posicion vive en los dos sitios y NO es simetrica:
// server/geo.js situa los fuegos con la copia de la plataforma. Si las dos
// dejan de coincidir, el sistema sigue funcionando y avisando desde el
// sitio equivocado, que es el fallo mas caro porque no se ve. Por eso
// mover un nodo aqui deja marca (calib_version de todas sus camaras sube)
// y el panel avisa de que hay que llevar el cambio al nodo.
//
// Todo el acceso a datos va por pg.withTenant: ni una sola llamada a
// control(). Hay un test que lo vigila (tools/test-frontera.js).
// =====================================================================
const express = require('express');
const pg = require('./pg');
const T = require('./tenants');
const V = require('./validacion');
const { eui: devEuiValido } = require('./lorawan');

const router = express.Router();

// Reparto de permisos. La jerarquia esta en auth.js:
//   owner 5 · admin 4 · operator 3 · installer 2 · viewer 1
//
//   viewer     mira
//   installer  crea nodos y escribe ficha y calibracion: lo que hace en campo
//   operator   ademas acusa alarmas y retira nodos (retirar oculta un nodo
//              del mapa, asi que no es cosa de quien solo instala)
//   admin      ademas sitios, redes, credenciales y paquete de provision
//   owner      todo
let auth = null;
function usarAuth(a) { auth = a; }

const soloLectura = () => auth.requireMinRole('viewer');
const instalador  = () => auth.requireMinRole('installer');
const operador    = () => auth.requireMinRole('operator');
const administra  = () => auth.requireMinRole('admin');

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

// Resuelve la red a la que se refiere una peticion. Con una sola red se
// resuelve sola; con varias hay que decir cual, porque el nodo 1 puede
// existir en las dos y escribir en la equivocada mueve el vertice desde el
// que se proyectan los fuegos.
async function resuelveRed(t, pedida) {
  if (pedida) {
    const r = await t.one(
      'SELECT id, slug, name, kind FROM networks WHERE slug = $1 AND archived_at IS NULL',
      [pedida]);
    return r ? { red: r } : { error: `no existe la red "${pedida}" en este cliente` };
  }
  const redes = await t.all(
    'SELECT id, slug, name, kind FROM networks WHERE archived_at IS NULL ORDER BY slug LIMIT 2');
  if (redes.length === 1) return { red: redes[0] };
  if (!redes.length) return { error: 'este cliente no tiene ninguna red dada de alta' };
  return { error: 'este cliente tiene varias redes: indica cual con ?network=<slug>' };
}

function redPedida(req) {
  return V.slug(req.query.network) || V.slug(req.body && req.body.network) || null;
}

// El SITIO es el ambito de navegacion: casi toda vista del panel filtra por
// el. Se acepta por ?site= o en el cuerpo, y siempre por slug, porque es lo
// que va en la URL del panel (#/s/<sitio>/...).
function sitioPedido(req) {
  return V.slug(req.query.site) || V.slug(req.body && req.body.site) || null;
}

// Resuelve el sitio de una peticion. A diferencia de la red, NO se adivina
// cuando hay varios: el sitio es lo que el usuario ha elegido arriba, y
// equivocarse de sitio significa mirar el monte de al lado.
async function resuelveSitio(t, pedido, { obligatorio = false } = {}) {
  if (pedido) {
    const r = await t.one(
      'SELECT id, slug, name, settings FROM sites WHERE slug = $1 AND archived_at IS NULL',
      [pedido]);
    return r ? { sitio: r } : { error: `no existe el sitio "${pedido}" en este cliente` };
  }
  if (!obligatorio) return { sitio: null };
  const sitios = await t.all(
    'SELECT id, slug, name, settings FROM sites WHERE archived_at IS NULL ORDER BY name LIMIT 2');
  if (sitios.length === 1) return { sitio: sitios[0] };
  if (!sitios.length) return { error: 'este cliente no tiene ningun emplazamiento' };
  return { error: 'este cliente tiene varios emplazamientos: indica cual con ?site=<slug>' };
}

// Envoltura de ruta: captura el error y lo pasa al manejador central, para
// que ninguna traza de Postgres (que describe el esquema) llegue al cliente.
function ruta(fn) {
  return (req, res, next) => fn(req, res, next).catch(next);
}

async function audita(req, event, detail) {
  await T.auditTenant(req.tenant.id, {
    event, actorId: req.user.id, actorEmail: req.user.email, ip: req.ip, detail,
  });
}

// Calibracion por defecto de una camara termica recien creada: la del
// modelo de la PoC (Hikvision 384x288). calibrated_at se deja en NULL a
// proposito: significa "nadie ha calibrado esto todavia", y el panel lo
// marca. Una camara con calibracion inventada y aspecto de calibrada
// situaria fuegos donde no estan.
const CAM_POR_DEFECTO = { fov_h: 37.5, fov_v: 28.1, res_x: 384, res_y: 288, tilt: 4 };
const AZIMUTS = [0, 90, 180, 270];

const ROLES_NODO = ['sensor', 'repeater', 'router'];
const ROL_DESDE_NUM = { 0: 'sensor', 1: 'repeater', 2: 'router' };
const PERFIL_POR_ROL = { sensor: 'rcr-camara-termica', repeater: 'rcr-repetidor',
                         router: 'rcr-router' };

// =====================================================================
// Inicio: los numeros que un operador quiere ver ANTES que nada, en un solo
// viaje. El estado por nodo ya baja cada 5 s en /api/overview (lo consume el
// reloj del armazon); esto trae lo que aquel no tiene: actividad de 24 h,
// minimos de flota y las ultimas alertas con su estado.
// =====================================================================
router.get('/inicio', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const d = await pg.withTenant(req.tenant.id, async (t) => ({
    actividad: await t.one(
      `SELECT count(*) FILTER (WHERE accepted)::int                AS uplinks_24h,
              count(*) FILTER (WHERE NOT accepted)::int            AS rechazados_24h,
              count(DISTINCT gateway_addr) FILTER (WHERE accepted)::int AS routers_activos
         FROM uplink_log WHERE received_at > now() - interval '24 hours'`),
    eventos: await t.one(
      `SELECT count(*) FILTER (WHERE first_seen > now() - interval '24 hours')::int AS nuevos_24h,
              count(*) FILTER (WHERE status = 'active' AND NOT simulated)::int      AS activas_reales,
              count(*) FILTER (WHERE status = 'active' AND simulated)::int          AS activas_simuladas
         FROM events`),
    // Los MINIMOS de flota, no medias: la media de bateria de seis nodos
    // esconde al que esta al 9%, y ese es el que importa.
    flota: await t.one(
      `SELECT min(s.battery_pct)::int        AS bateria_minima,
              min(s.duty_remaining_s)::int   AS duty_minimo,
              max(s.last_seen)               AS ultimo_mensaje
         FROM node_state s JOIN nodes n ON n.id = s.node_id
        WHERE n.status = 'active'`),
    ultimas: await t.all(
      `SELECT e.id, e.source_event_id, e.kind, e.status, e.simulated, e.first_seen,
              e.last_seen, e.acked_at, u.email AS acked_por,
              n.node_addr, n.name AS node_name, si.name AS site_name,
              f.max_temp_c
         FROM events e
         JOIN nodes n ON n.id = e.node_id
         JOIN networks r ON r.id = n.network_id
         JOIN sites si ON si.id = r.site_id
         LEFT JOIN fire_estimates f ON f.event_id = e.id
         LEFT JOIN users u ON u.id = e.acked_by
        ORDER BY e.last_seen DESC LIMIT 8`),
    series: await t.all(
      `SELECT day, uplinks, events_new, rejected FROM usage_daily
        WHERE day > current_date - 14 ORDER BY day`),
  }), { readOnly: true });
  res.json(d);
})(req, res, next)));

// =====================================================================
// Perfiles de dispositivo (catalogo del proveedor + los propios)
// =====================================================================
router.get('/profiles', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT id, slug, name, decoder, capabilities, metrics, offline_after_ms,
            (tenant_id IS NULL) AS del_catalogo
       FROM device_profiles ORDER BY tenant_id NULLS FIRST, slug`), { readOnly: true });
  res.json({ profiles: filas });
})(req, res, next)));

// =====================================================================
// Sitios
// =====================================================================
// Lista de emplazamientos: es lo que alimenta el selector de sitio del panel,
// asi que trae de una vez lo que hace falta para pintarlo sin otra vuelta:
// cuantas redes y nodos tiene y si hay algo encendido.
router.get('/sites', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT s.id, s.slug, s.name, s.notes, s.settings, s.created_at, s.archived_at,
            s.service_status, s.commissioned_at,
            s.map_lat, s.map_lon, s.map_zoom,
            s.created_from_template, s.created_from_template_at,
            (SELECT count(*) FROM networks r
              WHERE r.site_id = s.id AND r.archived_at IS NULL)::int AS networks,
            (SELECT count(*) FROM nodes n
               JOIN networks r ON r.id = n.network_id
              WHERE r.site_id = s.id AND n.status <> 'retired')::int AS nodes,
            (SELECT count(*) FROM nodes n
               JOIN networks r ON r.id = n.network_id
              WHERE r.site_id = s.id AND n.status = 'planned')::int AS planned,
            (SELECT count(*) FROM events e
               JOIN nodes n ON n.id = e.node_id
               JOIN networks r ON r.id = n.network_id
              WHERE r.site_id = s.id AND e.status = 'active')::int AS active_alerts
       FROM sites s ORDER BY s.archived_at NULLS FIRST, s.name`), { readOnly: true });
  res.json({ sites: filas });
})(req, res, next)));

// Alta de emplazamiento. Si se pasa `template`, se aplica la plantilla: se
// crean sus redes y sus nodos PLANIFICADOS de una vez. Es andamio, no
// vinculo: a partir de aqui el sitio vive su vida.
router.post('/sites', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const name = V.str(b.name, 120);
  if (!name) return res.status(400).json({ error: 'el nombre es obligatorio (1..120)' });
  const notes = V.strOpcional(b.notes, 500);
  const plantilla = V.slug(b.template, 40);
  const pedido = V.slug(b.slug, 40);
  const mapLat = V.num(b.mapLat, -90, 90);
  const mapLon = V.num(b.mapLon, -180, 180);

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const slug = pedido || (await slugLibre(t, name));
    let sitio;
    try {
      sitio = await t.one(
        `INSERT INTO sites (tenant_id, slug, name, notes, map_lat, map_lon)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id, slug, name, notes, settings, map_lat, map_lon,
                   service_status, commissioned_at`,
        [req.tenant.id, slug, name, notes, mapLat, mapLon]);
    } catch (err) {
      if (err.code === '23505') {
        return { status: 409, body: {
          error: `ya existe un emplazamiento con el slug "${slug}" o ese nombre` } };
      }
      throw err;
    }
    if (!plantilla) return { status: 201, body: { site: sitio } };

    const P = require('./plantillas');
    const r = await P.aplica(t, {
      tenantId: req.tenant.id, sitio, slugPlantilla: plantilla, userId: req.user.id,
    });
    if (r.error) return { status: r.status || 400, body: { error: r.error } };
    return { status: 201, body: { site: sitio, aplicada: r.resumen, aviso: r.aviso } };
  });

  if (salida.status === 201) {
    await audita(req, 'sitio_creado',
                 { slug: salida.body.site.slug, name, plantilla: plantilla || null });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Slug libre a partir del nombre. Misma forma que la de la migracion 007
// para que un sitio creado a mano y uno migrado se vean igual.
async function slugLibre(t, nombre) {
  const base = String(nombre).toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 38) || 'sitio';
  let cand = base;
  for (let i = 2; i < 100; i++) {
    const hay = await t.one('SELECT 1 FROM sites WHERE slug = $1', [cand]);
    if (!hay) return cand;
    cand = base.slice(0, 34) + '-' + i;
  }
  return base.slice(0, 30) + '-' + Date.now().toString(36).slice(-4);
}

// Edicion del emplazamiento. Se direcciona por SLUG, no por uuid: el slug es
// lo que hay en la URL del panel.
//
// Y el slug SI se puede cambiar, a diferencia del de una red. La diferencia
// no es cosmetica: el de la red viaja al hierro —va en la URL de ingesta
// provisionada en los routers y en el id de la plantilla del flasher—, asi
// que cambiarlo deja a los nodos subiendo a una ruta que ya no existe. El del
// sitio solo esta en la URL del panel: cambiarlo rompe un enlace guardado y
// nada mas. Copiar la regla de las redes por imitacion dejaba a un cliente
// con la errata del nombre de su monte para siempre.
router.patch('/sites/:slug', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const name = V.str(b.name, 120);
  const nuevoSlug = b.slug === undefined ? null : V.slug(b.slug, 40);
  if (b.slug !== undefined && !nuevoSlug) {
    return res.status(400).json({
      error: 'slug invalido: minusculas, digitos y guiones (2..40)' });
  }
  const notes = V.strOpcional(b.notes, 500);
  const mapLat = V.num(b.mapLat, -90, 90);
  const mapLon = V.num(b.mapLon, -180, 180);
  const mapZoom = V.ent(b.mapZoom, 1, 19);
  const serviceStatus = b.serviceStatus === undefined ? null : V.uno(
    b.serviceStatus, ['planned', 'commissioning', 'operational', 'maintenance', 'retired']);
  if (b.serviceStatus !== undefined && !serviceStatus) {
    return res.status(400).json({ error: 'estado operativo del emplazamiento invalido' });
  }
  // Ajustes del sitio: se FUSIONAN con lo que hubiera, no se reemplazan. Un
  // formulario que solo toca el umbral de bateria no puede borrar los demas.
  const ajustes = b.settings && typeof b.settings === 'object' && !Array.isArray(b.settings)
    ? b.settings : null;

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    try {
      const r = await t.query(
        `UPDATE sites SET name = COALESCE($2, name), notes = COALESCE($3, notes),
                          map_lat = COALESCE($4, map_lat), map_lon = COALESCE($5, map_lon),
                          map_zoom = COALESCE($6, map_zoom),
                          settings = settings || COALESCE($7::jsonb, '{}'::jsonb),
                          slug = COALESCE($8, slug),
                          service_status = COALESCE($9::text, service_status),
                          commissioned_at = CASE
                            WHEN $9::text = 'operational' THEN COALESCE(commissioned_at, now())
                            ELSE commissioned_at END
          WHERE slug = $1`,
        [req.params.slug, name, notes, mapLat, mapLon, mapZoom,
         ajustes ? JSON.stringify(ajustes) : null, nuevoSlug, serviceStatus]);
      return { n: r.rowCount };
    } catch (err) {
      if (err.code === '23505') {
        return { n: 0, choque: true };
      }
      throw err;
    }
  });
  if (salida.choque) {
    return res.status(409).json({ error: 'ya tienes un emplazamiento con ese slug o nombre' });
  }
  if (!salida.n) return res.status(404).json({ error: 'emplazamiento no encontrado' });
  await audita(req, 'sitio_editado',
               { slug: req.params.slug, nuevoSlug, name, ajustes, serviceStatus });
  res.json({ ok: true, slug: nuevoSlug || req.params.slug,
             aviso: nuevoSlug ? 'Los enlaces guardados al slug anterior dejan de valer.'
                              : undefined });
})(req, res, next)));

router.delete('/sites/:slug', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const sitio = await t.one('SELECT id FROM sites WHERE slug = $1', [req.params.slug]);
    if (!sitio) return { status: 404, body: { error: 'emplazamiento no encontrado' } };
    // networks.site_id es NOT NULL con FK RESTRICT desde la migracion 007, asi
    // que el motor tambien lo impediria; se comprueba antes para poder decir
    // cuantas redes estorban en vez de devolver un error del motor.
    const conRedes = await t.one(
      'SELECT count(*)::int AS n FROM networks WHERE site_id = $1', [sitio.id]);
    if (conRedes.n > 0) {
      return { status: 409, body: {
        error: `ese emplazamiento todavia tiene ${conRedes.n} red(es). Archivalas o ` +
               'muevelas antes: borrar el sitio se llevaria por delante el historico ' +
               'de alertas de sus postes.' } };
    }
    await t.query('DELETE FROM sites WHERE id = $1', [sitio.id]);
    return { status: 200, body: { ok: true } };
  });
  if (salida.status === 200) await audita(req, 'sitio_borrado', { slug: req.params.slug });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// =====================================================================
// Plantillas de emplazamiento
//
// ANDAMIO: se aplican al crear el sitio y ahi acaba su relacion. Ver
// server/plantillas.js para lo que una plantilla NO puede traer y por que.
// =====================================================================
router.get('/templates', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT slug, name, description, blueprint, created_at, archived_at,
            (tenant_id IS NULL) AS del_catalogo,
            jsonb_array_length(COALESCE(blueprint->'networks', '[]'::jsonb)) AS redes,
            (SELECT count(*) FROM sites s WHERE s.created_from_template = t.slug)::int AS usos
       FROM site_templates t
      WHERE archived_at IS NULL
      ORDER BY tenant_id NULLS FIRST, slug`), { readOnly: true });

  // Resumen legible del plano, para no obligar al panel a interpretarlo:
  // cuantos nodos de cada papel monta cada plantilla.
  const P = require('./plantillas');
  res.json({
    templates: filas.map((f) => {
      const redes = (f.blueprint && f.blueprint.networks) || [];
      const porPapel = {};
      let camaras = 0;
      for (const r of redes) {
        for (const n of r.nodes || []) {
          porPapel[n.role] = (porPapel[n.role] || 0) + 1;
          camaras += Number(n.cameras) || 0;
        }
      }
      return { ...f, resumen: { porPapel, camaras },
               aplicable: P.valida(f.blueprint).length === 0 };
    }),
  });
})(req, res, next)));

router.post('/templates', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const slug = V.slug(b.slug, 40);
  const name = V.str(b.name, 120);
  if (!slug) return res.status(400).json({ error: 'slug invalido (minusculas, digitos, guiones)' });
  if (!name) return res.status(400).json({ error: 'el nombre es obligatorio' });

  const P = require('./plantillas');
  const errores = P.valida(b.blueprint);
  if (errores.length) {
    return res.status(422).json({
      error: 'la plantilla no es aplicable: ' + errores.join('; ') });
  }

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    try {
      const f = await t.one(
        `INSERT INTO site_templates (tenant_id, slug, name, description, blueprint, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6) RETURNING slug, name`,
        [req.tenant.id, slug, name, V.strOpcional(b.description, 500),
         JSON.stringify(b.blueprint || {}), req.user.id]);
      return { status: 201, body: { template: f } };
    } catch (err) {
      if (err.code === '23505') {
        return { status: 409, body: { error: `ya tienes una plantilla "${slug}"` } };
      }
      throw err;
    }
  });
  if (salida.status === 201) await audita(req, 'plantilla_creada', { slug, name });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

router.patch('/templates/:slug', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const name = V.str(b.name, 120);
  const description = V.strOpcional(b.description, 500);

  if (b.blueprint !== undefined) {
    const P = require('./plantillas');
    const errores = P.valida(b.blueprint);
    if (errores.length) {
      return res.status(422).json({
        error: 'el plano no es aplicable: ' + errores.join('; ') });
    }
  }

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    // Las del catalogo del proveedor no se editan desde aqui: la politica de
    // escritura de site_templates ya lo impide (tenant_id = app_tenant()),
    // pero un 404 mudo confundiria. Se dice por que.
    const suya = await t.one(
      'SELECT slug, tenant_id FROM site_templates WHERE slug = $1', [req.params.slug]);
    if (!suya) return { status: 404, body: { error: 'plantilla no encontrada' } };
    if (suya.tenant_id === null) {
      return { status: 403, body: {
        error: 'esa plantilla es del catalogo del proveedor. Duplicala para tener una ' +
               'propia que puedas editar.' } };
    }
    await t.query(
      `UPDATE site_templates SET name = COALESCE($2, name),
                                 description = COALESCE($3, description),
                                 blueprint = COALESCE($4::jsonb, blueprint)
        WHERE slug = $1 AND tenant_id = $5`,
      [req.params.slug, name, description,
       b.blueprint === undefined ? null : JSON.stringify(b.blueprint), req.tenant.id]);
    return { status: 200, body: { ok: true } };
  });
  if (salida.status === 200) await audita(req, 'plantilla_editada', { slug: req.params.slug });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Duplicar una del catalogo para poder tocarla. Es el camino normal: el
// catalogo del proveedor es de solo lectura para el cliente.
router.post('/templates/:slug/duplicate', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const nuevoSlug = V.slug(req.body && req.body.slug, 40) ||
                    V.slug(req.params.slug + '-propia', 40);
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const orig = await t.one(
      `SELECT name, description, blueprint FROM site_templates
        WHERE slug = $1 AND archived_at IS NULL
        ORDER BY tenant_id NULLS LAST LIMIT 1`, [req.params.slug]);
    if (!orig) return { status: 404, body: { error: 'plantilla no encontrada' } };
    try {
      const f = await t.one(
        `INSERT INTO site_templates (tenant_id, slug, name, description, blueprint, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6) RETURNING slug, name`,
        [req.tenant.id, nuevoSlug, orig.name + ' (propia)', orig.description,
         JSON.stringify(orig.blueprint), req.user.id]);
      return { status: 201, body: { template: f } };
    } catch (err) {
      if (err.code === '23505') {
        return { status: 409, body: { error: `ya tienes una plantilla "${nuevoSlug}"` } };
      }
      throw err;
    }
  });
  if (salida.status === 201) {
    await audita(req, 'plantilla_duplicada',
                 { de: req.params.slug, a: salida.body.template.slug });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

router.delete('/templates/:slug', (req, res, next) => administra()(req, res, () => ruta(async () => {
  // Se ARCHIVA, no se borra: sites.created_from_template guarda de que
  // plantilla salio cada emplazamiento, y borrar la fila dejaria esa traza
  // apuntando a algo que ya no se puede consultar.
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await t.query(
      `UPDATE site_templates SET archived_at = now()
        WHERE slug = $1 AND tenant_id = $2 AND archived_at IS NULL`,
      [req.params.slug, req.tenant.id]);
    return r.rowCount;
  });
  if (!salida) {
    return res.status(404).json({
      error: 'plantilla propia no encontrada (las del catalogo del proveedor no se archivan)' });
  }
  await audita(req, 'plantilla_archivada', { slug: req.params.slug });
  res.json({ ok: true });
})(req, res, next)));

// Aplicar una plantilla a un sitio que YA existe. Util para un
// emplazamiento creado vacio, o para anadirle una red mas montada de golpe.
router.post('/sites/:slug/apply-template', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const plantilla = V.slug(req.body && req.body.template, 40);
  if (!plantilla) return res.status(400).json({ error: 'falta "template"' });

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rs = await resuelveSitio(t, req.params.slug);
    if (rs.error) return { status: 404, body: { error: rs.error } };
    const P = require('./plantillas');
    const r = await P.aplica(t, {
      tenantId: req.tenant.id, sitio: rs.sitio, slugPlantilla: plantilla,
      userId: req.user.id,
    });
    if (r.error) return { status: r.status || 400, body: { error: r.error } };
    return { status: 200, body: { ok: true, aplicada: r.resumen, aviso: r.aviso } };
  });
  if (salida.status === 200) {
    await audita(req, 'plantilla_aplicada',
                 { sitio: req.params.slug, plantilla, ...salida.body.aplicada });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// =====================================================================
// Redes
// =====================================================================
router.get('/networks', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT r.id, r.slug, r.name, r.kind, r.protocol_version, r.region, r.notes,
            r.settings, r.created_at, r.archived_at,
            s.id AS site_id, s.slug AS site, s.name AS site_name,
            (SELECT count(*) FROM nodes n WHERE n.network_id = r.id
              AND n.status <> 'retired')::int AS nodes,
            (SELECT count(*) FROM nodes n WHERE n.network_id = r.id
              AND n.status = 'planned')::int AS planned,
            (SELECT count(*) FROM ingest_credentials c
              WHERE c.network_id = r.id AND c.revoked_at IS NULL)::int AS credentials
       FROM networks r LEFT JOIN sites s ON s.id = r.site_id
      WHERE ($1::text IS NULL OR s.slug = $1)
      ORDER BY r.archived_at NULLS FIRST, s.name, r.slug`,
    [sitioPedido(req)]), { readOnly: true });
  res.json({ tenant: req.tenant.slug, networks: filas });
})(req, res, next)));

router.post('/networks', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const slug = V.slug(b.slug, 40);
  const name = V.str(b.name, 120);
  if (!slug) {
    return res.status(400).json({
      error: 'slug invalido: minusculas, digitos y guiones (2..40). Va en el paquete de ' +
             'provision y en el nombre de la plantilla del flasher.' });
  }
  if (!name) return res.status(400).json({ error: 'el nombre es obligatorio' });
  const kind = V.uno(b.kind, ['rcr-mesh', 'lorawan', 'generic']) || 'rcr-mesh';
  const region = V.str(b.region, 20) || 'EU868';
  const notes = V.strOpcional(b.notes, 500);
  const protocolo = V.ent(b.protocolVersion, 1, 255) ?? (kind === 'rcr-mesh' ? 3 : null);

  // UNA RED PERTENECE A UN EMPLAZAMIENTO, y es obligatorio desde la
  // migracion 007. Sin sitio, sus postes no aparecerian bajo ninguno, y en
  // una interfaz que navega por sitios eso significa nodos que existen,
  // emiten y no salen en ninguna pantalla.
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rs = await resuelveSitio(t, sitioPedido(req), { obligatorio: true });
    if (rs.error) return { status: 400, body: { error: rs.error } };
    try {
      const red = await t.one(
        `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version,
                               region, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, slug, name, kind, protocol_version, region, notes`,
        [req.tenant.id, rs.sitio.id, slug, name, kind, protocolo, region, notes]);
      return { status: 201, body: { network: { ...red, site: rs.sitio.slug } } };
    } catch (err) {
      if (err.code === '23505') {
        return { status: 409, body: { error: `ya existe una red con el slug "${slug}"` } };
      }
      throw err;
    }
  });
  if (salida.status === 201) {
    await audita(req, 'red_creada',
                 { slug, name, kind, sitio: salida.body.network.site });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

router.patch('/networks/:slug', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const name = V.str(b.name, 120);
  const region = V.str(b.region, 20);
  const notes = V.strOpcional(b.notes, 500);
  const siteId = b.siteId === null ? null
               : (b.siteId && pg.UUID_RE.test(b.siteId) ? b.siteId : undefined);

  // El slug NO se puede cambiar: va en la URL de ingesta que ya esta
  // provisionada en los routers, asi que cambiarlo dejaria a los nodos
  // subiendo a una ruta que ya no existe. Si de verdad hace falta, se crea
  // una red nueva y se reprovisiona.
  if (b.slug !== undefined && V.slug(b.slug) !== req.params.slug) {
    return res.status(409).json({
      error: 'el slug de una red no se puede cambiar: va en la URL de ingesta ya ' +
             'provisionada en los routers. Crea una red nueva y reprovisiona.' });
  }

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    if (siteId) {
      const s = await t.one('SELECT id FROM sites WHERE id = $1', [siteId]);
      if (!s) return { status: 404, body: { error: 'sitio no encontrado' } };
    }
    const r = await t.query(
      `UPDATE networks SET name = COALESCE($2, name), region = COALESCE($3, region),
                           notes = COALESCE($4, notes),
                           site_id = CASE WHEN $6 THEN $5 ELSE site_id END
        WHERE slug = $1`,
      [req.params.slug, name, region, notes, siteId === undefined ? null : siteId,
       siteId !== undefined]);
    return r.rowCount ? { status: 200, body: { ok: true } }
                      : { status: 404, body: { error: 'red no encontrada' } };
  });
  if (salida.status === 200) await audita(req, 'red_editada', { slug: req.params.slug, name });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Archivar, no borrar. Una red archivada deja de aceptar ingesta y
// desaparece del panel, pero su historico de alertas sigue ahi: son datos
// de incendios, y borrarlos porque se desmonta una instalacion es perder
// la unica prueba de lo que paso.
//
// ARCHIVAR HACE TRES COSAS, NO UNA, y las tres hacen falta para que la baja
// sea de verdad:
//   1. marca la red
//   2. REVOCA sus credenciales de ingesta: sin esto la red archivada
//      desaparece del panel pero sus routers siguen subiendo alarmas y
//      consumiendo cuota, o sea que el operador cree haber apagado algo que
//      sigue encendido
//   3. sus nodos dejan de pintarse en el mapa (lo hace SQL_NODOS filtrando
//      redes archivadas), pero NO se retiran: si se desarchiva la red, todo
//      vuelve como estaba
router.post('/networks/:slug/archive', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const activar = req.body && req.body.undo === true;

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const red = await t.one('SELECT id, slug FROM networks WHERE slug = $1',
                            [req.params.slug]);
    if (!red) return null;
    await t.query(
      activar ? `UPDATE networks SET archived_at = NULL WHERE id = $1`
              : `UPDATE networks SET archived_at = now() WHERE id = $1`,
      [red.id]);

    let credenciales = 0;
    if (!activar) {
      const r = await t.query(
        `UPDATE ingest_credentials SET revoked_at = now(), revoked_by = $2
          WHERE network_id = $1 AND revoked_at IS NULL`, [red.id, req.user.id]);
      credenciales = r.rowCount;
    }
    const nodos = await t.one(
      `SELECT count(*)::int AS n FROM nodes WHERE network_id = $1 AND status <> 'retired'`,
      [red.id]);
    return { credenciales, nodos: nodos.n };
  });

  if (!salida) return res.status(404).json({ error: 'red no encontrada' });
  await audita(req, activar ? 'red_desarchivada' : 'red_archivada',
               { slug: req.params.slug, ...salida });
  res.json({
    ok: true, archived: !activar, ...salida,
    aviso: activar
      ? 'La red vuelve al panel, pero sus credenciales de ingesta siguen REVOCADAS: ' +
        'emite las nuevas y provisionalas, o sus routers no podran subir.'
      : `Se han revocado ${salida.credenciales} credencial(es): sus ${salida.nodos} ` +
        'nodo(s) dejan de poder subir AHORA MISMO y desaparecen del mapa. El historico ' +
        'de alertas se conserva entero.',
  });
})(req, res, next)));

// Estado de mantenimiento. Es el tercer estado que el esquema admitia desde
// el principio y que nadie escribia: un nodo bajado del poste para repararlo
// no esta averiado, y pintarlo como caido durante una semana ensena al
// operador a ignorar el color gris, que es justo lo que no puede pasar.
router.post('/nodes/:addr/status', (req, res, next) => operador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const estado = V.uno(req.body && req.body.status, ['active', 'maintenance']);
  if (!estado) {
    return res.status(400).json({
      error: 'status: active | maintenance. Para retirar o restaurar, usa /retire' });
  }
  const motivo = V.strOpcional(req.body.motivo, 200);

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      'SELECT id, status, activated_at FROM nodes WHERE network_id = $1 AND node_addr = $2',
      [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };
    if (n.status === 'retired') {
      return { status: 409, body: {
        error: 'ese nodo esta retirado: restauralo antes con /retire {undo:true}' } };
    }
    // Un nodo que nunca ha hablado sigue siendo planificado: ponerlo "activo"
    // a mano seria decir que la malla lo oye cuando nadie lo ha comprobado.
    const nuevo = estado === 'active' && !n.activated_at ? 'planned' : estado;
    await t.query('UPDATE nodes SET status = $2, updated_at = now() WHERE id = $1',
                  [n.id, nuevo]);
    return { status: 200, body: { ok: true, lifecycle: nuevo } };
  });

  if (salida.status === 200) {
    await audita(req, 'nodo_estado', { nodo: addr, estado: salida.body.lifecycle, motivo });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Mensajes RECHAZADOS: la unica forma de distinguir "nodo callado" de "nodo
// que habla y le estamos diciendo que no".
//
// El caso que importa es un poste flasheado y vivo cuya ficha no se subio:
// la malla funciona, el router transmite, el servidor responde 404 y la
// alarma se pierde. Sin esta vista no hay nada que lo delate.
router.get('/uplinks/rechazados', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const horas = Math.min(Number(req.query.hours) || 24, 24 * 30);
  const datos = await pg.withTenant(req.tenant.id, async (t) => ({
    resumen: await t.all(
      `SELECT u.node_addr, r.slug AS network, u.reject_reason,
              count(*)::int AS veces,
              min(u.received_at) AS desde, max(u.received_at) AS hasta
         FROM uplink_log u LEFT JOIN networks r ON r.id = u.network_id
        WHERE u.accepted = false
          AND u.received_at > now() - ($1 || ' hours')::interval
        GROUP BY u.node_addr, r.slug, u.reject_reason
        ORDER BY veces DESC LIMIT 50`, [String(horas)]),
    ultimos: await t.all(
      `SELECT received_at, node_addr, gateway_addr, msg_type, reject_reason, transport
         FROM uplink_log WHERE accepted = false
          AND received_at > now() - ($1 || ' hours')::interval
        ORDER BY received_at DESC LIMIT 20`, [String(horas)]),
  }), { readOnly: true });
  res.json({ hours: horas, ...datos });
})(req, res, next)));

// =====================================================================
// Nodos
// =====================================================================

const SQL_NODOS = `
  SELECT n.id, n.node_addr, n.dev_eui, n.name, n.role, n.lat, n.lon, n.alt_m, n.tower_m, n.notes,
         n.status, n.created_at, n.activated_at, n.updated_at,
         n.position_source, n.position_set_at, n.position_note,
         r.slug AS network_slug, r.id AS network_id, r.kind AS network_kind,
         si.slug AS site_slug, si.name AS site_name,
         p.slug AS profile_slug, p.name AS profile_name, p.offline_after_ms, p.metrics,
         s.last_seen, s.last_telemetry, s.battery_pct, s.last_rssi_dbm, s.gateway_addr,
         s.duty_remaining_s, s.duty_permille, s.state,
         (SELECT count(*) FROM cameras c WHERE c.node_id = n.id)::int AS camera_count,
         (SELECT count(*) FROM cameras c WHERE c.node_id = n.id
           AND c.calibrated_at IS NULL)::int AS cameras_sin_calibrar,
         (SELECT count(*) FROM events e WHERE e.node_id = n.id
           AND e.status = 'active')::int AS alertas_activas
    FROM nodes n
    JOIN networks r ON r.id = n.network_id
    JOIN sites si   ON si.id = r.site_id
    LEFT JOIN device_profiles p ON p.id = n.profile_id
    LEFT JOIN node_state s ON s.node_id = n.id`;

router.get('/nodes', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const incluirRetirados = req.query.all === '1';
  const sitio = sitioPedido(req);
  const filas = await pg.withTenant(req.tenant.id, async (t) => {
    // El emplazamiento SI filtra el inventario. Lo que no filtra son las
    // alarmas: eso vive en /api/overview y se deja entero a proposito.
    const cond = [];
    if (!incluirRetirados) cond.push("n.status <> 'retired'");
    if (sitio) cond.push('si.slug = $1');
    const nodos = await t.all(
      `${SQL_NODOS} ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''}
       ORDER BY si.name, r.slug, n.node_addr`, sitio ? [sitio] : []);
    const cams = await t.all('SELECT * FROM cameras ORDER BY node_id, camera_id');
    const porNodo = new Map();
    for (const c of cams) {
      if (!porNodo.has(c.node_id)) porNodo.set(c.node_id, []);
      porNodo.get(c.node_id).push(c);
    }
    return nodos.map((n) => ({ ...paraPanel(n), cameras: porNodo.get(n.id) || [] }));
  }, { readOnly: true });
  res.json(filas);
})(req, res, next)));

// Forma del nodo que consumen el panel y la app de campo.
//
// DOS NOMBRES QUE NO SE PUEDEN INTERCAMBIAR:
//
//   status     el ESTADO DE TELEMETRIA (bateria, ultimo contacto, duty...).
//              Se llama asi desde la primera version y lo leen como objeto
//              tanto public/js/dashboard.js como la app Android. Cambiarle
//              el significado la romperia en silencio: leeria una cadena
//              donde espera un objeto.
//   lifecycle  el CICLO DE VIDA de la columna nodes.status: planned |
//              active | maintenance | retired. Es campo nuevo.
//
// Y `id` sigue siendo el NODE_ID del firmware —el numero pintado en el
// poste—, con el uuid aparte.
function paraPanel(n) {
  return {
    id: n.node_addr,
    uuid: n.id,
    network: n.network_slug,
    network_kind: n.network_kind,
    // Solo en redes LoRaWAN: alli el nodo es su DevEUI, y node_addr lo pone
    // la plataforma.
    dev_eui: n.dev_eui,
    site: n.site_slug,
    site_name: n.site_name,
    name: n.name,
    role: n.role,
    profile: n.profile_slug,
    profile_name: n.profile_name,
    lifecycle: n.status,
    lat: n.lat, lon: n.lon, alt_m: n.alt_m, tower_m: n.tower_m, notes: n.notes,
    // De donde viene la posicion. 'panel' = la edito alguien en la oficina y
    // el nodo NO lo sabe: la proxima sincronizacion de la app la revertira.
    position_source: n.position_source,
    position_set_at: n.position_set_at,
    position_note: n.position_note,
    created_at: n.created_at,
    activated_at: n.activated_at,
    camera_count: n.camera_count,
    cameras_sin_calibrar: n.cameras_sin_calibrar,
    alertas_activas: n.alertas_activas,
    status: n.last_seen == null ? null : {
      last_seen: n.last_seen, last_telemetry: n.last_telemetry,
      battery_pct: n.battery_pct, last_rssi_dbm: n.last_rssi_dbm,
      gateway_id: n.gateway_addr, duty_remaining_s: n.duty_remaining_s,
      duty_permille: n.duty_permille, ...(n.state || {}),
    },
  };
}

// Alta de un nodo desde el panel. Nace PLANIFICADO: quien lo da de alta no
// puede saber si la malla ya lo oye, y eso lo decide su primer mensaje. La
// diferencia importa: en el mapa, "todavia no lo hemos instalado" y "se ha
// caido" no pueden verse igual.
router.post('/nodes', (req, res, next) => instalador()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const pedido = b.nodeAddr !== undefined ? b.nodeAddr : b.id;
  let addr = (pedido === undefined || pedido === null || pedido === '') ? null : V.nodeAddr(pedido);
  if (pedido !== undefined && pedido !== null && pedido !== '' && addr === null) {
    return res.status(400).json({ error: 'nodeAddr fuera de rango (1..65534): es el NODE_ID del firmware' });
  }
  const devEuiPedido = b.devEui === undefined || b.devEui === null || b.devEui === ''
    ? null : devEuiValido(b.devEui);
  if (b.devEui && !devEuiPedido) {
    return res.status(400).json({ error: 'devEui: 16 digitos hexadecimales (8 bytes)' });
  }
  let rol = V.uno(b.role, ROLES_NODO) || ROL_DESDE_NUM[V.ent(b.role, 0, 2)];
  const lat = V.num(b.lat, -90, 90);
  const lon = V.num(b.lon, -180, 180);
  const altM = V.num(b.altM, -500, 5000);
  const towerM = V.num(b.towerM, 0, 100);
  const notes = V.strOpcional(b.notes, 200);
  let nCamaras = V.ent(b.cameras, 0, 4) ?? 0;
  let perfilPedido = V.slug(b.profile, 60);
  let name = null;

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };

    // En una red LoRaWAN el dispositivo ES su DevEUI: es lo que llega en cada
    // uplink del servidor de red. node_addr lo pone la plataforma si no se
    // pide, porque el panel y la API siguen nombrando los nodos por el.
    // No hay papel en la malla ni camaras: es un sensor que habla con un
    // gateway LoRaWAN, no con nuestros repetidores.
    if (rr.red.kind === 'lorawan') {
      if (!devEuiPedido) {
        return { status: 400, body: { error: 'en una red LoRaWAN el nodo se da de alta por su ' +
                                             'DevEUI (devEui, 16 hex)' } };
      }
      const otro = await t.one(
        'SELECT node_addr FROM nodes WHERE network_id = $1 AND dev_eui = $2',
        [rr.red.id, devEuiPedido]);
      if (otro) {
        return { status: 409, body: {
          error: `el DevEUI ${devEuiPedido} ya es el nodo ${otro.node_addr} de esta red` } };
      }
      if (addr === null) {
        const sig = await t.one(
          'SELECT COALESCE(max(node_addr), 0) + 1 AS n FROM nodes WHERE network_id = $1',
          [rr.red.id]);
        addr = Number(sig.n);
        if (addr > 65534) return { status: 409, body: { error: 'la red no admite mas nodos' } };
      }
      rol = 'sensor';
      nCamaras = 0;
      perfilPedido = perfilPedido || 'lorawan-objeto';
    } else {
      if (devEuiPedido) {
        return { status: 400, body: { error: 'el DevEUI solo vale en redes LoRaWAN: en la malla ' +
                                             'el nodo se identifica por su NODE_ID' } };
      }
      if (addr === null) {
        return { status: 400, body: { error: 'nodeAddr fuera de rango (1..65534): es el ' +
                                             'NODE_ID del firmware' } };
      }
      if (!rol) return { status: 400, body: { error: 'role: sensor | repeater | router' } };
    }
    name = V.str(b.name, 60) || (devEuiPedido ? `lorawan-${devEuiPedido.slice(-6)}` : `nodo-${addr}`);

    const yaEsta = await t.one(
      'SELECT node_addr, status FROM nodes WHERE network_id = $1 AND node_addr = $2',
      [rr.red.id, addr]);
    if (yaEsta) {
      return { status: 409, body: {
        error: `la red "${rr.red.slug}" ya tiene un nodo ${addr} (${yaEsta.status})` } };
    }

    const perfil = await t.one(
      `SELECT id, slug FROM device_profiles
        WHERE slug = $1 AND (tenant_id IS NULL OR tenant_id = $2) LIMIT 1`,
      [perfilPedido || PERFIL_POR_ROL[rol], req.tenant.id]);

    const nuevo = await t.one(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role,
                          lat, lon, alt_m, tower_m, notes, status,
                          position_source, position_set_at, dev_eui)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'planned',$12,$13,$14)
       RETURNING id, node_addr, dev_eui, name, role, status`,
      [req.tenant.id, rr.red.id, addr, perfil ? perfil.id : null, name, rol,
       lat, lon, altM === null ? 0 : altM, towerM === null ? 10 : towerM, notes,
       lat === null ? null : 'panel', lat === null ? null : new Date(), devEuiPedido]);

    // Huecos de camara, sin calibrar. calibrated_at en NULL es la senal de
    // que nadie las ha apuntado todavia: el panel lo marca y la estimacion
    // del foco de ese nodo no es de fiar hasta que se calibren.
    for (let i = 0; i < nCamaras; i++) {
      await t.query(
        `INSERT INTO cameras (tenant_id, node_id, camera_id, label, azimuth_deg, tilt_deg,
                              fov_h_deg, fov_v_deg, res_x, res_y, calib_version, calibrated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,NULL)`,
        [req.tenant.id, nuevo.id, i + 1, `Cam ${i + 1} (${AZIMUTS[i]}°)`,
         AZIMUTS[i], CAM_POR_DEFECTO.tilt, CAM_POR_DEFECTO.fov_h, CAM_POR_DEFECTO.fov_v,
         CAM_POR_DEFECTO.res_x, CAM_POR_DEFECTO.res_y]);
    }

    return { status: 201, body: {
      ok: true, node: { ...nuevo, id: nuevo.node_addr, uuid: nuevo.id,
                        network: rr.red.slug, profile: perfil ? perfil.slug : null,
                        cameras: nCamaras },
      aviso: 'El nodo queda PLANIFICADO. Pasara a activo con su primer mensaje. ' +
             (nCamaras ? 'Sus camaras estan SIN CALIBRAR: hasta que se calibren, la ' +
                         'posicion estimada del foco de este nodo no es de fiar.' : ''),
    } };
  });

  if (salida.status === 201) {
    await audita(req, 'nodo_creado',
                 { nodo: addr, red: salida.body.node.network, rol, camaras: nCamaras,
                   dev_eui: salida.body.node.dev_eui || undefined });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Ficha completa de un nodo: lo que se ensena al pulsar sobre el.
router.get('/nodes/:addr', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(`${SQL_NODOS} WHERE r.id = $1 AND n.node_addr = $2`,
                          [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };

    const cams = await t.all(
      'SELECT * FROM cameras WHERE node_id = $1 ORDER BY camera_id', [n.id]);
    const eventos = await t.all(
      `SELECT e.id, e.source_event_id, e.kind, e.severity, e.status, e.simulated,
              e.first_seen, e.last_seen, e.deliveries, e.gateways,
              f.camera_id, f.max_temp_c, f.fire_lat, f.fire_lon, f.fire_unc_m,
              f.optical_axis_only, f.calib_version
         FROM events e LEFT JOIN fire_estimates f ON f.event_id = e.id
        WHERE e.node_id = $1 ORDER BY e.last_seen DESC LIMIT 20`, [n.id]);
    const uplinks = await t.all(
      `SELECT received_at, msg_type, msg_id, gateway_addr, transport, accepted, reject_reason
         FROM uplink_log WHERE node_addr = $1 AND network_id = $2
        ORDER BY received_at DESC LIMIT 20`, [addr, rr.red.id]);
    const credenciales = await t.all(
      `SELECT id, label, token_prefix, created_at, last_used_at, revoked_at
         FROM ingest_credentials WHERE network_id = $1 AND node_addr = $2
        ORDER BY created_at DESC`, [rr.red.id, addr]);
    // Firmware: solo la fila mas reciente. El historial completo tiene su
    // propia ruta; la ficha responde "que lleva hoy y desde cuando", que es
    // lo que se pregunta delante del poste.
    const firmware = await t.one(
      `SELECT version, commit_sha, sha256, flashed_at, source, port
         FROM node_firmware WHERE node_id = $1
        ORDER BY flashed_at DESC, recorded_at DESC LIMIT 1`, [n.id]);
    return { status: 200, body: {
      node: paraPanel(n),
      cameras: cams,
      events: eventos,
      uplinks,
      credentials: credenciales,
      firmware,
    } };
  }, { readOnly: true });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Edicion de la ficha desde el panel.
//
// Es distinta del PUT que usa la app de campo: el PUT es el contrato de la
// app (docs/platform-api.md) y CREA el nodo si no existe, porque un poste se
// configura en el monte antes de que nadie lo haya dado de alta. Este PATCH
// solo edita, y solo lo que venga en el cuerpo.
router.patch('/nodes/:addr', (req, res, next) => instalador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const b = req.body || {};
  const name = V.str(b.name, 60);
  const notes = V.strOpcional(b.notes, 200);
  const altM = V.num(b.altM, -500, 5000);
  const towerM = V.num(b.towerM, 0, 100);
  const perfilPedido = V.slug(b.profile, 60);

  // ESTA RUTA NO MUEVE POSTES, Y ES DELIBERADO.
  //
  // Mover un poste sube calib_version de TODAS sus camaras y con eso marca
  // como no comparable todo el historico de estimaciones de foco de ese
  // nodo. Si el formulario que corrige una errata en el nombre reenviase
  // lat/lon redondeadas a seis decimales, la diferencia superaria la
  // tolerancia de 1e-7 grados (un centimetro) y un cambio de TEXTO habria
  // invalidado el historico. Reposicionar es una accion distinta, consciente
  // y con motivo: POST /nodes/:addr/reposition.
  if (b.lat !== undefined || b.lon !== undefined) {
    return res.status(400).json({
      error: 'esta ruta no cambia la posicion. Mover un poste recalibra todas sus ' +
             'camaras e invalida su historico de estimaciones, asi que va por su ' +
             'propia ruta: POST /api/nodes/' + addr + '/reposition {lat, lon, motivo}' });
  }

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      'SELECT * FROM nodes WHERE network_id = $1 AND node_addr = $2', [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };

    let perfilId = n.profile_id;
    if (perfilPedido) {
      const p = await t.one(
        `SELECT id FROM device_profiles WHERE slug = $1
          AND (tenant_id IS NULL OR tenant_id = $2) LIMIT 1`, [perfilPedido, req.tenant.id]);
      if (!p) return { status: 404, body: { error: `no existe el perfil "${perfilPedido}"` } };
      perfilId = p.id;
    }

    await t.query(
      `UPDATE nodes SET name = COALESCE($2, name), notes = COALESCE($3, notes),
                        alt_m = COALESCE($4, alt_m), tower_m = COALESCE($5, tower_m),
                        profile_id = $6, updated_at = now()
        WHERE id = $1`,
      [n.id, name, notes, altM, towerM, perfilId]);
    return { status: 200, body: { ok: true } };
  });

  if (salida.status === 200) {
    await audita(req, 'nodo_editado', { nodo: addr, ...salida.body });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Reposicionar un poste. Accion aparte, consciente y con motivo, porque
// tiene tres consecuencias que no tiene ninguna otra edicion:
//
//  1. Cambia DONDE cree la plataforma que estan los fuegos: geo.js proyecta
//     el foco desde esta lat/lon.
//  2. Sube calib_version de TODAS las camaras del poste, y con eso marca
//     como no comparable su historico de estimaciones.
//  3. NO llega al nodo. Y peor: la app de campo sube "lo que el nodo dice
//     tener despues de releerlo", asi que la proxima vez que un tecnico
//     toque ese poste, esta correccion desaparece sin error. Por eso se
//     apunta la procedencia: position_source = 'panel' significa "editado en
//     la oficina y el hierro no lo sabe".
// ---------------------------------------------------------------------
// Firmware de un nodo: que binario lleva y desde cuando.
//
// Por que esta ruta existe: la plataforma NO puede deducirlo. La telemetria de
// uplink no trae la version (server/decoders.js) y el nodo solo la publica por
// su enlace de configuracion local. Lo unico que hay es el manifiesto que el
// flasher escribe al grabar, y ese manifiesto identifica el PUERTO del taller
// (COM7), no el nodo. Asi que la atribucion la hace una persona: pega el
// manifiesto en la ficha del poste que acaba de flashear.
//
// Es deliberadamente aburrido: sin canal OTA, esta tabla es la unica respuesta
// a "que postes hay que ir a actualizar" cuando salga un CVE del ESP32.
// ---------------------------------------------------------------------
const SHA256_RE = /^[0-9a-f]{64}$/;

router.get('/nodes/:addr/firmware', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one('SELECT id FROM nodes WHERE network_id=$1 AND node_addr=$2',
                          [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };
    const filas = await t.all(
      `SELECT f.id, f.version, f.commit_sha, f.environment, f.sha256, f.binary_bytes,
              f.transport, f.port, f.flashed_at, f.source, f.notes, f.recorded_at,
              u.email AS recorded_by
         FROM node_firmware f LEFT JOIN users u ON u.id = f.recorded_by
        WHERE f.node_id = $1
        ORDER BY f.flashed_at DESC, f.recorded_at DESC`, [n.id]);
    return { status: 200, body: { firmware: filas, actual: filas[0] || null } };
  }, { readOnly: true });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

router.post('/nodes/:addr/firmware', (req, res, next) => instalador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const b = req.body || {};

  // Se acepta el manifiesto TAL CUAL lo escribe el flasher (campos en
  // camelCase: firmwareVersion, firmwareCommit, sha256, flashedAt...) para que
  // baste con pegar el fichero, sin traducirlo a mano. Ver
  // flasher/server/flasher.js, createManifest().
  const m = b.manifest && typeof b.manifest === 'object' && !Array.isArray(b.manifest)
    ? b.manifest : b;
  const version = V.str(m.firmwareVersion || m.version, 40);
  const sha256 = String(m.sha256 || '').trim().toLowerCase();
  const flashedAt = new Date(m.flashedAt || m.flashed_at || 0);
  const source = V.uno(b.source || 'flasher_manifest',
                       ['flasher_manifest', 'config_link', 'manual']);

  if (!version) return res.status(400).json({ error: 'falta la version de firmware' });
  if (!SHA256_RE.test(sha256)) {
    return res.status(400).json({
      error: 'falta el sha256 del binario (64 digitos hex): es la evidencia de QUE se grabo' });
  }
  if (isNaN(flashedAt.getTime()) || flashedAt.getTime() === 0) {
    return res.status(400).json({ error: 'falta la fecha de grabacion (flashedAt)' });
  }
  // Una fecha en el futuro significa reloj mal puesto en el portatil del
  // taller. Se rechaza: un historial ordenado por una fecha inventada deja de
  // responder "que lleva hoy este nodo", que es su unica razon de ser.
  if (flashedAt.getTime() > Date.now() + 3600000) {
    return res.status(400).json({
      error: 'la fecha de grabacion esta en el futuro: revisa el reloj del equipo' });
  }
  if (!source) return res.status(400).json({ error: 'procedencia invalida' });

  const commit = m.firmwareCommit && m.firmwareCommit !== 'desconocido'
    ? V.str(m.firmwareCommit, 64) : null;
  const bytes = Number(m.binaryBytes || m.binary_bytes) || null;

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one('SELECT id, name FROM nodes WHERE network_id=$1 AND node_addr=$2',
                          [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };
    try {
      const f = await t.one(
        `INSERT INTO node_firmware
           (tenant_id, node_id, version, commit_sha, environment, sha256, binary_bytes,
            transport, port, flashed_at, source, manifest, notes, recorded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,'usb-serial'),$9,$10,$11,$12::jsonb,$13,$14)
         RETURNING id, version, sha256, flashed_at, source`,
        [req.tenant.id, n.id, version, commit,
         m.environment ? V.str(m.environment, 60) : null, sha256, bytes,
         m.transport ? V.str(m.transport, 30) : null,
         m.port ? V.str(m.port, 120) : null, flashedAt.toISOString(), source,
         JSON.stringify(m), V.strOpcional(b.notes, 500), req.user.id]);
      await audita(req, 'firmware_registrado', {
        nodo: addr, red: rr.red.slug, version, sha256, source });
      return { status: 201, body: { firmware: f } };
    } catch (err) {
      // Misma grabacion pegada dos veces: no es un error del operador y no
      // debe asustar. Se dice que ya estaba.
      if (err.code === '23505') {
        return { status: 200, body: {
          yaEstaba: true,
          aviso: 'esa misma grabacion ya estaba registrada en este nodo' } };
      }
      throw err;
    }
  });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

router.post('/nodes/:addr/reposition', (req, res, next) => operador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const b = req.body || {};
  const lat = V.num(b.lat, -90, 90);
  const lon = V.num(b.lon, -180, 180);
  const motivo = V.str(b.motivo, 200);
  if (lat === null || lon === null) {
    return res.status(400).json({ error: 'lat y lon obligatorias y dentro de rango' });
  }
  if (!motivo) {
    return res.status(400).json({
      error: 'hace falta un motivo: mover un poste invalida el historico de ' +
             'estimaciones de sus camaras y tiene que quedar escrito por que' });
  }
  const altM = V.num(b.altM, -500, 5000);
  const towerM = V.num(b.towerM, 0, 100);

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      'SELECT * FROM nodes WHERE network_id = $1 AND node_addr = $2', [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };

    const movido = n.lat == null ||
      Math.abs(n.lat - lat) > 1e-7 || Math.abs(n.lon - lon) > 1e-7;

    await t.query(
      `UPDATE nodes SET lat = $2, lon = $3,
                        alt_m = COALESCE($4, alt_m), tower_m = COALESCE($5, tower_m),
                        position_source = 'panel', position_set_at = now(),
                        position_set_by = $6, position_note = $7, updated_at = now()
        WHERE id = $1`,
      [n.id, lat, lon, altM, towerM, req.user.id, motivo]);

    let camaras = 0;
    if (movido && n.lat != null) {
      const r = await t.query(
        `UPDATE cameras SET calib_version = calib_version + 1, calibrated_at = now()
          WHERE node_id = $1`, [n.id]);
      camaras = r.rowCount;
    }

    // Distancia recorrida, para que el aviso diga algo util en vez de
    // "se ha movido": 20 m y 2 km no significan lo mismo.
    let metros = null;
    if (n.lat != null) {
      const R = 6371000, aRad = (d) => d * Math.PI / 180;
      const dLat = aRad(lat - n.lat), dLon = aRad(lon - n.lon);
      const h = Math.sin(dLat / 2) ** 2 +
        Math.cos(aRad(n.lat)) * Math.cos(aRad(lat)) * Math.sin(dLon / 2) ** 2;
      metros = Math.round(2 * R * Math.asin(Math.sqrt(h)));
    }

    return { status: 200, body: {
      ok: true, moved: movido, metros, camarasRecalibradas: camaras,
      aviso: 'Has movido el poste EN LA PLATAFORMA. El nodo sigue creyendo que esta ' +
             'donde estaba, y la app de campo sube lo que el nodo dice tener: la ' +
             'proxima vez que alguien lo toque con la app, esta correccion se pierde. ' +
             'Lleva el cambio al nodo o vuelve a hacerlo despues.',
    } };
  });

  if (salida.status === 200) {
    await audita(req, 'nodo_reposicionado',
                 { nodo: addr, lat, lon, motivo, ...salida.body });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Retirar un nodo. NO se borra: sus alertas son el registro de incendios
// que hubo, y desmontar un poste no borra lo que paso delante de el.
router.post('/nodes/:addr/retire', (req, res, next) => operador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const volver = req.body && req.body.undo === true;

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      'SELECT id, status, activated_at FROM nodes WHERE network_id = $1 AND node_addr = $2',
      [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };

    if (!volver) {
      const vivas = await t.one(
        `SELECT count(*)::int AS n FROM events WHERE node_id = $1 AND status = 'active'`,
        [n.id]);
      if (vivas.n > 0) {
        return { status: 409, body: {
          error: `ese nodo tiene ${vivas.n} alerta(s) ACTIVA(s). Resuelvelas antes de ` +
                 'retirarlo: retirar un nodo lo saca del mapa y con el su alarma.' } };
      }
    }
    await t.query(
      `UPDATE nodes SET status = $2, updated_at = now() WHERE id = $1`,
      [n.id, volver ? (n.activated_at ? 'active' : 'planned') : 'retired']);
    return { status: 200, body: { ok: true, status: volver ? (n.activated_at ? 'active' : 'planned') : 'retired' } };
  });

  if (salida.status === 200) {
    await audita(req, volver ? 'nodo_restaurado' : 'nodo_retirado', { nodo: addr });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Borrar de verdad, y SOLO si es un error de planificacion: un nodo que
// nunca ha hablado y no tiene nada colgando. Un nodo con historia se
// retira, no se borra: el ON DELETE CASCADE del esquema se llevaria por
// delante sus alertas y su telemetria.
router.delete('/nodes/:addr', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      `SELECT n.id, n.status, n.activated_at,
              (SELECT count(*)::int FROM events e WHERE e.node_id = n.id) AS eventos,
              (SELECT count(*)::int FROM telemetry_samples s WHERE s.node_id = n.id) AS muestras
         FROM nodes n WHERE n.network_id = $1 AND n.node_addr = $2`, [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };

    if (n.activated_at || n.eventos > 0 || n.muestras > 0) {
      return { status: 409, body: {
        error: 'ese nodo ya ha hablado o tiene historico (' + n.eventos + ' evento(s), ' +
               n.muestras + ' muestra(s)). Retiralo en vez de borrarlo: borrarlo se ' +
               'llevaria por delante el registro de lo que detecto.' } };
    }
    await t.query('DELETE FROM nodes WHERE id = $1', [n.id]);
    return { status: 200, body: { ok: true, deleted: addr } };
  });

  if (salida.status === 200) await audita(req, 'nodo_borrado', { nodo: addr });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Serie temporal de telemetria de un nodo.
router.get('/nodes/:addr/telemetry', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const horas = Math.min(Number(req.query.hours) || 24, 24 * 90);

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      'SELECT id FROM nodes WHERE network_id = $1 AND node_addr = $2', [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };
    const filas = await t.all(
      `SELECT ts, rssi, snr, gateway_addr, payload FROM telemetry_samples
        WHERE node_id = $1 AND ts > now() - ($2 || ' hours')::interval
        ORDER BY ts`, [n.id, String(horas)]);
    return { status: 200, body: { node: addr, hours: horas, samples: filas } };
  }, { readOnly: true });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Datos genericos de un nodo: ultimo valor de cada canal (MSG_DATA) y tramas
// del tunel serie (MSG_SERIAL), completas y las que se quedaron a medias.
//
// Las incompletas se ensenan a proposito: una trama que no llego entera es
// justo lo que hay que ver para saber si el enlace falla, y sin esto solo
// existiria en el puerto serie del router.
router.get('/nodes/:addr/datos', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const horas = Math.min(Number(req.query.hours) || 24, 24 * 30);

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      `SELECT n.id, s.state FROM nodes n LEFT JOIN node_state s ON s.node_id = n.id
        WHERE n.network_id = $1 AND n.node_addr = $2`, [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };

    // Los canales de la malla son numeros; los de un sensor LoRaWAN, los
    // nombres que da su codec ("temperature", "battery.voltage").
    const canales = Object.entries((n.state && n.state.canales) || {})
      .map(([canal, c]) => ({ canal: /^\d+$/.test(canal) ? Number(canal) : canal, ...c }))
      .sort((a, b) => (typeof a.canal === 'number' && typeof b.canal === 'number'
        ? a.canal - b.canal : String(a.canal).localeCompare(String(b.canal))));

    const tramas = await t.all(
      `SELECT ts, gateway_addr, rssi, snr,
              payload->>'port' AS port, payload->>'seq' AS seq, payload->>'frags' AS frags,
              payload->>'bytes' AS bytes, payload->>'hex' AS hex, payload->>'texto' AS texto
         FROM telemetry_samples
        WHERE node_id = $1 AND payload->>'kind' = 'serie'
          AND ts > now() - ($2 || ' hours')::interval
        ORDER BY ts DESC LIMIT 50`, [n.id, String(horas)]);

    // A medias y con mas de un minuto: el firmware da la trama por perdida a
    // los 60 s, asi que antes de eso puede estar simplemente en camino.
    const incompletas = await t.all(
      `SELECT port, seq, total, started_at, gateways,
              (SELECT count(*) FROM jsonb_object_keys(fragments))::int AS recibidos,
              ARRAY(SELECT k::int FROM jsonb_object_keys(fragments) k ORDER BY 1) AS indices
         FROM serial_frames
        WHERE node_id = $1 AND completed_at IS NULL
          AND started_at < now() - interval '1 minute'
          AND started_at > now() - ($2 || ' hours')::interval
        ORDER BY started_at DESC LIMIT 50`, [n.id, String(horas)]);

    return { status: 200, body: {
      node: addr, hours: horas, canales,
      tramas: tramas.map((x) => ({ ...x, port: Number(x.port), seq: Number(x.seq),
                                    frags: Number(x.frags), bytes: Number(x.bytes) })),
      incompletas,
    } };
  }, { readOnly: true });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// =====================================================================
// Camaras (extension del perfil de camara termica)
// =====================================================================

router.post('/nodes/:addr/cameras', (req, res, next) => instalador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  if (addr === null) return res.status(400).json({ error: 'id de nodo invalido' });
  const cam = V.ent(req.body && req.body.cameraId, 1, 4);
  if (cam === null) return res.status(400).json({ error: 'cameraId fuera de rango (1..4)' });

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      'SELECT id FROM nodes WHERE network_id = $1 AND node_addr = $2', [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };
    try {
      await t.query(
        `INSERT INTO cameras (tenant_id, node_id, camera_id, label, azimuth_deg, tilt_deg,
                              fov_h_deg, fov_v_deg, res_x, res_y, calib_version, calibrated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,NULL)`,
        [req.tenant.id, n.id, cam, `Cam ${cam}`, AZIMUTS[cam - 1] ?? 0,
         CAM_POR_DEFECTO.tilt, CAM_POR_DEFECTO.fov_h, CAM_POR_DEFECTO.fov_v,
         CAM_POR_DEFECTO.res_x, CAM_POR_DEFECTO.res_y]);
    } catch (err) {
      if (err.code === '23505') {
        return { status: 409, body: { error: `ese nodo ya tiene la camara ${cam}` } };
      }
      throw err;
    }
    return { status: 201, body: { ok: true, cameraId: cam,
      aviso: 'Camara creada SIN CALIBRAR: hasta que se apunte, el foco de este nodo se ' +
             'estimara con una geometria que no es la real.' } };
  });
  if (salida.status === 201) await audita(req, 'camara_creada', { nodo: addr, camara: cam });
  res.status(salida.status).json(salida.body);
})(req, res, next)));

router.delete('/nodes/:addr/cameras/:cam', (req, res, next) => instalador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.addr);
  const cam = V.ent(Number(req.params.cam), 1, 4);
  if (addr === null || cam === null) return res.status(400).json({ error: 'parametros invalidos' });

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const n = await t.one(
      'SELECT id FROM nodes WHERE network_id = $1 AND node_addr = $2', [rr.red.id, addr]);
    if (!n) return { status: 404, body: { error: 'nodo no encontrado' } };
    const r = await t.query('DELETE FROM cameras WHERE node_id = $1 AND camera_id = $2',
                            [n.id, cam]);
    return r.rowCount ? { status: 200, body: { ok: true } }
                      : { status: 404, body: { error: 'esa camara no existe' } };
  });
  if (salida.status === 200) {
    await audita(req, 'camara_borrada', { nodo: addr, camara: cam });
  }
  // Las alertas historicas guardan camera_id como numero, no como
  // referencia: borrar la camara no las rompe, pero deja de poder
  // explicarse con que geometria se estimo su foco. Se avisa.
  res.status(salida.status).json(salida.status === 200
    ? { ok: true, aviso: 'Las alertas historicas de esa camara siguen ahi, pero ya no se ' +
                         'puede consultar con que calibracion se estimo su foco.' }
    : salida.body);
})(req, res, next)));

// =====================================================================
// Credenciales de ingesta
// =====================================================================

router.get('/ingest-credentials', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const filas = await T.listarCredenciales(req.tenant.id);
  const redes = await pg.withTenant(req.tenant.id,
    (t) => t.all('SELECT id, slug FROM networks'), { readOnly: true });
  const porId = new Map(redes.map((r) => [r.id, r.slug]));
  res.json({
    credentials: filas.map((c) => ({ ...c, network: porId.get(c.network_id) || null })),
  });
})(req, res, next)));

router.post('/ingest-credentials', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const addr = b.nodeAddr === null || b.nodeAddr === undefined ? null : V.nodeAddr(b.nodeAddr);
  if (b.nodeAddr !== undefined && b.nodeAddr !== null && addr === null) {
    return res.status(400).json({ error: 'nodeAddr fuera de rango' });
  }
  const label = V.str(b.label, 80) || (addr ? `Router ${addr}` : 'credencial de red');

  const red = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    return rr.error ? null : rr.red;
  }, { readOnly: true });
  if (!red) return res.status(400).json({ error: 'indica la red con "network"' });

  const c = await T.emitirCredencial({
    tenantId: req.tenant.id, networkId: red.id, nodeAddr: addr, label,
    byUserId: req.user.id,
  });
  await audita(req, 'credencial_emitida',
               { id: c.id, red: red.slug, nodeAddr: addr, label });

  res.status(201).json({
    id: c.id, label: c.label, nodeAddr: addr, network: red.slug,
    // El token en claro sale UNA vez y no vuelve a existir en ningun sitio.
    token: c.token,
    aviso: addr
      ? 'Guardalo ya: no se vuelve a mostrar. Provisionalo en ESE router con set:prov.'
      : 'Guardalo ya: no se vuelve a mostrar. Sin nodeAddr la credencial NO identifica ' +
        'al emisor: cualquiera que la tenga habla en nombre de cualquier nodo del ' +
        'cliente, incluido apagar una alarma. Usa una por router.',
  });
})(req, res, next)));

router.post('/ingest-credentials/:id/revoke', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!pg.UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'id invalido' });
  // La credencial es del cliente de la sesion: se comprueba antes de
  // revocarla, porque revocarCredencial trabaja en el plano de control.
  const suya = await pg.withTenant(req.tenant.id, (t) => t.one(
    'SELECT id, node_addr, label FROM ingest_credentials WHERE id = $1', [req.params.id]),
    { readOnly: true });
  if (!suya) return res.status(404).json({ error: 'credencial no encontrada' });

  const ok = await T.revocarCredencial(req.params.id, req.tenant.id, req.user.id);
  await audita(req, 'credencial_revocada',
               { id: req.params.id, nodeAddr: suya.node_addr, label: suya.label, ok });
  res.json({ ok, aviso: ok
    ? 'El router que la use dejara de poder subir AHORA MISMO. Provisiona la nueva antes ' +
      'de irte del monte.'
    : 'esa credencial ya estaba revocada' });
})(req, res, next)));

// =====================================================================
// Contrato de la app de campo (android/)
//
// Estas dos rutas son las que llama la app cada vez que configura un poste
// en el monte, y su forma es contrato: docs/platform-api.md. Se diferencian
// del PATCH de arriba en que CREAN el nodo si no existe, porque un poste se
// configura antes de que nadie lo haya dado de alta en el panel y obligar a
// crearlo primero a mano solo garantiza que alguien se lo salte y acabe con
// la ficha sin subir.
//
// `:id` es el NODE_ID del firmware, no un identificador nuevo: la app no
// necesita cambios mientras el cliente tenga una sola red.
// =====================================================================

// Ficha del emplazamiento.
router.put('/nodes/:id', (req, res, next) => instalador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.id);
  if (addr === null) {
    return res.status(400).json({ error: 'id de nodo fuera de rango (1..65534)' });
  }
  const b = req.body || {};
  const lat = V.num(b.lat, -90, 90);
  const lon = V.num(b.lon, -180, 180);
  if (lat === null || lon === null) {
    return res.status(400).json({ error: 'lat/lon ausentes o fuera de rango' });
  }
  const altM = V.num(b.altM, -500, 5000);
  const towerM = V.num(b.towerM, 0, 100);
  const name = V.str(b.name, 60);
  const notes = V.strOpcional(b.notes, 200);
  const rolNum = V.ent(b.role, 0, 2);
  const rol = rolNum !== null ? ROL_DESDE_NUM[rolNum]
            : (ROLES_NODO.includes(b.role) ? b.role : null);

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const red = rr.red;

    const existe = await t.one(
      'SELECT * FROM nodes WHERE network_id = $1 AND node_addr = $2', [red.id, addr]);

    if (!existe) {
      if (!rol) {
        return { status: 400,
                 body: { error: 'nodo nuevo: hace falta role (0 cam, 1 rep, 2 rtr)' } };
      }
      const perfil = await t.one(
        `SELECT id FROM device_profiles WHERE slug = $1 AND tenant_id IS NULL`,
        [PERFIL_POR_ROL[rol]]);
      // Nace planificado, igual que si lo hubiera creado el panel: activo lo
      // pone su primer mensaje, que es el unico hecho comprobable.
      const nuevo = await t.one(
        `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role,
                            lat, lon, alt_m, tower_m, notes, status,
                            position_source, position_set_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'planned','nodo',now())
         RETURNING id`,
        [req.tenant.id, red.id, addr, perfil ? perfil.id : null,
         name || `nodo-${addr}`, rol, lat, lon,
         altM === null ? 0 : altM, towerM === null ? 10 : towerM, notes]);
      return { status: 201,
               body: { ok: true, created: true, id: addr, uuid: nuevo.id,
                       network: red.slug } };
    }

    // position_source = 'nodo': esta posicion la subio la app tras releer el
    // hierro, asi que la ficha y el nodo vuelven a decir lo mismo. Es lo que
    // borra un 'panel' anterior, y es correcto que lo borre: el hierro manda
    // sobre lo que alguien escribio en la oficina.
    //
    // El nombre NO se toca. Lo que manda la app como name es el "nombre del
    // emplazamiento" que guarda la placa (24 caracteres, lo que se lee en el
    // poste), no el nombre de inventario que puso quien dio de alta el nodo.
    // Pisarlo renombraba el nodo en el panel y en los correos de alarma cada
    // vez que alguien fijaba la posicion. Solo sirve para bautizar un nodo
    // que la plataforma no conocia (rama de arriba).
    await t.query(
      `UPDATE nodes SET lat = $2, lon = $3, alt_m = $4, tower_m = $5,
                        notes = $6, position_source = 'nodo', position_set_at = now(),
                        position_set_by = $7, position_note = NULL, updated_at = now()
        WHERE id = $1`,
      [existe.id, lat, lon,
       altM === null ? existe.alt_m : altM,
       towerM === null ? existe.tower_m : towerM,
       notes === null ? existe.notes : notes, req.user.id]);

    // Mover un poste invalida la geometria de TODAS sus camaras: el azimut
    // sigue siendo el mismo, pero el vertice desde el que se proyecta ya no.
    // Se sube calib_version para que ninguna alerta historica quede comparada
    // contra una calibracion que no es la que tenia.
    const movido = existe.lat != null &&
      (Math.abs(existe.lat - lat) > 1e-7 || Math.abs(existe.lon - lon) > 1e-7);
    if (movido) {
      await t.query(
        `UPDATE cameras SET calib_version = calib_version + 1, calibrated_at = now()
          WHERE node_id = $1`, [existe.id]);
    }
    return { status: 200,
             body: { ok: true, created: false, id: addr, uuid: existe.id,
                     network: red.slug, movedAndRecalibrated: movido } };
  });

  if (salida.status < 400) {
    await audita(req, 'nodo_ficha', { nodo: addr, ...salida.body });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Calibracion de una camara del poste.
router.put('/nodes/:id/cameras/:cam', (req, res, next) => instalador()(req, res, () => ruta(async () => {
  const addr = V.nodeAddr(req.params.id);
  const cam = V.ent(Number(req.params.cam), 1, 4);
  if (addr === null) return res.status(400).json({ error: 'id de nodo fuera de rango' });
  if (cam === null) return res.status(400).json({ error: 'camera_id fuera de rango (1..4)' });

  const b = req.body || {};
  const azimuth = V.num(b.azimuthDeg, 0, 359.99);
  const fovH = V.num(b.fovHDeg, 0.1, 180);
  const fovV = V.num(b.fovVDeg, 0.1, 180);
  const resX = V.num(b.resX, 1, 4096);
  const resY = V.num(b.resY, 1, 4096);
  if (azimuth === null || fovH === null || fovV === null || resX === null || resY === null) {
    return res.status(400).json({
      error: 'azimuthDeg, fovHDeg, fovVDeg, resX y resY son obligatorios y con rango' });
  }
  const tilt = V.num(b.tiltDeg, -90, 90);
  const label = V.str(b.label, 40);

  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const rr = await resuelveRed(t, redPedida(req));
    if (rr.error) return { status: 400, body: { error: rr.error } };
    const nodo = await t.one(
      'SELECT id FROM nodes WHERE network_id = $1 AND node_addr = $2', [rr.red.id, addr]);
    if (!nodo) {
      return { status: 404,
               body: { error: 'ese nodo no esta registrado: sube antes su ficha' } };
    }
    const existe = await t.one(
      'SELECT * FROM cameras WHERE node_id = $1 AND camera_id = $2', [nodo.id, cam]);

    if (!existe) {
      await t.query(
        `INSERT INTO cameras (tenant_id, node_id, camera_id, label, azimuth_deg, tilt_deg,
                              fov_h_deg, fov_v_deg, res_x, res_y, calib_version, calibrated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,now())`,
        [req.tenant.id, nodo.id, cam, label, azimuth, tilt === null ? 4 : tilt,
         fovH, fovV, resX, resY]);
      return { status: 201, body: { ok: true, created: true, calibVersion: 1 } };
    }

    // La version sube solo si cambio la GEOMETRIA: renombrar una camara no
    // invalida las alertas que ya se estimaron con ella, y marcarlas como
    // incomparables cuando si lo son es tan malo como lo contrario.
    const nuevoTilt = tilt === null ? existe.tilt_deg : tilt;
    const cambioGeometria =
      Math.abs(existe.azimuth_deg - azimuth) > 1e-6 ||
      Math.abs(existe.tilt_deg - nuevoTilt) > 1e-6 ||
      Math.abs(existe.fov_h_deg - fovH) > 1e-6 ||
      Math.abs(existe.fov_v_deg - fovV) > 1e-6 ||
      existe.res_x !== resX || existe.res_y !== resY;
    const version = existe.calib_version + (cambioGeometria ? 1 : 0);

    await t.query(
      `UPDATE cameras SET label = $2, azimuth_deg = $3, tilt_deg = $4, fov_h_deg = $5,
                          fov_v_deg = $6, res_x = $7, res_y = $8, calib_version = $9,
                          calibrated_at = CASE WHEN $10 OR calibrated_at IS NULL
                                               THEN now() ELSE calibrated_at END
        WHERE id = $1`,
      [existe.id, label === null ? existe.label : label, azimuth, nuevoTilt,
       fovH, fovV, resX, resY, version, cambioGeometria]);
    return { status: 200,
             body: { ok: true, created: false, calibVersion: version,
                     geometryChanged: cambioGeometria } };
  });

  if (salida.status < 400) {
    await audita(req, 'camara_calibracion', { nodo: addr, camara: cam, ...salida.body });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// =====================================================================
// Paquete de provision
// =====================================================================
router.get('/networks/:slug/provision', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const P = require('./provision');
  const r = await P.generar({
    tenant: req.tenant, networkSlug: req.params.slug,
    userId: req.user.id, ip: req.ip,
  });
  if (r.error) return res.status(404).json({ error: r.error });

  // Se entrega como descarga: es un fichero para el flasher, no algo que
  // deba quedarse en el historial del navegador.
  if (req.query.descargar === '1') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="provision-${req.tenant.slug}-${req.params.slug}.json"`);
    return res.send(JSON.stringify(r.paquete, null, 2));
  }
  res.json({
    ...r.paquete,
    _panel: {
      credencialesAnteriores: r.credencialesAnteriores,
      sinRouters: r.sinRouters,
      aviso: r.sinRouters
        ? 'Esta red no tiene ningun ROUTER: ningun nodo podra subir a la plataforma. ' +
          'Da de alta al menos uno antes de salir al monte.'
        : 'Las credenciales anteriores NO se han revocado: los routers que ya estan en ' +
          'el monte siguen subiendo con las suyas. Revocalas cuando el firmware nuevo ' +
          'este puesto y comprobado.',
    },
  });
})(req, res, next)));

router.get('/networks/:slug/provision-history', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT p.id, p.generado_en, p.nodos, p.credenciales, p.huella, p.ip, u.email AS por
       FROM provision_packages p
       JOIN networks r ON r.id = p.network_id
       LEFT JOIN users u ON u.id = p.generado_por
      WHERE r.slug = $1 ORDER BY p.generado_en DESC LIMIT 20`, [req.params.slug]),
    { readOnly: true });
  res.json({ packages: filas });
})(req, res, next)));

module.exports = { router, usarAuth, resuelveRed, paraPanel, SQL_NODOS,
                   CAM_POR_DEFECTO, AZIMUTS, ROLES_NODO, ROL_DESDE_NUM, PERFIL_POR_ROL };
