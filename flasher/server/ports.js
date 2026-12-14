'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function findPio() {
  return new Promise((resolve) => {
    const candidates = [
      path.join(os.homedir(), '.platformio', 'penv', 'Scripts', 'platformio.exe'),
      path.join(os.homedir(), '.platformio', 'penv', 'Scripts', 'pio.exe'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return resolve(c);
    }
    execFile('where', ['pio'], { windowsHide: true }, (err, stdout) => {
      if (!err && stdout) {
        const first = stdout.split(/\r?\n/)[0].trim();
        if (first) return resolve(first);
      }
      resolve(null);
    });
  });
}

function listPorts(pio) {
  return new Promise((resolve) => {
    if (!pio) return resolve([]);
    execFile(pio, ['device', 'list', '--json-output'], { timeout: 15000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      try {
        const arr = JSON.parse(stdout);
        resolve(arr.map((p) => ({
          port: p.port || '',
          description: p.description || '',
          hwid: p.hwid || '',
        })));
      } catch (e) {
        resolve([]);
      }
    });
  });
}

module.exports = { findPio, listPorts };
