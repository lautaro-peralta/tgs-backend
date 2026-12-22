import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const { envSchema } = await import('../dist/config/env.js');

const production = {
  NODE_ENV: 'production',
  JWT_SECRET: 'only-for-testing-config-validation',
  ALLOWED_ORIGINS: 'https://web.example.test,https://second.example.test',
  FRONTEND_URL: 'https://web.example.test',
};

test('requires enabled controls and an explicit trusted HTTPS origin in production', () => {
  assert.ok(envSchema.safeParse(production).success);
  for (const change of [
    { ENABLE_RATE_LIMITING: '0' }, { ENABLE_SECURITY_HEADERS: 'false' },
    { EMAIL_VERIFICATION_REQUIRED: 'FALSE' }, { TRUST_PROXY: 'invalid' },
    { ENABLE_RATE_LIMITING: 'ture' }, { FRONTEND_URL: undefined },
    { FRONTEND_URL: 'https://other.example.test' }, { FRONTEND_URL: 'http://web.example.test' },
    { ALLOWED_ORIGINS: 'https://web.example.test,https://*.example.test' },
    { ALLOWED_ORIGINS: 'https://web.example.test,https://user@second.example.test' },
  ]) assert.equal(envSchema.safeParse({ ...production, ...change }).success, false);
});

test('schema creation rejects production, remote hosts and unrecognized database names before connecting', () => {
  for (const change of [{ NODE_ENV: 'production' }, { DB_HOST: 'remote.example.test' }, { DB_NAME: 'live' }]) {
    const result = spawnSync(process.execPath, ['scripts/create-schema.mjs'], {
      encoding: 'utf8', env: { ...process.env, DB_HOST: 'localhost', DB_NAME: 'safe_test', ...change },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires a local development/);
  }
});

test('logs contain operational fields and omit bodies, credentials and user data', async () => {
  const { logFields } = await import('../dist/shared/utils/logger.js');
  const privateFields = { password: 'secret', email: 'name@example.test', dni: '00000000' };
  assert.deepEqual(logFields({
    requestId: 'test', status: 200, body: privateFields, ...privateFields, token: 'private',
    userAgent: 'user', ip: '127.0.0.1', userId: privateFields, err: new Error('sensitive'),
  }), { requestId: 'test', status: 200, errorType: 'Error' });
});

test('sample data reset is limited to the named local demo', () => {
  for (const change of [{ NODE_ENV: 'production', DB_NAME: 'tpdesarrollo' }, { DB_NAME: 'sample_evaluation' }, { DB_NAME: 'live' }]) {
    const result = spawnSync(process.execPath, ['scripts/seed-test-data.mjs', '--reset-demo'], {
      encoding: 'utf8', env: { ...process.env, ...change },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Uso:/);
  }
});
