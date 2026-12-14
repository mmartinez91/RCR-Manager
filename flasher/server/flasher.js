'use strict';

const { EventEmitter } = require('events');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// La version completa (X.Y.Z.compilacion[-local]) la genera el script de
// version del firmware en include/firmware_build.h durante la compilacion que
// acaba de hacer este mismo flasher: es la del binario grabado. El firmware
// anterior a 0.5.0 la tenia fija en firmware_version.h.
function readFirmwareVersion(cwd) {
  for (const fichero of ['firmware_build.h', 'firmware_version.h']) {
    const ruta = path.join(cwd, 'include', fichero);
    if (!fs.existsSync(ruta)) continue;
    const match = fs.readFileSync(ruta, 'utf8').match(/^#define\s+RCR_FW_VERSION\s+"([^"]+)"/m);
    if (match) return match[1];
  }
  throw new Error('RCR_FW_VERSION no encontrado: compila el firmware con PlatformIO');
}

function createManifest(cwd, env, port) {
  const binary = path.join(cwd, '.pio', 'build', env, 'firmware.bin');
  const data = fs.readFileSync(binary);
  let commit = 'desconocido';
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd, encoding: 'utf8', windowsHide: true,
    }).trim();
  } catch (_) { /* el hash del binario sigue siendo la evidencia principal */ }

  const manifest = {
    schema: 1,
    firmwareVersion: readFirmwareVersion(cwd),
    firmwareCommit: commit,
    environment: env,
    transport: 'usb-serial',
    ota: false,
    port,
    flashedAt: new Date().toISOString(),
    binaryBytes: data.length,
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
  };
  const dir = path.join(cwd, '..', 'platform', 'flasher', 'generated', 'manifests');
  fs.mkdirSync(dir, { recursive: true });
  const safeDate = manifest.flashedAt.replace(/[:.]/g, '-');
  const safePort = port.toUpperCase().replace(/[^A-Z0-9._-]+/g, '_');
  const file = path.join(dir, safeDate + '-' + safePort + '.json');
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { ...manifest, record: path.relative(path.join(cwd, '..', 'platform', 'flasher'), file) };
}

function createFlasher(pio, cwd) {
  const fl = new EventEmitter();
  let busy = false;
  let proc = null;

  fl.isBusy = () => busy;

  fl.stop = () => {
    if (proc) {
      try { proc.kill(); } catch (e) { /* ignore */ }
    }
  };

  fl.flash = (opts) => new Promise((resolve) => {
    (async () => {
      if (busy) return resolve({ ok: false, error: 'ya hay un flasheo en curso' });
      busy = true;
      try {
        if (opts.erase) {
          await run(['run', '-e', opts.env, '-t', 'erase', '--upload-port', opts.port], 'erase');
        }
        await run(['run', '-e', opts.env, '-t', 'upload', '--upload-port', opts.port], 'upload');
        const manifest = createManifest(cwd, opts.env, opts.port);
        fl.emit('message', {
          type: 'log',
          text: '[manifest] v' + manifest.firmwareVersion + ' sha256=' + manifest.sha256 + '\n',
        });
        resolve({ ok: true, manifest });
      } catch (e) {
        resolve({ ok: false, error: e.message });
      } finally {
        busy = false;
      }
    })();
  });

  function run(args, phase) {
    return new Promise((resolve, reject) => {
      fl.emit('message', { type: 'phase', phase, args });
      proc = spawn(pio, args, { cwd, windowsHide: true });
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', (e) => { proc = null; reject(new Error(e.message)); });
      proc.on('close', (code) => {
        proc = null;
        if (code === 0) resolve();
        else reject(new Error('pio salio con codigo ' + code));
      });
    });
  }

  function onData(buf) {
    const text = buf.toString();
    fl.emit('message', { type: 'log', text });
  }

  return fl;
}

module.exports = { createFlasher, createManifest, readFirmwareVersion };
