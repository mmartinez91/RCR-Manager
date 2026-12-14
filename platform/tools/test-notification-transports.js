'use strict';
const assert = require('assert');
const {
  cabeceraSegura, payloadEntrega, componeEmail, ipPrivada, esperaReintento,
} = require('../server/notification-transports');

assert.equal(cabeceraSegura('alarma\r\nBcc: intruso'), 'alarma Bcc: intruso');
for (const ip of ['127.0.0.1', '10.4.2.1', '169.254.169.254', '192.168.1.2',
                  '::1', 'fd00::1', 'fe80::1', '203.0.113.4']) {
  assert.equal(ipPrivada(ip), true, `${ip} debe quedar bloqueada`);
}
for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
  assert.equal(ipPrivada(ip), false, `${ip} debe ser publica`);
}
assert.deepEqual([1, 2, 3, 9, 20].map(esperaReintento), [15, 30, 60, 3600, 3600]);

const p = payloadEntrega({
  id: 'd', event_id: 'e', event_kind: 'fire-alarm', event_severity: 'critical',
  event_status: 'active', simulated: false, first_seen: '2026-01-01', last_seen: '2026-01-01',
  tenant_slug: 'cliente', site_slug: 'monte', site_name: 'Monte', network_slug: 'red',
  node_addr: 2, node_name: 'Poste 2', policy_name: 'Guardia', attempts: 1,
});
assert.equal(p.schema, 'rcr.notification.v1');
assert.equal(p.installation.nodeAddress, 2);
assert.equal(p.event.id, 'e');

// Alarma de canal: el correo dice que canal, que valor, donde y cuando.
const canal = payloadEntrega({
  id: 'd2', event_id: 'e2', event_kind: 'umbral-canal', event_severity: 'critical',
  event_status: 'active', simulated: false,
  first_seen: '2026-10-20T11:18:14Z', last_seen: '2026-10-20T11:18:14Z',
  event_payload: { canal: 1, tipo: 'TEMPERATURE', valor: 34, unidad: 'C', umbral: 'alto',
                   prioridad: 'critica', secreto: 'no sale' },
  tenant_slug: 'banco-taller', site_slug: 'taller', site_name: 'Taller', network_slug: 'banco',
  node_addr: 1, node_name: 'Heltec A', lat: 38.4362176, lon: -0.6372409,
  policy_name: 'Avisos banco', attempts: 1,
});
assert.deepEqual(Object.keys(canal.detail).sort(),
  ['channel', 'lastValue', 'measure', 'position', 'threshold', 'unit', 'value'],
  'el detalle es una lista cerrada: nada del payload libre sale por el webhook');
const m = componeEmail(canal, { NOTIFY_TZ: 'Europe/Madrid' });
assert.equal(m.asunto, '[CRITICA] Canal 1 · Temperatura 34 °C · Heltec A · Taller');
assert.ok(m.texto.includes('Canal 1 · Temperatura 34 °C, por encima del umbral alto.'), m.texto);
assert.ok(m.texto.includes('20/10/2026, 13:18:14'), m.texto);
assert.ok(m.texto.includes('mlat=38.436218&mlon=-0.637241'), m.texto);
assert.ok(!m.texto.includes('umbral-canal') && !m.texto.includes('critical'), m.texto);

// Sin posicion (0,0 es "nadie la escribio") y simulado: se dice, no se inventa.
const sim = componeEmail(payloadEntrega({
  id: 'd3', event_id: 'e3', event_kind: 'fire-alarm', event_severity: 'warning',
  event_status: 'active', simulated: true, first_seen: '2026-10-20T11:18:14Z',
  tenant_slug: 't', network_slug: 'r', node_addr: 7, node_name: null, lat: 0, lon: 0,
  attempts: 1,
}));
assert.ok(sim.asunto.startsWith('[SIMULACRO] [AVISO] Fuego · Nodo 7'), sim.asunto);
assert.ok(sim.texto.includes('sin posicion registrada'), sim.texto);
assert.ok(!/\r|\n/.test(componeEmail(payloadEntrega({
  id: 'x', event_id: 'x', event_kind: 'umbral-canal', event_severity: 'critical',
  event_payload: { canal: 2, tipo: 'LEVEL\r\nBcc: intruso', valor: 1 },
  tenant_slug: 't', network_slug: 'r', node_addr: 1, node_name: 'N\nBcc: x', attempts: 1,
})).asunto), 'el asunto no admite saltos de linea');
// Geovalla de un collar: el correo da la posicion GPS de la trama, no la ficha.
const collar = componeEmail(payloadEntrega({
  id: 'd4', event_id: 'e4', event_kind: 'umbral-canal', event_severity: 'critical',
  event_status: 'active', simulated: false, first_seen: '2026-10-27T08:00:00Z',
  event_payload: { canal: 2, tipo: 'DISTANCE', valor: 2731, unidad: 'm', umbral: 'alto',
                   posicion: { lat: 38.4612345, lon: -0.7012345 } },
  tenant_slug: 't', network_slug: 'r', node_addr: 40, node_name: 'Vaca 12',
  lat: 38.43, lon: -0.63, attempts: 1,
}), { NOTIFY_TZ: 'Europe/Madrid' });
assert.equal(collar.asunto, '[CRITICA] Canal 2 · Distancia a la base 2731 m · Vaca 12 · sin emplazamiento');
assert.ok(collar.texto.includes('Posicion GPS:  38.46123, -0.70123'), collar.texto);
assert.ok(!collar.texto.includes('mlat=38.430000'), 'la ficha no sustituye a la posicion GPS');
assert.equal(payloadEntrega({ id: 'x', event_id: 'x', event_kind: 'umbral-canal',
  event_payload: { canal: 1, posicion: { lat: 300, lon: 0 } }, tenant_slug: 't',
  network_slug: 'r', node_addr: 1, attempts: 1 }).detail.position, null,
  'una posicion imposible no llega al webhook');
console.log('✓ transportes de avisos: payload, reintentos, cabeceras, bloqueo SSRF y correo legible');
