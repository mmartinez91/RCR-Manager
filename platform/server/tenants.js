'use strict';
// =====================================================================
// Plano de control del SaaS: clientes, personas, roles y credenciales de
// ingesta.
//
// Todo lo de aqui cruza la frontera de aislamiento a proposito (resolver
// un login por correo, resolver un token de ingesta a un cliente), asi que
// va junto y en un solo fichero: es la superficie que hay que revisar
// cuando se revisa el aislamiento.
//
// El alta es GESTIONADA: la hace el proveedor con tools/tenant.js, no hay
// registro autoservicio. Es lo que encaja con un producto cuyo hardware
// sale provisionado de fabrica.
// =====================================================================
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const pg = require('./pg');

const BCRYPT_ROUNDS = 12;
const MIN_PASS = 12;

// ---------------------------------------------------------------------
// Clientes
// ---------------------------------------------------------------------

async function crearTenant({ slug, name, contactEmail = null, plan = 'piloto',
                             settings = {}, deploymentProfile = 'managed' }) {
  const r = await pg.control(
    `INSERT INTO tenants
       (slug, name, contact_email, plan, settings, deployment_profile)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     RETURNING id, slug, name, plan, status, settings, deployment_profile, created_at`,
    [slug, name, contactEmail, plan, JSON.stringify(settings), deploymentProfile]
  );
  return r.rows[0];
}

async function buscarTenant(slug) {
  const r = await pg.control(
    `SELECT id, slug, name, status, plan, settings, deployment_profile
       FROM tenants WHERE slug = $1`, [slug]
  );
  return r.rows[0] || null;
}

async function tenantPorId(id) {
  const r = await pg.control(
    `SELECT id, slug, name, status, plan, settings, deployment_profile
       FROM tenants WHERE id = $1`, [id]
  );
  return r.rows[0] || null;
}

async function listarTenants() {
  const r = await pg.control(
    `SELECT t.id, t.slug, t.name, t.status, t.plan, t.deployment_profile, t.created_at,
            (SELECT count(*) FROM memberships m WHERE m.tenant_id = t.id)         AS usuarios,
            (SELECT count(*) FROM ingest_credentials c
              WHERE c.tenant_id = t.id AND c.revoked_at IS NULL)                  AS credenciales
       FROM tenants t
      ORDER BY t.created_at`
  );
  return r.rows;
}

// Alta atomica desde la consola del proveedor. Cliente, owner y primer
// emplazamiento nacen en UNA transaccion: no puede quedar un cliente a
// medias si falla la invitacion o el contexto RLS del sitio.
async function altaGestionada({ slug, name, ownerEmail, ownerName = null,
                                siteName = 'Principal', deploymentProfile = 'managed',
                                actorId = null, actorEmail = null, ip = null }) {
  const clave = crypto.randomBytes(15).toString('base64url');
  const hash = await bcrypt.hash(clave, BCRYPT_ROUNDS);
  const salida = await pg.controlTx(async (c) => {
    const tenant = (await c.query(
      `INSERT INTO tenants (slug,name,contact_email,plan,settings,deployment_profile)
       VALUES ($1,$2,$3,'piloto','{}'::jsonb,$4)
       RETURNING id,slug,name,status,plan,deployment_profile,created_at`,
      [slug, name, ownerEmail, deploymentProfile])).rows[0];
    let user = (await c.query(
      'SELECT id,email FROM users WHERE lower(email)=lower($1) FOR UPDATE', [ownerEmail])).rows[0];
    let cuentaNueva = false;
    if (!user) {
      user = (await c.query(
        `INSERT INTO users (email,password_hash,display_name)
         VALUES ($1,$2,$3) RETURNING id,email`, [ownerEmail, hash, ownerName])).rows[0];
      cuentaNueva = true;
    }
    await c.query(
      `INSERT INTO memberships (user_id,tenant_id,role,created_by)
       VALUES ($1,$2,'owner',$3)`, [user.id, tenant.id, actorId]);
    await c.query('SELECT set_config($1,$2,true)', ['app.tenant_id', tenant.id]);
    await c.query(
      `INSERT INTO sites (tenant_id,slug,name)
       VALUES ($1,'principal',$2)`, [tenant.id, siteName]);
    return { tenant, user, cuentaNueva };
  });
  await auditPlataforma({ event: 'tenant_creado', tenantId: salida.tenant.id,
    actorId, actorEmail, ip, detail: { slug, deploymentProfile, ownerEmail } });
  return { ...salida, password: salida.cuentaNueva ? clave : null };
}

async function cambiarEstadoTenant({ slug, status, actorId = null,
                                      actorEmail = null, ip = null }) {
  const r = await pg.control(
    `UPDATE tenants SET status=$2,
            suspended_at=CASE WHEN $2='suspended' THEN now() ELSE NULL END
      WHERE slug=$1 AND status <> 'archived'
      RETURNING id,slug,name,status`, [slug, status]);
  const tenant = r.rows[0] || null;
  if (tenant) await auditPlataforma({
    event: status === 'active' ? 'tenant_reactivado' : 'tenant_suspendido',
    tenantId: tenant.id, actorId, actorEmail, ip, detail: { slug },
  });
  return tenant;
}

// ---------------------------------------------------------------------
// Personas y roles
//
// La identidad es el correo, global y unica. En el esquema anterior era
// users.username UNIQUE global, con dos consecuencias: el segundo cliente
// no podia tener un usuario 'admin', y el freno de fuerza bruta indexado
// por nombre de usuario convertia diez intentos fallidos contra un 'admin'
// en una denegacion de servicio para el 'admin' de todos los clientes.
// ---------------------------------------------------------------------

async function crearUsuario({ email, password, displayName = null,
                              isProviderStaff = false }) {
  if (typeof password !== 'string' || password.length < MIN_PASS) {
    throw new Error(`la contrasena necesita al menos ${MIN_PASS} caracteres`);
  }
  const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const r = await pg.control(
    `INSERT INTO users (email, password_hash, display_name, is_provider_staff)
     VALUES ($1, $2, $3, $4)
     RETURNING id, email, display_name, is_provider_staff, created_at`,
    [email.trim(), hash, displayName, isProviderStaff]
  );
  return r.rows[0];
}

async function usuarioPorEmail(email) {
  const r = await pg.control(
    'SELECT * FROM users WHERE lower(email) = lower($1)', [String(email || '')]
  );
  return r.rows[0] || null;
}

async function usuarioPorId(id) {
  const r = await pg.control('SELECT * FROM users WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function cambiarPassword(userId, password) {
  if (typeof password !== 'string' || password.length < MIN_PASS) {
    throw new Error(`la contrasena necesita al menos ${MIN_PASS} caracteres`);
  }
  const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  // Subir token_version cierra TODAS las sesiones de ese usuario, incluida
  // la que hace el cambio: si la contrasena se cambia porque se cree
  // comprometida, dejar sesiones vivas anula el cambio.
  await pg.control(
    'UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2',
    [hash, userId]
  );
}

async function revocarSesiones(userId) {
  await pg.control('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [userId]);
}

// Rol de una persona EN un cliente. El rol es del vinculo, no de la
// persona: un instalador subcontratado trabaja para varios clientes y no
// tiene por que ser operador en todos.
//
// soloCrear: el upsert existe para la CLI del proveedor, que usa esta misma
// funcion para CAMBIAR roles. El POST /users del panel debe pasar
// soloCrear=true: su unica barrera contra invitar a quien ya es miembro es
// una comprobacion previa, y en la ventana entre esa lectura y este INSERT
// el ON CONFLICT pisaria en silencio un rol recien puesto por otra mano
// (p.ej. el owner que un owner acaba de nombrar quedaria degradado al rol
// de la invitacion). Con soloCrear el motor lanza 23505 y el panel lo
// traduce a su 409.
async function asignarRol({ userId, tenantId, role, byUserId = null, soloCrear = false }) {
  const r = await pg.control(
    `INSERT INTO memberships (user_id, tenant_id, role, created_by)
     VALUES ($1, $2, $3, $4)
     ${soloCrear ? '' : 'ON CONFLICT (user_id, tenant_id) DO UPDATE SET role = EXCLUDED.role'}
     RETURNING user_id, tenant_id, role`,
    [userId, tenantId, role, byUserId]
  );
  return r.rows[0];
}

async function quitarRol({ userId, tenantId }) {
  const r = await pg.control(
    'DELETE FROM memberships WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]
  );
  return r.rowCount > 0;
}

// Clientes a los que tiene acceso una persona, con su rol en cada uno. Es
// lo que alimenta el selector de cliente del panel y lo que decide si el
// login necesita preguntar a cual entra.
async function tenantsDeUsuario(userId) {
  const r = await pg.control(
    `SELECT t.id, t.slug, t.name, t.status, t.deployment_profile, m.role
       FROM memberships m
       JOIN tenants t ON t.id = m.tenant_id
      WHERE m.user_id = $1 AND t.status <> 'archived'
      ORDER BY t.name`,
    [userId]
  );
  return r.rows;
}

async function rolEn(userId, tenantId) {
  const r = await pg.control(
    'SELECT role FROM memberships WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]
  );
  return r.rows[0] ? r.rows[0].role : null;
}

// ---------------------------------------------------------------------
// Credenciales de ingesta
//
// El token se genera aqui, se ENSENA UNA VEZ y se guarda solo su SHA-256.
// Un volcado de la tabla no permite inyectar alarmas: son 32 bytes
// aleatorios, no hay diccionario que los alcance.
//
// La resolucion es un lookup por hash: O(1) por indice y sin fuga por
// tiempo. La version anterior recorria un Map comparando en tiempo
// constante contra cada token para no filtrar cual existia; con el hash
// indexado ese problema desaparece solo.
// ---------------------------------------------------------------------

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest();
}

async function emitirCredencial({ tenantId, networkId = null, nodeAddr = null,
                                  label, byUserId = null }) {
  // RECONCILIAR LA FRONTERA ANTES DE CREARLA.
  //
  // Toda la frontera entre clientes cabe en esta fila: si sale con el
  // tenant_id o la red equivocados, las alarmas de un cliente entran en el
  // panel de otro y las politicas de RLS las dejan pasar, porque el contexto
  // ya viene mal resuelto desde arriba. RLS no protege de una credencial mal
  // emitida, asi que se comprueba aqui, que es el unico sitio donde se puede.
  if (networkId) {
    const red = await pg.withTenant(tenantId, (t) =>
      t.one('SELECT id, slug FROM networks WHERE id = $1', [networkId]), { readOnly: true });
    if (!red) {
      throw new Error('esa red no pertenece a ese cliente: no se emite la credencial');
    }
    if (nodeAddr != null) {
      const nodo = await pg.withTenant(tenantId, (t) => t.one(
        `SELECT node_addr, role, network_id FROM nodes WHERE network_id = $1 AND node_addr = $2`,
        [networkId, nodeAddr]), { readOnly: true });
      // Que el nodo no exista todavia es NORMAL: al dar de alta un cliente se
      // emiten los tokens antes de que nadie haya subido la ficha de los
      // postes. Lo que no puede pasar es que exista en OTRA red.
      if (nodo && nodo.network_id !== networkId) {
        throw new Error(`el nodo ${nodeAddr} pertenece a otra red de ese cliente`);
      }
      if (nodo && nodo.role !== 'router') {
        console.warn('[ingest] credencial de gateway para el nodo %d, que es %s y no router',
                     nodeAddr, nodo.role);
      }
    }
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const r = await pg.control(
    `INSERT INTO ingest_credentials
       (tenant_id, network_id, node_addr, label, token_prefix, token_hash, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, tenant_id, network_id, node_addr, label, token_prefix, created_at`,
    [tenantId, networkId, nodeAddr, label, token.slice(0, 8), hashToken(token), byUserId]
  );
  // Toda emision queda auditada en el plano del proveedor: una credencial es
  // la llave de la ingesta de un cliente, y quien la creo y cuando tiene que
  // poder responderse sin mirar el codigo.
  await auditPlataforma({
    event: 'credencial_emitida', tenantId, actorId: byUserId,
    detail: { id: r.rows[0].id, networkId, nodeAddr, label,
              prefijo: r.rows[0].token_prefix },
  });
  // El token en claro sale de aqui y no vuelve a existir en ningun sitio.
  return { ...r.rows[0], token };
}

// Revocar exige decir de QUE CLIENTE es la credencial.
//
// Sin el tenantId, este UPDATE va por control() —sin app_tenant(), o sea sin
// que la politica de RLS filtre nada— y bastaba acertar un uuid para dejar
// sin subida al despliegue de OTRO cliente. Silenciar la ingesta de un
// tercero es de las peores cosas que se pueden hacer en este sistema: sus
// alarmas de incendio dejan de llegar y nadie se entera hasta que hay fuego.
//
// El parametro es obligatorio a proposito: que quien llame tenga que
// pensarlo, en vez de que sea un opcional que se olvida.
async function revocarCredencial(id, tenantId, byUserId = null) {
  if (typeof tenantId !== 'string' || !pg.UUID_RE.test(tenantId)) {
    throw new Error('revocarCredencial: hace falta el tenantId de la credencial');
  }
  const r = await pg.control(
    `UPDATE ingest_credentials SET revoked_at = now(), revoked_by = $3
      WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL
      RETURNING tenant_id, node_addr, token_prefix`,
    [id, tenantId, byUserId]
  );
  if (r.rowCount) {
    await auditPlataforma({
      event: 'credencial_revocada', tenantId: r.rows[0].tenant_id, actorId: byUserId,
      detail: { id, nodeAddr: r.rows[0].node_addr, prefijo: r.rows[0].token_prefix },
    });
  }
  return r.rowCount > 0;
}

// Resuelve un token presentado a (cliente, red, gateway). Devuelve null si
// no existe, esta revocada o el cliente esta suspendido: quien pregunta no
// tiene por que saber cual de las tres.
async function resolverCredencial(token) {
  if (typeof token !== 'string' || token.length < 16) return null;
  const r = await pg.control(
    `SELECT c.id, c.tenant_id, c.network_id, c.node_addr, c.label,
            t.slug AS tenant_slug, t.status AS tenant_status, t.settings AS tenant_settings
       FROM ingest_credentials c
       JOIN tenants t ON t.id = c.tenant_id
      WHERE c.token_hash = $1 AND c.revoked_at IS NULL`,
    [hashToken(token)]
  );
  const f = r.rows[0];
  if (!f) return null;
  if (f.tenant_status !== 'active') return null;
  return f;
}

// Marca el uso, como maximo una vez por minuto y credencial. Sin el freno
// seria una escritura por mensaje sobre la misma fila; con el, sigue
// sirviendo para ver que credenciales estan vivas y cuales sobran.
async function tocarCredencial(id, ip) {
  await pg.control(
    `UPDATE ingest_credentials SET last_used_at = now(), last_used_ip = $2
      WHERE id = $1
        AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [id, ip || null]
  );
}

// De que cliente es una credencial. Solo para herramientas del PROVEEDOR:
// revocar exige el tenantId a proposito, y esta es la unica forma legitima de
// averiguarlo cuando lo unico que se tiene es el uuid que imprimio "show".
async function tenantDeCredencial(id) {
  const r = await pg.control('SELECT tenant_id FROM ingest_credentials WHERE id = $1', [id]);
  return r.rows[0] ? r.rows[0].tenant_id : null;
}

async function listarCredenciales(tenantId) {
  const r = await pg.control(
    `SELECT id, network_id, node_addr, label, token_prefix, created_at,
            last_used_at, last_used_ip, revoked_at
       FROM ingest_credentials WHERE tenant_id = $1 ORDER BY created_at`,
    [tenantId]
  );
  return r.rows;
}

// ---------------------------------------------------------------------
// Auditoria
//
// Dos destinos, y la separacion importa: platform_audit es del proveedor
// (alta de clientes, emision de credenciales, suplantacion para soporte) y
// audit_log es de cada cliente. En el esquema anterior security_log era
// una sola tabla global: el registro de accesos de un cliente quedaba en
// la misma vista que el de otro.
// ---------------------------------------------------------------------

async function auditPlataforma({ event, actorId = null, actorEmail = null,
                                 tenantId = null, ip = null, detail = {} }) {
  try {
    await pg.control(
      `INSERT INTO platform_audit (event, actor_id, actor_email, tenant_id, ip, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [event, actorId, actorEmail, tenantId, ip, JSON.stringify(detail)]
    );
  } catch (err) {
    // Que no se pueda auditar no debe tumbar la peticion, pero si tiene que
    // verse: un log de seguridad que falla en silencio no es un log.
    console.warn('[audit] no se pudo registrar %s: %s', event, err.message);
  }
}

async function auditTenant(tenantId, { event, actorId = null, actorEmail = null,
                                       ip = null, detail = {} }) {
  try {
    await pg.withTenant(tenantId, (t) => t.query(
      `INSERT INTO audit_log (tenant_id, event, actor_id, actor_email, ip, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [tenantId, event, actorId, actorEmail, ip, JSON.stringify(detail)]
    ));
  } catch (err) {
    console.warn('[audit] no se pudo registrar %s en %s: %s', event, tenantId, err.message);
  }
}

module.exports = {
  crearTenant, buscarTenant, tenantPorId, listarTenants, altaGestionada, cambiarEstadoTenant,
  crearUsuario, usuarioPorEmail, usuarioPorId, cambiarPassword, revocarSesiones,
  asignarRol, quitarRol, tenantsDeUsuario, rolEn,
  emitirCredencial, revocarCredencial, resolverCredencial, tocarCredencial,
  tenantDeCredencial,
  listarCredenciales, hashToken,
  auditPlataforma, auditTenant,
  MIN_PASS,
};
