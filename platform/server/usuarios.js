'use strict';
// =====================================================================
// Gestión de las PERSONAS de un cliente, desde el panel.
//
// Hasta ahora sólo existía en la CLI del proveedor (tools/tenant.js), o sea
// que un cliente no podía dar de alta a su propio operador de guardia sin
// llamar a RCR. Estas rutas lo trasladan al panel con las guardas que
// la CLI no necesitaba, porque allí quien escribe es el proveedor:
//
//   · Un admin NO gestiona owners ni puede nombrar owners: si pudiera,
//     cualquier admin se autoascendería y el rol owner no significaría nada.
//   · El ÚLTIMO owner no se puede degradar ni quitar: dejaría al cliente
//     sin nadie que pueda gestionar a los demás, y arreglarlo exige al
//     proveedor.
//   · Nadie se toca a sí mismo: quitarse el propio rol o degradarse es de
//     las formas más tontas de quedarse fuera, y siempre hay otro admin u
//     owner que puede hacerlo si de verdad hace falta.
//
// La contraseña de una cuenta NUEVA se genera aquí y se enseña UNA vez, en
// la respuesta, igual que los tokens de ingesta: no se guarda en claro y no
// se puede recuperar. Si el correo ya existía (un instalador que trabaja
// para varios clientes), sólo se añade la membresía y la contraseña no se
// toca — la respuesta lo dice para que quien invita sepa qué entregar.
// =====================================================================
const crypto = require('crypto');
const pg = require('./pg');
const T = require('./tenants');
const V = require('./validacion');

const express = require('express');
const router = express.Router();

let auth = null;
function usarAuth(a) { auth = a; }
const administra = () => auth.requireMinRole('admin');

function ruta(fn) {
  return (req, res, next) => fn(req, res, next).catch(next);
}

async function audita(req, event, detail) {
  await T.auditTenant(req.tenant.id, {
    event, actorId: req.user.id, actorEmail: req.user.email, ip: req.ip, detail,
  });
}

const ROLES = ['owner', 'admin', 'operator', 'installer', 'viewer'];

// Miembros del cliente. memberships y users llevan la política «con contexto,
// sólo lo del tenant», así que este SELECT dentro de withTenant devuelve
// exactamente los del cliente de la sesión.
router.get('/users', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT u.id, u.email, u.display_name, u.last_login_at, u.disabled_at,
            u.is_provider_staff, m.role, m.created_at AS member_since
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = $1
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1
                           WHEN 'operator' THEN 2 WHEN 'installer' THEN 3 ELSE 4 END,
               u.email`, [req.tenant.id]), { readOnly: true });
  res.json({ users: filas, you: req.user.id });
})(req, res, next)));

// Invitar (o añadir) una persona.
router.post('/users', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const email = V.str(b.email, 200);
  const role = V.uno(b.role, ROLES);
  const nombre = V.str(b.name, 80);
  if (!email || email.indexOf('@') < 1) {
    return res.status(400).json({ error: 'correo invalido' });
  }
  if (!role) return res.status(400).json({ error: 'rol: ' + ROLES.join(' | ') });
  // Nombrar un owner es cosa de un owner: si un admin pudiera, se
  // autoascendería con una cuenta de paja y el rol owner no valdría nada.
  if (role === 'owner' && req.user.role !== 'owner') {
    return res.status(403).json({ error: 'solo un owner puede nombrar owners' });
  }

  let u = await T.usuarioPorEmail(email);
  let clave = null;
  if (!u) {
    clave = crypto.randomBytes(15).toString('base64url');
    u = await T.crearUsuario({ email, password: clave, displayName: nombre });
  } else {
    const ya = await T.rolEn(u.id, req.tenant.id);
    if (ya) {
      return res.status(409).json({
        error: `esa persona ya es ${ya} de este cliente: cambia su rol en la lista` });
    }
  }
  // soloCrear: el 409 de arriba mira una foto vieja; si la membresia
  // aparece entre esa lectura y este insert, el upsert de la CLI pisaria en
  // silencio el rol recien puesto. Aqui el duplicado debe FALLAR.
  try {
    await T.asignarRol({ userId: u.id, tenantId: req.tenant.id, role,
                         byUserId: req.user.id, soloCrear: true });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'esa persona acaba de ser añadida por otra mano: revisa su rol en la lista' });
    }
    throw err;
  }
  await audita(req, 'usuario_invitado', { email, role, cuentaNueva: !!clave });

  res.status(201).json({
    id: u.id, email: u.email, role,
    // La contraseña sale UNA vez y sólo para cuentas nuevas. Para una cuenta
    // que ya existía no hay contraseña que entregar: esa persona ya tiene la
    // suya, y este cliente simplemente aparece en su selector al entrar.
    password: clave,
    aviso: clave
      ? 'Cuenta creada. La contraseña se muestra UNA sola vez: entrégala por un canal ' +
        'privado. Esa persona puede cambiarla al entrar.'
      : 'Esa persona ya tenía cuenta (trabaja con más clientes): se le ha dado el rol ' +
        'y este cliente le aparecerá al iniciar sesión. Su contraseña no cambia.',
  });
})(req, res, next)));

// Cambiar el rol de un miembro.
router.patch('/users/:id/role', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!pg.UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'id invalido' });
  const role = V.uno(req.body && req.body.role, ROLES);
  if (!role) return res.status(400).json({ error: 'rol: ' + ROLES.join(' | ') });
  if (req.params.id === req.user.id) {
    return res.status(409).json({
      error: 'tu propio rol te lo cambia otro owner o admin, no tú: es la forma más ' +
             'tonta de quedarse fuera' });
  }

  const salida = await gestionaMiembro(req, req.params.id, async (t, actual) => {
    if (role === 'owner' && req.user.role !== 'owner') {
      return { status: 403, body: { error: 'solo un owner puede nombrar owners' } };
    }
    if (actual.role === 'owner') {
      if (req.user.role !== 'owner') {
        return { status: 403, body: { error: 'a un owner solo lo gestiona otro owner' } };
      }
      if (role !== 'owner' && await esUltimoOwner(t, req.tenant.id)) {
        return { status: 409, body: {
          error: 'es el último owner del cliente: nombra otro antes de degradarlo' } };
      }
    }
    await t.query(
      'UPDATE memberships SET role = $3 WHERE user_id = $1 AND tenant_id = $2',
      [req.params.id, req.tenant.id, role]);
    return { status: 200, body: { ok: true, role } };
  });

  if (salida.status === 200) {
    await audita(req, 'usuario_rol_cambiado',
                 { usuario: req.params.id, rol: role });
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Quitar a un miembro del cliente. La CUENTA no se borra: puede pertenecer a
// otros clientes, y borrar personas no es cosa de un cliente.
router.delete('/users/:id/role', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!pg.UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'id invalido' });
  if (req.params.id === req.user.id) {
    return res.status(409).json({ error: 'no puedes quitarte a ti mismo del cliente' });
  }

  const salida = await gestionaMiembro(req, req.params.id, async (t, actual) => {
    if (actual.role === 'owner') {
      if (req.user.role !== 'owner') {
        return { status: 403, body: { error: 'a un owner solo lo gestiona otro owner' } };
      }
      if (await esUltimoOwner(t, req.tenant.id)) {
        return { status: 409, body: {
          error: 'es el último owner del cliente: nombra otro antes de quitarlo' } };
      }
    }
    await t.query('DELETE FROM memberships WHERE user_id = $1 AND tenant_id = $2',
                  [req.params.id, req.tenant.id]);
    return { status: 200, body: { ok: true } };
  });

  if (salida.status === 200) {
    await audita(req, 'usuario_quitado', { usuario: req.params.id });
    // El rol se comprueba contra la BD en cada peticion (auth.js), asi que su
    // sesion abierta muere sola en la siguiente llamada. Se revoca igualmente
    // el JWT por si esa persona tiene MAS clientes: que no arrastre una
    // sesion emitida cuando aun era miembro de este.
    await T.revocarSesiones(req.params.id);
  }
  res.status(salida.status).json(salida.body);
})(req, res, next)));

// Envuelve la comprobación común: que el objetivo SEA miembro del cliente de
// la sesión. Sin esto, un admin podría operar sobre uuids de otros clientes
// (la política de memberships lo pararía, pero un 404 explícito y probado es
// mejor que confiar en que el UPDATE no encuentre filas).
async function gestionaMiembro(req, userId, fn) {
  return pg.withTenant(req.tenant.id, async (t) => {
    const actual = await t.one(
      'SELECT role FROM memberships WHERE user_id = $1 AND tenant_id = $2',
      [userId, req.tenant.id]);
    if (!actual) return { status: 404, body: { error: 'esa persona no es de este cliente' } };
    return fn(t, actual);
  });
}

async function esUltimoOwner(t, tenantId) {
  // FOR UPDATE, no un count: dos degradaciones concurrentes de dos owners
  // distintos verian ambas count=2, pasarian ambas la guarda y el cliente
  // quedaria con cero owners. Bloqueando las filas, la segunda transaccion
  // espera a la primera y ya cuenta uno.
  const r = await t.all(
    `SELECT user_id FROM memberships
      WHERE tenant_id = $1 AND role = 'owner' FOR UPDATE`, [tenantId]);
  return r.length <= 1;
}

module.exports = { router, usarAuth };
