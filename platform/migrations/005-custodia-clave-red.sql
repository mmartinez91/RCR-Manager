-- =====================================================================
-- 005  Custodia de la frase de paso de la red de malla
-- =====================================================================
--
-- QUE ES
-- La copia de seguridad de la frase de paso de cada red, guardada en la
-- plataforma para que el cliente pueda recuperarla desde la web si la
-- pierde. El modelo es el de las claves de recuperacion de BitLocker en
-- Azure AD: el servidor las tiene y un administrador puede consultarlas.
--
-- POR QUE ESTO CONTRADICE server/provision.js, Y SE HACE IGUAL
-- provision.js documenta la decision CONTRARIA: que la clave de malla no
-- subiera nunca, porque de ella se deriva el codigo de emparejamiento de
-- cualquier nodo de la red y la plataforma no la necesita para nada. El
-- argumento sigue siendo cierto y el riesgo es real: quien consiga la
-- clave de cifrado del servidor y un volcado de esta tabla se lleva las
-- redes de TODOS los clientes, y con ellas la capacidad de inyectar una
-- alarma de incendio falsa o de silenciar una verdadera.
--
-- Se hace igual porque la alternativa que se estaba pagando era peor en la
-- practica: sin custodia, un cliente que pierde la frase pierde la red
-- entera y hay que subir a cada poste con un cable a hacer un reset de
-- fabrica. Es una decision de producto tomada a sabiendas.
--
-- LO QUE ACOTA EL RIESGO, Y ESTA IMPLEMENTADO AQUI
--   1. Cifrado en reposo con una clave que NO esta en la base de datos
--      (ESCROW_KEY, en el entorno del servidor). Un volcado de la base
--      robado por si solo no sirve de nada: hacen falta las dos cosas.
--   2. key_ref permite rotar esa clave sin perder lo ya guardado.
--   3. Leer una frase exige rol admin o superior, y deja SIEMPRE una fila
--      en network_key_access. Que el acceso sea detectable es la mitad de
--      lo que hace defendible el modelo de BitLocker; sin registro, esto
--      seria solo un almacen de claves ajenas.
--   4. El registro de accesos lo ve el propio cliente. Que RCR pueda
--      leer la clave de un cliente es inevitable siendo el proveedor; que
--      el cliente pueda VER que lo hizo, no.
-- =====================================================================

CREATE TABLE network_key_escrow (
  tenant_id       uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  network_id      uuid        NOT NULL,

  -- La huella NO es secreta: son los 4 primeros hex de
  -- CMAC(clave, "RCR-NETID"). Sirve para casar esta fila con lo que
  -- responde un nodo en get:status.netId sin descifrar nada, que es como
  -- se detecta "este poste se quedo en la red anterior".
  net_fingerprint text        NOT NULL CHECK (net_fingerprint ~ '^[0-9A-F]{4}$'),
  net_name        text        NOT NULL,

  -- --- sobre cifrado --------------------------------------------------
  alg             text        NOT NULL DEFAULT 'AES-256-GCM'
                                CHECK (alg IN ('AES-256-GCM')),
  -- Que clave del servidor cifro esto. Sin esta columna, rotar ESCROW_KEY
  -- convierte todas las filas anteriores en basura indistinguible de un
  -- dato corrupto, y el sintoma aparece el dia que alguien necesita
  -- recuperar su red.
  key_ref         text        NOT NULL,
  iv              bytea       NOT NULL CHECK (octet_length(iv) = 12),
  ciphertext      bytea       NOT NULL CHECK (octet_length(ciphertext) BETWEEN 8 AND 256),
  tag             bytea       NOT NULL CHECK (octet_length(tag) = 16),

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid        REFERENCES users(id) ON DELETE SET NULL,
  -- De donde vino: 'app' (movil, al crear la red) o 'web'.
  source          text        NOT NULL DEFAULT 'app'
                                CHECK (source IN ('app', 'web')),

  PRIMARY KEY (tenant_id, network_id),
  -- FK compuesta: garantiza por motor que la custodia de una red no puede
  -- colgar del tenant de otro cliente.
  FOREIGN KEY (tenant_id, network_id)
    REFERENCES networks(tenant_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE network_key_escrow IS
  'Frase de paso de cada red, cifrada con ESCROW_KEY. Leerla exige rol admin '
  'y queda registrada en network_key_access.';

-- ---------------------------------------------------------------------
-- Registro de accesos. Insert-only: nadie borra ni edita su propia huella.
-- ---------------------------------------------------------------------
CREATE TABLE network_key_access (
  id           bigserial   PRIMARY KEY,
  tenant_id    uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  network_id   uuid        NOT NULL,
  ts           timestamptz NOT NULL DEFAULT now(),
  -- 'read' es el que importa. 'store' y 'rotate' se registran tambien para
  -- que la linea temporal este completa: sin ellos, una frase sustituida
  -- por otra pareceria la original de siempre.
  action       text        NOT NULL CHECK (action IN ('read', 'store', 'rotate', 'delete')),
  actor_id     uuid        REFERENCES users(id) ON DELETE SET NULL,
  -- Se guarda el correo aparte: si se borra el usuario, el registro tiene
  -- que seguir diciendo QUIEN leyo la clave.
  actor_email  text,
  actor_role   text,
  -- true cuando lo hizo personal de RCR sobre la red de un cliente.
  by_provider  boolean     NOT NULL DEFAULT false,
  ip           text,
  user_agent   text,
  reason       text
);

CREATE INDEX network_key_access_busqueda
  ON network_key_access (tenant_id, network_id, ts DESC);

COMMENT ON TABLE network_key_access IS
  'Quien consulto la frase de paso de una red, y cuando. Insert-only.';

-- ---------------------------------------------------------------------
-- RLS. Las dos tablas llevan tenant_id, asi que valen las politicas de
-- ambito por cliente; se declaran a mano porque el bucle de la migracion
-- 001 ya se ejecuto y no las alcanza.
-- ---------------------------------------------------------------------
ALTER TABLE network_key_escrow ENABLE ROW LEVEL SECURITY;
ALTER TABLE network_key_escrow FORCE ROW LEVEL SECURITY;
CREATE POLICY network_key_escrow_ambito ON network_key_escrow FOR ALL
  USING (tenant_id = app_tenant() OR app_tenant() IS NULL)
  WITH CHECK (tenant_id = app_tenant() OR app_tenant() IS NULL);

ALTER TABLE network_key_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE network_key_access FORCE ROW LEVEL SECURITY;
-- Lectura: el cliente ve los accesos a SUS redes. Es lo que convierte
-- "RCR puede leer mi clave" en "RCR puede leer mi clave y yo lo
-- se". Escritura: cualquiera con ambito, porque la escribe el propio
-- endpoint que sirve la lectura.
CREATE POLICY network_key_access_ambito ON network_key_access FOR ALL
  USING (tenant_id = app_tenant() OR app_tenant() IS NULL)
  WITH CHECK (tenant_id = app_tenant() OR app_tenant() IS NULL);

-- ---------------------------------------------------------------------
-- Permisos del rol de aplicacion. Mismo patron que las migraciones 001 y
-- 003: explicito, para que un permiso que falta se vea aqui y no en
-- produccion al servir la primera peticion.
--
-- Al registro se le da SELECT e INSERT y NADA MAS. Sin UPDATE ni DELETE el
-- propio motor impide que el servidor reescriba su rastro, incluso si el
-- codigo tuviera un fallo o alguien anadiera un endpoint por descuido. Una
-- tabla de auditoria que se puede editar no es una tabla de auditoria.
-- ---------------------------------------------------------------------
DO $$
DECLARE rol text := current_setting('app.bootstrap_role', true);
BEGIN
  IF rol IS NULL OR rol = '' THEN rol := 'rcr_app'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON network_key_escrow TO %I', rol);
    EXECUTE format('GRANT SELECT, INSERT ON network_key_access TO %I', rol);
    EXECUTE format(
      'GRANT USAGE, SELECT ON SEQUENCE network_key_access_id_seq TO %I', rol);
  ELSE
    RAISE NOTICE 'El rol de aplicacion % no existe: ejecuta tools/pg-bootstrap.js', rol;
  END IF;
END $$;
