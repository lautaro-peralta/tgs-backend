import { startApi } from './setup.mjs';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';

const { call, login, db } = await startApi();
const admin = await login('thomas.shelby');
const client = await login('alfie.solomons');

const stockOf = async (id) => (await db.query('SELECT stock FROM products WHERE id = $1', [id])).rows[0].stock;
const buy = (details, distributorDni = '45678901') =>
  call('/api/sales', { method: 'POST', as: client, body: { distributorDni, detail: 'Test order', details } });

test('health check answers', async () => {
  const res = await call('/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'healthy');
});

describe('authentication and roles', () => {
  test('a wrong password gets 401', async () => {
    const res = await call('/api/auth/login', { method: 'POST', body: { email: 'thomas.shelby', password: 'wrong' } });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'UNAUTHORIZED');
  });

  test('login answers with the personal data of the user', async () => {
    const res = await call('/api/auth/login', { method: 'POST', body: { email: 'alfie.solomons', password: 'password123' } });
    assert.equal(res.body.data.hasPersonalInfo, true);
    assert.equal(res.body.data.person.dni, '78901234');
  });

  test('the account owner can read and correct their contact details', async () => {
    const distributor = await login('john.shelby');
    const path = '/api/users/me/personal-info';
    const before = await call('/api/users/me', { as: distributor });
    assert.equal(before.status, 200);
    assert.ok(!Object.hasOwn(before.body.data, 'password'));
    assert.equal((await call(path, { method: 'PATCH', body: { address: 'Fixture street 18' } })).status, 401);
    assert.equal((await call(path, {
      method: 'PATCH', as: distributor, body: { address: 18 },
    })).status, 400);

    const address = 'Fixture street 18';
    const updated = await call(path, { method: 'PATCH', as: distributor, body: { address } });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.data.person.address, address);
    assert.equal((await call('/api/users/me', { as: distributor })).body.data.person.address, address);
    const { rows: [roleProfile] } = await db.query('SELECT address FROM distributors WHERE dni = $1', [
      before.body.data.person.dni,
    ]);
    assert.equal(roleProfile.address, address);
  });

  test('sales need a session, and a role that can see them', async () => {
    assert.equal((await call('/api/sales')).status, 401);
    assert.equal((await call('/api/sales', { as: client })).status, 403);
    assert.equal((await call('/api/sales', { as: admin })).status, 200);
  });

  test('rejects writes from an origin outside the browser allowlist', async () => {
    const res = await call('/api/auth/logout', {
      method: 'POST',
      as: admin,
      headers: { Origin: 'https://unrelated.example' },
    });
    assert.equal(res.status, 403);
  });

  test('restricts diagnostics and verification status to authorized sessions', async () => {
    assert.equal((await call('/health/detailed')).status, 401);
    assert.equal((await call('/health/detailed', { as: client })).status, 403);
    assert.equal((await call('/health/detailed', { as: admin })).status, 200);

    const { rows } = await db.query("SELECT email FROM users WHERE username = 'thomas.shelby'");
    const path = '/api/email-verification/status/' + encodeURIComponent(rows[0].email);
    assert.equal((await call(path)).status, 401);
    assert.equal((await call(path, { as: client })).status, 403);
  });

  test('only exposes private catalog and directory data to authorized users', async () => {
    const publicCatalog = await call('/api/products');
    assert.equal(publicCatalog.status, 200);
    assert.ok(publicCatalog.body.data.every(product => !Object.hasOwn(product, 'distributors')));
    const adminCatalog = await call('/api/products', { as: admin });
    assert.ok(adminCatalog.body.data.some(product => product.distributors?.length));

    for (const directory of ['/api/distributors', '/api/partners']) {
      assert.equal((await call(directory)).status, 401);
      assert.equal((await call(directory, { as: client })).status, 403);
      assert.equal((await call(directory, { as: admin })).status, 200);
    }

    const distributor = await login('michael.gray');
    const directory = await call('/api/distributors', { as: distributor });
    assert.deepEqual(directory.body.data.map(entry => entry.dni), ['56789012']);
  });

  test('rotates a refresh token once when requests overlap', async () => {
    const session = await login('thomas.shelby');
    const responses = await Promise.all([
      call('/api/auth/refresh', { method: 'POST', as: session }),
      call('/api/auth/refresh', { method: 'POST', as: session }),
    ]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 401]);
  });

  test('logout revokes the rotated session and preserves a separate login', async () => {
    const original = await login('thomas.shelby');
    const separate = await login('thomas.shelby');
    const renewed = await call('/api/auth/refresh', { method: 'POST', as: original });
    assert.equal(renewed.status, 200);
    const rotated = renewed.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ');

    const logout = await call('/api/auth/logout', { method: 'POST', as: original });
    assert.equal(logout.status, 200);
    assert.ok(logout.headers.getSetCookie().every(cookie => /HttpOnly; SameSite=Strict/.test(cookie)));
    assert.equal((await call('/api/auth/refresh', { method: 'POST', as: rotated })).status, 401);
    assert.equal((await call('/api/users/me', { as: rotated })).status, 401);
    assert.equal((await call('/api/users/me', { as: separate })).status, 200);
  });

  test('recovery uses generic responses, one-time links and revokes all old sessions', async t => {
    const username = 'freddie.thorne';
    const { rows: [user] } = await db.query('SELECT id, email FROM users WHERE username = $1', [username]);
    await db.query('UPDATE users SET email_verified = true WHERE id = $1', [user.id]);
    const oldSession = await login(username);
    const secondSession = await login(username);
    const { emailService } = await import('../dist/shared/services/email.service.js');
    t.mock.method(emailService, 'isAvailable', () => true);
    const delivery = t.mock.method(emailService, 'sendPasswordResetEmail', async () => true);
    const post = (action, body, as) => call('/api/password-reset/' + action, { method: 'POST', body, as });

    const existing = await post('request', { email: user.email });
    const unknown = await post('request', { email: 'unknown@example.test' });
    assert.equal(existing.status, 202);
    assert.equal(unknown.status, 202);
    assert.deepEqual(existing.body, unknown.body);
    assert.equal((await post('request', { email: user.email })).status, 202);
    assert.equal(delivery.mock.callCount(), 1);
    const [recipient, url] = delivery.mock.calls[0].arguments;
    assert.equal(recipient, user.email);
    const link = new URL(url);
    assert.equal(link.pathname, '/reset-password');
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    const { rows: [stored] } = await db.query('SELECT password_reset_token_hash FROM users WHERE id = $1', [user.id]);
    assert.equal(stored.password_reset_token_hash, createHash('sha256').update(token).digest('hex'));
    assert.deepEqual((await post('validate', { token })).body.data, { status: 'valid', isValid: true });

    const newPassword = 'NewTest#Password59';
    const results = await Promise.all([
      post('reset', { token, newPassword }, oldSession),
      post('reset', { token, newPassword }, oldSession),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
    assert.equal((await post('validate', { token })).body.data.isValid, false);
    assert.equal((await call('/api/users/me', { as: oldSession })).status, 401);
    assert.equal((await call('/api/auth/refresh', { method: 'POST', as: secondSession })).status, 401);
    assert.equal((await call('/api/auth/login', {
      method: 'POST', body: { email: username, password: 'password123' },
    })).status, 401);
    assert.equal((await call('/api/auth/login', {
      method: 'POST', body: { email: username, password: newPassword },
    })).status, 200);

    const expired = randomBytes(32).toString('hex');
    await db.query('UPDATE users SET password_reset_token_hash = $1, password_reset_expires_at = now() WHERE id = $2',
      [createHash('sha256').update(expired).digest('hex'), user.id]);
    assert.equal((await post('validate', { token: expired })).body.data.status, 'expired');
    assert.equal((await post('reset', { token: expired, newPassword })).body.code, 'TOKEN_EXPIRED');
  });

  test('applies role changes to existing sessions', async () => {
    const user = await login('michael.gray');
    const { rows } = await db.query("SELECT roles FROM users WHERE username = 'michael.gray'");
    await db.query("UPDATE users SET roles = ARRAY['USER'] WHERE username = 'michael.gray'");
    try {
      assert.equal((await call('/api/sales', { as: user })).status, 403);
    } finally {
      await db.query("UPDATE users SET roles = $1 WHERE username = 'michael.gray'", [rows[0].roles]);
    }
  });

  test('a distributor only sees their own sales', async () => {
    const distributor = await login('michael.gray');
    const res = await call('/api/sales?limit=100', { as: distributor });
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM sales s JOIN distributors d ON d.id = s.distributor_id WHERE d.dni = '56789012'`);
    assert.ok(rows[0].n > 0);
    assert.equal(res.body.meta.total, rows[0].n);
    assert.ok(res.body.data.every((s) => s.distributor.dni === '56789012'));
  });
});

describe('products', () => {
  test('search ignores case', async () => {
    const lower = await call('/api/products/search?q=whiskey');
    const upper = await call('/api/products/search?q=WHISKEY');
    assert.equal(lower.body.meta.total, 1);
    assert.deepEqual(lower.body.data, upper.body.data);
  });

  test('an underscore is not a wildcard', async () => {
    // Unescaped, "_rish" would match "Irish Whiskey".
    const res = await call('/api/products/search?q=_rish');
    assert.equal(res.status, 200);
    assert.equal(res.body.meta.total, 0);
  });

  test('limits product updates to the assigned distributor or an admin', async () => {
    const distributor = await login('michael.gray');
    const { rows } = await db.query(
      "SELECT dni FROM distributors WHERE dni <> '56789012' LIMIT 1",
    );
    const created = await call('/api/products', {
      method: 'POST',
      as: admin,
      body: { description: 'Access check product', price: 20, stock: 1, isIllegal: false, distributorsIds: [rows[0].dni] },
    });
    assert.equal(created.status, 201);
    const path = '/api/products/' + created.body.data.id;
    assert.equal((await call(path, { method: 'PATCH', as: distributor, body: { price: 21 } })).status, 403);
    assert.equal((await call(path, { method: 'PATCH', as: admin, body: { price: 21 } })).status, 200);

    const own = await call('/api/products', {
      method: 'POST',
      as: distributor,
      body: { description: 'Distributor catalog test', price: 10, stock: 1, isIllegal: false },
    });
    assert.equal(own.status, 201);
    const ownPath = '/api/products/' + own.body.data.id;
    assert.equal((await call(ownPath, { method: 'PATCH', as: distributor, body: { price: 11 } })).status, 200);
  });

  test('keeps historical sale details when a product is referenced', async () => {
    const { rows } = await db.query('SELECT product_id FROM sale_details LIMIT 1');
    const id = rows[0].product_id;
    const response = await call('/api/products/' + id, { method: 'DELETE', as: admin });
    assert.equal(response.status, 409);
    assert.equal((await call('/api/products/' + id)).status, 200);
  });

  test('prices keep their cents', async () => {
    const product = { description: 'Peaky Cap', detail: 'Flat cap, tweed', price: 45.5, stock: 10, isIllegal: false };
    const created = await call('/api/products', { method: 'POST', as: admin, body: product });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.price, 45.5);
    const read = await call(`/api/products/${created.body.data.id}`, { as: admin });
    assert.equal(read.body.data.price, 45.5);

    const again = await call('/api/products', { method: 'POST', as: admin, body: product });
    assert.equal(again.status, 409);
  });
});

describe('price per distributor', () => {
  // John Shelby and Charlie Strong both sell the Irish Whiskey (45).
  const JOHN = '45678901';
  const CHARLIE = '33333333';
  const setPrice = (price, { dni = JOHN, as = admin, id = 1 } = {}) =>
    call(`/api/products/${id}/distributors/${dni}/price`, { method: 'PUT', as, body: { price } });
  const pricesOf = (product) => Object.fromEntries(product.distributors.map((d) => [d.dni, d.price]));
  const listed = async () => (await call('/api/products?limit=100', { as: admin })).body.data.find((p) => p.id === 1);

  test('changing one leaves the others, and the product, as they were', async () => {
    const res = await setPrice(52.5);
    assert.equal(res.status, 200);
    for (const product of [res.body.data, await listed()]) {
      assert.equal(product.price, 45);
      assert.deepEqual(pricesOf(product), { [JOHN]: 52.5, [CHARLIE]: 45 });
    }
  });

  test('a sale charges the price of its distributor, and keeps it', async () => {
    const john = await buy([{ productId: 1, quantity: 2 }], JOHN);
    const charlie = await buy([{ productId: 1, quantity: 2 }], CHARLIE);
    assert.equal(john.body.data.amount, 105);
    assert.equal(charlie.body.data.amount, 90);

    await setPrice(60);
    const sale = await call(`/api/sales/${john.body.data.id}`, { as: admin });
    assert.equal(sale.body.data.details[0].product.unitPrice, 52.5);
  });

  test('null goes back to the price of the product', async () => {
    assert.deepEqual(pricesOf((await setPrice(null)).body.data), { [JOHN]: 45, [CHARLIE]: 45 });
  });

  test('editing the products of a distributor keeps the prices already set', async () => {
    await setPrice(52.5);
    const res = await call(`/api/distributors/${JOHN}`, { method: 'PATCH', as: admin, body: { productsIds: [1, 2, 3] } });
    assert.equal(res.status, 200);
    assert.equal(pricesOf(await listed())[JOHN], 52.5);
    await setPrice(null);
  });

  test('distributors can only change their own', async () => {
    const michael = await login('michael.gray');
    assert.equal((await setPrice(40, { dni: '56789012', as: michael, id: 8 })).status, 200);
    assert.equal((await setPrice(40, { as: michael })).status, 403);
    assert.equal((await setPrice(40, { as: client })).status, 403);
  });

  test('rejects a price that is not valid, or a product the distributor does not sell', async () => {
    assert.equal((await setPrice(-1)).status, 400);
    assert.equal((await call(`/api/products/1/distributors/${JOHN}/price`, { method: 'PUT', as: admin, body: {} })).status, 400);
    assert.equal((await setPrice(40, { id: 5 })).status, 404);
  });
});

describe('sales', () => {
  test('the summary adds up every sale', async () => {
    const res = await call('/api/sales/summary', { as: admin });
    const { rows } = await db.query('SELECT sum(sale_amount)::float AS total FROM sales');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.labels.length, res.body.data.data.length);
    assert.equal(res.body.data.data.reduce((a, b) => a + b, 0), rows[0].total);
  });

  test('a sale charges the products and takes them out of stock', async () => {
    const before = await stockOf(1);
    const res = await buy([{ productId: 1, quantity: 2 }, { productId: 3, quantity: 1 }]);
    assert.equal(res.status, 201);
    assert.equal(res.body.data.amount, 2 * 45 + 35);
    assert.equal(await stockOf(1), before - 2);
  });

  test('illegal products create a bribe for the authority of the zone', async () => {
    // John Shelby sells in Small Heath, where Chief Inspector Campbell (rank 3) takes 25%.
    const res = await buy([{ productId: 14, quantity: 1 }, { productId: 1, quantity: 1 }]);
    assert.equal(res.status, 201);
    const { rows } = await db.query('SELECT total_amount::float AS total, paid_amount::float AS paid FROM bribes WHERE sale_id = $1', [res.body.data.id]);
    assert.deepEqual(rows, [{ total: 250 * 0.25, paid: 0 }]);
  });

  test('if one line has no stock, nothing is sold', async () => {
    const before = await stockOf(2);
    const res = await buy([{ productId: 2, quantity: 1 }, { productId: 17, quantity: 999 }]);
    assert.equal(res.status, 400);
    assert.equal(await stockOf(2), before);
  });

  test('two buyers cannot get the last unit', async () => {
    await db.query('UPDATE products SET stock = 1 WHERE id = 5');
    const results = await Promise.all(Array.from({ length: 5 }, () => buy([{ productId: 5, quantity: 1 }])));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 400, 400, 400, 400]);
    assert.equal(await stockOf(5), 0);
  });
});
