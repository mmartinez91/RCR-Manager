# Plataforma LoRa como SaaS multi-tenant

Estado a **2026-08-28**. Verificado contra el código y contra una base de datos
real, no de memoria.

De red mesh propietaria con una instalación a **plataforma multi-tenant de
gestión de redes LoRa**, ofrecida como servicio. Hoja de ruta declarada:

1. **cámaras térmicas** de detección de incendios ← el caso de uso de hoy
2. **gestión completa del nodo**: duty cycle, placa solar, batería/DC, relé, E/S
3. **cualquier tipo de red LoRa**: otros payloads, otros perfiles, LoRaWAN

---

## Decisiones tomadas

| Decisión | Elegida | Por qué |
|---|---|---|
| Motor de datos | **PostgreSQL 16** | Row Level Security es la razón de peso: convierte el aislamiento entre clientes en algo que garantiza el motor, no la disciplina. El volumen (≈5 clientes) no lo exigía; el aislamiento demostrable, sí |
| Aislamiento | **Base compartida con `tenant_id`** | Una sola base que operar y migrar. El riesgo (una consulta sin `WHERE`) se cierra con RLS, no con revisiones |
| Alta de clientes | **Gestionada por el proveedor** | El hardware sale provisionado de fábrica; un cliente sin nodos no tiene nada que mirar. No hay registro autoservicio |
| Dónde | **Refactor in situ de `platform/`** | Conserva el endurecimiento de seguridad ya pagado y no deja la detección de incendios parada mientras se construye |

Las tres arquitecturas candidatas (SQLite con `tenant_id`, un fichero SQLite por
cliente, Postgres con RLS) se evaluaron desde tres lentes independientes
—negocio, seguridad e ingeniería— y Postgres con RLS ganó en las tres, con las
notas 8, 9 y 8 sobre 10. Lo que las perdedoras aportaban y se ha injertado está
señalado más abajo.

---

## Arquitectura

### Identidad: quién es quién

```
proveedor (el operador de la plataforma)
└── tenant  (cliente)                 tenants.slug va en la URL de ingesta
    ├── sites      (emplazamiento: un monte, una finca)
    ├── networks   (red LoRa = la malla que comparte clave)
    │   └── nodes  (node_addr = NODE_ID del firmware, 1..65534)
    │       ├── cameras          ← extensión del perfil de cámara térmica
    │       ├── node_state       ← último estado conocido
    │       └── telemetry_samples← serie temporal, una fila por latido
    ├── events + fire_estimates  ← alarmas genéricas + estimación óptica
    └── device_profiles          ← qué ES un nodo y qué sabe hacer
```

**El `NODE_ID` del firmware no es único en el mundo**: cada red se numera desde
1. Por eso el nodo se identifica por `(network_id, node_addr)` y además lleva un
uuid propio. Era el punto que rompía todo lo demás: con la clave global
anterior, el nodo 1 del segundo cliente se fundía con el del primero, su alarma
se "deduplicaba" hasta desaparecer y su foco se proyectaba desde el poste del
otro. Ninguno de los dos fallos daba error en ningún sitio.

### Aislamiento: qué lo garantiza

1. Toda tabla de datos de cliente lleva `tenant_id`, tiene **RLS activo**,
   **`FORCE ROW LEVEL SECURITY`** y una política `tenant_id = app_tenant()`.
2. El servidor se conecta con `rcr_app`, que **no es superusuario y no
   tiene `BYPASSRLS`**. El rol dueño se reserva para las migraciones.
3. Cada petición abre una transacción y fija `app.tenant_id` en ella
   (`pg.withTenant()`). Sin contexto, `app_tenant()` es `NULL`, la política no
   encaja y la consulta devuelve **cero filas**.

El modo de fallo por defecto es «no veo nada», no «veo lo del vecino».

El servidor **se niega a arrancar** si: el rol puede saltarse RLS; a alguna
tabla de cliente le falta RLS, `FORCE` o su política; o la versión de esquema de
la base no es la que el código espera (código viejo contra base migrada
arrancaba en silencio y escribía con el esquema equivocado).

`control()` es el agujero deliberado —hace falta para resolver un login por
correo o un token de ingesta antes de saber de quién es el mensaje— y su tamaño
es **una cifra que falla en CI**, no una impresión: `tools/test-frontera.js`
inventaría sus usos (el número exacto lo dice la propia suite) y falla si aparece
uno nuevo, o si aparece en un fichero
de rutas. Cazó dos en su primera semana.

### Ingesta: de quién es este mensaje

**El cliente lo resuelve la credencial, nunca el cuerpo.** Un campo `networkId`
en el JSON sería auto-declarado por el emisor y por tanto inútil como frontera.

```
POST https://<servidor>/api/t/<cliente>/ingest
X-RCR-Token: <token propio de ESE router>
```

El token se busca por su SHA-256 en `ingest_credentials` y resuelve **(cliente,
red, gateway)**. El slug de la URL sirve para enrutar y para leer los logs: si
no coincide con el de la credencial, `403`.

**No hace falta recompilar el firmware.** La URL y el token ya son
provisionables por NVS (`set:prov`, `src/config_link.cpp` → `src/settings.cpp`),
y la envoltura JSON no cambia ni un campo. El contrato completo, con lo que sí
tiene que absorber la app de campo, está en
[`platform-api.md`](platform-api.md).

### Modelo genérico: las etapas 2 y 3 sin reescribir nada

La cámara térmica es un **perfil de dispositivo**, no el esquema:

- `device_profiles` declara capacidades, métricas con sus umbrales y qué
  **decodificador** de payload aplica. Añadir un tipo de red LoRa es añadir un
  decodificador en `server/decoders.js` y un perfil en la BD.
- La telemetría se guarda como **muestra con payload `jsonb`**, no como una
  columna por magnitud. Sin esto, la etapa 2 obligaría a añadir tensión de
  panel, corriente de carga, estado de relé y contador de ciclos como columnas,
  todas nulas para los perfiles que no las tienen.
- Lo específico de cámara térmica vive en tablas de extensión (`cameras`,
  `fire_estimates`), no en el núcleo de `events`.

Deliberadamente **no** se han inventado perfiles para la etapa 2: un perfil cuyo
decodificador no existe es peso muerto que miente sobre lo que la plataforma
sabe hacer. Se añaden cuando el firmware reporte esos campos.

---

## Qué está hecho y verificado

| Pieza | Fichero | Verificación |
|---|---|---|
| Esquema multi-tenant con RLS | `migrations/001` | Suite de aislamiento (`tools/test-aislamiento.js`) |
| Catálogo de perfiles | `migrations/002` | 3 perfiles reales del firmware v3 |
| Capa de datos y aislamiento | `server/pg.js` | El servidor no arranca si RLS no está completo |
| Migraciones con versión y hash inmutable | `server/migrate.js`, `server/esquema.js` | Arranque fallo-cerrado por versión |
| Plano de control | `server/tenants.js` | La credencial se reconcilia contra el nodo antes de emitirse |
| Login por correo, sesión atada a un cliente | `server/auth.js` | Rol comprobado en BD en cada petición |
| Ingesta multi-tenant | `server/ingest.js`, `server/decoders.js` | Suite de ingesta (`tools/test-ingesta.js`) |
| Freno de caudal con cubo aparte para emergencias | `server/limites.js` | Un límite de plan no bloquea jamás una alarma |
| API del panel por cliente | `server/index.js` | Cero llamadas a `control()` |
| Panel con cliente activo y selector | `public/`, `views/` | Verificado en navegador |
| Gestión del inventario (secciones del armazón) | `server/gestion.js`, `public/js/gestion.js` | Suite de gestión (`tools/test-gestion.js`) |
| Paquete de provisión (transporte de tokens e inventario) | `server/provision.js` | El flasher ya no lo importa; destino final del flujo pendiente de decidir |
| Flasher de binario único | `flasher/server/index.js` | Compila y flashea sólo el entorno `fabrica`; sin plantillas ni secretos |
| Gestión de las personas del cliente | `server/usuarios.js`, `public/js/operaciones.js` | Suite de usuarios; sección `#/usuarios` con invitación y roles |
| Inicio operativo (`GET /api/inicio`) | `server/gestion.js`, `public/js/operaciones.js` | Actividad 24 h, mínimos de flota y nodos que requieren atención |
| Custodia de la frase de paso de la red (opcional) | `migrations/005`, `server/escrow.js` | Suite de custodia (`tools/test-escrow.js`); sin `ESCROW_KEY` no arranca sus rutas |
| Armazón único con el emplazamiento como ámbito | `views/app.html`, `public/js/armazon.js`, `mapa.js` | Verificado en navegador: Leaflet vivo entre secciones, alarmas sin filtrar |
| Plantillas de emplazamiento (andamio) | `migrations/007`, `server/plantillas.js` | Cubiertas por la misma suite de gestión |
| Avisos y escalado por cliente/sitio | `migrations/009`, `server/alerting.js`, `tools/notification-worker.js` | UI, cola durable, SMTP/webhook, reintentos, SSRF e intentos auditables |
| Despliegue TLS y restauración ensayada | `platform/deploy/` | Caddy, app sin credencial admin, copia y restore-drill en base temporal; falta validar en host real |
| Perfil operativo del despliegue y del sitio | `migrations/010`, `server/tenants.js`, `server/gestion.js` | `managed/on_premise`; sitio planificado, en puesta en marcha, operativo, mantenimiento o retirado |
| Alta de clientes, export, importación | `tools/tenant.js`, `tools/import-sqlite.js` | La PoC de Collserola vive dentro del multi-tenant |
| Retención y particiones | `tools/retencion.js` | Informe en seco y aplicación |

`npm test` encadena **trece suites** —huellas de migración, transportes de aviso,
aislamiento, frontera, triangulación, puente MQTT, ingesta, panel, gestión, usuarios,
proveedor, alerting y custodia—, todas en verde
contra el código actual. El total exacto lo imprime cada suite al terminar,
así que aquí no se mantiene un recuento que envejece; la única cifra fijada a
mano es la del portero de la frontera (las llamadas a `control()` que la suite
inventaría
inventariadas), porque falla en CI si cambia. Siguen vigentes la ráfaga de 60
entregas consolidándose en 30 eventos y la triangulación cayendo sobre el foco
inyectado con ±20 m.

## Gestión del inventario

La gestión vive como secciones del armazón único (`/gestion` fue página propia
hasta que el panel se unificó; hoy redirige a `#/nodos`). El ciclo completo
—crear una red, dar de alta sus nodos, revisarlos, editar su ficha, emitir
credenciales y generar el paquete de provisión— se hace desde el navegador;
antes sólo existía en la CLI.

**El veredicto que condiciona toda la pantalla**: la plataforma no configura
nodos, configura fichas. No hay canal de bajada de configuración —el firmware
sólo sube, y su configuración entra por BLE o por el punto de acceso junto al
poste—, así que la interfaz separa en dos bloques con distinción visual fuerte
lo editable de lo que pertenece al hierro, con el motivo escrito al lado de cada
campo de sólo lectura. Desde que el flasher es de binario único ya no se compila
nada por nodo: el ID, el papel, la red y la provisión (URL y token incluidos)
se escriben por NVS desde la app de campo, junto al poste.

Un matiz que conviene no repetir mal: decir «es imposible llegar al nodo» sería
falso y alguien lo descubriría. Existe una bajada de **un bit** en producción —el
código HTTP que devuelve la plataforma hace que el nodo emita `MSG_CLOUD_ACK` y
dé por cerrado el reintento de esa alarma—, y el nodo levanta un servidor HTTP
en modo cliente. Lo que protege el hierro no es la topología: es que la
plataforma no guarda la clave de configuración ni tiene cliente saliente.

Ese principio tiene hoy **una excepción deliberada y acotada**: la custodia de
la frase de paso de la red (`migrations/005`, `server/escrow.js`), que existe
porque un cliente que pierde la frase pierde la red y recuperarla es subir a
cada poste con un cable. De la frase se deriva la clave de malla y de ésta el
código que abre los postes, así que se guarda cifrada (AES-256-GCM con
`ESCROW_KEY`, que vive en el entorno y no en la base: un volcado robado por sí
solo no sirve), leerla exige rol admin, cada lectura deja fila en
`network_key_access` —tabla sin `UPDATE` ni `DELETE` concedidos— y sin
`ESCROW_KEY` el módulo no arranca sus rutas: falla cerrado.

### Tres decisiones de esta parte

- **`planificado` es un estado de primera clase.** Un poste dado de alta que
  todavía no se ha instalado y uno instalado que ha dejado de responder no
  pueden verse igual en el mapa. El paso a activo lo hace el primer mensaje, no
  una persona.
- **Reposicionar es una acción aparte y con motivo.** Mover un poste sube
  `calib_version` de todas sus cámaras e invalida su histórico de estimaciones:
  que eso pudiera pasar por corregir una errata en el nombre era el fallo más
  fácil de introducir aquí.
- **Archivar una red apaga su ingesta de verdad**: revoca sus credenciales y
  sus postes desaparecen del mapa. Antes archivar era cosmético y el operador
  creía haber dado de baja un despliegue que seguía emitiendo y facturando.

### El emplazamiento como ámbito (migración 007)

Toda red pertenece a un emplazamiento (`site_id NOT NULL`, FK compuesta con
`RESTRICT`), los sitios tienen slug, ajustes y centro de mapa, y el panel entero
es un armazón único donde el sitio activo va en la URL. El armazón registra las
vistas operativas de cartera, inicio, mapa, inventario, avisos, personas,
auditoría, consumo y proveedor. La ruta por defecto depende del acceso: cartera
si la sesión ve varios clientes, inicio si ve uno solo. Dos reglas
empíricamente verificadas:

- **El sitio no filtra alarmas.** Con un emplazamiento activo, el inventario
  filtra (la tabla de nodos, las redes, la provisión) pero el contador, la
  banda y la lista de alertas del mapa muestran todo el cliente; los nodos de
  otros sitios se atenúan en el mapa, no desaparecen. Es la desviación
  deliberada del modelo UniFi: copiar su aislamiento por sitio perdería un
  fuego.
- **El slug de un sitio sí se puede cambiar** (no viaja a ningún hierro), a
  diferencia del de una red (va en la URL de ingesta provisionada). La
  migración 008 corrige además el comentario falso de la 001 que decía que una
  red podía cubrir varios sitios.

Las plantillas de emplazamiento son **andamio**: montan redes, nodos
planificados y huecos de cámara de una vez y no mantienen vínculo. El slug de
cada red se deriva del sitio (`montseny-red-1`) para que la misma plantilla
sirva en cinco montes. No pueden traer posiciones, calibración, claves ni
tokens: el validador las rechaza en voz alta, campo por campo.

### Lo que la pantalla hace visible y antes no lo estaba

Un poste flasheado y vivo cuya ficha no está dada de alta recibe un rechazo en
cada mensaje, **incluidas sus alarmas de incendio**: la malla funciona, el
router transmite, el servidor responde y la alarma se pierde. `#/nodos` lo
enseña arriba del todo, con el número de nodo y las veces que ha pasado en 24 h.
No había ningún otro sitio donde se viera.

### Lo que se arregló por el camino, y no era del multi-tenant

- **La triangulación no podía funcionar nunca** con Postgres: `triangulate.js`
  hacía `.replace()` sobre lo que ahora es un `Date`, así que la ventana
  temporal se comparaba contra `NaN` y no se publicaba ni un cruce, sin error a
  la vista. Verificado que ahora cae sobre el foco real.
- **El freno de fuerza bruta se podía vaciar a la carta**: hacía `clear()` al
  pasar de 5.000 entradas, así que 5.000 claves inventadas —sin necesidad de
  tener cuenta— borraban el antifuerza-bruta de todos los clientes, y el
  atacante elegía cuándo. Ahora es expulsión LRU.
- **El flasher hacía del segundo cliente una copia del primero**: duplicar una
  plantilla copiaba **verbatim** la clave de malla y el token de ingesta. Con la
  misma clave, los nodos de un cliente aceptan y reemiten las tramas del otro
  —y el código de emparejamiento se deriva de ella por AES-CMAC, así que el
  mismo código abre los postes de los dos—; con el mismo token, la plataforma
  resuelve los dos clientes al mismo. Se arregló entonces (`duplicate`
  regeneraba la clave y vaciaba token y URL, `validate` rechazaba repetidos), y
  el rediseño posterior del flasher a binario único hizo desaparecer la clase
  de fallo entera: ya no hay plantillas que duplicar ni secretos en el flasher,
  y clave, token y URL se asignan a cada nodo por NVS desde la app de campo.
- **El `eventId` del firmware es un `uint16` y vuelve a 1 al desbordar.** Sin
  acotar la deduplicación en el tiempo, un evento nuevo que reutiliza un número
  viejo haría `UPDATE` sobre la alarma antigua. Con la etapa 2 (relé, entradas)
  un nodo a un evento por minuto agota los 65.535 en unas seis semanas. Se ha
  añadido `dedup_epoch`, calculado en el servidor, **antes** de que entren datos
  de clientes: cambiar un `UNIQUE` con filas dentro es reconstruir la tabla otra
  vez.
- **El uplink no era atómico**: hacía cinco escrituras sueltas, así que una
  caída entre la primera y la segunda dejaba el mensaje registrado sin
  actualizar el estado del nodo. Ahora todo el procesamiento de un mensaje va en
  una transacción, lo que además cierra la carrera por la que los dos routers
  podían crear dos alertas del mismo evento.

---

## Lo que falta, por orden de urgencia

### 1. Fijar la CA en el firmware — BLOQUEANTE antes de exponer la ingesta

`src/uplink.cpp` llama a `http.begin(url)` en su forma de **un argumento**. Con
esquema `https`, el core de Arduino cae en `setInsecure()`: manda SNI pero **no
valida el certificado**. Quien se interponga en el WiFi o el 4G del router se
lleva el token de ingesta y, peor, puede tragarse alarmas devolviendo `200`
—`uplink.cpp` solo considera éxito 200 y 201—.

Ninguna cantidad de RLS sobrevive a un token robado en tránsito. Es
`begin(url, CA)` más un blob en flash. **No se ha hecho aquí porque hace falta
el certificado real del despliegue, que todavía no existe.** TLS es
infraestructura: es lo primero que hay que atender el día que se ponga el
proxy y lo primero que pregunta una auditoría.

### 2. Copia de seguridad: tooling cerrado, operación real pendiente

`platform/deploy/backup.sh` crea un `pg_dump` custom, lo valida con `pg_restore
--list`, lo sella con SHA-256 y aplica retención. `restore-drill.sh` restaura la
copia en una base temporal, abre el esquema y comprueba RLS antes de eliminarla.
**Recuperar un solo cliente ya está resuelto**: `tools/restaurar-cliente.js`
copia las filas de un cliente desde una base restaurada del volcado a la base
viva, en una transacción y con `app.tenant_id` fijado, de modo que la política
RLS **rechaza** cualquier fila que no sea de ese cliente. Un error de
programación aborta la transacción en vez de contaminar al vecino, y
`tools/test-restauracion.js` lo demuestra con un segundo cliente vivo al lado.

Sin `--confirmo` es un ensayo que imprime, tabla por tabla, cuántas filas hay en
la copia, cuántas vivas y cuántas borraría. Conserva la historia posterior a la
copia (auditoría, intentos de aviso, accesos a la custodia, uplinks,
telemetría), porque cuando hay que restaurar es justo cuando esa evidencia
documenta el incidente. Y se niega si el esquema de la copia no coincide con el
vivo: restaurar filas de un esquema anterior no recupera datos, los corrompe en
silencio.

Lo que sigue faltando: programarlo y observarlo en el host real, y **archivado
de WAL** si algún día hace falta un RPO menor. Hoy el RPO es de hasta 24 h y
está dicho con ese número en `platform/deploy/README.md`, que también trae el
procedimiento paso a paso. El export por cliente sigue siendo la pieza de
retorno (Data Act), que es otra cosa.

### 3. TLS y despliegue

`platform/deploy/compose.yaml` y `Caddyfile` proporcionan proxy TLS, app y worker
separados, `NODE_ENV=production`, `TRUST_PROXY_HOPS=1` y `PUBLIC_BASE_URL`. La app
no recibe la credencial dueña. Sigue pendiente desplegarlo en el host y dominio
reales, obtener el certificado y verificar desde fuera cookies, HSTS, rate limit
y restauración. Esto tampoco fija la CA en el firmware.

### 4. Consola del proveedor

`#/proveedor` permite al personal del proveedor listar, dar de alta y
suspender/reactivar clientes. El alta crea cliente, owner y primer emplazamiento
en una transacción y muestra la contraseña nueva una sola vez. Siguen faltando
consumo agregado, credenciales a vista de pájaro y un flujo de soporte más rico;
la CLI se conserva como vía de recuperación.

### 5. MQTT por cliente

Necesita firmware nuevo: los topics son `#define` (`include/config.h`) y
`applyProv` no acepta reescribir el broker. Mientras eso no exista, el puente
está atado a un cliente declarado (`MQTT_TENANT_SLUG`) y **se niega a arrancar
sin él**: aceptar mensajes que no se pueden atribuir es peor que no tener la vía.
El diseño para cuando haya firmware: topic `rcr/t/<cliente>/...`, usuario de
broker por cliente con ACL, y el puente derivando el cliente del **usuario
conectado** y verificándolo contra el topic, nunca sólo del topic.

### 6. Reglas y avisos por cliente

La base operativa ya existe en `migrations/009` y `server/alerting.js`: canales
de correo o webhook, políticas globales o por emplazamiento, pasos con demora,
exclusión explícita de simulaciones, cola durable e idempotente en la misma
transacción que crea la alarma, supresión por acuse/clear y auditoría de la
configuración. Todo queda bajo RLS y el panel sólo entrega destinos enmascarados
a quien tiene rol de lectura.

`tools/notification-worker.js` reclama filas por cliente bajo RLS, entrega por
SMTP o webhook HTTPS, reintenta con backoff y registra cada intento. Los
webhooks no siguen redirecciones, bloquean redes privadas/reservadas y pueden
firmarse con HMAC.

**El correo se escribe para quien está de guardia** (`componeEmail` en
`server/notification-transports.js`): asunto con severidad, qué pasa, nodo y
emplazamiento (`[CRITICA] Canal 1 · Temperatura 34 °C · Heltec A · Taller`);
cuerpo con el sentido del umbral, la posición con enlace a OpenStreetMap y la
hora en `NOTIFY_TZ` (por defecto `Europe/Madrid`). El payload
`rcr.notification.v1` gana, sin romper a nadie, `detail` (para
`umbral-canal`: canal, medida, valor, unidad y umbral, en lista cerrada; nunca
el JSON libre del evento) e `installation.lat/lon`.

**Cada canal se puede probar de verdad** (`POST
/api/notification-channels/:id/test`): envía un mensaje real, escrito para que
se lea `PRUEBA` antes que nada, y sólo si el transporte lo acepta sella
`verified_at`. Antes de esto, `verified_at` era una columna que nadie escribía y
el panel pintaba todos los canales en ámbar para siempre: una etiqueta que no
significaba nada. Ojo con lo que la prueba demuestra y lo que no: un canal sin
verificar **entrega igual**; verificar sólo prueba que el destino existe y
acepta el mensaje.

El panel enseña además el **rastro de una alarma**
(`GET /api/notification-deliveries?event=<id>`): paso, canal, destino usado,
hora programada, hora de envío y motivo del fallo. Junto con `acked_por` del
historial de alarmas, es el expediente completo de un incidente, que es lo que
pide un pliego cuando habla de trazabilidad.

Falta validar un SMTP y un receptor reales de punta a punta —el guardia de SSRF
bloquea `127.0.0.1` a propósito, así que el camino de éxito no se puede simular
en la suite— y decidir si SMS entra en el producto; no se promete hasta superar
esa prueba externa.

### 6b. Qué firmware lleva cada nodo (migración 011)

Hasta ahora la plataforma no lo sabía **y no podía saberlo**: la telemetría de
uplink no trae la versión y el nodo sólo la publica por su enlace de
configuración local. El flasher, desde el 31/08/2026, escribe un manifiesto por
grabación (versión, commit, **sha256 del binario**, puerto y fecha) que se
quedaba en el portátil de quien flashea.

`node_firmware` lo recoge como **historial** por nodo, con la procedencia del
dato (`flasher_manifest`, `config_link`, `manual`) y sin permiso de `DELETE`
para el rol de aplicación: qué binario llevó un poste es evidencia de
cumplimiento, no una nota. El manifiesto se pega tal cual en la ficha del nodo,
porque identifica el **puerto del taller**, no el poste: la atribución la hace
una persona.

Para qué sirve, sin adornos: el Reglamento de Ciberresiliencia obliga a mantener
el producto parcheado durante todo su ciclo de vida y a notificar
vulnerabilidades explotadas en 24 horas. Cuando salga un CVE del ESP32, esta
tabla es la única respuesta a «¿qué postes hay que ir a actualizar?». Y sin canal
OTA, esa lista se traduce en desplazamientos, así que más vale que sea exacta.
Lo que **no** resuelve es actualizar: sigue sin haber FUOTA, y sigue siendo una
decisión declarada, no un olvido.

### 6c. La puerta de despliegue

`.github/workflows/platform.yml` ejecuta las quince suites en cada push y en cada pull
request, con PostgreSQL 16 como servicio y el rol de aplicación creado
`NOSUPERUSER NOBYPASSRLS`. Ese detalle no es adorno: si el CI arrancase el
servidor con el rol dueño, la suite de aislamiento pasaría **sin probar nada**.
El servidor se arranca además con `DATABASE_ADMIN_URL` vacío, como en
producción.

Antes de esto, la afirmación «el inventario de frontera falla en integración
continua» era aspiracional: no existía ningún fichero de CI en el repositorio.

### 7. Perfil de despliegue mono-cliente / on-premise

Un cliente que exija la plataforma en su propio hierro, o una instalación en
monte sin Internet, sigue siendo un segmento vendible. Se conserva como **perfil
de despliegue**, no como arquitectura alternativa. `migrations/010` lo hace
explícito con `tenants.deployment_profile = managed | on_premise`, y la CLI de
alta acepta `--deployment`. El sitio también tiene un ciclo de puesta en servicio
separado de su salud técnica para no llamar avería a una instalación planificada.

El runbook base vive en `platform/deploy/README.md`: topología, secretos, TLS,
worker, copia y ensayo de restauración. Sigue pendiente validarlo sobre el
hierro y dominio de un cliente y cerrar el diagnóstico sin acceso al plano del
proveedor.

---

## Coordinación con la otra sesión

`android/` y `docs/config-link.md` los lleva otra sesión. **No se han tocado.**
Lo que tiene que absorber la app está detallado en
[`platform-api.md`](platform-api.md), sección «Escritura de la ficha de un
nodo», y en resumen es:

1. **El login es por correo**, no por nombre de usuario, y devuelve el cliente
   de la sesión. Con acceso a varios clientes la respuesta es
   `{ needsTenant: true, tenants: [...] }` **sin token**: hay que repetir el
   login indicando `tenant`.
2. **Con varias redes por cliente hay que decir a cuál** se sube la ficha
   (`?network=<slug>` o `"network"` en el cuerpo). Con una sola se resuelve
   sola. Con varias, `400` y no se adivina: escribir la ficha en el poste
   equivocado mueve el vértice desde el que se proyectan los fuegos.
3. **Los identificadores de alerta son UUID.** El id de nodo sigue siendo el
   `NODE_ID` del firmware, así que las rutas de ficha y calibración no cambian.
4. **Rol `installer`**: es el rol natural de la app de campo. Escribe ficha y
   calibración, y nada más.
5. El `429` del freno de caudal: `uplink.cpp` sólo acepta 200/201, así que lo
   leería como línea caída y dispararía una conmutación de enlace inútil. Por
   eso el cubo de telemetría está dimensionado muy por encima del caudal normal
   y las emergencias devuelven `503` (reintenta) y nunca `429`.
6. **Los umbrales de contacto viajan en `/api/overview` con estos nombres**, y
   la app depende de ellos: `refreshAfterMs` global y, por nodo,
   `status.refresh_after_ms` y `status.offline_after_ms`. El refresco es el
   primer nivel de degradación —falta UN latido— y por defecto es un tercio
   del umbral de caída, que equivale a tres latidos perdidos. Hoy
   `refresh_after_ms` sólo se puede fijar en `tenants.settings` y **nada lo
   escribe** (ni la CLI ni el API): mientras no haya vía de escritura, el
   ajuste explícito para otras cadencias queda pendiente.

---

## Riesgos vivos

- **El único riesgo que sobrevivió al análisis adversarial**: que el refactor
  rompiera la detección de incendios que ya funcionaba. Es real y por eso hay
  43 comprobaciones que lo vigilan —deduplicación, no-degradación de la
  posición, rearme y re-disparo, credencial que identifica al emisor—. Hay que
  ejecutarlas **antes de cada despliegue**, no una vez.
- **La credencial mal emitida es la grieta que RLS no tapa.** Una fila de
  `ingest_credentials` con el `tenant_id` equivocado escribe alarmas en el
  cliente equivocado y las políticas la dejan pasar, porque el contexto ya viene
  mal resuelto desde arriba. Se reconcilia contra el nodo al emitirla y toda
  emisión y revocación queda auditada, pero el alta manual sigue siendo el punto
  donde se puede meter la pata.
- **La partición por defecto de la telemetría no debería tener filas nunca.** Si
  las tiene, es que se pasó un mes sin crear su partición; no se pierde nada,
  pero ya no se puede adjuntar la partición de ese mes.
  `tools/retencion.js` lo avisa: hay que mirarlo.
- **Los seis nodos siguen pendientes de reflashear.** Nada de este trabajo lo
  cambia: la ingesta es compatible hacia atrás, pero la clave de malla y el
  protocolo v3 siguen exigiéndolo.
