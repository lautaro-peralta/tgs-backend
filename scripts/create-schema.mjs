import { MikroORM } from '@mikro-orm/core';
import config from '../dist/shared/db/orm.config.js';

// Provision a new local database. Existing deployments use reviewed migrations.
if (process.env.NODE_ENV === 'production' ||
    !['127.0.0.1', '::1', 'localhost'].includes(config.host) ||
    !/^(?:tpdesarrollo|[a-z0-9_]+_(?:test|evaluation))$/.test(config.dbName)) {
  throw new Error('schema:create requires a local development, test or evaluation database.');
}

const orm = await MikroORM.init(config);
try {
  const [state] = await orm.em.getConnection().execute(
    `SELECT current_database() AS db, EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    ) AS occupied`
  );
  if (state.db !== config.dbName || state.occupied) {
    throw new Error('The target must be an empty database. Use migrations for existing data.');
  }
  await orm.getSchemaGenerator().createSchema();
  console.log('Database schema created.');
} finally {
  await orm.close(true);
}
