-- =====================================================================
-- 001 · Nucleo multi-tenant de la plataforma LoRa
--
-- Sustituye al esquema mono-instalacion de SQLite (server/db.js). Tres
-- decisiones estructurales, y las tres estan aqui porque reconstruir estas
-- tablas una segunda vez sobre datos de clientes reales es lo que no se
-- puede hacer:
--
--   1. IDENTIDAD DEL NODO. El NODE_ID del firmware (1..65534) NO es unico
--      en el mundo: cada red se numera desde 1 (ver flasher/networks.json).
--      Aqui el nodo se identifica por (network_id, node_addr) y ademas
--      lleva un uuid propio. Sin esto, el nodo 1 del segundo cliente se
--      funde con el del primero: su alarma se "deduplica" hasta desaparecer
--      y su foco se proyecta desde el poste del otro. Ninguno de los dos
--      fallos da error en ningun sitio.
--
--   2. AISLAMIENTO POR RLS, NO POR DISCIPLINA. Toda tabla de datos de
--      cliente lleva tenant_id y tiene Row Level Security. El servidor se
--      conecta con un rol sin BYPASSRLS y fija app.tenant_id por
--      transaccion (server/pg.js). Una consulta a la que se le olvide el
--      filtro devuelve CERO filas, no las del vecino.
--
--   3. MODELO GENERICO DESDE EL DIA UNO. La camara termica es un PERFIL de
--      dispositivo, no el esquema. La telemetria se guarda como muestra con
--      payload jsonb en lugar de una columna por magnitud, para que la
--      etapa 2 de la hoja de ruta (duty cycle, solar, bateria/DC, rele) y
--      la 3 (cualquier red LoRa) no obliguen a seguir anadiendo columnas
--      nulas hasta que la tabla sea ilegible.
--
-- Lo especifico de camara termica vive en tablas de extension del perfil
-- (cameras, fire_estimates), no en el nucleo.
-- =====================================================================

-- ---------------------------------------------------------------------
-- PLANO DE CONTROL
--
-- Estas tablas hay que consultarlas ANTES de saber de que cliente
-- hablamos (resolver un login, resolver un token de ingesta), asi que no
-- pueden estar bajo RLS por tenant. Se acceden desde server/pg.js con
-- control(), cuyo nombre existe para que cada uso se vea en la revision.
-- ---------------------------------------------------------------------

CREATE TABLE tenants (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- slug: identificador estable y legible del cliente. Va en la URL de
  -- ingesta que se provisiona en el nodo, asi que cambiarlo obliga a
  -- reprovisionar: se valida estricto y no se cambia a la ligera.
  slug          text        NOT NULL UNIQUE
                            CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name          text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  status        text        NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'suspended', 'archived')),
  plan          text        NOT NULL DEFAULT 'piloto',
  -- Ajustes operativos POR CLIENTE. Antes eran del proceso (.env):
  -- OFFLINE_AFTER_MS era global, y un cliente con nodos solares que
  -- reportan cada 30 min y otro con nodos a red que reportan cada 5 no
  -- pueden compartir umbral sin que uno vea falsos offline y el otro tarde
  -- media hora en enterarse de un nodo caido.
  settings      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  contact_email text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  suspended_at  timestamptz,
  archived_at   timestamptz
);

COMMENT ON TABLE  tenants IS 'Clientes del SaaS. El alta la hace el proveedor (tools/tenant.js).';
COMMENT ON COLUMN tenants.slug IS 'Va en la URL de ingesta provisionada en el nodo: cambiarlo obliga a reprovisionar.';

-- Identidad de las PERSONAS. Global y por email, no por nombre de usuario.
--
-- El esquema anterior tenia users.username UNIQUE global: el segundo
-- cliente no podia tener un usuario 'admin', y el freno de fuerza bruta se
-- indexaba por nombre de usuario, asi que diez intentos fallidos contra el
-- 'admin' de un cliente dejaban sin login al 'admin' de todos los demas.
-- Una denegacion de servicio entre clientes que se dispara sola.
CREATE TABLE users (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email             text        NOT NULL CHECK (position('@' in email) > 1),
  password_hash     text        NOT NULL,
  display_name      text,
  -- Personal del proveedor (el operador de la plataforma). Es el unico privilegio
  -- que cruza clientes, y por eso es una columna aparte y no un valor mas
  -- del rol: un 'admin' de cliente y el operador del SaaS no pueden ser
  -- indistinguibles como lo eran en users.role.
  is_provider_staff boolean     NOT NULL DEFAULT false,
  -- Version de sesion: subirla invalida TODOS los JWT de ese usuario. Se
  -- conserva del esquema anterior porque es lo que convierte el logout y el
  -- cambio de contrasena en revocaciones de verdad.
  token_version     integer     NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  last_login_at     timestamptz,
  disabled_at       timestamptz
);

-- El correo no distingue mayusculas en la practica: si el unico fuera
-- sensible, Admin@x y admin@x serian dos cuentas y el login dependeria de
-- como lo escribio quien lo dio de alta.
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

-- Un usuario puede pertenecer a varios clientes con rol distinto en cada
-- uno: un instalador subcontratado trabaja para tres, y el rol es del
-- vinculo, no de la persona.
CREATE TABLE memberships (
  user_id    uuid        NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  tenant_id  uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role       text        NOT NULL CHECK (role IN ('owner', 'admin', 'operator',
                                                  'installer', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (user_id, tenant_id)
);

CREATE INDEX memberships_tenant_idx ON memberships (tenant_id, role);

COMMENT ON COLUMN memberships.role IS
  'owner: factura y borra el cliente · admin: usuarios y redes · operator: acusa alarmas y '
  'edita fichas · installer: escribe ficha y calibracion desde la app de campo · viewer: solo lectura';

-- Credenciales de ingesta. Antes vivian en .env (INGEST_TOKEN /
-- INGEST_TOKENS), se leian una sola vez al importar auth.js y no resolvian
-- a ningun cliente: dar de alta un cliente obligaba a editar el fichero y
-- REINICIAR el proceso, o sea perder alarmas de todos los demas mientras
-- arranca; y revocar un token robado, lo mismo.
--
-- Se guarda el SHA-256, no el token. Un volcado de esta tabla no permite
-- inyectar alarmas: el token es aleatorio de 32 bytes, no hay diccionario
-- que lo alcance.
CREATE TABLE ingest_credentials (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- network_id se rellena en la migracion 002, cuando ya existe networks.
  network_id   uuid,
  -- Si va relleno, la credencial IDENTIFICA al gateway que la presenta y
  -- la ingesta puede exigir que el gatewayId del cuerpo coincida. Es lo que
  -- permite, mas adelante, exigir identidad para apagar una alarma
  -- (ALARM_CLEAR), que hoy se acepta con el token compartido.
  node_addr    integer     CHECK (node_addr IS NULL OR node_addr BETWEEN 1 AND 65534),
  label        text        NOT NULL,
  -- Primeros caracteres del token en claro: sirven para reconocer la
  -- credencial en el panel y en los logs sin guardar el secreto.
  token_prefix text        NOT NULL,
  token_hash   bytea       NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid        REFERENCES users(id) ON DELETE SET NULL,
  last_used_at timestamptz,
  last_used_ip text,
  revoked_at   timestamptz,
  revoked_by   uuid        REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX ingest_credentials_tenant_idx ON ingest_credentials (tenant_id)
  WHERE revoked_at IS NULL;

-- Auditoria del PROVEEDOR: alta y baja de clientes, emision y revocacion
-- de credenciales, suplantacion de un usuario para dar soporte. Va aparte
-- de la auditoria de cada cliente porque el sujeto es distinto y porque un
-- cliente no debe poder leerla ni borrarla.
CREATE TABLE platform_audit (
  id          bigserial   PRIMARY KEY,
  ts          timestamptz NOT NULL DEFAULT now(),
  event       text        NOT NULL,
  actor_id    uuid        REFERENCES users(id) ON DELETE SET NULL,
  actor_email text,
  tenant_id   uuid        REFERENCES tenants(id) ON DELETE SET NULL,
  ip          text,
  detail      jsonb       NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX platform_audit_ts_idx     ON platform_audit (ts DESC);
CREATE INDEX platform_audit_tenant_idx ON platform_audit (tenant_id, ts DESC);

-- ---------------------------------------------------------------------
-- PLANO DE TENANT
--
-- A partir de aqui, todas las tablas llevan tenant_id y quedan bajo RLS al
-- final del fichero. El codigo de aplicacion no escribe WHERE tenant_id:
-- lo pone Postgres.
-- ---------------------------------------------------------------------

-- Emplazamiento fisico del cliente: un monte, un polígono, una finca. Un
-- cliente puede tener varios, y una red puede cubrir uno o varios.
CREATE TABLE sites (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  notes      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

-- La RED LoRa. Es el mismo concepto que el flasher llama "network"
-- (flasher/networks.json: id, name, clave de malla, token de ingesta, lista
-- de nodos). Hasta ahora habia dos fuentes de verdad y ninguna mandaba;
-- desde aqui manda esta, y el slug es el que usa el flasher.
--
-- Es tambien el ambito de unicidad del NODE_ID: dos redes del MISMO cliente
-- pueden tener las dos un nodo 1, igual que dos clientes.
CREATE TABLE networks (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  site_id          uuid        REFERENCES sites(id) ON DELETE SET NULL,
  slug             text        NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,38}$'),
  name             text        NOT NULL,
  -- kind abre la etapa 3 de la hoja de ruta sin tocar el esquema:
  -- rcr-mesh es la malla propietaria actual; lorawan entraria por un
  -- servidor de red de terceros; generic es cualquier otro payload.
  kind             text        NOT NULL DEFAULT 'rcr-mesh'
                                CHECK (kind IN ('rcr-mesh', 'lorawan', 'generic')),
  protocol_version integer,
  region           text        NOT NULL DEFAULT 'EU868',
  settings         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  archived_at      timestamptz,
  UNIQUE (tenant_id, slug),
  -- Necesario para que las tablas hijas puedan declarar una FK COMPUESTA
  -- (tenant_id, network_id): asi el motor garantiza que un nodo no puede
  -- colgar de la red de otro cliente. Es la clase de fila que produce el
  -- fallo de geolocalizacion silencioso.
  UNIQUE (tenant_id, id)
);

-- Perfil de dispositivo: que ES un nodo y que sabe hacer.
--
-- Aqui es donde la camara termica deja de ser el esquema y pasa a ser un
-- caso. tenant_id NULL = perfil del catalogo del proveedor, visible para
-- todos los clientes; con tenant_id = perfil propio de un cliente.
CREATE TABLE device_profiles (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        REFERENCES tenants(id) ON DELETE CASCADE,
  slug             text        NOT NULL,
  name             text        NOT NULL,
  -- Que decodificador de payload aplica la ingesta. 'rcr-v3' es el actual
  -- (include/mesh_frame.h). Anadir un tipo de red = anadir un decodificador,
  -- no una rama mas en el if de ingest.js.
  decoder          text        NOT NULL DEFAULT 'rcr-v3',
  -- Capacidades declaradas: ['fire-alarm','telemetry','relay','solar','duty-cycle'].
  -- El panel dibuja lo que el perfil declara, en lugar de asumir que todo
  -- nodo con role=0 tiene cuatro camaras.
  capabilities     jsonb       NOT NULL DEFAULT '[]'::jsonb,
  -- Definicion de las magnitudes: unidad, rango valido, umbral de aviso.
  -- Los umbrales pertenecen al TIPO de nodo, no al cliente: un nodo solar y
  -- uno a red no comparten "bateria baja".
  metrics          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  offline_after_ms integer     CHECK (offline_after_ms IS NULL OR offline_after_ms > 0),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Un slug por ambito: unico entre los globales, y unico dentro de cada
-- cliente. Dos indices parciales porque en SQL un UNIQUE con NULL no
-- restringe (todos los NULL son distintos entre si).
CREATE UNIQUE INDEX device_profiles_global_slug ON device_profiles (slug)
  WHERE tenant_id IS NULL;
CREATE UNIQUE INDEX device_profiles_tenant_slug ON device_profiles (tenant_id, slug)
  WHERE tenant_id IS NOT NULL;

-- El NODO. Identidad compuesta: uuid propio para las referencias internas y
-- las URLs, y (network_id, node_addr) para lo que dice la radio.
CREATE TABLE nodes (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL,
  network_id   uuid        NOT NULL,
  -- El NODE_ID compilado en el firmware. Unico dentro de su red, no en el
  -- mundo: por eso no es la clave primaria, como lo era en SQLite.
  node_addr    integer     NOT NULL CHECK (node_addr BETWEEN 1 AND 65534),
  profile_id   uuid        REFERENCES device_profiles(id) ON DELETE SET NULL,
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  -- Papel en la malla. Antes era un entero del firmware (0/1/2) y habia que
  -- saberse la tabla de memoria para leer una consulta.
  role         text        NOT NULL CHECK (role IN ('sensor', 'repeater', 'router')),
  lat          double precision CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
  lon          double precision CHECK (lon IS NULL OR lon BETWEEN -180 AND 180),
  alt_m        real        NOT NULL DEFAULT 0,
  tower_m      real        NOT NULL DEFAULT 10,
  notes        text,
  status       text        NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'maintenance', 'retired')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, node_addr),
  -- Y esta es la que impide de raiz la fila cruzada entre clientes.
  FOREIGN KEY (tenant_id, network_id) REFERENCES networks (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, id)
);

CREATE INDEX nodes_tenant_idx ON nodes (tenant_id, network_id, node_addr);

COMMENT ON COLUMN nodes.node_addr IS
  'NODE_ID del firmware (1..65534). Unico por red, NO en el mundo: cada red se numera desde 1.';

-- Estado ultimo conocido. Separado de la serie temporal a proposito: el
-- panel pregunta "como esta ahora" cientos de veces al dia y eso no puede
-- ser un ORDER BY ts DESC sobre el historico entero.
--
-- Los campos concretos de cada perfil van en state (jsonb). Solo se
-- promueven a columna los que consulta TODO perfil: cuando se le vio, con
-- que bateria, por donde entro.
CREATE TABLE node_state (
  node_id          uuid        PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  tenant_id        uuid        NOT NULL,
  last_seen        timestamptz,
  last_telemetry   timestamptz,
  battery_pct      integer     CHECK (battery_pct IS NULL OR battery_pct BETWEEN 0 AND 100),
  last_rssi_dbm    real,
  gateway_addr     integer,
  last_msg_id      bigint,
  -- Aire restante en la ventana de una hora. No es un detalle de camara:
  -- es del duty cycle legal de la radio, o sea de CUALQUIER nodo LoRa. Un
  -- nodo a cero solo emitira emergencias, y el panel tiene que distinguir
  -- "nodo callado" de "nodo sin presupuesto".
  duty_remaining_s integer,
  duty_permille    integer,
  state            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, node_id) REFERENCES nodes (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX node_state_tenant_seen_idx ON node_state (tenant_id, last_seen DESC);

-- Serie temporal de telemetria. UNA FILA POR MENSAJE, no una por magnitud.
--
-- Con telemetria cada 5 min son 288 filas por nodo y dia: una red de seis
-- nodos son 1.700 filas diarias, y cinco clientes con dos redes cada uno no
-- llegan a 20.000. Eso cabe de sobra en una tabla normal con indice BRIN
-- sobre el tiempo. La alternativa (tabla estrecha metrica-valor) multiplica
-- por diez el numero de filas para consultarse igual de bien a esta escala.
--
-- CUANDO PARTICIONAR: a partir de ~50 millones de filas, o cuando la
-- retencion exija borrar por rango (un DELETE masivo mensual es mucho mas
-- caro que un DROP de particion). Es un cambio local a esta tabla.
-- Se PARTICIONA POR MES desde el dia uno, con los datos aun vacios. No es
-- por rendimiento: es porque convertir una tabla ya poblada en particionada
-- es exactamente la reconstruccion sobre datos de clientes reales que la
-- cabecera de esta migracion dice que no se puede hacer. La retencion pasa
-- de un DELETE masivo mensual (caro, y con vacuum detras) a un DROP de
-- particion (instantaneo).
CREATE TABLE telemetry_samples (
  id           bigserial,
  tenant_id    uuid        NOT NULL,
  node_id      uuid        NOT NULL,
  ts           timestamptz NOT NULL DEFAULT now(),
  gateway_addr integer,
  rssi         real,
  snr          real,
  -- El payload YA DECODIFICADO por el perfil. Sin esto, la etapa 2 de la
  -- hoja de ruta obliga a anadir una columna por magnitud (tension del
  -- panel, corriente de carga, estado del rele, contador de ciclos...) y
  -- todas nulas para los perfiles que no las tienen.
  payload      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  -- La clave de una tabla particionada tiene que incluir la columna de
  -- particion.
  PRIMARY KEY (id, ts),
  FOREIGN KEY (tenant_id, node_id) REFERENCES nodes (tenant_id, id) ON DELETE CASCADE
) PARTITION BY RANGE (ts);

CREATE INDEX telemetry_node_ts_idx ON telemetry_samples (tenant_id, node_id, ts DESC);

-- Crea las particiones mensuales que falten. La llama esta migracion para
-- abrir una ventana amplia, y despues tools/retencion.js para ir estirandola.
CREATE OR REPLACE FUNCTION crear_particiones_mes(tabla text, desde date, meses int)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  i int;
  ini date;
  fin date;
  nombre text;
  creadas int := 0;
BEGIN
  FOR i IN 0 .. meses - 1 LOOP
    ini := date_trunc('month', desde)::date + (i || ' months')::interval;
    fin := ini + interval '1 month';
    nombre := format('%s_%s', tabla, to_char(ini, 'YYYYMM'));
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = nombre) THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
                     nombre, tabla, ini, fin);
      creadas := creadas + 1;
    END IF;
  END LOOP;
  RETURN creadas;
END $$;

COMMENT ON FUNCTION crear_particiones_mes(text, date, int) IS
  'Crea particiones mensuales que falten. Idempotente. La usa tools/retencion.js.';

-- Particion por defecto: una muestra que caiga fuera de las particiones
-- creadas NO puede fallar. Si el trabajo de mantenimiento se olvida un mes,
-- el peor caso tiene que ser "esta en el cajon de sastre", no "se perdio la
-- telemetria". tools/retencion.js avisa si el cajon tiene filas.
CREATE TABLE telemetry_samples_default PARTITION OF telemetry_samples DEFAULT;

SELECT crear_particiones_mes('telemetry_samples',
                             (date_trunc('month', now()) - interval '1 month')::date, 15);

-- EVENTOS. Generico: una alarma de incendio es un evento, y tambien lo son
-- un sabotaje, una bateria por debajo del umbral o un rele que ha saltado.
--
-- La deduplicacion sigue siendo la de la PoC y por el mismo motivo: los dos
-- routers suben el mismo evento fisico y aqui debe quedar UNA fila. Lo que
-- cambia es la clave: antes era (origin_id, event_id) global, o sea que la
-- alarma del nodo 1 del segundo cliente se fusionaba con la del primero y
-- desaparecia de su panel sin dar error.
CREATE TABLE events (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid        NOT NULL,
  node_id         uuid        NOT NULL,
  -- eventId del payload: un contador POR NODO en el firmware.
  source_event_id bigint      NOT NULL,
  -- VENTANA DE DEDUPLICACION. eventId es un uint16 y el firmware lo devuelve
  -- a 1 al desbordar (reserveEventBlock, ID_WRAP en src/main.cpp). Sin esta
  -- columna, un evento NUEVO haria UPDATE sobre uno viejo que reutiliza el
  -- numero: una alarma sobreescribiendo otra en silencio. Con la etapa 2 de
  -- la hoja de ruta (rele, entradas digitales) un nodo a un evento por
  -- minuto agota los 65.535 ids en unas seis semanas, asi que no es teorico.
  --
  -- La calcula el SERVIDOR como floor(recepcion / 30 dias), no el nodo: asi
  -- no hay que tocar el contrato JSON (docs/platform-api.md) ni el firmware.
  -- Las dos entregas del mismo evento fisico llegan con segundos de
  -- diferencia, asi que caen en la misma ventana. Si una cae justo en el
  -- cambio de ventana, el resultado es una alerta DUPLICADA, que es un fallo
  -- visible y trivial; lo que no puede pasar es perder una.
  dedup_epoch     integer     NOT NULL DEFAULT 0,
  kind            text        NOT NULL,
  severity        text        NOT NULL DEFAULT 'critical'
                               CHECK (severity IN ('critical', 'warning', 'info')),
  status          text        NOT NULL DEFAULT 'active'
                               CHECK (status IN ('active', 'acknowledged', 'cleared')),
  -- ALARM_FLAG_SIMULATED: evento de prueba, NO avisar a emergencias.
  simulated       boolean     NOT NULL DEFAULT false,
  flags           integer     NOT NULL DEFAULT 0,
  first_seen      timestamptz NOT NULL DEFAULT now(),
  last_seen       timestamptz NOT NULL DEFAULT now(),
  -- Cuantas entregas del mismo evento fisico (routers + reintentos) y por
  -- que gateways entro.
  deliveries      integer     NOT NULL DEFAULT 1,
  gateways        integer[]   NOT NULL DEFAULT '{}',
  hops            integer,
  rssi            real,
  snr             real,
  duty_remaining_s integer,
  payload         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  acked_by        uuid        REFERENCES users(id) ON DELETE SET NULL,
  acked_at        timestamptz,
  cleared_at      timestamptz,
  UNIQUE (node_id, source_event_id, dedup_epoch),
  FOREIGN KEY (tenant_id, node_id) REFERENCES nodes (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, id)
);

-- El panel pide "las activas de este cliente, lo mas reciente primero"
-- cada pocos segundos y por cada navegador abierto. Con tenant_id de cabeza
-- el coste depende del tamano del cliente, no del numero de clientes.
CREATE INDEX events_tenant_activos_idx ON events (tenant_id, last_seen DESC)
  WHERE status = 'active';
CREATE INDEX events_tenant_hist_idx    ON events (tenant_id, last_seen DESC);
CREATE INDEX events_node_idx           ON events (node_id, last_seen DESC);

-- Extension del perfil "camara termica": la estimacion optica del foco.
--
-- Esto NO va en events porque no significa nada para un nodo solar o un
-- rele. Es una tabla 1-a-1 con el evento, y quien no la tiene simplemente
-- no la consulta.
CREATE TABLE fire_estimates (
  event_id          uuid        PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  tenant_id         uuid        NOT NULL,
  camera_id         integer,
  alarm_type        integer,
  pixel_x           integer,
  pixel_y           integer,
  max_temp_c        real,
  fire_lat          double precision,
  fire_lon          double precision,
  fire_dist_m       double precision,
  fire_bearing      double precision,
  fire_unc_m        double precision,
  -- Version de la calibracion con la que se estimo. Una alerta historica
  -- con calib_version distinta de la actual ya no es comparable: la camara
  -- se recoloco.
  calib_version     integer,
  -- Sin pixel real (alarma nacida del contacto seco) la posicion se estima
  -- con el eje optico y la incertidumbre se abre a +-FOV/2. Tratar el pixel
  -- 0,0 como dato real apuntaria a la esquina superior izquierda del
  -- encuadre, que es un error de cientos de metros.
  optical_axis_only boolean     NOT NULL DEFAULT false,
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, id) ON DELETE CASCADE
);

-- Calibracion optica de cada camara termica del poste. Extension del mismo
-- perfil. Antes era una tabla de primer nivel con UNIQUE(node_id,camera_id),
-- que colisionaba entre clientes igual que nodes.id.
CREATE TABLE cameras (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL,
  node_id       uuid        NOT NULL,
  -- cameraId del payload RCR (1..4).
  camera_id     integer     NOT NULL CHECK (camera_id BETWEEN 1 AND 4),
  label         text,
  azimuth_deg   double precision NOT NULL CHECK (azimuth_deg >= 0 AND azimuth_deg < 360),
  tilt_deg      double precision NOT NULL DEFAULT 4 CHECK (tilt_deg BETWEEN -90 AND 90),
  fov_h_deg     double precision NOT NULL CHECK (fov_h_deg > 0 AND fov_h_deg <= 180),
  fov_v_deg     double precision NOT NULL CHECK (fov_v_deg > 0 AND fov_v_deg <= 180),
  res_x         integer     NOT NULL CHECK (res_x BETWEEN 1 AND 4096),
  res_y         integer     NOT NULL CHECK (res_y BETWEEN 1 AND 4096),
  ground_alt_m  real,
  calib_version integer     NOT NULL DEFAULT 1,
  calibrated_at timestamptz,
  UNIQUE (node_id, camera_id),
  FOREIGN KEY (tenant_id, node_id) REFERENCES nodes (tenant_id, id) ON DELETE CASCADE
);

-- Auditoria cruda de la radio. Ahora con tenant_id, que se resuelve del
-- token ANTES de escribir la fila: en el esquema anterior el log se
-- escribia antes de comprobar si el nodo existia, asi que un token valido
-- de un cliente podia dejar filas con ids de nodo de otro.
--
-- ESTA TABLA NO SE PARTICIONA, a diferencia de telemetry_samples, y es una
-- decision de disponibilidad: aqui se escribe en CADA mensaje, incluidas las
-- alarmas de incendio. Con particiones por rango, un mes sin particion creada
-- haria fallar el INSERT y con el toda la transaccion del mensaje: el router
-- recibiria 503 y reintentaria en bucle. La particion DEFAULT lo evita, pero
-- entonces impide adjuntar despues la particion de ese mes. En el camino
-- critico de una alarma no se acepta ese riesgo por ahorrar un DELETE: la
-- retencion se hace por DELETE acotado (tools/retencion.js), que a este
-- volumen cuesta milisegundos.
CREATE TABLE uplink_log (
  id            bigserial   PRIMARY KEY,
  tenant_id     uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  network_id    uuid,
  received_at   timestamptz NOT NULL DEFAULT now(),
  node_addr     integer,
  gateway_addr  integer,
  msg_type      integer,
  msg_id        bigint,
  transport     text        NOT NULL DEFAULT 'http'
                             CHECK (transport IN ('http', 'mqtt', 'sim')),
  accepted      boolean     NOT NULL DEFAULT true,
  reject_reason text,
  body          jsonb
);

CREATE INDEX uplink_tenant_ts_idx   ON uplink_log (tenant_id, received_at DESC);
CREATE INDEX uplink_tenant_node_idx ON uplink_log (tenant_id, node_addr, received_at DESC);

-- Auditoria de acciones de PERSONAS dentro de un cliente. Es la heredera de
-- security_log, que era global: en un SaaS, el registro de accesos de un
-- cliente no puede estar en la misma vista que el de otro.
CREATE TABLE audit_log (
  id          bigserial   PRIMARY KEY,
  tenant_id   uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ts          timestamptz NOT NULL DEFAULT now(),
  event       text        NOT NULL,
  actor_id    uuid        REFERENCES users(id) ON DELETE SET NULL,
  actor_email text,
  ip          text,
  detail      jsonb       NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX audit_log_tenant_ts_idx ON audit_log (tenant_id, ts DESC);

-- Contadores de uso: la base de la facturacion y de las cuotas. No es una
-- pasarela de pago, es el CONTADOR, que es lo que no se puede reconstruir
-- despues. Se agrega por dia porque es el grano al que se factura y al que
-- se detecta un cliente que se desmadra.
CREATE TABLE usage_daily (
  tenant_id    uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day          date        NOT NULL,
  uplinks      bigint      NOT NULL DEFAULT 0,
  events_new   bigint      NOT NULL DEFAULT 0,
  rejected     bigint      NOT NULL DEFAULT 0,
  active_nodes integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day)
);

-- ---------------------------------------------------------------------
-- ROW LEVEL SECURITY
--
-- current_setting('app.tenant_id', true) devuelve NULL si nadie lo ha
-- fijado (el segundo argumento es "no falles si no existe"). NULLIF cubre
-- la cadena vacia, que en otro caso reventaria al convertirla a uuid.
-- Resultado: sin contexto de tenant la politica no encaja y la consulta
-- devuelve cero filas. El modo de fallo por defecto es no ver nada.
--
-- El rol de aplicacion NO es dueno de estas tablas y no tiene BYPASSRLS
-- (tools/pg-bootstrap.js lo garantiza y server/pg.js lo comprueba al
-- arrancar), asi que las politicas se le aplican de verdad.
-- ---------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app_tenant() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

COMMENT ON FUNCTION app_tenant() IS
  'Tenant activo en la transaccion, fijado por server/pg.js withTenant(). NULL = sin contexto.';

-- ---------------------------------------------------------------------
-- Plano de control bajo RLS "con contexto o sin el".
--
-- Estas tres tablas hay que leerlas sin saber todavia de que cliente
-- hablamos (resolver un login por correo, resolver un token de ingesta),
-- asi que no pueden exigir contexto. Pero tampoco deben quedar abiertas
-- desde DENTRO de una peticion de cliente: la lista de clientes y la de
-- usuarios de la competencia es informacion comercial.
--
-- De ahi el patron "app_tenant() IS NULL OR ...": sin contexto (control(),
-- que ya es explicitamente el plano de control) se ve todo; con contexto de
-- cliente se ve solo lo suyo. Un SELECT * FROM users escrito por descuido
-- en una ruta de panel devuelve los usuarios de ESE cliente, no los del
-- SaaS entero.
-- ---------------------------------------------------------------------

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenants_ambito ON tenants FOR SELECT
  USING (app_tenant() IS NULL OR id = app_tenant());
-- Crear, suspender o archivar un cliente es del proveedor: solo desde el
-- plano de control. Desde dentro de un cliente no se puede ni con su uuid.
CREATE POLICY tenants_gestion ON tenants FOR ALL
  USING (app_tenant() IS NULL) WITH CHECK (app_tenant() IS NULL);

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY memberships_ambito ON memberships FOR ALL
  USING (app_tenant() IS NULL OR tenant_id = app_tenant())
  WITH CHECK (app_tenant() IS NULL OR tenant_id = app_tenant());

-- Un usuario es visible dentro de un cliente si tiene membresia en el. La
-- subconsulta se resuelve con la politica de memberships ya aplicada, que
-- no referencia users: no hay recursion.
--
-- Crear un usuario es, por tanto, del plano de control: recien creado no
-- tiene membresia y no pasaria el WITH CHECK. Es lo correcto para un alta
-- gestionada por el proveedor y para las invitaciones.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_ambito ON users FOR ALL
  USING (app_tenant() IS NULL
         OR id IN (SELECT user_id FROM memberships WHERE tenant_id = app_tenant()))
  WITH CHECK (app_tenant() IS NULL
         OR id IN (SELECT user_id FROM memberships WHERE tenant_id = app_tenant()));

ALTER TABLE ingest_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY ingest_credentials_ambito ON ingest_credentials FOR ALL
  USING (app_tenant() IS NULL OR tenant_id = app_tenant())
  WITH CHECK (app_tenant() IS NULL OR tenant_id = app_tenant());

-- Auditoria del proveedor: nunca visible desde dentro de un cliente.
ALTER TABLE platform_audit ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_audit_solo_proveedor ON platform_audit FOR ALL
  USING (app_tenant() IS NULL) WITH CHECK (app_tenant() IS NULL);

-- Tablas de datos de cliente: politica completa, misma expresion en USING
-- (lo que se puede leer/afectar) y en WITH CHECK (lo que se puede escribir).
-- Sin WITH CHECK, una fila se podria INSERTAR con el tenant_id de otro.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sites', 'networks', 'nodes', 'node_state',
                           'telemetry_samples', 'events', 'fire_estimates',
                           'cameras', 'uplink_log', 'audit_log', 'usage_daily']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    -- FORCE: las politicas se aplican TAMBIEN al dueno de la tabla. Sin esto,
    -- todo el peso del aislamiento recae en que nadie conecte el servidor con
    -- el rol dueno, y eso hoy lo sostiene un unico process.exit(1) al
    -- arrancar (server/pg.js). Con FORCE, incluso ese error de configuracion
    -- deja de poder leer datos cruzados.
    --
    -- Se aplica solo a estas tablas, no a device_profiles ni al plano de
    -- control: las migraciones (que corren como dueno) insertan el catalogo
    -- global de perfiles con tenant_id NULL, y con FORCE la politica de
    -- escritura lo rechazaria.
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = app_tenant()) '
      'WITH CHECK (tenant_id = app_tenant())', t || '_tenant', t);
  END LOOP;
END $$;

-- Los perfiles del catalogo del proveedor (tenant_id NULL) los ve todo el
-- mundo; los propios, solo su dueno. Escribir, solo los propios: un cliente
-- no puede alterar el catalogo comun.
ALTER TABLE device_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY device_profiles_lectura ON device_profiles FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = app_tenant());
CREATE POLICY device_profiles_escritura ON device_profiles FOR ALL
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

-- ---------------------------------------------------------------------
-- Permisos del rol de aplicacion.
--
-- tools/pg-bootstrap.js deja ALTER DEFAULT PRIVILEGES puesto, asi que esto
-- es redundante en un despliegue limpio. Se hace explicito igual porque una
-- migracion que asume permisos heredados falla en el sitio equivocado: en
-- produccion, al servir la primera peticion, y no aqui.
-- ---------------------------------------------------------------------
DO $$
DECLARE rol text := current_setting('app.bootstrap_role', true);
BEGIN
  IF rol IS NULL OR rol = '' THEN rol := 'rcr_app'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', rol);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', rol);
    EXECUTE format('GRANT EXECUTE ON FUNCTION app_tenant() TO %I', rol);
  ELSE
    RAISE NOTICE 'El rol de aplicacion % no existe: ejecuta tools/pg-bootstrap.js', rol;
  END IF;
END $$;
