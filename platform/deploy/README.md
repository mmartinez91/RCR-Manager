# Perfil de producción gestionado / on-premise

Este perfil ejecuta la misma plataforma multi-tenant en ambos modelos. No crea
una arquitectura paralela: Caddy termina TLS, `app` sirve HTTP sólo en la red de
Docker, `notifications` transporta la cola durable y PostgreSQL conserva RLS.

## Primera puesta en marcha

1. Copia `.env.production.example` a `.env.production` y genera todos los
   secretos. El fichero real está ignorado por Git.
2. Levanta sólo PostgreSQL: `docker compose up -d db`.
3. Crea el rol sin `BYPASSRLS` y copia la contraseña que imprime:
   `docker compose --profile ops run --rm admin node tools/pg-bootstrap.js`.
4. Pon esa contraseña en `DATABASE_APP_PASSWORD` y aplica migraciones:
   `docker compose --profile ops run --rm admin node server/migrate.js`.
5. Levanta `app`, `notifications` y `proxy`: `docker compose up -d`.
6. Comprueba `https://<PUBLIC_HOST>/healthz` y que el panel muestra la sección
   Avisos. El firmware debe usar esa URL HTTPS con su CA fijada; el proxy no
   corrige un firmware que use `setInsecure()`.

El contenedor de aplicación no recibe `DATABASE_ADMIN_URL`: una vulnerabilidad
del servidor no puede alterar el esquema ni saltarse RLS con la credencial de
migración.

## Copia y restauración ensayada

- Copia manual o programada: `docker compose --profile ops run --rm backup`.
- Ensayo real sobre una base temporal: `docker compose --profile ops run --rm restore-drill`.

El ensayo verifica SHA-256, restaura con `pg_restore`, abre las tablas, lee la
versión de esquema y comprueba que ninguna tabla con `tenant_id` haya perdido
RLS. La base temporal se elimina incluso si el ensayo falla. Programa ambos
comandos desde el planificador del host y alerta si el código de salida no es
cero; una copia sin ensayo no se considera operativa.

Antes de una migración, ejecuta `backup` y `restore-drill`.

### Objetivo de punto de recuperación, dicho sin adornos

La copia es **nocturna y completa**, verificada con SHA-256 y `pg_restore
--list`. No hay archivado de WAL, así que el RPO real es **de hasta 24 horas**:
en el peor caso se pierde el día en curso. Para el caso de uso actual
(telemetría cada 5 min y alarmas que además viajan por los avisos configurados)
es una decisión consciente, no un olvido; si un pliego exige RPO de minutos,
hay que añadir archivado continuo de WAL y eso cambia el coste de operación.
Dígase el número antes de firmar, no después.

## Restaurar UN cliente sin retroceder a los demás

Es la operación que la base compartida no regala: los otros clientes llevan
horas operando desde que se hizo la copia y no pueden viajar al pasado. Nunca
se restaura el volcado completo encima de producción.

1. Elige la copia y comprueba qué hay disponible:

       docker compose --profile ops run --rm --entrypoint sh backup \
         -c 'ls -la /backups'

2. Restáurala en una base **desechable** del mismo servidor (no en la viva).
   El nombre sólo admite letras, dígitos y `_`:

       docker compose --profile ops run --rm --entrypoint sh backup -c '
         createdb rescate_20260903 &&
         pg_restore --dbname=rescate_20260903 --no-owner --no-privileges \
                    --exit-on-error /backups/rcr-<sello>.dump'

3. **Ensayo obligatorio.** Sin `--confirmo` la herramienta no escribe nada:
   imprime tabla por tabla cuántas filas hay en la copia, cuántas hay vivas y
   cuántas borraría. Lee esa lista antes de seguir:

       docker compose --profile ops run --rm admin \
         node tools/restaurar-cliente.js --desde-bd=rescate_20260903 --cliente=<slug>

4. Aplícalo:

       docker compose --profile ops run --rm admin \
         node tools/restaurar-cliente.js --desde-bd=rescate_20260903 --cliente=<slug> --confirmo

5. Borra la base desechable, que contiene los datos de TODOS los clientes:

       docker compose --profile ops run --rm --entrypoint dropdb backup rescate_20260903

Qué garantiza la herramienta, y qué no:

- **Un cliente y sólo uno.** Escribe con el rol de aplicación y con
  `app.tenant_id` fijado, así que la política RLS rechaza cualquier fila de otro
  cliente: un error de programación aborta la transacción en vez de contaminar.
  `tools/test-restauracion.js` lo comprueba con un segundo cliente vivo al lado.
- **Todo o nada.** Una sola transacción. Si algo falla, el cliente se queda
  exactamente como estaba.
- **No pisa la historia.** La auditoría, los intentos de aviso, los accesos a la
  clave custodiada, el registro de uplinks y la telemetría posteriores a la copia
  se conservan y sólo se rellena lo que falte: cuando hay que restaurar es
  justo cuando esa evidencia documenta el incidente. Con `--solo-anadir` ninguna
  tabla se borra, para el caso de haber perdido filas sin corromper el resto.
- **No devuelve contraseñas viejas.** Las cuentas se reinsertan sólo si faltan:
  una persona puede pertenecer a varios clientes y su contraseña actual es más
  nueva que la de la copia.
- **Se niega si el esquema no coincide.** Restaurar filas de un esquema anterior
  no recupera datos, los corrompe en silencio. Si la copia es de antes de una
  migración, hay que migrar la copia primero.
- **No es un export para el cliente.** Para entregarle sus datos (Data Act) está
  `npm run tenant -- export --slug=<cliente>`, que es otra cosa.

Ensáyalo con un cliente de prueba **antes** de necesitarlo, y anota en el parte
de incidencia la fecha de la copia usada: restaurar sin dejar constancia de a
qué momento se ha vuelto convierte una recuperación en un misterio.
