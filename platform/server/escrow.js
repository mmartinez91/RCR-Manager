'use strict';
// =====================================================================
// Custodia de la frase de paso de las redes de malla.
//
// QUE ES, EN UNA LINEA
// Lo que hace Azure AD con las claves de recuperacion de BitLocker: el
// servidor guarda la frase de paso de cada red para que un administrador
// del cliente pueda recuperarla si la pierde.
//
// POR QUE EXISTE ESTE FICHERO Y NO ESTA EN gestion.js
// Porque no es inventario: es el unico sitio de la plataforma que guarda un
// secreto que sirve para HABLAR con el hierro. De la frase sale, por
// PBKDF2, la clave de la malla; de la clave de la malla sale el codigo de
// emparejamiento de CUALQUIER nodo de esa red; y con la clave de la malla
// se pueden forjar tramas, o sea inyectar una alarma de incendio falsa y
// silenciar una verdadera. Tenerlo aparte permite leer de un tiron todo lo
// que puede tocar ese secreto.
//
// LA DECISION QUE CONTRADICE
// server/provision.js dice, y sigue siendo verdad, que la clave de malla no
// deberia salir del monte: la plataforma no la necesita para nada y subirla
// anade un sitio mas del que robarla. Se hace igual, a peticion expresa y a
// sabiendas, porque el fallo del otro lado tambien es real: un cliente que
// pierde la frase pierde la red, y recuperarla es subir a cada poste con un
// cable.
//
// LO QUE ACOTA EL RIESGO
//   · Cifrado AES-256-GCM con ESCROW_KEY, que vive en el ENTORNO del
//     servidor y no en la base. Un volcado de la base robado por si solo no
//     sirve; hacen falta las dos mitades.
//   · Sin ESCROW_KEY el modulo NO ARRANCA SUS RUTAS. Falla cerrado: mejor
//     que la app no pueda guardar la frase que guardarla en claro.
//   · Leer exige rol admin. Un instalador no lee frases: ya lleva la suya en
//     el movil.
//   · Toda lectura deja fila en network_key_access, y esa tabla no tiene
//     UPDATE ni DELETE concedidos. Que el acceso sea detectable es la mitad
//     de lo que hace defendible este modelo.
// =====================================================================
const crypto = require('crypto');
const express = require('express');
const pg = require('./pg');
const V = require('./validacion');
const cripto = require('./escrow-cripto');

const router = express.Router();

let auth = null;
function usarAuth(a) { auth = a; }

// Leer o guardar una frase es cosa de admin. Ver el reparto en gestion.js.
const administra = () => auth.requireMinRole('admin');

// ---------------------------------------------------------------------
// La clave del servidor
// ---------------------------------------------------------------------
// El sobre cifrado vive en escrow-cripto.js, sin dependencias del servidor,
// para que tools/test-escrow.js lo pueda ejercitar sin PostgreSQL. Un test
// que necesita levantar una base de datos es un test que no se ejecuta.
const { disponible, cifra, descifra } = cripto.llavero();

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
async function red(t, slug) {
  return t.one(
    'SELECT id, slug, name FROM networks WHERE slug = $1 AND archived_at IS NULL',
    [slug]);
}

/**
 * Deja constancia. Se llama SIEMPRE antes de responder con la frase, no
 * despues: si el registro falla, la lectura no ocurre.
 */
async function registra(t, req, networkId, action, reason) {
  await t.one(
    `INSERT INTO network_key_access
       (tenant_id, network_id, action, actor_id, actor_email, actor_role,
        by_provider, ip, user_agent, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [req.tenant.id, networkId, action, req.user.id, req.user.email,
      req.user.role, !!req.user.staff, req.ip,
      String(req.get('user-agent') || '').slice(0, 200),
      V.strOpcional(reason, 200)]);
}

function ruta(fn) {
  return (req, res, next) => fn(req, res, next).catch(next);
}

// ---------------------------------------------------------------------
// GET /api/escrow/estado
// Si la custodia esta disponible. La app lo consulta antes de ofrecer la
// copia de seguridad, para no prometer algo que el servidor no puede hacer.
// ---------------------------------------------------------------------
router.get('/escrow/estado', (req, res) => {
  res.json({
    disponible: disponible(),
    alg: 'AES-256-GCM',
    // Sin esto, un servidor sin ESCROW_KEY haria que la app dijese "guardado"
    // cuando no se guardo nada.
    motivo: disponible() ? null : 'el servidor no tiene ESCROW_KEY configurada',
  });
});

// ---------------------------------------------------------------------
// PUT /api/networks/:slug/escrow
// Guarda (o sustituye) la frase de paso de una red.
// ---------------------------------------------------------------------
router.put('/networks/:slug/escrow', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!disponible()) {
    return res.status(503).json({
      error: 'la custodia de claves no esta configurada en este servidor',
      code: 'SIN_ESCROW',
    });
  }
  const b = req.body || {};
  const frase = typeof b.passphrase === 'string' ? b.passphrase : '';
  const huella = String(b.netFingerprint || '').toUpperCase();
  const nombre = V.str(b.netName, 16);

  // Los mismos limites que el firmware. Una frase que el nodo rechazaria no
  // puede guardarse aqui con aspecto de valida: el dia que alguien la
  // recupere para desplegar una placa, no funcionaria y el error saldria en
  // el monte.
  if (frase.length < 8 || frase.length > 63) {
    return res.status(400).json({ error: 'la frase de paso son 8..63 caracteres' });
  }
  if (!/^[\x20-\x7E]+$/.test(frase)) {
    return res.status(400).json({
      error: 'la frase solo admite ASCII imprimible: con acentos, el movil puede ' +
             'entregarla en dos codificaciones distintas y PBKDF2 daria dos claves' });
  }
  if (!/^[0-9A-F]{4}$/.test(huella)) {
    return res.status(400).json({ error: 'netFingerprint son 4 hexadecimales' });
  }
  if (!nombre) return res.status(400).json({ error: 'netName es obligatorio' });

  const { iv, ct, tag, ref } = cifra(frase);
  const resultado = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await red(t, req.params.slug);
    if (!r) return null;
    const previo = await t.one(
      'SELECT net_fingerprint FROM network_key_escrow WHERE tenant_id=$1 AND network_id=$2',
      [req.tenant.id, r.id]);
    await t.one(
      `INSERT INTO network_key_escrow
         (tenant_id, network_id, net_fingerprint, net_name, key_ref, iv,
          ciphertext, tag, created_by, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (tenant_id, network_id) DO UPDATE SET
         net_fingerprint = EXCLUDED.net_fingerprint,
         net_name        = EXCLUDED.net_name,
         key_ref         = EXCLUDED.key_ref,
         iv              = EXCLUDED.iv,
         ciphertext      = EXCLUDED.ciphertext,
         tag             = EXCLUDED.tag,
         updated_at      = now()
       RETURNING net_fingerprint`,
      [req.tenant.id, r.id, huella, nombre, ref, iv, ct, tag, req.user.id,
        V.uno(b.source, ['app', 'web']) || 'app']);
    // 'rotate' y no 'store' cuando ya habia una frase distinta: sin esa
    // distincion, una frase sustituida pareceria la original de siempre.
    const accion = !previo ? 'store'
      : (previo.net_fingerprint === huella ? 'store' : 'rotate');
    await registra(t, req, r.id, accion, b.reason);
    return { accion, sustituye: previo ? previo.net_fingerprint : null };
  });
  if (!resultado) return res.status(404).json({ error: 'red no encontrada' });
  res.json({
    ok: true,
    accion: resultado.accion,
    sustituyeHuella: resultado.sustituye,
  });
})(req, res, next)));

// ---------------------------------------------------------------------
// GET /api/networks/:slug/escrow
// Devuelve la frase EN CLARO. Es la operacion delicada del fichero.
// ---------------------------------------------------------------------
router.get('/networks/:slug/escrow', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!disponible()) {
    return res.status(503).json({
      error: 'la custodia de claves no esta configurada en este servidor',
      code: 'SIN_ESCROW',
    });
  }
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await red(t, req.params.slug);
    if (!r) return { estado: 404 };
    const fila = await t.one(
      `SELECT net_fingerprint, net_name, key_ref, iv, ciphertext, tag,
              created_at, updated_at
         FROM network_key_escrow WHERE tenant_id = $1 AND network_id = $2`,
      [req.tenant.id, r.id]);
    if (!fila) return { estado: 404, sinCustodia: true };

    // El registro va ANTES de descifrar y responder. Si esta insercion
    // falla, la peticion falla y nadie se lleva la frase: es la propiedad
    // que hace que el registro signifique algo.
    await registra(t, req, r.id, 'read', req.query.motivo);
    let frase;
    try {
      frase = descifra(fila);
    } catch (e) {
      if (e.code !== 'CLAVE_DESCONOCIDA') throw e;
      // El registro ya esta escrito, y esta bien que lo este: alguien
      // intento leer la frase. Que fallara el descifrado no lo borra.
      return { estado: 500, code: e.code, error: e.message };
    }
    return {
      estado: 200,
      cuerpo: {
        netName: fila.net_name,
        netFingerprint: fila.net_fingerprint,
        passphrase: frase,
        guardadaEl: fila.created_at,
        actualizadaEl: fila.updated_at,
        // Se le dice al que lee que ha quedado registrado. No es cortesia:
        // es lo que disuade de mirar por curiosidad.
        aviso: 'este acceso ha quedado registrado y es visible para el cliente',
      },
    };
  });
  if (salida.estado === 500) {
    return res.status(500).json({ error: salida.error, code: salida.code });
  }
  if (salida.estado === 404) {
    return res.status(404).json({
      error: salida.sinCustodia
        ? 'esta red no tiene copia de la frase de paso guardada'
        : 'red no encontrada',
      code: salida.sinCustodia ? 'SIN_CUSTODIA' : 'NO_ENCONTRADA',
    });
  }
  res.json(salida.cuerpo);
})(req, res, next)));

// ---------------------------------------------------------------------
// GET /api/networks/:slug/escrow/estado
//
// Si esta red tiene copia guardada, SIN devolver la frase y SIN dejar fila en
// network_key_access.
//
// Por que hace falta una ruta aparte: hasta ahora la unica forma de saber si
// habia copia era pedir la frase, y eso registra un acceso. O sea que pintar
// una pantalla que dijera "esta red tiene custodia" habria generado un acceso
// registrado por cada visita, y el registro —que es la mitad de lo que hace
// defendible este modulo— se habria llenado de lecturas que nadie pidio. Un
// rastro con ruido no disuade de nada.
//
// Lo que devuelve NO es secreto: nombre corto de la red, huella de 4 hex (que
// identifica que clave es, no la clave) y las fechas. Quien puede llamar aqui
// es admin, o sea que podria leer la frase entera si quisiera; la diferencia
// es que entonces quedaria registrado.
// ---------------------------------------------------------------------
router.get('/networks/:slug/escrow/estado', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await red(t, req.params.slug);
    if (!r) return null;
    const fila = await t.one(
      `SELECT net_name, net_fingerprint, source, created_at, updated_at
         FROM network_key_escrow WHERE tenant_id = $1 AND network_id = $2`,
      [req.tenant.id, r.id]);
    return {
      red: r.slug,
      servidorPreparado: disponible(),
      existe: !!fila,
      netName: fila ? fila.net_name : null,
      netFingerprint: fila ? fila.net_fingerprint : null,
      procedencia: fila ? fila.source : null,
      guardadaEl: fila ? fila.created_at : null,
      actualizadaEl: fila ? fila.updated_at : null,
    };
  }, { readOnly: true });
  if (!salida) return res.status(404).json({ error: 'red no encontrada' });
  res.json(salida);
})(req, res, next)));

// ---------------------------------------------------------------------
// GET /api/networks/:slug/escrow/accesos
// Quien ha consultado la frase de esta red. Lo ve el propio cliente: es lo
// que convierte "el proveedor puede leer mi clave" en "puede, y yo lo se".
// ---------------------------------------------------------------------
router.get('/networks/:slug/escrow/accesos', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const limite = V.ent(req.query.limite, 1, 500) ?? 100;
  const salida = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await red(t, req.params.slug);
    if (!r) return null;
    return t.all(
      `SELECT ts, action, actor_email, actor_role, by_provider, ip, reason
         FROM network_key_access
        WHERE tenant_id = $1 AND network_id = $2
        ORDER BY ts DESC LIMIT $3`,
      [req.tenant.id, r.id, limite]);
  });
  if (!salida) return res.status(404).json({ error: 'red no encontrada' });
  res.json({ accesos: salida });
})(req, res, next)));

// ---------------------------------------------------------------------
// DELETE /api/networks/:slug/escrow
// Retira la copia. Queda la fila del registro diciendo que se retiro: el
// borrado es del secreto, no del rastro.
// ---------------------------------------------------------------------
router.delete('/networks/:slug/escrow', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const hecho = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await red(t, req.params.slug);
    if (!r) return null;
    await registra(t, req, r.id, 'delete', req.query.motivo);
    await t.one(
      `DELETE FROM network_key_escrow WHERE tenant_id = $1 AND network_id = $2
       RETURNING net_fingerprint`,
      [req.tenant.id, r.id]);
    return true;
  });
  if (!hecho) return res.status(404).json({ error: 'red no encontrada' });
  res.json({ ok: true });
})(req, res, next)));

module.exports = { router, usarAuth, disponible };
