# Plataforma LoRa multi-tenant (SaaS)

Plataforma de gestión de redes LoRa a distancia, servida como SaaS. Un cliente
tiene una o varias **redes**, cada red sus **nodos**, y cada nodo un **perfil de
dispositivo** que dice qué sabe hacer.

El primer caso de uso son las **cámaras térmicas de detección de incendios**:
mapa con los nodos por estado, alertas activas, posición estimada del foco a
partir del píxel térmico y la calibración de la cámara, y triangulación cuando
dos nodos ven el mismo fuego. La hoja de ruta sigue por la gestión completa del
nodo (duty cycle, placa solar, batería/DC, relé) y luego por cualquier tipo de
red LoRa; el esquema ya está preparado para las dos (`device_profiles` +
`telemetry_samples`), ver [`../docs/plataforma-saas.md`](../docs/plataforma-saas.md).

## Requisitos

- **Node.js 22 o superior**
- **PostgreSQL 15 o superior** (probado en 16). El driver es `pg`, JavaScript
  puro: no hay nada nativo que compilar.

## Puesta en marcha

```powershell
cd platform
npm install
copy .env.example .env
```

### 1. Base de datos

En desarrollo, un contenedor dedicado (no compartas el de otro proyecto: una
migración se aplica a la base entera):

```bash
docker run -d --name rcr-postgres \
  -e POSTGRES_USER=rcr -e POSTGRES_DB=rcr \
  -e POSTGRES_PASSWORD=<genera-una> \
  -p 127.0.0.1:5433:5432 -v rcr-pgdata:/var/lib/postgresql/data \
  --restart unless-stopped postgres:16-alpine
```

Pon en `.env` la cadena del **rol dueño**, que solo usan las migraciones:

```
DATABASE_ADMIN_URL=postgres://rcr:<pass>@127.0.0.1:5433/rcr
```

### 2. Rol de aplicación

```powershell
npm run bootstrap      # crea rcr_app y escupe su DATABASE_URL
npm run migrate
```

`tools/pg-bootstrap.js` crea el rol con el que corre el servidor. **No es
superusuario y no tiene `BYPASSRLS`**, y eso es lo que hace real el aislamiento
entre clientes: las políticas de Row Level Security sí se le aplican. El
servidor comprueba al arrancar que no puede saltárselas y **se niega a
arrancar** si puede, porque ese fallo no daría ningún síntoma visible.

### 3. Primer cliente

El alta es **gestionada**: no hay registro autoservicio, porque el hardware
sale provisionado de fábrica y un cliente sin nodos no tiene nada que mirar.

```powershell
node tools/tenant.js new --slug=ajuntament-x --name="Ajuntament de X" `
                         --admin=alguien@dominio.es --sitio="Monte Norte"
```

Escupe, **una sola vez**:

- la contraseña inicial del primer administrador (rol `owner`)
- la URL de ingesta: `https://<servidor>/api/t/ajuntament-x/ingest`
- **un token de ingesta por router** (gateways 5 y 6 por defecto)

Esos dos últimos son lo que hay que provisionar en cada nodo-router con
`set:prov` desde la app de campo (el flasher ya no provisiona: solo graba el
binario de fábrica). Contrato completo:
[`../docs/platform-api.md`](../docs/platform-api.md).

```powershell
npm start                 # http://localhost:8080
```

### 4. Flasher de taller

El flasher vive en la carpeta `flasher/` del monorepo. Se ejecuta como
servicio local porque necesita PlatformIO y los puertos serie del taller.
Desde la raíz de `platform`:

```powershell
npm run flasher            # = npm --prefix ../flasher start -> http://127.0.0.1:3001
```

Es de **binario único**: compila y flashea el entorno `fabrica` del firmware,
y nada más. No genera cabeceras, no mantiene plantillas y no maneja secretos.
El nodo sale del taller sin inicializar; el rol, el ID, la red y la provisión
—tokens de ingesta incluidos— se los asigna después la app de campo, y quedan
en la NVS del nodo.

### 5. Traer una instalación que ya existía

```powershell
node tools/import-sqlite.js --slug=ajuntament-x --dry   # ver qué haría
node tools/import-sqlite.js --slug=ajuntament-x
```

Importa `data/rcr.db` (el esquema mono-instalación) dentro de un cliente:
nodos, cámaras con su calibración, estado, alertas con su estimación de foco y
el log de uplinks. **No importa usuarios**: la identidad pasó de nombre de
usuario con rol global a correo con rol por cliente, y un `admin` importado a
ciegas sería indistinguible del personal del proveedor.

Con el servidor viejo arrancado, el fichero está en WAL: para al servicio o saca
una copia consistente con `sqlite3 data/rcr.db "VACUUM INTO 'copia.db'"` y
pasa `--db=copia.db`. Un `cp` del `.db` a secas pierde lo que esté en el `-wal`.

## Comandos

| Comando | Para qué |
|---|---|
| `npm start` | Servidor |
| `npm run worker:notifications` | Worker durable de correo y webhooks (proceso separado) |
| `npm run flasher` | Atajo al flasher de la carpeta hermana `../flasher` |
| `npm run migrate` · `migrate:status` | Migraciones de esquema (rol dueño) |
| `npm run bootstrap [-- --rotate]` | Rol de aplicación / rotar su contraseña |
| `npm run tenant -- list \| new \| show \| token \| user \| staff \| suspend` | Gestión de clientes |
| `npm run import:sqlite -- --slug=…` | Traer una base mono-instalación |
| `npm test` | **Puerta de despliegue**: las quince suites, de las migraciones al recorrido en navegador. Es lo que ejecuta `.github/workflows/platform.yml` en cada push |
| `npm run test:aislamiento` | Ningún cliente ve ni escribe lo de otro |
| `npm run test:frontera` | Inventario de las llamadas que se salen del aislamiento (el número lo dice la propia suite; `--actualiza` lo regenera) |
| `npm run test:ui` | Recorrido real en navegador: inicio, avisos, personas, proveedor, alarmas y mi cuenta. Detecta Chrome/Edge/Chromium solo; si no hay ninguno, **avisa a gritos y se salta** |
| `npm run test:notification-transports` | Payload, reintentos y defensas SSRF de los avisos |
| `npm run test:ingesta` | La ingesta y su deduplicación (**servidor arrancado**) |
| `npm run test:panel` | El API del panel y la matriz de roles |
| `npm run test:gestion` | Ciclo de vida: sitios, redes, nodos, cámaras, credenciales, provisión y firmware |
| `npm run test:usuarios` | La gestión de personas y sus guardas de rol |
| `npm run test:alerting` | Canales, políticas, encolado, verificación de canal y rastro de avisos |
| `npm run test:restauracion` | Restaurar UN cliente sin tocar a los demás (crea y borra su propia base) |
| `npm run restaurar:cliente -- --desde-bd=… --cliente=…` | Restauración selectiva. Sin `--confirmo` es un ensayo que no escribe nada. Procedimiento completo en `deploy/README.md` |
| `npm run test:escrow` | El sobre cifrado de la custodia, sin base de datos |
| `npm run test:triangulate` | El cruce de bearings entre alertas, sin base de datos |
| `npm run test:mqtt-config` | La validación de la configuración del puente MQTT |
| `npm run tenant -- export --slug=…` | Export sellado de un cliente (portabilidad y supresión) |
| `npm run retencion [-- --aplica]` | Particiones de telemetría y retención |
| `npm run simulate -- [escenario]` | Simulador de uplink sin hardware |

## El panel: un armazón único con el EMPLAZAMIENTO como ámbito

Una sola página (`views/app.html`): selector de cliente y de **emplazamiento**
en la cabecera, rail de secciones a la izquierda, y el mapa como una sección
más. El emplazamiento activo va en la URL (`?site=<slug>`), no en la sesión:
un enlace compartido abre lo que dice, y dos pestañas pueden vigilar dos
montes a la vez.

| Sección | Para qué |
|---|---|
| `#/cartera` | Los clientes a los que la identidad tiene acceso; es la vista inicial cuando hay más de uno |
| `#/inicio` | Salud de la instalación: alarmas, mínimos de batería/duty, actividad y nodos con aviso; inicio con un cliente |
| `#/mapa` | Vigilancia: nodos por estado, focos, triangulación y la lista de alertas |
| `#/nodos` | Dispositivos: tabla filtrable, alta de nodos planificados, y **qué nodos hablan y estamos rechazando** |
| `#/nodos/<red>/<addr>` | Ficha completa: estado, emplazamiento, cámaras con brújula, telemetría, eventos |
| `#/redes` | Emplazamientos y redes: crear con o sin plantilla, archivar |
| `#/plantillas` | Plantillas de emplazamiento: catálogo del proveedor y propias |
| `#/credenciales` | Emitir y revocar credenciales de ingesta |
| `#/provision` | Generar el paquete de provisión (el estado real del flujo, más abajo) |
| `#/auditoria` | El registro de acciones del cliente: quién hizo qué y cuándo |
| `#/consumo` | Uplinks, eventos y rechazos por día: la base de la factura |
| `#/avisos` | Canales, políticas con escalado y estado de la cola durable |
| `#/usuarios` | Personas, invitaciones y roles del cliente |
| `#/proveedor` | Alta y suspensión/reactivación de clientes; sólo personal del proveedor |

El servidor sirve además `GET /api/inicio`, pensado como portada: actividad
de 24 h del `uplink_log`, contadores de eventos, **mínimos** de flota
—batería y presupuesto de emisión, no medias: la media esconde al nodo que
está al 9%—, las últimas 8 alertas con quién las acusó y la serie de 14 días
de `usage_daily`. `#/inicio` consume esa vista y pone los mínimos físicos por
delante de las medias de flota.

### La desviación deliberada del modelo UniFi

En UniFi elegir un sitio **oculta** todo lo demás. Aquí eso significaría que
un operador con el foco en Collserola no ve el fuego que acaba de declarar un
poste de Montseny. Así que el emplazamiento activo filtra **inventario** y
reencuadra el mapa (los nodos de otros sitios se atenúan, no desaparecen);
**nunca** filtra las alertas, ni el contador de la cabecera, ni la banda de
alarma, que además dice «en otro emplazamiento» cuando toca. Las secciones que
no filtran llevan la marca «todo el cliente» en el rail.

### El reloj

Uno solo, de 5 s, del armazón. Escribe en el contador, la banda y las capas
del mapa; **nunca** dentro de una sección: un formulario a medio escribir se
vaciaría, y el diálogo del token de ingesta —que se enseña una vez— se
cerraría solo. Los marcadores del mapa se **actualizan por diferencias**: el
render anterior los recreaba cada 5 s y cerraba el popup en la cara del
operador, con el botón de acusar recibo dentro.

### Plantillas de emplazamiento (andamio)

Una plantilla monta un sitio típico de una vez: redes, nodos **planificados**
y huecos de cámara **sin calibrar**. Se aplica y se desentiende —editar la
plantilla después no toca ningún sitio ya montado—. No puede traer posiciones
GPS, calibración, clave de malla ni tokens: todo eso se levanta delante del
poste. El catálogo trae `monte-6-nodos` (la forma de la PoC) y
`monte-minimo`; duplicar una del catálogo crea una propia editable.

### Configurar es configurar la FICHA, no el nodo

La plataforma **no configura postes**: no guarda la clave de configuración del
nodo ni tiene canal para usarla. El firmware sólo sube, y su configuración se
escribe junto al poste por BLE o por el punto de acceso. Por eso la ficha tiene
dos bloques separados visualmente:

- **Ficha en la plataforma (editable)** — nombre, notas, altura, perfil,
  cámaras y su geometría. Efecto inmediato, y sólo sobre lo que la plataforma
  cree.
- **Configuración del nodo físico (sólo lectura)** — número de nodo, papel en
  la malla, número de cámaras, clave, tokens y WiFi, con el motivo escrito al
  lado de cada uno. Nunca un campo gris que parezca deshabilitado
  temporalmente: son cosas que esta pantalla no puede hacer.

### Tres reglas que la pantalla protege

1. **Un nodo nuevo nace `planificado`** y pasa a activo sólo con su primer
   mensaje, que es el único hecho que demuestra que está instalado y que la
   malla lo oye. En el mapa, un poste sin instalar y uno caído no pueden verse
   igual: para quien está de guardia son cosas distintas.
2. **Editar la ficha no mueve el poste.** Reposicionar es una acción aparte
   (`POST /api/nodes/:addr/reposition`) y exige motivo, porque sube
   `calib_version` de **todas** las cámaras y marca el histórico de
   estimaciones como no comparable. Si el formulario que corrige una errata en
   el nombre reenviara lat/lon redondeadas, un cambio de texto invalidaría el
   histórico.
3. **La posición editada aquí no llega al nodo, y se revierte sola.** La app de
   campo sube «lo que el nodo dice tener», así que la próxima sincronización la
   pisa. La ficha marca el origen (`position_source`) y avisa.

### Paquete de provisión

`#/provision` genera un fichero con la lista de nodos, la URL de ingesta y
**un token por router**, en claro: es el fichero más sensible que produce la
plataforma, y cada generación queda registrada con quién y cuándo
(`provision_packages`).

**El flasher ya no lo importa.** El flasher actual graba un binario único de
fábrica, y la provisión del nodo —tokens incluidos— se asigna por NVS desde
la app de campo; el propio paquete lo avisa en sus instrucciones. Hoy queda
como transporte de los tokens y del inventario, y el destino final de este
flujo está pendiente de decidirse con el reparto entre app y plataforma
(`server/provision.js`).

**No lleva la clave de malla.** De ella se deriva por AES-CMAC el código de
emparejamiento que abre los postes, así que se levanta en el monte y la
plataforma no la necesita para nada. La única excepción es voluntaria: la
**custodia** (`server/escrow.js`, migración 005) guarda la frase de paso de
una red a petición expresa de un admin, cifrada con AES-256-GCM y una clave
(`ESCROW_KEY`) que vive en el entorno del servidor, no en la base: un volcado
robado de la base no sirve solo. Sin `ESCROW_KEY` la custodia falla cerrada
—`GET /api/escrow/estado` dice que no está disponible y guardar responde
503— antes que guardar en claro. Toda lectura de una frase deja fila en
`network_key_access`, una tabla sin `UPDATE` ni `DELETE` concedidos: que el
acceso sea detectable es la mitad de lo que hace defendible guardarla.

### Las personas del cliente, desde el panel

Dar de alta a un operador exigía la CLI del proveedor (`tools/tenant.js`), o
sea llamar a RCR. `server/usuarios.js` lo traslada al panel —`GET` y
`POST /api/users`, `PATCH` y `DELETE /api/users/:id/role`— con las guardas
que la CLI no necesitaba, porque allí quien escribe es el proveedor: solo un
owner nombra o gestiona owners (si un admin pudiera, se autoascendería con
una cuenta de paja), el último owner no se puede degradar ni quitar —con
`FOR UPDATE`, porque dos degradaciones concurrentes pasarían las dos un
simple recuento y dejarían al cliente con cero owners—, y nadie se toca a sí
mismo. La contraseña de una cuenta nueva se enseña **una** vez, como los
tokens de ingesta; quitar a alguien revoca sus sesiones. `#/usuarios` consume
estas rutas desde el mismo armazón.

## Avisos: la alarma se guarda primero

La ingesta **encola** el aviso dentro de la misma transacción que crea el
evento; el envío lo hace un proceso aparte (`npm run worker:notifications`).
Separarlo no es elegancia: significa que una caída de SMTP o de un webhook no
puede rechazar la ingesta de una alarma, y que perder el worker retrasa avisos
en vez de perderlos. El cliente configura canales y políticas de escalado desde
el panel (sección **Avisos**), y cada canal se puede **probar de verdad** antes
del primer incendio.

Sin ninguna política activa, una alarma no sale del panel. La pantalla lo dice
con esas palabras, porque es el fallo silencioso más caro de este producto.

## Copias de seguridad y restauración

- Copia nocturna completa, con SHA-256 y verificada con `pg_restore --list`.
- **Ensayo** de restauración sobre una base temporal, que además comprueba que
  ninguna tabla con `tenant_id` haya perdido RLS.
- **Restauración de un solo cliente** sin retroceder a los demás
  (`npm run restaurar:cliente`), en una transacción y con `app.tenant_id`
  fijado, de modo que la política RLS rechaza cualquier fila que no sea suya.
  Conserva la historia posterior a la copia (auditoría, intentos de aviso,
  telemetría) porque es justo la evidencia del incidente que obliga a
  restaurar.

El RPO real de hoy es de **hasta 24 horas**: no hay archivado de WAL. Está
dicho a propósito en `deploy/README.md`, con el procedimiento paso a paso, para
que el número se sepa antes de firmar un acuerdo de nivel de servicio y no
después.

## Aislamiento entre clientes

Estos son datos de infraestructura crítica de terceros, así que el aislamiento
no depende de que nadie se olvide de un `WHERE`:

1. Toda tabla de datos de cliente lleva `tenant_id` y tiene **Row Level
   Security** con una política `tenant_id = app_tenant()`.
2. El servidor se conecta con un rol que **no puede saltarse RLS**.
3. Cada petición abre una transacción y fija `app.tenant_id` en ella
   (`server/pg.js`, `withTenant()`). Sin contexto de cliente, `app_tenant()` es
   `NULL`, la política no encaja y la consulta devuelve **cero filas**.

O sea que el modo de fallo por defecto es «no veo nada», no «veo lo del
vecino». Una consulta a la que se le olvide el filtro devuelve vacío en lugar
de filtrar la infraestructura de otro cliente.

### El portero de la frontera

`control()` es el agujero deliberado en el aislamiento, y sólo es seguro
mientras sea **pequeño y conocido**: un `control()` colado en una ruta del panel
devuelve datos de todos los clientes y no da ningún error.
`npm run test:frontera` inventaría sus usos, falla si aparece uno nuevo y falla
si aparece en un fichero que sirve peticiones de clientes. Cuando el cambio sea
legítimo se actualiza el inventario a propósito
(`node tools/test-frontera.js --actualiza`) y el diff deja constancia de que
alguien decidió ampliar la frontera.

`npm run test:aislamiento` lo comprueba con el caso que de verdad colisiona:
dos clientes con un nodo 1 y un evento 42 cada uno, y consultas escritas **como
las escribiría un descuido** (sin filtro). Incluye los intentos de cruzar la
frontera a propósito: insertar con el `tenant_id` de otro (`42501`), colgar un
nodo de la red de otro (`23503`) y el IDOR sobre el UUID exacto de una alerta
ajena.

Las tablas del **plano de control** (`tenants`, `users`, `memberships`,
`ingest_credentials`) hay que leerlas antes de saber de qué cliente hablamos,
así que su política es «con contexto, solo lo tuyo; sin contexto, todo». Se
acceden con `control()`, cuyo nombre es deliberadamente incómodo: cada uso es
un sitio donde el aislamiento no aplica.

## Almacén y retención

`telemetry_samples` está **particionada por mes** desde el día uno, con los
datos aún vacíos: convertir una tabla ya poblada en particionada es
exactamente la reconstrucción sobre datos de clientes reales que hay que
evitar. Con la retención en particiones, soltar un mes es instantáneo.

`uplink_log` **no** está particionada, y es deliberado: ahí se escribe en cada
mensaje, incluidas las alarmas. Un mes sin partición creada haría fallar el
`INSERT` y con él la transacción del mensaje, y el router recibiría `503` en
bucle. Se limpia con `DELETE` acotado, que a este volumen cuesta milisegundos.

`npm run retencion` (informe) y `-- --aplica` (actúa) crean las particiones de
los meses que vienen, sueltan las que quedan fuera del horizonte y avisan si la
partición por defecto tiene filas —que significa que se pasó un mes sin crear
la suya—. Pensado para una tarea diaria.

## Estructura

```
server/
  index.js     servidor Express, API del panel y rutas de ingesta
  pg.js        pool de PostgreSQL, withTenant() y control()  ← el aislamiento
  migrate.js   migraciones con versión y hash inmutable
  tenants.js   plano de control: clientes, personas, roles, credenciales
  auth.js      login por correo, sesión atada a un cliente, roles por cliente
  usuarios.js  personas del cliente desde el panel: invitar, cambiar rol, quitar
  alerting.js  politicas, escalado y cola durable de avisos por cliente/sitio
  gestion.js   inventario: sitios, redes, nodos, cámaras, credenciales y /api/inicio
  plantillas.js  plantillas de emplazamiento: el andamio
  provision.js paquete de provisión (ver el estado real del flujo)
  escrow.js    custodia de la frase de paso de la red, con registro de accesos
  escrow-cripto.js  el sobre AES-256-GCM de la custodia, sin dependencias del servidor
  validacion.js  validadores de entrada compartidos: valor limpio o null, nunca lanzan
  ingest.js    ingesta: dedup por (nodo, eventId) y no-degradación del foco
  decoders.js  decodificadores de payload por tipo de red (rcr-v3; rcr-v2 es su alias)
  geo.js       estimación del foco (píxel + calibración → lat/lon)
  triangulate.js  cruce de bearings entre alertas de nodos distintos
  mqtt.js      puente MQTT de UN cliente (ver la nota del contrato)
  limites.js   freno de caudal: cubo aparte y mucho mayor para emergencias
  esquema.js   versión de esquema que trae el código (sin tocar credenciales)
  notification-transports.js  el transporte de los avisos: correo, webhook
               firmado, bloqueo de redes privadas y espera entre reintentos
migrations/    001 núcleo multi-tenant · 002 catálogo de perfiles ·
               003 ciclo de vida de nodos · 004 procedencia de la posición ·
               005 custodia de la clave de red · 006 RLS en particiones ·
               007 el sitio como ámbito · 008 corrige comentarios de sitio ·
               009 avisos y escalado · 010 perfil operativo del despliegue ·
               011 firmware por nodo (qué binario lleva y desde cuándo)
deploy/        perfil de producción: compose con TLS, worker de avisos, copia
               nocturna verificada, ensayo de restauración y el procedimiento
               escrito para recuperar UN cliente
.github/       la puerta de despliegue: las quince suites en cada push
tools/         alta de clientes, importación, simulador, worker de avisos,
               restauración por cliente y las quince suites
legacy-sqlite/ la implementación mono-instalación, solo como referencia
public/ views/ login, CSS y panel (Leaflet)
```

## Estados de los nodos

| Color | Significado |
|---|---|
| Verde | Operativo |
| Ámbar | Batería bajo el umbral **del perfil**, cámara caída, presupuesto de emisión casi agotado, o interfaz de configuración abierta |
| Rojo | Alarma activa (parpadea) |
| Gris | Sin mensajes en el umbral del perfil, o del cliente si el perfil no lo fija |

El «sin contacto» tiene dos niveles, y `/api/overview` expone los dos —la app
de campo depende de estos nombres exactos—: `refreshAfterMs` global y, por
nodo, `status.refresh_after_ms` / `status.offline_after_ms`. El refresco es
el primer nivel de degradación (falta UN latido) y por defecto vale un tercio
del umbral de caída, que en los perfiles RCR equivale a tres latidos
perdidos. Hoy `refresh_after_ms` solo puede fijarse en `tenants.settings` y
nada lo escribe —ni la CLI ni el API—: el ajuste explícito está pendiente de
una vía de escritura.

Dos avisos que no existían y que importan en campo:

- **Presupuesto de emisión agotado.** A `dutyRemainingS = 0` el nodo solo
  emitirá emergencias: deja de mandar telemetría, batería y salud. Un nodo
  callado y un nodo sin presupuesto son dos averías distintas.
- **Interfaz de configuración abierta.** Un AP o un BLE abierto sin
  intervención programada es la única señal de que alguien ha abierto la puerta
  de un poste desde el aire.
