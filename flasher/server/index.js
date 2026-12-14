'use strict';

const path = require('path');
const express = require('express');
const { findPio, listPorts } = require('./ports');
const { createFlasher } = require('./flasher');

const ROOT = path.join(__dirname, '..');
// Firmware del monorepo. Por defecto, la carpeta hermana
// ../firmware, que es como quedan los repos clonados uno junto a otro. Con
// FIRMWARE_DIR se apunta a cualquier otra copia.
const FIRMWARE = path.resolve(process.env.FIRMWARE_DIR || path.join(ROOT, '..', 'firmware'));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3001);

function localHost(header) {
  const host = String(header || '').toLowerCase().split(':')[0];
  return host === '127.0.0.1' || host === 'localhost';
}

async function main() {
  const pio = await findPio();
  if (!pio) throw new Error('PlatformIO no encontrado');

  const flasher = createFlasher(pio, FIRMWARE);
  let log = [];
  flasher.on('message', (m) => {
    if (m.type === 'log') log.push(String(m.text));
    else if (m.type === 'phase') log.push('[' + m.phase + '] ' + m.args.join(' ') + '\n');
    if (log.length > 500) log = log.slice(-500);
  });

  const app = express();
  app.use((req, res, next) => {
    if (!localHost(req.headers.host)) return res.status(403).send('Host no permitido');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: '8kb' }));
  app.use(express.static(path.join(ROOT, 'public')));

  app.get('/api/info', (req, res) => res.json({ busy: flasher.isBusy() }));
  app.get('/api/ports', async (req, res) => res.json({ ports: await listPorts(pio) }));
  app.get('/api/log', (req, res) => res.json({ log: log.join('') }));

  app.post('/api/flash', async (req, res) => {
    const port = String((req.body || {}).port || '');
    if (!/^COM\d+$/i.test(port)) return res.status(400).json({ error: 'puerto invalido' });
    if (flasher.isBusy()) return res.status(409).json({ error: 'ya hay un flasheo en curso' });
    log = [];
    const result = await flasher.flash({
      env: 'fabrica',
      port,
      erase: Boolean(req.body.erase),
    });
    res.status(result.ok ? 200 : 500).json({ ...result, log: log.join('') });
  });

  app.post('/api/stop', (req, res) => {
    flasher.stop();
    res.json({ ok: true });
  });

  app.listen(PORT, HOST, () => {
    console.log('[flasher] firmware unico en http://' + HOST + ':' + PORT);
  });
}

main().catch((error) => {
  console.error('[flasher] ' + error.message);
  process.exit(1);
});
