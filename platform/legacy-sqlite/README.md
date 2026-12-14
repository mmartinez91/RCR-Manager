# Implementación mono-instalación (SQLite) — solo referencia

Aquí están `db.js` y `seed.js` de la plataforma **antes** del multi-tenant.
Nada del servidor los importa: el esquema vive ahora en `../migrations/` sobre
PostgreSQL y el acceso a datos en `../server/pg.js`.

Se conservan por dos motivos concretos, y los dos caducan:

1. **Leer una base antigua.** `../tools/import-sqlite.js` importa
   `data/rcr.db` dentro de un cliente del SaaS. Si aparece una copia de
   una instalación vieja con un esquema aún anterior, aquí está el DDL que la
   generó (incluidas las migraciones `ensureColumn`, que no dejaban rastro de
   versión: por eso la base viva no tenía `users.token_version`).

2. **Auditar la traducción.** Cada decisión del esquema nuevo se puede
   comparar con la que sustituye: la deduplicación por `(origin_id, event_id)`,
   la regla de no-degradación de la geolocalización, los rangos de validación
   del ingest.

Cuando el multi-tenant esté en producción y no queden bases SQLite que
importar, este directorio se borra.
