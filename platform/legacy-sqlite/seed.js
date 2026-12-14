'use strict';
// =====================================================================
// Datos iniciales de la PoC: usuario admin, los 6 nodos Heltec y la
// calibracion de las camaras termicas de cada poste (4 por poste, 360).
// Se ejecuta automaticamente al arrancar si la base de datos esta vacia.
//
// Coordenadas de ejemplo: zona de Collserola (Barcelona). Sustituir por
// las posiciones reales de instalacion.
// =====================================================================
const bcrypt = require('bcryptjs');
const db = require('./db');

const NODES = [
  // id, name, role (0 cam, 1 rep, 2 router), lat, lon, alt_m, tower_m
  { id: 1, name: 'Poste Coll de la Ventosa', role: 0, lat: 41.4312, lon: 2.098, alt_m: 350, tower_m: 15 },
  { id: 2, name: 'Poste Font Groga',         role: 0, lat: 41.424,  lon: 2.1125, alt_m: 380, tower_m: 15 },
  { id: 3, name: 'Poste Vallvidrera',        role: 0, lat: 41.4178, lon: 2.101, alt_m: 330, tower_m: 15 },
  { id: 4, name: 'Repetidor Turó de Valldaura', role: 1, lat: 41.427, lon: 2.1055, alt_m: 410, tower_m: 6 },
  { id: 5, name: 'Router 1 (4G)',            role: 2, lat: 41.434,  lon: 2.115, alt_m: 300, tower_m: 8 },
  { id: 6, name: 'Router 2 (4G backup)',     role: 2, lat: 41.4155, lon: 2.1125, alt_m: 290, tower_m: 8 },
];

// Camara termica tipo (Hikvision 384x288, lente 10 mm aprox.)
const CAM_SPEC = { fov_h: 37.5, fov_v: 28.1, res_x: 384, res_y: 288, tilt: 4 };
const CAM_AZIMUTHS = [0, 90, 180, 270]; // N, E, S, O

function ensureSeed() {
  const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (userCount > 0) return false;

  db.exec('BEGIN');
  try {
    // Contrasena ALEATORIA, no una fija en el codigo. Antes era 'rcr'
    // en claro en este fichero, sembrada en cada despliegue nuevo y sin
    // ninguna forma de cambiarla desde la aplicacion.
    const inicial = require('crypto').randomBytes(12).toString('base64url');
    db.prepare(
      'INSERT INTO users (username, password_hash, role) VALUES (?,?,?)'
    ).run('admin', bcrypt.hashSync(inicial, 12), 'admin');
    process.env.__RCR_SEED_PASS = inicial;

    const insNode = db.prepare(
      'INSERT INTO nodes (id, name, role, lat, lon, alt_m, tower_m) VALUES (?,?,?,?,?,?,?)'
    );
    const insCam = db.prepare(`INSERT INTO cameras
      (node_id, camera_id, label, azimuth_deg, tilt_deg, fov_h_deg, fov_v_deg, res_x, res_y)
      VALUES (?,?,?,?,?,?,?,?,?)`);

    for (const n of NODES) {
      insNode.run(n.id, n.name, n.role, n.lat, n.lon, n.alt_m, n.tower_m);
      if (n.role === 0) {
        CAM_AZIMUTHS.forEach((az, i) => {
          insCam.run(
            n.id, i + 1, `Cam ${i + 1} (${az}°)`,
            az, CAM_SPEC.tilt, CAM_SPEC.fov_h, CAM_SPEC.fov_v, CAM_SPEC.res_x, CAM_SPEC.res_y
          );
        });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // La contrasena se ensena UNA vez, y aparte del resto del log para que se
  // vea. No se vuelve a poder recuperar: si se pierde, se cambia por SQL.
  const inicial = process.env.__RCR_SEED_PASS;
  delete process.env.__RCR_SEED_PASS;
  console.log('[seed] BD inicializada: 6 nodos, 12 camaras');
  console.log('[seed] ==========================================================');
  console.log('[seed]  usuario inicial: admin');
  console.log('[seed]  contrasena:      %s', inicial);
  console.log('[seed]  CAMBIALA en el primer acceso:');
  console.log('[seed]    POST /api/auth/password  {current, next}');
  console.log('[seed] ==========================================================');
  return true;
}

// ---------------------------------------------------------------------
// Retira la contrasena por defecto de una BD que ya existia.
//
// Es idempotente: solo actua si la contrasena SIGUE siendo la conocida, asi
// que no puede dejar a nadie fuera dos veces. Y no deja al operador sin
// acceso: la nueva se imprime en el arranque, y ahora existe
// POST /api/auth/password para cambiarla desde la aplicacion.
//
// Se retira en lugar de solo avisar porque 'rcr' esta escrita en el
// historial de este repositorio: un aviso que hay que atender manana deja el
// agujero abierto esta noche.
// ---------------------------------------------------------------------
const DEFECTO_CONOCIDA = 'rcr';

function retirarPasswordPorDefecto() {
  let cambiadas = 0;
  const users = db.prepare('SELECT id, username, password_hash FROM users').all();
  for (const u of users) {
    let esDefecto = false;
    try {
      esDefecto = bcrypt.compareSync(DEFECTO_CONOCIDA, u.password_hash);
    } catch {
      continue;   // hash ilegible: no es asunto de esta funcion
    }
    if (!esDefecto) continue;
    const nueva = require('crypto').randomBytes(12).toString('base64url');
    db.prepare(
      'UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?'
    ).run(bcrypt.hashSync(nueva, 12), u.id);
    cambiadas++;
    console.log('[seguridad] ====================================================');
    console.log('[seguridad]  La contrasena por defecto de "%s" se ha RETIRADO.', u.username);
    console.log('[seguridad]  Contrasena nueva: %s', nueva);
    console.log('[seguridad]  Cambiala ya:  POST /api/auth/password {current, next}');
    console.log('[seguridad]  (se han cerrado todas las sesiones de ese usuario)');
    console.log('[seguridad] ====================================================');
  }
  return cambiadas;
}

if (require.main === module) {
  ensureSeed();
  retirarPasswordPorDefecto();
  console.log('[seed] hecho');
}

module.exports = { ensureSeed, retirarPasswordPorDefecto };
