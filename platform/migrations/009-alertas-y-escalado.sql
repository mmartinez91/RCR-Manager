-- =====================================================================
-- 009 · Politicas de alerta, canales y cola de escalado
--
-- La plataforma deja de tratar una alarma como algo que solo aparece en
-- un mapa abierto. Una instalacion llave en mano tiene que poder declarar:
--   · que eventos requieren aviso
--   · por que canales
--   · en que orden y con que espera
--   · cuando se detiene el escalado
--
-- Esta migracion crea el modelo y la cola durable. NO envia correo ni
-- webhooks: eso corresponde al worker y a las credenciales del proveedor.
-- Separarlo es deliberado; perder un proceso no puede perder una alarma.
-- La cola queda en PostgreSQL dentro del mismo tenant y de la misma
-- transaccion que crea el evento.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Canales del cliente
--
-- `target` es el destinatario operativo (correo o URL HTTPS). Las
-- credenciales del proveedor de correo/webhook NO viven aqui: pertenecen
-- al despliegue y se inyectan como secretos del worker.
-- ---------------------------------------------------------------------
CREATE TABLE notification_channels (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind          text        NOT NULL CHECK (kind IN ('email', 'webhook')),
  target        text        NOT NULL CHECK (length(target) BETWEEN 3 AND 1000),
  enabled       boolean     NOT NULL DEFAULT true,
  verified_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid        REFERENCES users(id) ON DELETE SET NULL,
  archived_at   timestamptz,
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);

COMMENT ON TABLE notification_channels IS
  'Destinos operativos de avisos por cliente. Las credenciales del proveedor '
  'de transporte viven fuera de la base, en el despliegue del worker.';

-- ---------------------------------------------------------------------
-- Politicas. Un array vacio de `event_kinds` significa cualquier evento.
-- `min_severity` usa el orden critical > warning > info en la aplicacion.
-- `site_id` NULL aplica a todo el cliente; con valor, solo al emplazamiento.
-- ---------------------------------------------------------------------
CREATE TABLE alert_policies (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  site_id            uuid,
  name               text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  enabled            boolean     NOT NULL DEFAULT true,
  event_kinds        text[]      NOT NULL DEFAULT '{}',
  min_severity       text        NOT NULL DEFAULT 'critical'
                                   CHECK (min_severity IN ('critical', 'warning', 'info')),
  include_simulated  boolean     NOT NULL DEFAULT false,
  stop_on_ack        boolean     NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid        REFERENCES users(id) ON DELETE SET NULL,
  archived_at        timestamptz,
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id)
    REFERENCES sites(tenant_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE alert_policies IS
  'Reglas de aviso por cliente o emplazamiento. No alteran la deteccion: '
  'deciden a quien se informa cuando ya existe un evento.';

-- Cada paso es un aviso por un canal a N segundos desde la primera
-- deteccion. El mismo delay permite avisar a varias personas a la vez.
CREATE TABLE alert_policy_steps (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  policy_id      uuid        NOT NULL,
  channel_id     uuid        NOT NULL,
  step_order      integer     NOT NULL CHECK (step_order BETWEEN 1 AND 20),
  delay_seconds  integer     NOT NULL DEFAULT 0
                              CHECK (delay_seconds BETWEEN 0 AND 604800),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (policy_id, step_order, channel_id),
  FOREIGN KEY (tenant_id, policy_id)
    REFERENCES alert_policies(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, channel_id)
    REFERENCES notification_channels(tenant_id, id) ON DELETE RESTRICT
);

-- Cola durable. Se inserta al crear el evento, dentro de la misma
-- transaccion de ingesta. `target_snapshot` conserva a quien se intento
-- avisar aunque el canal se edite despues; no contiene credenciales.
CREATE TABLE notification_deliveries (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_id         uuid        NOT NULL,
  policy_id        uuid        NOT NULL,
  step_id          uuid        NOT NULL,
  channel_id       uuid        NOT NULL,
  channel_kind     text        NOT NULL CHECK (channel_kind IN ('email', 'webhook')),
  target_snapshot  text        NOT NULL CHECK (length(target_snapshot) BETWEEN 3 AND 1000),
  status           text        NOT NULL DEFAULT 'pending'
                               CHECK (status IN
                                 ('pending','sending','sent','failed','suppressed','cancelled')),
  scheduled_at     timestamptz NOT NULL,
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  last_attempt_at  timestamptz,
  sent_at          timestamptz,
  suppressed_at    timestamptz,
  error_code       text,
  error_detail     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- Dos routers pueden entregar la misma alarma. La unicidad vuelve
  -- idempotente el encolado igual que events lo es para la deteccion.
  UNIQUE (event_id, step_id),
  FOREIGN KEY (tenant_id, event_id)
    REFERENCES events(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, policy_id)
    REFERENCES alert_policies(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, step_id)
    REFERENCES alert_policy_steps(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, channel_id)
    REFERENCES notification_channels(tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX notification_deliveries_pending_idx
  ON notification_deliveries (tenant_id, scheduled_at, id)
  WHERE status = 'pending';
CREATE INDEX notification_deliveries_event_idx
  ON notification_deliveries (tenant_id, event_id, created_at);
CREATE INDEX alert_policies_site_idx
  ON alert_policies (tenant_id, site_id) WHERE archived_at IS NULL AND enabled;

-- Cada intento queda en una tabla insert-only. El estado resumido vive en
-- notification_deliveries; esta es la prueba auditable de cada transporte.
CREATE TABLE notification_attempts (
  id                bigserial   PRIMARY KEY,
  tenant_id         uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  delivery_id       uuid        NOT NULL,
  attempt           integer     NOT NULL CHECK (attempt BETWEEN 1 AND 100),
  started_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,
  result            text        CHECK (result IN ('sent','retry','failed','suppressed')),
  provider_code     text,
  detail            text,
  UNIQUE (delivery_id, attempt),
  FOREIGN KEY (tenant_id, delivery_id)
    REFERENCES notification_deliveries(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX notification_attempts_delivery_idx
  ON notification_attempts (tenant_id, delivery_id, attempt);

-- ---------------------------------------------------------------------
-- RLS: las cinco tablas son datos de cliente, sin excepciones.
-- ---------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'notification_channels', 'alert_policies', 'alert_policy_steps',
    'notification_deliveries', 'notification_attempts'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = app_tenant()) '
      'WITH CHECK (tenant_id = app_tenant())', t || '_tenant', t);
  END LOOP;
END $$;

-- Permisos explicitos. Los intentos son insert-only: ni siquiera el
-- servidor puede reescribir la historia de un envio.
DO $$
DECLARE rol text := current_setting('app.bootstrap_role', true);
BEGIN
  IF rol IS NULL OR rol = '' THEN rol := 'rcr_app'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON notification_channels TO %I', rol);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON alert_policies TO %I', rol);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON alert_policy_steps TO %I', rol);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON notification_deliveries TO %I', rol);
    EXECUTE format('GRANT SELECT, INSERT ON notification_attempts TO %I', rol);
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE notification_attempts_id_seq TO %I', rol);
  ELSE
    RAISE NOTICE 'El rol de aplicacion % no existe: ejecuta tools/pg-bootstrap.js', rol;
  END IF;
END $$;
