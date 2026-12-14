'use strict';

const { triangulateActiveAlerts, identidadNodo } = require('../server/triangulate');

let fallos = 0;
function comprueba(nombre, condicion) {
  if (condicion) console.log('  ok   · %s', nombre);
  else { fallos++; console.error('  FALLO· %s', nombre); }
}

function alerta(id, uuid, red, lat, lon, bearing, tenant = 'tenant-a') {
  return {
    id, tenant_id: tenant, origin_uuid: uuid, origin_id: 1,
    network_id: red, last_seen: '2026-08-25T10:00:00Z',
    fire_bearing: bearing, node: { lat, lon },
  };
}

console.log('\n[triangulate] identidad de nodo entre redes');
const a = alerta('a', '00000000-0000-4000-8000-000000000001', 'red-a', 41, 2, 90);
const b = alerta('b', '00000000-0000-4000-8000-000000000002', 'red-b', 40.999, 2.001, 0);
const cruces = triangulateActiveAlerts([a, b]);
comprueba('dos nodos 1 de redes distintas siguen siendo postes distintos', cruces.length === 1);
comprueba('la salida conserva UUIDs no ambiguas',
          cruces[0] && cruces[0].origin_uuids[0] === a.origin_uuid &&
          cruces[0].origin_uuids[1] === b.origin_uuid);

const mismo = { ...b, origin_uuid: a.origin_uuid };
comprueba('dos alertas del mismo UUID no se triangulan',
          triangulateActiveAlerts([a, mismo]).length === 0);
comprueba('el fallback antiguo distingue por red',
          identidadNodo({ origin_id: 1, network_slug: 'a' }) !==
          identidadNodo({ origin_id: 1, network_slug: 'b' }));
comprueba('nunca se cruzan alertas de tenants distintos',
          triangulateActiveAlerts([a, { ...b, tenant_id: 'tenant-b' }]).length === 0);

console.log('\n%s  %d fallos\n', fallos ? '✗ triangulacion insegura' : '✓ triangulacion verificada', fallos);
process.exit(fallos ? 1 : 0);
