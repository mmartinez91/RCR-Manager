'use strict';
// =====================================================================
// HTTPS local para el BANCO DE TALLER: que una Heltec router suba de verdad
// a la plataforma que corre en este PC.
//
// El firmware solo sube por HTTPS y validando el certificado contra una CA
// grabada en el router (no hay "aceptar cualquiera"), y la plataforma local
// sirve HTTP. Este script pone en medio:
//
//   router ──WiFi──> https://<IP del PC>:9443 ──> http://127.0.0.1:8090 (plataforma)
//
// 9443 y no 8443: en este PC el 8443 lo ocupa otro programa (VMS_SMC).
//
//   node tools/banco-https.js certs [--ip 192.168.0.130] [--rehacer]
//   node tools/banco-https.js alta  [--nuevo-token]
//   node tools/banco-https.js servir [--puerto 9443] [--destino 8090]
//   node tools/banco-https.js estado
//
// SOLO PARA EL BANCO. En produccion el TLS lo pone Caddy con un certificado
// publico (platform/deploy). La CA de aqui es propia, vive en este PC y su
// clave no sale de data/banco-tls/ (ignorado por git).
//
// Por que el certificado nombra la IP DOS veces (SAN DNS y SAN IP, y CN): el
// ESP32 de este firmware (mbedTLS 2.28) compara el host de la URL como
// TEXTO contra el CN y los SAN dNSName, y no mira los SAN iPAddress; curl y
// los navegadores hacen lo contrario con una IP. Con los dos, valen todos.
// =====================================================================
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const DIR = path.join(__dirname, '..', 'data', 'banco-tls');
const F = {
  caKey: path.join(DIR, 'ca.key'),
  caCrt: path.join(DIR, 'ca.crt'),
  key: path.join(DIR, 'servidor.key'),
  crt: path.join(DIR, 'servidor.crt'),
  meta: path.join(DIR, 'banco.json'),
  token: path.join(DIR, 'token-router-2.txt'),
};
const TENANT = 'banco-taller';
const RED = 'banco';

function arg(nombre, porDefecto) {
  const i = process.argv.indexOf(nombre);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')
    ? process.argv[i + 1] : porDefecto;
}
const flag = (nombre) => process.argv.includes(nombre);

function openssl() {
  if (process.env.OPENSSL) return process.env.OPENSSL;
  for (const p of ['C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe']) {
    if (fs.existsSync(p)) return p;
  }
  return 'openssl';
}
const ossl = (...a) => execFileSync(openssl(), a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();

function ipLocal() {
  // La primera IPv4 privada de una interfaz fisica, saltando las virtuales
  // de WSL/Hyper-V (172.x), que el router no puede alcanzar.
  for (const [nombre, dirs] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|WSL|Hyper-V|VirtualBox|VMware|Loopback/i.test(nombre)) continue;
    for (const d of dirs || []) {
      if (d.family === 'IPv4' && !d.internal && /^(192\.168|10\.)/.test(d.address)) return d.address;
    }
  }
  return null;
}

function leeMeta() {
  return fs.existsSync(F.meta) ? JSON.parse(fs.readFileSync(F.meta, 'utf8')) : {};
}

// ---------------------------------------------------------------------
function certs() {
  const ip = arg('--ip', ipLocal());
  if (!ip || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    throw new Error('no encuentro la IP local del PC: pasala con --ip 192.168.x.y');
  }
  fs.mkdirSync(DIR, { recursive: true });
  const meta = leeMeta();

  // La CA se conserva salvo que se pida rehacer: si cambia, hay que volver a
  // grabarla en cada router.
  if (!fs.existsSync(F.caCrt) || flag('--rehacer')) {
    ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', F.caKey);
    ossl('req', '-x509', '-new', '-key', F.caKey, '-sha256', '-days', '1825',
         '-subj', '/CN=Banco de taller RCR (CA local)/O=RCR banco',
         '-addext', 'basicConstraints=critical,CA:TRUE',
         '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
         '-out', F.caCrt);
    console.log('[certs] CA nueva: %s', F.caCrt);
  } else {
    console.log('[certs] se conserva la CA existente (--rehacer para cambiarla)');
  }

  if (!fs.existsSync(F.crt) || meta.ip !== ip || flag('--rehacer')) {
    const ext = path.join(DIR, 'servidor.ext');
    fs.writeFileSync(ext, [
      'basicConstraints=CA:FALSE',
      'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=DNS:${ip},IP:${ip},DNS:localhost,IP:127.0.0.1`,
    ].join('\n'));
    const csr = path.join(DIR, 'servidor.csr');
    ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', F.key);
    ossl('req', '-new', '-key', F.key, '-subj', `/CN=${ip}`, '-out', csr);
    ossl('x509', '-req', '-in', csr, '-CA', F.caCrt, '-CAkey', F.caKey, '-CAcreateserial',
         '-days', '825', '-sha256', '-extfile', ext, '-out', F.crt);
    fs.unlinkSync(csr);
    console.log('[certs] certificado del servidor para %s: %s', ip, F.crt);
  }
  for (const k of [F.caKey, F.key]) { try { fs.chmodSync(k, 0o600); } catch { /* Windows */ } }

  const caPem = fs.readFileSync(F.caCrt, 'utf8');
  fs.writeFileSync(F.meta, JSON.stringify({ ...meta, ip, puerto: meta.puerto || 9443 }, null, 2));
  console.log('[certs] CA en PEM: %d bytes (el router admite hasta 2048)', caPem.length);
  if (caPem.length > 2048) throw new Error('la CA no cabe en el router');
  console.log('[certs] URL de ingesta para el router: https://%s:9443/api/t/%s/ingest', ip, TENANT);
}

// ---------------------------------------------------------------------
async function alta() {
  const pg = require('../server/pg');
  const T = require('../server/tenants');
  try {
    const t = (await pg.control('SELECT id FROM tenants WHERE slug = $1', [TENANT])).rows[0];
    if (!t) throw new Error(`no existe el cliente ${TENANT}`);

    const red = await pg.withTenant(t.id, async (c) => {
      let sitio = await c.one(`SELECT id FROM sites WHERE slug = 'taller'`);
      if (!sitio) {
        sitio = await c.one(`INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'taller','Taller')
                             RETURNING id`, [t.id]);
      }
      let r = await c.one(`SELECT id FROM networks WHERE slug = $1`, [RED]);
      if (!r) {
        r = await c.one(
          `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
           VALUES ($1,$2,$3,'Red del banco','rcr-mesh',3) RETURNING id`, [t.id, sitio.id, RED]);
        console.log('[alta] red "%s" creada', RED);
      }
      const nodos = [
        { addr: 1, nombre: 'Heltec A (campo, RS-485)', rol: 'sensor', perfil: 'rcr-camara-termica' },
        { addr: 2, nombre: 'Heltec B (router)', rol: 'router', perfil: 'rcr-router' },
      ];
      for (const n of nodos) {
        const ya = await c.one('SELECT id FROM nodes WHERE network_id = $1 AND node_addr = $2', [r.id, n.addr]);
        if (ya) continue;
        const p = await c.one(`SELECT id FROM device_profiles WHERE slug = $1 AND tenant_id IS NULL`, [n.perfil]);
        await c.query(
          `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role, status)
           VALUES ($1,$2,$3,$4,$5,$6,'planned')`, [t.id, r.id, n.addr, p.id, n.nombre, n.rol]);
        console.log('[alta] nodo %d "%s" dado de alta (planificado)', n.addr, n.nombre);
      }
      return r.id;
    });

    if (fs.existsSync(F.token) && !flag('--nuevo-token')) {
      console.log('[alta] ya hay token para el router 2 en %s (--nuevo-token para emitir otro)', F.token);
      return;
    }
    fs.mkdirSync(DIR, { recursive: true });
    const c = await T.emitirCredencial({
      tenantId: t.id, networkId: red, nodeAddr: 2, label: 'Banco: router 2 (Heltec B)',
    });
    fs.writeFileSync(F.token, c.token + '\n', { mode: 0o600 });
    console.log('[alta] credencial del router 2 emitida; el token esta en %s', F.token);
    console.log('[alta] (no se imprime: es lo unico que impide subir datos falsos al banco)');
  } finally {
    await pg.close();
  }
}

// ---------------------------------------------------------------------
function servir() {
  const puerto = Number(arg('--puerto', 9443));
  // 8090 fijo, NO process.env.PORT: el .env de la plataforma dice 8080 y en
  // este PC el 8080 es de otro programa; la plataforma del banco va en 8090
  // (.claude/launch.json). Reenviar ahi mandaria los datos del router a otro sitio.
  const destino = Number(arg('--destino', 8090));
  if (!fs.existsSync(F.crt)) throw new Error('faltan los certificados: node tools/banco-https.js certs');
  const meta = leeMeta();

  const srv = https.createServer({ key: fs.readFileSync(F.key), cert: fs.readFileSync(F.crt) }, (req, res) => {
    const t0 = Date.now();
    const ip = req.socket.remoteAddress;
    const up = http.request({
      host: '127.0.0.1', port: destino, method: req.method, path: req.url,
      headers: { ...req.headers, 'x-forwarded-for': ip, 'x-forwarded-proto': 'https' },
    }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
      r.on('end', () => console.log('%s %s %s %s -> %d (%d ms)', new Date().toISOString().slice(11, 19),
                                    ip, req.method, req.url, r.statusCode, Date.now() - t0));
    });
    up.on('error', (e) => {
      console.error('[https] la plataforma no contesta en %d: %s', destino, e.message);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'la plataforma local no contesta' }));
    });
    req.pipe(up);
  });
  // Un handshake fallido es justo lo que hay que ver cuando el router no sube:
  // CA equivocada, reloj sin sincronizar o la IP que no casa con el certificado.
  srv.on('tlsClientError', (e, s) => console.warn('[https] handshake fallido desde %s: %s',
                                                    s && s.remoteAddress, e.message));
  srv.listen(puerto, '0.0.0.0', () => {
    console.log('[https] escuchando en https://%s:%d -> http://127.0.0.1:%d', meta.ip || '0.0.0.0',
                puerto, destino);
    console.log('[https] URL del router: https://%s:%d/api/t/%s/ingest', meta.ip, puerto, TENANT);
  });
}

function estado() {
  const meta = leeMeta();
  console.log('directorio: %s', DIR);
  console.log('IP del certificado: %s (IP actual del PC: %s)', meta.ip || '—', ipLocal());
  for (const [k, f] of Object.entries(F)) console.log('  %s %s', fs.existsSync(f) ? 'si' : 'no', k);
  if (fs.existsSync(F.crt)) {
    const x = new crypto.X509Certificate(fs.readFileSync(F.crt));
    console.log('servidor: %s | SAN %s | caduca %s', x.subject.replace(/\n/g, ' '), x.subjectAltName, x.validTo);
  }
  if (meta.ip && ipLocal() && meta.ip !== ipLocal()) {
    console.log('AVISO: la IP del PC ha cambiado: rehaz el certificado (certs) y la URL del router');
  }
}

const orden = process.argv[2];
Promise.resolve()
  .then(() => ({ certs, alta, servir, estado }[orden] || (() => {
    console.log('uso: node tools/banco-https.js certs|alta|servir|estado');
  }))())
  .catch((e) => { console.error('[banco-https] %s', e.message); process.exit(1); });
