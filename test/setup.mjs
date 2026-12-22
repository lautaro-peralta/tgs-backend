// Shared setup: points the app at a throwaway database, creates the schema and
// loads the seed. Import it before anything from ../dist.
import { readFile } from 'node:fs/promises';
import { after } from 'node:test';
import pg from 'pg';

const DB_NAME = process.env.TEST_DB_NAME ?? 'tgs_test';

// The schema is dropped on every run, so refuse anything that isn't a test database.
if (!/^[a-z0-9_]+_test$/.test(DB_NAME)) {
  throw new Error(`TEST_DB_NAME must end in "_test", got "${DB_NAME}"`);
}

Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_HOST: process.env.TEST_DB_HOST ?? 'localhost',
  DB_PORT: process.env.TEST_DB_PORT ?? '5432',
  DB_USER: process.env.TEST_DB_USER ?? 'postgres',
  DB_PASSWORD: process.env.TEST_DB_PASSWORD ?? 'postgres',
  DB_NAME,
  JWT_SECRET: 'test-only-secret-that-is-long-enough',
  LOG_LEVEL: 'error',
  TRUST_PROXY: 'false',
  REDIS_ENABLED: 'false',
  ENABLE_RATE_LIMITING: 'false',
  EMAIL_VERIFICATION_REQUIRED: 'false',
});

const connection = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
};

async function createDatabaseIfMissing() {
  const admin = new pg.Client({ ...connection, database: 'postgres' });
  await admin.connect();
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME]);
  if (!rowCount) await admin.query(`CREATE DATABASE "${DB_NAME}"`);
  await admin.end();
}

/** Starts the API on a free port with a freshly seeded database. */
export async function startApi() {
  await createDatabaseIfMissing();

  const { orm } = await import('../dist/shared/db/orm.js');
  const generator = orm.getSchemaGenerator();
  await generator.dropSchema();
  await generator.createSchema();

  const db = new pg.Client({ ...connection, database: DB_NAME });
  await db.connect();
  await db.query(await readFile(new URL('../scripts/seed-test-data.sql', import.meta.url), 'utf8'));

  const { app } = await import('../dist/app.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.end();
    await orm.close(true);
  });

  /** Calls the API; `as` is the cookie returned by `login`. */
  const call = async (path, { method = 'GET', body, as, headers } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body && { 'content-type': 'application/json' }),
        ...(as && { cookie: as }),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };

  /** Logs in a seeded user and returns the session cookie. */
  const login = async (username) => {
    const res = await call('/api/auth/login', {
      method: 'POST',
      body: { email: username, password: 'password123' },
    });
    if (res.status !== 200) throw new Error(`login ${username}: ${JSON.stringify(res.body)}`);
    return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  };

  return { call, login, db, base };
}
