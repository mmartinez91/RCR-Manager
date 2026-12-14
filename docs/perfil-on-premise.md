# Perfil mono-cliente / on-premise

**Documento interno de trabajo.** Sirve para responder a un pliego o a la
pregunta «¿esto lo podemos tener en nuestro propio hierro?» sin prometer nada
que no esté construido. Todo lo que dice está comprobado contra el código en la
fecha de la última revisión; lo que no está hecho aparece como no hecho.

Contexto de por qué existe: el análisis competitivo interno concluye que la
plataforma no es el producto, sino la infraestructura que permite vender la
instalación completa, y recomienda convertir este perfil en producto
documentado porque **ya funcionaría** y abre el segmento de compradores que
exigen hierro propio o que operan sin Internet fiable.

---

## 1. Qué es, y qué NO es

Es la **misma** plataforma multi-tenant desplegada para un solo cliente. No hay
una segunda arquitectura, ni una rama, ni un binario distinto: el mismo
`docker compose`, el mismo esquema, las mismas suites.

`tenants.deployment_profile` (migración 010) vale `managed` u `on_premise` y
distingue los dos modelos. Conviene saber exactamente qué hace ese campo hoy,
para no atribuirle efectos que no tiene:

- lo escribe el alta gestionada (`POST /api/admin/tenants`) y la CLI
  (`npm run tenant -- new --deployment=on_premise`);
- lo devuelve `GET /api/auth/portfolio` y lo pinta la consola del proveedor;
- **no** cambia el aislamiento, ni los permisos, ni el comportamiento del
  servidor. Es una propiedad comercial y operativa, no un interruptor técnico.

Que el aislamiento no dependa de este campo es deliberado: si un cliente
on-premise fuese «seguro porque está solo en su máquina», el modelo
multi-tenant tendría dos niveles de garantía y el gestionado sería el débil.
Aquí los dos tienen el mismo: Row Level Security forzado.

## 2. Qué se despliega

Todo está en `platform/deploy/` y el paso a paso vive en su `README.md`. Cinco
piezas:

| Servicio | Qué hace | Notas |
|---|---|---|
| `db` | PostgreSQL 16 | Volumen propio. Es donde vive el aislamiento |
| `app` | el servidor HTTP | Sólo escucha en la red interna de Docker |
| `notifications` | worker de avisos | Proceso aparte: si cae, retrasa avisos, no los pierde |
| `proxy` | Caddy, termina TLS | Certificado automático por ACME |
| `admin` / `backup` / `restore-drill` | operación (perfil `ops`) | Migraciones, copias y ensayo de restauración |

Dos detalles del despliegue que son garantías, no configuración:

- **El contenedor de aplicación no recibe `DATABASE_ADMIN_URL`** (va vacío a
  propósito). Una vulnerabilidad del servidor no puede alterar el esquema ni
  saltarse RLS con la credencial de migración.
- **El rol de aplicación se crea sin `BYPASSRLS`** y `tools/pg-bootstrap.js` lo
  reafirma en cada ejecución. El servidor se niega a arrancar si el aislamiento
  no está completo o si la versión de esquema no coincide con la que espera el
  código.

Secretos que hay que generar (`deploy/.env.production.example`):
`POSTGRES_ADMIN_PASSWORD`, `DATABASE_APP_PASSWORD`, `JWT_SECRET`, `ESCROW_KEY`
(y `ESCROW_KEY_ANTERIOR` durante una rotación), `SMTP_URL`, `NOTIFY_FROM`,
`NOTIFY_WEBHOOK_SIGNING_KEY`. El fichero real está ignorado por Git.

## 3. Qué necesita Internet y qué no

Esta es la sección que hay que leer antes de prometer «funciona en monte sin
cobertura», porque la respuesta honesta es *depende de qué parte*.

**Funciona sin Internet:**

- la ingesta de uplinks, si los routers alcanzan el servidor por la red local
  del cliente;
- el panel completo: mapa, inventario, alarmas, acuses, historial;
- la base de datos, las copias y la restauración;
- la custodia de la clave de malla.

**Necesita salida a Internet:**

- **el certificado TLS.** Caddy lo emite por ACME, que exige alcanzar la
  autoridad de certificación. Sin salida hay que aportar un certificado propio
  (de la PKI del cliente) y ajustar el `Caddyfile`; no es difícil, pero es
  trabajo que hay que presupuestar.
- **los avisos por correo** (`SMTP_URL`) y **los webhooks**, salvo que el
  destino esté dentro de la propia red. Ojo: el worker **bloquea a propósito
  las direcciones privadas y reservadas**, así que un webhook a un servicio
  interno del cliente hoy sería rechazado por el guardia anti-SSRF. Es una
  decisión correcta para el SaaS y un ajuste pendiente para on-premise; está
  sin hacer y hay que decirlo.
- el mapa base: las teselas se sirven desde un proveedor externo. Sin Internet,
  el mapa sale gris y hace falta un servidor de teselas local.

**El puente MQTT** merece su propio párrafo porque es el que más se malinterpreta:
es de **un solo cliente** (`MQTT_TENANT_SLUG`) y **se niega a arrancar sin él**,
porque aceptar mensajes que no se pueden atribuir a un cliente es peor que no
tener la vía. El modo anónimo sólo se admite con `NODE_ENV=development` o
`test`; en producción se rechaza aunque se pida explícitamente. Para un
despliegue mono-cliente esa limitación deja de serlo: hay un cliente y es el
declarado. Lo cubre `tools/test-mqtt-config.js`.

## 4. Soberanía del dato, y cómo se demuestra

Lo que sigue es el material con el que se responde a un requisito de ubicación
o de custodia del dato. No es discurso: cada afirmación tiene un fichero
detrás y una suite que la vigila.

**El aislamiento lo garantiza el motor, no la disciplina del programador.**
Toda tabla de datos de cliente lleva Row Level Security **forzado**; el rol de
aplicación no puede saltárselo; el acceso a datos de cliente pasa por
`pg.withTenant()`, que fija `app.tenant_id` por transacción y lo deshace al
devolver la conexión al pool. El modo de fallo por defecto es «no veo nada», no
«veo lo del vecino».

**El agujero está inventariado.** Las operaciones que legítimamente cruzan el
aislamiento —crear un cliente, una cuenta, una membresía— usan `pg.control()`,
y `tools/test-frontera.js` mantiene el inventario exacto de esas llamadas y
**falla si aparece una nueva** o si aparece en un fichero que no debería
tenerlas. No es una convención: es una prueba que rompe la integración.

**Las pruebas son la evidencia documental.** Ejecutables por el propio cliente
o por su auditor, sin acceso a nuestro entorno:

| Suite | Qué demuestra |
|---|---|
| `test:aislamiento` | Ningún cliente ve ni escribe lo de otro. Incluye intentos deliberados de cruzar la frontera con el UUID exacto del vecino (IDOR) |
| `test:frontera` | El inventario de llamadas al plano de control no ha cambiado |
| `test:panel` | La matriz de roles: qué puede hacer cada rol y qué recibe un 403 |
| `test:usuarios` | Las guardas de la gestión de personas, incluida la carrera del último propietario |
| `test:escrow` y `test:escrow-http` | El sobre cifrado y que toda lectura de la clave custodiada queda registrada antes de entregarla |
| `test:restauracion` | Restaurar un cliente no toca a los demás, con un segundo cliente vivo al lado |
| `test:ingesta` | La deduplicación de alarmas y la no-degradación del foco |

La cifra exacta de comprobaciones la dice cada suite al terminar; se cita así a
propósito, porque un número escrito en un documento envejece en una semana.
`.github/workflows/platform.yml` las ejecuta todas en cada cambio, con el rol de
aplicación creado sin `BYPASSRLS`: si el CI arrancase con el rol dueño, la
suite de aislamiento pasaría sin probar nada.

**Portabilidad y supresión.** `npm run tenant -- export --slug=<cliente>`
produce un export sellado con la versión de esquema, las personas y sus roles,
los emplazamientos, las redes, los nodos, las cámaras con su calibración, el
estado y —opcionalmente— la telemetría y el registro de uplinks. **No** incluye
secretos: los tokens de ingesta salen sólo como prefijo y la frase de paso
custodiada no sale. Responde por diseño al Data Act, que exige dar acceso a los
datos en condiciones justas.

**Copias y recuperación.** Copia nocturna completa verificada con SHA-256,
ensayo de restauración que además comprueba que ninguna tabla con `tenant_id`
haya perdido RLS, y **restauración de un solo cliente** sin retroceder a los
demás. El procedimiento paso a paso, con sus mandatos exactos, está en
`platform/deploy/README.md`. El objetivo de punto de recuperación real de hoy es
de **hasta 24 horas**: no hay archivado de WAL. Está dicho con ese número a
propósito, para que se sepa antes de firmar un acuerdo de nivel de servicio.

## 5. Lo que un comprador va a preguntar y todavía no tenemos

Dicho antes de que lo pregunte él, que es la única forma de que no parezca que
se ocultaba.

- **No hay actualización de firmware por radio (FUOTA).** Es una decisión de
  seguridad declarada, no un olvido: la plataforma configura la ficha, no el
  nodo, y no guarda la clave de configuración ni tiene canal saliente hacia el
  hierro. Tiene un precio que va a crecer: el Reglamento de Ciberresiliencia
  obliga a mantener el producto parcheado durante todo su ciclo de vida, y sin
  canal por radio cada parche es un desplazamiento. Lo que sí existe desde la
  migración 011 es saber **qué binario lleva cada poste y desde cuándo**
  (`node_firmware`), que es la lista exacta de a dónde hay que ir.
- **El firmware no valida el certificado del servidor.** `src/uplink.cpp` llama
  a `http.begin(url)` en su forma de un argumento y, con esquema `https`, el
  núcleo de Arduino cae en `setInsecure()`. Quien se interponga en el WiFi o el
  4G del router se lleva el token de ingesta y puede tragarse alarmas
  devolviendo `200`. **Ninguna cantidad de RLS sobrevive a un token robado en
  tránsito.** Es lo primero que hay que cerrar antes de exponer la ingesta a
  Internet, es trabajo de firmware (otra línea de trabajo del proyecto) y es
  bloqueante para cualquier pliego serio.
- **Ninguna certificación.** Ni Esquema Nacional de Seguridad en ningún nivel,
  ni ISO 27001, ni expediente de conformidad con el CRA o con la Directiva de
  Equipos Radio. Por debajo del umbral del contrato menor se puede operar con
  ENS Básico autoevaluado; por encima, la auditoría externa bienal deja de ser
  opcional y hay que presupuestarla desde el primer contrato.
- **Webhooks a servicios internos**: hoy los bloquea el guardia anti-SSRF, como
  se explica arriba.
- **Sin consola de soporte remoto para on-premise.** El diagnóstico de una
  instalación en hierro del cliente, sin acceso al plano del proveedor, está
  sin resolver: hoy implicaría pedirle al cliente que ejecute mandatos.
- **Una sola prueba de concepto.** No hay todavía una referencia citable en un
  pliego: la solvencia técnica se acredita con contratos similares ejecutados.

## 6. Qué cuesta operar esto

Sin cifras inventadas: lo que hay es la lista de costes que **no** se diluyen
entre pocos clientes, y que conviene tener delante al poner precio.

- Auditoría ENS bienal, si se juega por encima del contrato menor.
- Gestión de vulnerabilidades del firmware bajo el CRA, incluida la
  notificación en 24 horas de vulnerabilidades activamente explotadas.
- Copias con ensayo de restauración **observado**, no sólo programado.
- Certificado y dominio, o integración con la PKI del cliente.
- Y el coste que hoy no se conoce y habría que medir: el **coste marginal de
  servir a un cliente más**. Sin ese número no se puede decir si la
  multi-tenencia está pagando lo que costó.

---

**Documentos relacionados:** `platform/deploy/README.md` (puesta en marcha,
copias y restauración por cliente), `docs/plataforma-saas.md` (arquitectura y
decisiones), `docs/platform-api.md` (contrato de la API y de la ingesta),
`platform/README.md` (operación diaria).
