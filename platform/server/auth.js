'use strict';
// =====================================================================
// Autenticacion y autorizacion multi-tenant.
//
// Cambios de fondo respecto a la version mono-instalacion:
//
//  · La identidad es el CORREO, global y unico, no un nombre de usuario.
//    Antes users.username era UNIQUE global: el segundo cliente no podia
//    tener un usuario 'admin', y el freno de fuerza bruta indexado por
//    nombre de usuario convertia diez intentos fallidos contra un 'admin'
//    en una denegacion de servicio para el 'admin' de todos los clientes.
//
//  · La sesion esta ATADA A UN CLIENTE. El JWT lleva tid (tenant) y el rol
//    EN ese cliente. Una persona que trabaja para tres clientes tiene tres
//    sesiones posibles y elige al entrar; cambiar de cliente es emitir otro
//    token, no un parametro de consulta.
//
//  · El rol se comprueba contra la BD en cada peticion, igual que
//    token_version. Quitarle el rol a alguien tiene efecto inmediato, no
//    dentro de doce horas.
//
//  · El personal del proveedor (users.is_provider_staff) es el unico
//    privilegio que cruza clientes, y cada vez que lo usa queda registrado
//    en platform_audit.
// =====================================================================
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const pg = require('./pg');
const T = require('./tenants');

// FAIL-CLOSED. Antes habia un valor por defecto embebido en el codigo: un
// despliegue sin .env firmaba tokens con un secreto publico y el fallo era
// total y silencioso.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('[fatal] JWT_SECRET no configurado o de menos de 32 caracteres.');
  console.error('[fatal] Generalo con: node -e "console.log(require(\'crypto\')' +
                '.randomBytes(48).toString(\'base64url\'))"');
  process.exit(1);
}
const COOKIE_NAME = 'rcr_token';
const TOKEN_TTL_H = Number(process.env.SESSION_TTL_HOURS || 12);

const router = express.Router();

function firmar(user, tenant, role) {
  return jwt.sign(
    {
      uid: user.id,
      email: user.email,
      tid: tenant ? tenant.id : null,
      tslug: tenant ? tenant.slug : null,
      role: role || null,
      staff: !!user.is_provider_staff,
      tv: user.token_version || 1,
    },
    JWT_SECRET,
    { expiresIn: `${TOKEN_TTL_H}h` }
  );
}

function ponCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    // secure en produccion: sin esto la cookie de sesion viaja en claro.
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: TOKEN_TTL_H * 3600 * 1000,
  });
}

// ---------------------------------------------------------------------
// Freno de fuerza bruta, sin dependencias.
//
// No es solo contra la adivinacion de contrasenas: bcrypt.compare es CARO a
// proposito y el hilo de Node es uno. Una inundacion de /login sin freno
// bloquea el event loop y con el la ingesta, o sea que impide LA ENTRADA DE
// ALARMAS DE INCENDIO. Ese es el impacto que importa aqui.
// ---------------------------------------------------------------------
const LOGIN_MAX = Number(process.env.LOGIN_MAX_TRIES || 10);
const LOGIN_WINDOW_MS = Number(process.env.LOGIN_WINDOW_MS || 15 * 60 * 1000);
const FRENO_MAX_CLAVES = Number(process.env.LOGIN_TRACK_MAX || 20000);
// Map conserva el orden de insercion, asi que la primera clave del iterador
// es la mas antigua: eso da expulsion LRU sin estructura adicional.
const intentos = new Map();

// UN CONTADOR DE SEGURIDAD NO SE VACIA POR PRESION DE MEMORIA.
//
// La version anterior hacia intentos.clear() al pasar de 5000 entradas. Eso
// significaba que 5000 claves inventadas ('mail:' + cualquier cosa, sin
// necesidad de tener ninguna cuenta) borraban el freno de fuerza bruta de
// TODOS los clientes a la vez, y el atacante elegia cuando. Ahora se poda lo
// caducado y, si aun sobra, se expulsa la entrada MAS ANTIGUA de una en una:
// el contador de quien esta atacando ahora mismo es el ultimo en irse.
function podaFreno(ahora) {
  for (const [k, v] of intentos) if (ahora > v.hasta) intentos.delete(k);
  while (intentos.size > FRENO_MAX_CLAVES) {
    const masVieja = intentos.keys().next();
    if (masVieja.done) break;
    intentos.delete(masVieja.value);
  }
}

function frenoOk(clave) {
  const ahora = Date.now();
  if (intentos.size > FRENO_MAX_CLAVES) podaFreno(ahora);
  const e = intentos.get(clave);
  if (!e || ahora > e.hasta) {
    intentos.set(clave, { n: 1, hasta: ahora + LOGIN_WINDOW_MS });
    return true;
  }
  if (e.n >= LOGIN_MAX) return false;
  e.n++;
  return true;
}

function frenoReset(clave) { intentos.delete(clave); }

// ---------------------------------------------------------------------
// De donde sale el token de sesion.
//
// El panel web usa la cookie httpOnly, que es lo correcto en un navegador:
// el JavaScript de la pagina no puede leerla, asi que un XSS no se lleva la
// sesion. La app Android usa Authorization: Bearer, porque en una app
// nativa no hay XSS del que protegerse y el token va cifrado en el llavero.
// Se aceptan las dos y se prefiere la cabecera.
// ---------------------------------------------------------------------
function tokenDe(req) {
  const h = req.get('Authorization') || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return (req.cookies && req.cookies[COOKIE_NAME]) || null;
}

// ---------------------------------------------------------------------
// Middleware de sesion.
//
// Comprueba tres cosas contra la BD, no solo la firma:
//   1. que el usuario existe y no esta deshabilitado
//   2. que token_version coincide (logout y cambio de contrasena revocan)
//   3. que la membresia SIGUE existiendo y con el mismo rol
// La tercera es la que hace que quitar un permiso tenga efecto ya.
// ---------------------------------------------------------------------
async function requireAuth(req, res, next) {
  const token = tokenDe(req);
  if (!token) return res.status(401).json({ error: 'no autenticado' });
  let c;
  try {
    c = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'sesion invalida o expirada' });
  }
  try {
    const u = await T.usuarioPorId(c.uid);
    if (!u || u.disabled_at || (u.token_version || 1) !== (c.tv || 0)) {
      return res.status(401).json({ error: 'sesion revocada' });
    }
    if (!c.tid) return res.status(401).json({ error: 'sesion sin cliente seleccionado' });

    const tenant = await T.tenantPorId(c.tid);
    if (!tenant || tenant.status !== 'active') {
      return res.status(403).json({ error: 'el cliente esta suspendido o archivado' });
    }

    let role = await T.rolEn(c.uid, c.tid);
    if (!role && u.is_provider_staff) {
      // El personal del proveedor entra sin membresia para dar soporte. No
      // es gratis: cada peticion asi queda registrada.
      role = 'admin';
      req.esSoporte = true;
    }
    if (!role) return res.status(403).json({ error: 'sin acceso a este cliente' });

    req.user = { id: u.id, email: u.email, staff: !!u.is_provider_staff, role };
    req.tenant = tenant;
    next();
  } catch (err) {
    console.error('[auth] error verificando sesion:', err.message);
    res.status(503).json({ error: 'no se pudo verificar la sesion' });
  }
}

// ---------------------------------------------------------------------
// Roles.
//
// owner    factura, borra el cliente, gestiona usuarios
// admin    usuarios, redes, credenciales de ingesta
// operator acusa alarmas, edita fichas de nodo
// installer escribe ficha y calibracion desde la app de campo
// viewer   solo lectura
//
// Un viewer puede mirar el panel, pero no mover un poste de sitio en la
// base de datos: eso cambia DONDE cree la plataforma que estan los fuegos.
// ---------------------------------------------------------------------
const JERARQUIA = { owner: 5, admin: 4, operator: 3, installer: 2, viewer: 1 };

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: `hace falta rol ${roles.join(' u ')}` });
    }
    next();
  };
}

function requireMinRole(minimo) {
  return (req, res, next) => {
    const tengo = JERARQUIA[req.user && req.user.role] || 0;
    if (tengo < (JERARQUIA[minimo] || 99)) {
      return res.status(403).json({ error: `hace falta rol ${minimo} o superior` });
    }
    next();
  };
}

// ---------------------------------------------------------------------
// Credencial de ingesta de los nodos-router.
//
// Resuelve (cliente, red, gateway) por el SHA-256 del token presentado: un
// lookup indexado, sin recorrer nada y sin fuga por tiempo. La version
// anterior leia un Map cargado de .env al arrancar, o sea que dar de alta o
// revocar un cliente exigia reiniciar el proceso y con el cortar la ingesta
// de alarmas de todos los demas.
//
// El slug de la URL NO autentica: si no coincide con el que dice la
// credencial, 403. Sirve para enrutar y para leer los logs.
// ---------------------------------------------------------------------
async function requireIngestCredential(req, res, next) {
  const presentado = req.get('X-RCR-Token') || '';
  if (!presentado) return res.status(401).json({ error: 'falta la cabecera X-RCR-Token' });

  let cred;
  try {
    cred = await T.resolverCredencial(presentado);
  } catch (err) {
    console.error('[ingest] no se pudo resolver la credencial:', err.message);
    return res.status(503).json({ error: 'no se pudo validar la credencial' });
  }
  if (!cred) {
    await T.auditPlataforma({
      event: 'ingest_token_invalido', ip: req.ip,
      detail: { slug: req.params.slug || null, prefijo: presentado.slice(0, 8) },
    });
    return res.status(401).json({ error: 'credencial de ingesta invalida' });
  }

  const slugUrl = req.params.slug;
  if (slugUrl && slugUrl !== cred.tenant_slug) {
    await T.auditPlataforma({
      event: 'ingest_slug_no_coincide', tenantId: cred.tenant_id, ip: req.ip,
      detail: { slugUrl, slugCredencial: cred.tenant_slug, credencial: cred.id },
    });
    return res.status(403).json({ error: 'la credencial no es de ese cliente' });
  }

  req.ingest = {
    tenantId: cred.tenant_id,
    tenantSlug: cred.tenant_slug,
    networkId: cred.network_id,
    gatewayAddr: cred.node_addr,
    credencialId: cred.id,
    settings: cred.tenant_settings || {},
  };
  // Sin await: marcar el uso no debe anadir latencia al camino de una
  // alarma de incendio, y perderlo no tiene consecuencias.
  T.tocarCredencial(cred.id, req.ip).catch(() => {});
  next();
}

// =====================================================================
// Rutas
// =====================================================================

// Envoltura de ruta: captura el error y lo pasa al manejador central, igual
// que en gestion.js. Express 4 no encamina a next() el rechazo de una ruta
// async y Node 22 termina el proceso ante uno: sin esto, cualquier error de
// Postgres en un login (un NUL en el correo, un statement_timeout, un corte
// momentaneo) apagaba la ingesta de alarmas de TODOS los clientes, y lo
// podia provocar cualquiera sin autenticarse.
function ruta(fn) {
  return (req, res, next) => fn(req, res, next).catch(next);
}

// POST /api/auth/login {email, password, tenant?}
//
// Si la persona solo tiene acceso a un cliente, entra directa. Si tiene
// varios y no dice a cual, se le devuelve la lista y NO se emite sesion:
// una sesion sin cliente no puede consultar nada, asi que no sirve de nada
// entregarla.
router.post('/login', ruta(async (req, res) => {
  const { email, password } = req.body || {};
  const slug = (req.body && (req.body.tenant || req.body.tenantSlug)) || null;
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return res.status(400).json({ error: 'correo y contrasena requeridos' });
  }
  const clave = email.trim().toLowerCase();
  // El correo es identidad: ni caracteres de control ni longitudes absurdas
  // (254 es el maximo de un correo valido). Se mira lo que de verdad llega a
  // Postgres y al freno, o sea despues de trim(). Un NUL, ademas, Postgres no
  // lo trata como "cero filas" sino como error (22021).
  if (clave.length > 254 || /[\u0000-\u001f\u007f]/.test(clave)) {
    return res.status(400).json({ error: 'correo invalido' });
  }

  // Se frena por IP Y por correo: por IP para quien prueba muchas
  // contrasenas, por correo para quien reparte los intentos entre IPs.
  if (!frenoOk('ip:' + req.ip) || !frenoOk('mail:' + clave)) {
    await T.auditPlataforma({ event: 'login_frenado', actorEmail: clave, ip: req.ip });
    return res.status(429).json({ error: 'demasiados intentos, prueba mas tarde' });
  }

  const u = await T.usuarioPorEmail(clave);
  // bcrypt.compare ASINCRONO: el sincrono bloquea el unico hilo de Node y
  // con el la ingesta de alarmas.
  const ok = u && !u.disabled_at ? await bcrypt.compare(password, u.password_hash) : false;
  if (!ok) {
    await T.auditPlataforma({ event: 'login_fallido', actorEmail: clave, ip: req.ip });
    return res.status(401).json({ error: 'credenciales incorrectas' });
  }
  frenoReset('ip:' + req.ip);
  frenoReset('mail:' + clave);

  const suyos = await T.tenantsDeUsuario(u.id);
  let tenant = null;
  let role = null;

  if (slug) {
    const elegido = suyos.find((t) => t.slug === slug);
    if (elegido) {
      tenant = elegido;
      role = elegido.role;
    } else if (u.is_provider_staff) {
      // Soporte del proveedor entrando en un cliente del que no es miembro.
      const t = await T.buscarTenant(slug);
      if (!t) return res.status(404).json({ error: 'cliente no encontrado' });
      tenant = t;
      role = 'admin';
      await T.auditPlataforma({
        event: 'soporte_entra_en_cliente', tenantId: t.id, actorId: u.id,
        actorEmail: u.email, ip: req.ip,
      });
    } else {
      return res.status(403).json({ error: 'sin acceso a ese cliente' });
    }
  } else if (suyos.length === 1) {
    tenant = suyos[0];
    role = suyos[0].role;
  } else if (suyos.length === 0 && !u.is_provider_staff) {
    return res.status(403).json({ error: 'tu cuenta no tiene ningun cliente asignado' });
  } else {
    // Varios clientes (o personal del proveedor sin uno elegido): que elija.
    return res.json({
      needsTenant: true,
      email: u.email,
      staff: !!u.is_provider_staff,
      tenants: suyos.map((t) => ({ slug: t.slug, name: t.name, role: t.role })),
    });
  }

  // Suspender un cliente debe cortar tambien la puerta de entrada, no solo
  // hacer que el primer GET con un token recien emitido devuelva 403. Emitir
  // una sesion que sabemos inutil confunde a la app y deja un JWT vivo sin
  // ninguna razon operativa.
  if (tenant.status !== 'active') {
    await T.auditPlataforma({ event: 'login_cliente_suspendido', tenantId: tenant.id,
      actorId: u.id, actorEmail: u.email, ip: req.ip });
    return res.status(403).json({ error: 'ese cliente esta suspendido' });
  }

  await pg.control('UPDATE users SET last_login_at = now() WHERE id = $1', [u.id]);
  const token = firmar(u, tenant, role);
  ponCookie(res, token);
  await T.auditTenant(tenant.id, {
    event: 'login_ok', actorId: u.id, actorEmail: u.email, ip: req.ip, detail: { role },
  });
  res.json({
    email: u.email, role, staff: !!u.is_provider_staff,
    tenant: { slug: tenant.slug, name: tenant.name },
    // El token va tambien en el cuerpo para la app Android, que no maneja
    // cookies. El panel web lo ignora y sigue con la cookie.
    token, ttlHours: TOKEN_TTL_H,
  });
}));

// Cambiar de cliente sin volver a escribir la contrasena. Emite OTRO token:
// el anterior seguia atado al cliente anterior, y eso es lo que se quiere.
router.post('/switch', requireAuth, ruta(async (req, res) => {
  const slug = (req.body && (req.body.tenant || req.body.tenantSlug)) || '';
  const u = await T.usuarioPorId(req.user.id);
  const suyos = await T.tenantsDeUsuario(u.id);
  let tenant = suyos.find((t) => t.slug === slug) || null;
  let role = tenant ? tenant.role : null;

  if (!tenant && u.is_provider_staff) {
    tenant = await T.buscarTenant(slug);
    role = 'admin';
    if (tenant) {
      await T.auditPlataforma({
        event: 'soporte_entra_en_cliente', tenantId: tenant.id, actorId: u.id,
        actorEmail: u.email, ip: req.ip,
      });
    }
  }
  if (!tenant) return res.status(403).json({ error: 'sin acceso a ese cliente' });
  if (tenant.status !== 'active') {
    return res.status(403).json({ error: 'ese cliente esta suspendido' });
  }

  const token = firmar(u, tenant, role);
  ponCookie(res, token);
  res.json({ ok: true, tenant: { slug: tenant.slug, name: tenant.name }, role, token });
}));

// El logout INVALIDA el token, no solo borra la cookie: antes un JWT robado
// seguia valiendo hasta 12 h aunque la victima pulsase Salir.
router.post('/logout', requireAuth, ruta(async (req, res) => {
  await T.revocarSesiones(req.user.id);
  await T.auditTenant(req.tenant.id, {
    event: 'logout', actorId: req.user.id, actorEmail: req.user.email, ip: req.ip,
  });
  res.clearCookie(COOKIE_NAME);
  res.json({ ok: true });
}));

router.post('/password', requireAuth, ruta(async (req, res) => {
  const { current, next: nueva } = req.body || {};
  if (typeof current !== 'string' || typeof nueva !== 'string') {
    return res.status(400).json({ error: 'faltan current y next' });
  }
  if (nueva.length < T.MIN_PASS) {
    return res.status(400).json({
      error: `la contrasena nueva necesita al menos ${T.MIN_PASS} caracteres`,
    });
  }
  if (nueva === current) return res.status(400).json({ error: 'la contrasena nueva es la misma' });

  const u = await T.usuarioPorId(req.user.id);
  if (!u || !(await bcrypt.compare(current, u.password_hash))) {
    await T.auditTenant(req.tenant.id, {
      event: 'password_fallido', actorId: req.user.id, actorEmail: req.user.email, ip: req.ip,
    });
    return res.status(401).json({ error: 'la contrasena actual no es correcta' });
  }
  // cambiarPassword sube token_version, o sea que cierra TODAS las sesiones
  // abiertas, incluida esta: si se cambia porque se cree comprometida,
  // dejar sesiones vivas anula el cambio.
  await T.cambiarPassword(u.id, nueva);
  await T.auditTenant(req.tenant.id, {
    event: 'password_cambiada', actorId: u.id, actorEmail: u.email, ip: req.ip,
  });
  res.clearCookie(COOKIE_NAME);
  res.json({ ok: true, reloginRequired: true });
}));

router.get('/me', requireAuth, ruta(async (req, res) => {
  const suyos = await T.tenantsDeUsuario(req.user.id);
  res.json({
    email: req.user.email,
    role: req.user.role,
    staff: req.user.staff,
    support: !!req.esSoporte,
    tenant: { slug: req.tenant.slug, name: req.tenant.name },
    tenants: suyos.map((t) => ({ slug: t.slug, name: t.name, role: t.role })),
  });
}));

// Vista de cartera para el armazon multi-tenant. No cambia el tenant de la
// sesion ni abre una consulta global: enumera solo las membresias del usuario
// y entra en cada cliente con su propio contexto RLS. Para personal del
// proveedor se admite el catalogo completo, que es el mismo privilegio que
// ya protege /api/admin/tenants.
router.get('/portfolio', requireAuth, async (req, res, next) => {
  try {
    let clientes;
    if (req.user.staff) {
      clientes = (await T.listarTenants())
        .filter((t) => t.status !== 'archived')
        .map((t) => ({ ...t, role: t.id === req.tenant.id ? req.user.role : 'support' }));
    } else {
      clientes = await T.tenantsDeUsuario(req.user.id);
    }

    const salida = [];
    // Deliberadamente secuencial: una cartera normal tiene pocos clientes y
    // no debe ocupar de golpe todo el pool de PostgreSQL al abrir el panel.
    for (const cliente of clientes) {
      const sitios = await pg.withTenant(cliente.id, (c) => c.all(
        `SELECT s.slug, s.name, s.archived_at, s.service_status, s.commissioned_at,
                (SELECT count(*) FROM networks r
                  WHERE r.site_id = s.id AND r.archived_at IS NULL)::int AS networks,
                (SELECT count(*) FROM nodes n
                   JOIN networks r ON r.id = n.network_id
                  WHERE r.site_id = s.id AND n.status <> 'retired')::int AS nodes,
                (SELECT count(*) FROM events e
                   JOIN nodes n ON n.id = e.node_id
                   JOIN networks r ON r.id = n.network_id
                  WHERE r.site_id = s.id AND e.status = 'active')::int AS active_alerts
           FROM sites s
          ORDER BY s.archived_at NULLS FIRST, s.name`), { readOnly: true });
      const vivos = sitios.filter((s) => !s.archived_at);
      salida.push({
        slug: cliente.slug,
        name: cliente.name,
        status: cliente.status,
        deploymentProfile: cliente.deployment_profile,
        role: cliente.role,
        current: cliente.id === req.tenant.id,
        sites: vivos,
        counts: {
          sites: vivos.length,
          networks: vivos.reduce((n, s) => n + Number(s.networks || 0), 0),
          nodes: vivos.reduce((n, s) => n + Number(s.nodes || 0), 0),
          activeAlerts: vivos.reduce((n, s) => n + Number(s.active_alerts || 0), 0),
        },
      });
    }
    res.json({ clients: salida });
  } catch (err) { next(err); }
});

// Solo dice si el token es valido, no esta revocado y tiene cliente. La usa
// la ruta que sirve el armazon del panel, que no necesita el usuario.
async function tokenValido(token) {
  try {
    const c = jwt.verify(token, JWT_SECRET);
    if (!c.tid) return false;
    const u = await T.usuarioPorId(c.uid);
    return !!u && !u.disabled_at && (u.token_version || 1) === (c.tv || 0);
  } catch {
    return false;
  }
}

module.exports = {
  router, requireAuth, requireRole, requireMinRole, requireIngestCredential,
  tokenValido, JERARQUIA,
};
