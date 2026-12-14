'use strict';

const $ = (id) => document.getElementById(id);
let polling = null;

async function api(path, options) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Error ' + response.status);
  return body;
}

async function ports() {
  const { ports } = await api('/api/ports');
  $('port').replaceChildren(...ports.map((p) => {
    const option = document.createElement('option');
    option.value = p.port;
    option.textContent = p.port + (p.description ? ' · ' + p.description : '');
    return option;
  }));
  if (!ports.length) {
    const option = document.createElement('option');
    option.textContent = 'No se ha detectado ninguna placa';
    option.value = '';
    $('port').append(option);
  }
  $('flash').disabled = !ports.length;
  $('status').textContent = ports.length ? 'Listo para flashear.' : 'Conecta la Heltec por USB.';
}

async function refreshLog() {
  try { $('log').textContent = (await api('/api/log')).log; } catch (_) { /* servidor ocupado */ }
}

$('refresh').onclick = ports;
$('flash').onclick = async () => {
  const port = $('port').value;
  if (!port) return;
  $('flash').disabled = true;
  $('stop').disabled = false;
  $('status').textContent = 'Compilando y flasheando…';
  $('log').textContent = '';
  polling = setInterval(refreshLog, 750);
  try {
    const result = await api('/api/flash', {
      method: 'POST',
      body: JSON.stringify({ port, erase: $('erase').checked }),
    });
    $('log').textContent = result.log || '';
    const proof = result.manifest
      ? ' v' + result.manifest.firmwareVersion + ' · SHA-256 ' + result.manifest.sha256.slice(0, 12) + '…'
      : '';
    $('status').textContent = 'Completado.' + proof + ' Lee el código de alta en la pantalla del nodo.';
  } catch (error) {
    $('status').textContent = error.message;
  } finally {
    clearInterval(polling);
    polling = null;
    $('flash').disabled = false;
    $('stop').disabled = true;
  }
};
$('stop').onclick = async () => {
  await api('/api/stop', { method: 'POST', body: '{}' });
  $('status').textContent = 'Flasheo detenido.';
};

ports().catch((error) => { $('status').textContent = error.message; });
