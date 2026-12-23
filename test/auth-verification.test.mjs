import { startApi } from './setup.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, test } from 'node:test';

const { call, login, db } = await startApi();
const { env } = await import('../dist/config/env.js');
const { emailService } = await import('../dist/shared/services/email.service.js');
const { cleanupService } = await import('../dist/shared/services/cleanup.service.js');

const password = 'Fixture#Secure72';
const hash = value => createHash('sha256').update(value).digest('hex');
const register = (username, email = username + '@example.test') =>
  call('/api/auth/register', { method: 'POST', body: { username, email, password } });
const signin = email => call('/api/auth/login', { method: 'POST', body: { email, password } });
const cookies = res => res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
const resend = email => call('/api/email-verification/resend-unverified', { method: 'POST', body: { email } });
const verify = token => call('/api/email-verification/verify/' + encodeURIComponent(token));
const links = async id => (await db.query(
  'SELECT token, status FROM email_verifications WHERE user_id = $1 ORDER BY id', [id],
)).rows;

afterEach(() => { env.EMAIL_VERIFICATION_REQUIRED = false; });

test('a duplicate registration preserves the original account, password and verification link', async t => {
  env.EMAIL_VERIFICATION_REQUIRED = true;
  const send = t.mock.method(emailService, 'sendVerificationEmail', async () => true);
  const registration = await register('registration_owner');
  assert.equal(registration.status, 201);
  const { id, email, username, verificationRequired, verificationEmailSent } = registration.body.data;
  assert.ok(verificationRequired && verificationEmailSent);
  const token = send.mock.calls[0].arguments[1];
  assert.ok(!JSON.stringify(registration.body).includes(token));
  assert.deepEqual(await links(id), [{ token: hash(token), status: 'pending' }]);
  assert.equal((await signin(email)).status, 403);

  const conflict = await call('/api/auth/register', {
    method: 'POST', body: { username: 'other_name', email: email.toUpperCase(), password: 'Other#Password91' },
  });
  assert.equal(conflict.status, 409);
  assert.equal((await register(username, 'unrelated@example.test')).status, 409);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(await links(id), [{ token: hash(token), status: 'pending' }]);
  assert.equal((await verify(token)).status, 200);
  const session = await signin(email);
  assert.equal(session.status, 200);
  assert.equal(session.body.data.id, id);
  assert.equal(session.body.data.username, username);
  assert.equal((await register('third_name', email)).status, 409);
});

test('expired links fail, retries respect the cooldown and concurrent confirmations succeed once', async t => {
  env.EMAIL_VERIFICATION_REQUIRED = true;
  const send = t.mock.method(emailService, 'sendVerificationEmail', async () => true);
  const { id, email, username } = (await register('confirmation_owner')).body.data;
  const expired = send.mock.calls[0].arguments[1];
  const absent = await resend('nonexistent@example.test');
  const cooldown = await resend(email);
  assert.equal(cooldown.status, 200);
  assert.equal(cooldown.body.message, absent.body.message);
  assert.equal(send.mock.callCount(), 1);

  await db.query('UPDATE email_verifications SET expires_at = now() WHERE user_id = $1', [id]);
  assert.equal((await verify(expired)).status, 400);
  assert.equal((await signin(email)).status, 403);
  const resends = await Promise.all([resend(email), resend(username)]);
  assert.ok(resends.every(r => r.status === 200 && r.body.message === absent.body.message));
  assert.equal(send.mock.callCount(), 2);
  const token = send.mock.calls[1].arguments[1];
  assert.notEqual(token, expired);
  assert.equal((await verify(expired)).status, 400);
  const confirmations = await Promise.all([verify(token), verify(token)]);
  assert.deepEqual(confirmations.map(r => r.status).sort(), [200, 400]);
  assert.deepEqual(await links(id), [
    { token: hash(expired), status: 'expired' },
    { token: hash(token), status: 'verified' },
  ]);
  const { rows: [user] } = await db.query('SELECT email_verified, registration_pending FROM users WHERE id = $1', [id]);
  assert.deepEqual(user, { email_verified: true, registration_pending: false });
});

test('undelivered links are discarded without delaying a retry or deleting the account', async t => {
  env.EMAIL_VERIFICATION_REQUIRED = true;
  const send = t.mock.method(emailService, 'sendVerificationEmail', async () => false);
  const response = await register('delivery_retry');
  assert.equal(response.status, 201);
  const { id, email, verificationEmailSent } = response.body.data;
  assert.equal(verificationEmailSent, false);
  assert.deepEqual(await links(id), []);
  send.mock.mockImplementation(async () => true);
  assert.equal((await resend(email)).status, 200);
  assert.equal((await verify(send.mock.calls[1].arguments[1])).status, 200);
  assert.equal((await signin(email)).body.data.id, id);
});

test('an authenticated owner can resend with the empty body used by the browser', async t => {
  const send = t.mock.method(emailService, 'sendVerificationEmail', async () => true);
  const { email, verificationRequired } = (await register('optional_owner')).body.data;
  assert.equal(verificationRequired, false);
  const as = cookies(await signin(email));
  const path = '/api/email-verification/resend';
  assert.equal((await call(path, { as, method: 'POST', body: { email: 'other@example.test' } })).status, 403);
  assert.equal((await call(path, { as, method: 'POST', body: {} })).status, 200);
  assert.equal(send.mock.calls[0].arguments[0], email);
  assert.equal((await call(path, { as, method: 'POST', body: {} })).status, 429);
  assert.equal(send.mock.callCount(), 1);
});

test('profile review requires the account owner and keeps manual review separate from email links', async t => {
  const owner = await login('alfie.solomons');
  const other = await login('thomas.shelby');
  const { rows: [{ email }] } = await db.query("SELECT email FROM users WHERE username = 'alfie.solomons'");
  const base = '/api/user-verification';
  const status = base + '/status/' + encodeURIComponent(email);
  const options = { method: 'POST', body: { email } };
  for (const [path, opts] of [[status, {}], [base + '/request', options], [base + '/resend', options]]) {
    assert.equal((await call(path, opts)).status, 401);
    assert.equal((await call(path, { ...opts, as: other })).status, 403);
  }
  const send = t.mock.method(emailService, 'sendProfileReviewEmail', async () => true);
  const auto = t.mock.method(emailService, 'sendVerificationEmail', async () => true);
  await db.query('UPDATE users SET is_verified = false WHERE email = $1', [email]);
  const requested = await call(base + '/request', { ...options, as: owner });
  assert.equal(requested.status, 201);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(auto.mock.callCount(), 0);
  assert.equal((await call(status, { as: owner })).body.data.status, 'pending');
  const list = await call(base + '/admin/all', { as: other });
  const item = list.body.data.find(v => v.email === email);
  assert.ok(item && !Object.hasOwn(item, 'token'));
});

test('migration is repeatable and only binds legacy links issued during the current registration', async () => {
  const { id, email } = (await register('legacy_fixture')).body.data;
  const [original, obsolete] = [randomUUID(), randomUUID()];
  await db.query(`
    INSERT INTO email_verifications (email, token, created_at, expires_at, status)
    VALUES ($1, $2, now(), now() + interval '10 minutes', 'pending'),
           ($1, $3, now() - interval '1 day', now() + interval '10 minutes', 'pending')
  `, [email, original, obsolete]);
  const migration = await readFile(new URL('../scripts/harden-email-verification.sql', import.meta.url), 'utf8');
  await db.query(migration);
  await db.query(migration);
  assert.deepEqual(await links(id), [{ token: hash(original), status: 'pending' }]);
  assert.equal((await verify(obsolete)).status, 404);
  assert.equal((await verify(original)).status, 200);
});

test('daily cleanup keeps existing accounts and live sessions, and purges expired credentials once', async t => {
  t.mock.method(emailService, 'sendVerificationEmail', async () => true);
  const optional = (await register('kept_optional')).body.data;
  env.EMAIL_VERIFICATION_REQUIRED = true;
  const pending = (await register('abandoned_signup')).body.data;
  const used = (await register('kept_login')).body.data;
  const fresh = (await register('fresh_signup')).body.data;
  env.EMAIL_VERIFICATION_REQUIRED = false;
  const session = await signin(used.email);
  assert.equal(session.status, 200);
  const active = await signin(used.email);
  assert.equal(active.status, 200);
  await db.query("UPDATE users SET created_at = now() - interval '8 days' WHERE id = ANY($1::uuid[])",
    [[optional.id, pending.id, used.id]]);
  // PostgreSQL timestamps carry microseconds while the API clock uses milliseconds.
  // Use a past instant for the cleanup fixture, independent of the runner speed.
  await db.query("UPDATE users SET password_reset_token_hash = $1, password_reset_expires_at = now() - interval '1 minute' WHERE id = $2",
    [hash(randomUUID()), used.id]);
  await db.query("UPDATE email_verifications SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [used.id]);
  const oldRefresh = session.headers.getSetCookie().find(c => c.startsWith('refresh_token=')).split(';')[0].split('=')[1];
  await db.query("UPDATE refresh_tokens SET expires_at = now() - interval '1 minute' WHERE token = $1", [hash(oldRefresh)]);
  assert.equal(await cleanupService.cleanExpiredUnverifiedAccounts(), 0);

  env.EMAIL_VERIFICATION_REQUIRED = true;
  const preview = await cleanupService.getCleanupStats();
  assert.equal(preview.unverifiedAccountsCount, 1);
  assert.equal(preview.expiredSessionsCount, 1);
  assert.equal(preview.expiredPasswordResetsCount, 1);
  const results = await cleanupService.runAllCleanupTasks();
  assert.equal(results.unverifiedAccounts, 1);
  assert.equal(results.expiredSessions, 1);
  assert.equal(results.expiredPasswordResets, 1);
  assert.ok(results.emailVerifications >= 1);
  const { rows } = await db.query(`
    SELECT id, registration_pending, password_reset_token_hash, password_reset_expires_at
    FROM users WHERE id = ANY($1::uuid[])
  `, [[pending.id, optional.id, used.id, fresh.id]]);
  assert.deepEqual(rows.map(r => r.id).sort(), [optional.id, used.id, fresh.id].sort());
  assert.ok(rows.every(r => r.password_reset_token_hash === null && r.password_reset_expires_at === null));
  assert.equal(rows.find(r => r.id === used.id).registration_pending, false);
  assert.deepEqual(await links(pending.id), []);
  assert.deepEqual(await links(used.id), []);
  assert.equal((await links(fresh.id)).length, 1);
  assert.equal((await db.query('SELECT 1 FROM refresh_tokens WHERE user_id = $1', [used.id])).rowCount, 1);
  assert.equal((await cleanupService.runAllCleanupTasks()).totalCleaned, 0);
});
