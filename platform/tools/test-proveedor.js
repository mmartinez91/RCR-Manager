'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const pg = require('../server/pg');
const T = require('../server/tenants');

const PORT = process.env.PORT || 8080;
const BASE = `http://localhost:${PORT}`;
const SLUG_CTX = 'zzz-prueba-proveedor-contexto';
const SLUG_NEW = 'zzz-prueba-proveedor-cliente';
const DOMAIN = 'zzz-prueba-proveedor.invalid';
let ok = 0, fallos = 0;
function check(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre, detalle ? ` → ${detalle}` : ''); }
}
function pass() { return crypto.randomBytes(18).toString('base64url'); }
async function api(method, ruta, token, body) {
  const res = await fetch(BASE + ruta, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch { /* nada */ }
  return { status: res.status, body: data };
}
async function login(email, password) {
  return api('POST', '/api/auth/login', null, { email, password });
}
async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug IN ($1,$2)', [SLUG_CTX, SLUG_NEW]);
  await pg.control('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
}

(async () => {
  const health = await fetch(`${BASE}/healthz`).catch(() => null);
  if (!health || !health.ok) throw new Error('servidor no arrancado');
  await limpia();
  try {
    const ctx = await T.crearTenant({ slug: SLUG_CTX, name: 'Contexto proveedor' });
    const staffPass = pass(), ownerPass = pass();
    const staff = await T.crearUsuario({ email: `staff@${DOMAIN}`, password: staffPass,
      isProviderStaff: true });
    const owner = await T.crearUsuario({ email: `owner@${DOMAIN}`, password: ownerPass });
    await T.asignarRol({ userId: staff.id, tenantId: ctx.id, role: 'owner' });
    await T.asignarRol({ userId: owner.id, tenantId: ctx.id, role: 'owner' });
    const staffLogin = await login(staff.email, staffPass);
    const ownerLogin = await login(owner.email, ownerPass);
    check('staff y owner normal entran', !!staffLogin.body.token && !!ownerLogin.body.token);

    const denied = await api('POST', '/api/admin/tenants', ownerLogin.body.token, {
      slug: 'no-debe-crearse', name: 'No', ownerEmail: `x@${DOMAIN}`, siteName: 'Principal',
      deploymentProfile: 'managed' });
    check('un owner de cliente no usa la consola del proveedor', denied.status === 403, denied.status);

    const created = await api('POST', '/api/admin/tenants', staffLogin.body.token, {
      slug: SLUG_NEW, name: 'Cliente creado desde panel', ownerEmail: `cliente@${DOMAIN}`,
      ownerName: 'Responsable', siteName: 'Monte Norte', deploymentProfile: 'on_premise' });
    check('staff crea cliente, owner y contraseña de una vez', created.status === 201 &&
      created.body.password && created.body.tenant.deployment_profile === 'on_premise',
      JSON.stringify(created.body));
    const nuevo = await T.buscarTenant(SLUG_NEW);
    const sitio = await pg.withTenant(nuevo.id, (t) => t.one(
      `SELECT slug,name FROM sites WHERE slug='principal'`), { readOnly: true });
    check('el primer emplazamiento nace en la misma alta', sitio && sitio.name === 'Monte Norte');

    const suspended = await api('PATCH', `/api/admin/tenants/${SLUG_NEW}/status`,
      staffLogin.body.token, { status: 'suspended' });
    check('staff suspende el cliente desde la consola', suspended.status === 200 &&
      suspended.body.tenant.status === 'suspended', JSON.stringify(suspended.body));
    const blocked = await login(`cliente@${DOMAIN}`, created.body.password);
    check('el cliente suspendido no obtiene sesion operativa', blocked.status === 403, blocked.status);
    const resumed = await api('PATCH', `/api/admin/tenants/${SLUG_NEW}/status`,
      staffLogin.body.token, { status: 'active' });
    check('y puede reactivarlo', resumed.status === 200 && resumed.body.tenant.status === 'active');
    const enters = await login(`cliente@${DOMAIN}`, created.body.password);
    check('el owner vuelve a entrar tras reactivar', enters.status === 200 && !!enters.body.token);
  } finally {
    await limpia(); await pg.close();
  }
  console.log('\n%s consola proveedor · %d comprobaciones, %d fallos',
    fallos ? '✗' : '✓', ok + fallos, fallos);
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('[test-proveedor]', err.stack || err.message);
  try { await limpia(); await pg.close(); } catch { /* nada */ }
  process.exit(1);
});
