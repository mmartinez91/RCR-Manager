'use strict';
// =====================================================================
// RCR - Capa de datos con node:sqlite (SQLite embebido en
// Node.js >= 22.5: cero dependencias nativas, nada que compilar).
// Requiere Node 22+ (emite un ExperimentalWarning al arrancar, inocuo).
// =====================================================================
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

// Directorio de datos configurable. Por defecto platform/data, pero se puede
// apuntar a otro sitio con RCR_DATA_DIR: es lo que permite arrancar el
// servidor contra una COPIA de la base de datos para probar un cambio sin
// escribir en la de verdad, que en este proyecto suele estar viva.
const DATA_DIR = process.env.RCR_DATA_DIR
  ? path.resolve(process.env.RCR_DATA_DIR)
  : path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'rcr.db'));
db.exec('PRAGMA journal_mode = WAL');

// ---------------------------------------------------------------------
// Adaptador: las consultas usan parametros con nombre "@campo" y los
// objetos que pasamos llevan las claves "a pelo" (sin @). node:sqlite
// exige la clave con el prefijo, asi que lo anyadimos aqui de forma
// transparente.
// ---------------------------------------------------------------------
function mapArgs(args) {
  if (args.length === 1 && args[0] !== null && typeof args[0] === 'object') {
    const mapped = {};
    for (const [k, v] of Object.entries(args[0])) {
      mapped[/^[a-zA-Z_]/.test(k) ? '@' + k : k] = v === undefined ? null : v;
    }
    return [mapped];
  }
  return args.map((v) => (v === undefined ? null : v));
}

const rawPrepare = db.prepare.bind(db);
db.prepare = (sql) => {
  const stmt = rawPrepare(sql);
  return {
    run: (...args) => stmt.run(...mapArgs(args)),
    get: (...args) => stmt.get(...mapArgs(args)),
    all: (...args) => stmt.all(...mapArgs(args)),
  };
};

db.exec(`
-- Usuarios de la plataforma
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'viewer',  -- admin | operator | viewer
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Registro estatico de los nodos desplegados (los 6 de la PoC)
CREATE TABLE IF NOT EXISTS nodes (
  id       INTEGER PRIMARY KEY,          -- NODE_ID del firmware (1..65534)
  name     TEXT NOT NULL,
  role     INTEGER NOT NULL,             -- 0 camara, 1 repetidor, 2 router
  lat      REAL NOT NULL,
  lon      REAL NOT NULL,
  alt_m    REAL NOT NULL DEFAULT 0,      -- altitud del terreno en el poste (msnm)
  tower_m  REAL NOT NULL DEFAULT 10,     -- altura de la camara sobre el suelo
  notes    TEXT
);

-- Calibracion de cada camara termica (necesaria para estimar el foco)
CREATE TABLE IF NOT EXISTS cameras (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id       INTEGER NOT NULL REFERENCES nodes(id),
  camera_id     INTEGER NOT NULL,        -- 1..4, cameraId del payload RCR
  label         TEXT,
  azimuth_deg   REAL NOT NULL,           -- rumbo del centro de imagen (0=N, 90=E)
  tilt_deg      REAL NOT NULL DEFAULT 4, -- depresion bajo el horizonte (+ = mira abajo)
  fov_h_deg     REAL NOT NULL,
  fov_v_deg     REAL NOT NULL,
  res_x         INTEGER NOT NULL,
  res_y         INTEGER NOT NULL,
  ground_alt_m  REAL,                    -- altitud media del terreno visto (NULL = alt_m del nodo)
  calib_version INTEGER NOT NULL DEFAULT 1, -- version de la calibracion (subir al recolocar la camara)
  calibrated_at TEXT,                    -- cuando se calibro por ultima vez
  UNIQUE(node_id, camera_id)
);

-- Ultimo estado conocido por nodo (se actualiza con telemetria y mensajes)
CREATE TABLE IF NOT EXISTS node_status (
  node_id            INTEGER PRIMARY KEY REFERENCES nodes(id),
  last_seen          TEXT,               -- cualquier mensaje recibido
  last_telemetry     TEXT,
  battery_pct        INTEGER,
  battery_mv         INTEGER,
  camera_online_mask INTEGER,
  camera_alarm_mask  INTEGER,
  last_rssi_dbm      REAL,
  uptime_min         INTEGER,
  rx_count           INTEGER,
  duty_permille      INTEGER,
  reset_reason       INTEGER,
  gateway_id         INTEGER,            -- router por el que entro el ultimo mensaje
  last_msg_id        INTEGER
);

-- Alertas de incendio. Deduplicacion de plataforma por (origin_id, event_id):
-- los dos routers suben el mismo evento y aqui debe quedar UNA sola fila.
CREATE TABLE IF NOT EXISTS alerts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  origin_id    INTEGER NOT NULL,         -- nodo que genero la alarma
  event_id     INTEGER NOT NULL,         -- eventId del payload RCR
  camera_id    INTEGER,
  alarm_type   INTEGER,                  -- 1 fuego, 2 temp alta, 3 sabotaje, 4 prueba
  pixel_x      INTEGER,
  pixel_y      INTEGER,
  max_temp_c   REAL,
  battery_pct  INTEGER,
  flags        INTEGER,
  status       TEXT NOT NULL DEFAULT 'active',  -- active | cleared | acknowledged
  simulated    INTEGER NOT NULL DEFAULT 0,      -- ALARM_FLAG_SIMULATED: no avisar a emergencias
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  deliveries   INTEGER NOT NULL DEFAULT 1,      -- cuantas veces ha llegado (routers+reintentos)
  gateways     TEXT NOT NULL DEFAULT '[]',      -- JSON: ids de router que lo han subido
  hops         INTEGER,
  rssi         REAL,
  snr          REAL,
  -- Estimacion de la posicion del foco (NULL si no calculable)
  fire_lat     REAL,
  fire_lon     REAL,
  fire_dist_m  REAL,
  fire_bearing REAL,
  fire_unc_m   REAL,
  calib_version INTEGER,                 -- version de calibracion usada en la estimacion
  UNIQUE(origin_id, event_id)
);

-- Auditoria cruda de todo lo que suben los routers
CREATE TABLE IF NOT EXISTS uplink_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  gateway_id  INTEGER,
  msg_type    INTEGER,
  origin_id   INTEGER,
  msg_id      INTEGER,
  body        TEXT
);

CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);
CREATE INDEX IF NOT EXISTS idx_uplink_time   ON uplink_log(received_at);
`);

// ---------------------------------------------------------------------
// Migraciones ligeras para bases de datos creadas por versiones
// anteriores de la plataforma (CREATE TABLE IF NOT EXISTS no las toca)
// ---------------------------------------------------------------------
function ensureColumn(table, column, ddl) {
  const cols = rawPrepare(`PRAGMA table_info(${table})`)
    .all()
    .map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    console.log(`[db] migracion: columna ${table}.${column} anyadida`);
  }
}
ensureColumn('cameras', 'calib_version', 'calib_version INTEGER NOT NULL DEFAULT 1');
ensureColumn('cameras', 'calibrated_at', 'calibrated_at TEXT');
ensureColumn('alerts', 'calib_version', 'calib_version INTEGER');
// Aire restante del nodo (segundos en la ventana de una hora). Permite ver en
// el panel si un nodo ya solo puede emitir emergencias.
ensureColumn('node_status', 'duty_remaining_s', 'duty_remaining_s INTEGER');
ensureColumn('alerts', 'duty_remaining_s', 'duty_remaining_s INTEGER');
// Interfaz de configuracion abierta en el nodo. Se guarda para poder
// alarmar: un nodo con el AP abierto sin intervencion programada es la
// unica senal de que alguien ha abierto la puerta de un poste desde el aire.
ensureColumn('node_status', 'access_iface', 'access_iface INTEGER');
ensureColumn('node_status', 'access_left_min', 'access_left_min INTEGER');

// Version de sesion por usuario. Va como claim en el JWT y se comprueba en
// cada peticion: subirla invalida TODAS las sesiones de ese usuario. Sin esto,
// un JWT robado seguia valiendo 12 h aunque la victima cerrase sesion o
// cambiase la contrasena.
ensureColumn('users', 'token_version', 'token_version INTEGER NOT NULL DEFAULT 1');

// Auditoria de eventos de seguridad. Separada de uplink_log, que registra
// mensajes de radio: aqui van las acciones de PERSONAS. Sin esto, una fuerza
// bruta o un abuso de privilegios no deja ninguna traza atribuible.
db.exec(`
CREATE TABLE IF NOT EXISTS security_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       TEXT NOT NULL,
  event    TEXT NOT NULL,
  username TEXT,
  ip       TEXT,
  detail   TEXT
);
CREATE INDEX IF NOT EXISTS idx_seclog_ts ON security_log(ts);
`);

module.exports = db;
