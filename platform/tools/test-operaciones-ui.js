'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const pg = require('../server/pg');
const T = require('../server/tenants');

const BASE = `http://127.0.0.1:${process.env.PORT || 8080}`;
const SLUG = 'zzz-prueba-ui-operaciones';
const EMAIL = 'staff@zzz-prueba-ui-operaciones.invalid';
// Navegador: CHROME_PATH manda; si no, se prueban las rutas habituales de
// Windows y de Linux (el CI corre en Linux). La ruta estaba escrita a fuego y
// resulta que el Chrome de una de las maquinas de desarrollo NO arranca en
// headless (falla con "Code: 0" y sin stderr), asi que la suite no se ejecutaba
// nunca ahi. Ahora se prueba cada candidato de verdad, arrancandolo.
const CANDIDATOS = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/microsoft-edge',
].filter(Boolean);

async function abreNavegador() {
  const motivos = [];
  for (const ruta of CANDIDATOS) {
    if (!fs.existsSync(ruta)) continue;
    try {
      return await puppeteer.launch({ executablePath: ruta, headless: true,
        args: ['--no-first-run', '--disable-background-networking'] });
    } catch (e) {
      motivos.push(`${ruta}: ${String(e.message).split('\n')[0]}`);
    }
  }
  return { saltada: motivos };
}
const password = crypto.randomBytes(18).toString('base64url');

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug=$1', [SLUG]);
  await pg.control('DELETE FROM users WHERE email=$1', [EMAIL]);
}

(async () => {
  await limpia();
  const tenant = await T.crearTenant({ slug: SLUG, name: 'Prueba UI operaciones' });
  const user = await T.crearUsuario({ email: EMAIL, password, isProviderStaff: true });
  await T.asignarRol({ userId: user.id, tenantId: tenant.id, role: 'owner' });
  await pg.withTenant(tenant.id, async (t) => {
    const site = await t.one(
      `INSERT INTO sites (tenant_id,slug,name,service_status)
       VALUES ($1,'monte','Monte de prueba','operational') RETURNING id`, [tenant.id]);
    const network = await t.one(
      `INSERT INTO networks (tenant_id,site_id,slug,name,kind,protocol_version)
       VALUES ($1,$2,'red-prueba','Red prueba','rcr-mesh',3) RETURNING id`, [tenant.id, site.id]);
    const profile = await t.one(
      `SELECT id FROM device_profiles WHERE tenant_id IS NULL AND slug='rcr-camara-termica'`);
    const node = await t.one(
      `INSERT INTO nodes (tenant_id,network_id,node_addr,profile_id,name,role,status,activated_at,lat,lon)
       VALUES ($1,$2,2,$3,'Poste UI','sensor','active',now(),41.4,2.1) RETURNING id`,
      [tenant.id, network.id, profile.id]);
    await t.query(
      `INSERT INTO node_state (tenant_id,node_id,last_seen,battery_pct,duty_remaining_s)
       VALUES ($1,$2,now(),17,45)`, [tenant.id, node.id]);
  });

  const browser = await abreNavegador();
  if (browser.saltada) {
    // Se SALTA con exito, pero a gritos. Un salto silencioso es como mueren
    // las suites: nadie se entera de que llevan meses sin ejecutarse.
    console.log('');
    console.log('  ###############################################################');
    console.log('  #  SUITE DE NAVEGADOR SALTADA: no hay navegador utilizable    #');
    console.log('  #  Define CHROME_PATH con un Chrome/Edge que arranque en      #');
    console.log('  #  headless. Las interfaces NO se han comprobado.             #');
    console.log('  ###############################################################');
    for (const m of browser.saltada) console.log('  · ' + m);
    if (!browser.saltada.length) console.log('  · ninguna de las rutas conocidas existe');
    console.log('');
    await limpia();
    await pg.close();
    return;
  }
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(10000);
  const errores = [];
  page.on('pageerror', (e) => errores.push(e.message));
  try {
    console.log('· UI: acceso');
    await page.goto(`${BASE}/login.html`, { waitUntil: 'domcontentloaded' });
    await page.type('#email', EMAIL);
    await page.type('#password', password);
    await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click('#login-btn')]);
    // El personal del proveedor aterriza en cartera cuando ve varios clientes.
    // La prueba selecciona explicitamente el inicio del cliente autenticado.
    await page.goto(`${BASE}/#/inicio`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.ops-kpis');
    const rail = await page.$$eval('.rail-etiqueta', (xs) => xs.map((x) => x.textContent));
    for (const esperado of ['Inicio','Avisos','Personas','Proveedor']) {
      if (!rail.includes(esperado)) throw new Error(`falta ${esperado} en el rail: ${rail.join(', ')}`);
    }
    const inicio = await page.$eval('.ops-titulo h1', (x) => x.textContent);
    if (inicio !== 'Estado de la instalación') throw new Error(`inicio inesperado: ${inicio}`);
    const bateria = await page.$eval('.ops-kpis', (x) => x.textContent);
    if (!bateria.includes('17%') || !bateria.includes('45 s')) {
      throw new Error(`inicio no muestra minimos fisicos: ${bateria}`);
    }

    console.log('· UI: avisos');
    await page.goto(`${BASE}/#/avisos`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#form-canal');
    await page.type('#c-name', 'Guardia UI');
    await page.type('#c-target', 'guardia@ui.invalid');
    await page.click('#form-canal button[type=submit]');
    await page.waitForFunction(() => document.body.innerText.includes('Guardia UI'));
    await page.waitForSelector('#form-politica');
    // Los ids de campo se repiten entre formularios por el helper legacy;
    // se acota siempre al formulario para probar lo que realmente ve el usuario.
    await page.$eval('#form-politica input[name=name]', (x) => { x.value = 'Incendio UI'; });
    await page.select('#form-politica select[name=channel1]',
      await page.$eval('#form-politica select[name=channel1] option:nth-child(2)', (x) => x.value));
    await page.click('#form-politica button[type=submit]');
    await page.waitForFunction(() => document.body.innerText.includes('Incendio UI'));

    console.log('· UI: personas');
    await page.goto(`${BASE}/#/usuarios`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#form-invitar');
    if (!(await page.$eval('.ops-titulo h1', (x) => x.textContent)).includes('Personas')) {
      throw new Error('la vista de personas no monto');
    }
    console.log('· UI: proveedor');
    await page.goto(`${BASE}/#/proveedor`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#form-cliente');
    if (!(await page.$eval('.ops-titulo h1', (x) => x.textContent)).includes('proveedor')) {
      throw new Error('la consola del proveedor no monto');
    }
    // --- Historial de alarmas (trazabilidad) --------------------------
    console.log('· UI: historial de alarmas');
    await page.goto(`${BASE}/#/alertas`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.ops-titulo h1');
    if (!(await page.$eval('.ops-titulo h1', (x) => x.textContent)).includes('Alarmas')) {
      throw new Error('el historial de alarmas no monto');
    }
    // El cliente de esta prueba no tiene eventos: lo que hay que comprobar es
    // que lo DICE, en vez de quedarse en blanco como si hubiera fallado.
    if (!/no tiene ninguna alarma registrada|alarmas cargadas/
        .test(await page.evaluate(() => document.body.textContent))) {
      throw new Error('el historial no explica que no hay alarmas');
    }

    // --- Mi cuenta ----------------------------------------------------
    console.log('· UI: mi cuenta');
    await page.goto(`${BASE}/#/cuenta`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#form-password');
    const cuenta = await page.evaluate(() => document.body.textContent);
    if (!cuenta.includes(EMAIL)) throw new Error('mi cuenta no identifica al usuario');
    if (!/un solo uso/.test(cuenta)) {
      throw new Error('mi cuenta no avisa de la contrasena de invitacion');
    }

    // --- Custodia de la clave de malla --------------------------------
    // Se comprueba lo que vale con y sin ESCROW_KEY: que la red ofrece su
    // custodia, que abrir el panel NO registra una lectura (la razon de que
    // exista /escrow/estado) y que el registro de accesos se ensena siempre.
    console.log('· UI: custodia de la clave de malla');
    await page.goto(`${BASE}/#/redes`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-accion="custodia"]');
    await page.click('[data-accion="custodia"]');
    await page.waitForSelector('#panel:not([hidden])');
    const custodia = await page.$eval('#panel', (x) => x.textContent);
    if (!/Copia guardada/.test(custodia)) {
      throw new Error('el panel de custodia no dice si hay copia guardada');
    }
    if (!/Quién ha tocado esta custodia/.test(custodia)) {
      throw new Error('el panel de custodia no ensena el registro de accesos');
    }
    const lecturas = await pg.withTenant(tenant.id, (t) => t.all(
      `SELECT action FROM network_key_access WHERE action='read'`), { readOnly: true });
    if (lecturas.length) {
      throw new Error('abrir el panel de custodia ha registrado una lectura de la frase');
    }

    // --- El marcador de carga no se queda pegado ----------------------
    if (await page.$$eval('main.vista > .cargando', (xs) => xs.length)) {
      throw new Error('el marcador "Cargando..." se queda sobre la vista pintada');
    }

    if (errores.length) throw new Error(`errores de pagina: ${errores.join(' | ')}`);
    console.log('✓ navegador: inicio, salud de nodo, avisos, personas, consola del');
    console.log('  proveedor, historial de alarmas, mi cuenta y custodia');
  } finally {
    await browser.close();
    await limpia();
    await pg.close();
  }
})().catch(async (err) => {
  console.error('[test-ui]', err.stack || err.message);
  try { await limpia(); await pg.close(); } catch { /* nada */ }
  process.exit(1);
});
