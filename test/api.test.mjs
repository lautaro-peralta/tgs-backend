import { startApi } from './setup.mjs';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';

const { call, login, db } = await startApi();
const admin = await login('thomas.shelby');
const client = await login('alfie.solomons');

const stockOf = async (id) => (await db.query('SELECT stock FROM products WHERE id = $1', [id])).rows[0].stock;
const order = (as, body) =>
  call('/api/sales', { method: 'POST', as, body: { detail: 'Test order', ...body } });
const buy = (details, distributorDni = '45678901', as = client) => order(as, { distributorDni, details });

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
    const adminOffers = adminCatalog.body.data.flatMap(product => product.distributors);
    assert.ok(adminOffers.some(offer => offer.dni && offer.publicId));
    const buyerCatalog = await call('/api/products', { as: client });
    assert.equal(buyerCatalog.status, 200);
    const buyerOffers = buyerCatalog.body.data.flatMap(product => product.distributors);
    assert.ok(buyerOffers.length > 0);
    assert.ok(buyerOffers.every(offer => offer.publicId && !Object.hasOwn(offer, 'dni')));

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
});

describe('sales permissions', () => {
  const ids = rows => rows.map(row => row.id).sort((a, b) => a - b);

  for (const [username, relation] of [
    ['john.shelby', 'distributor'], ['michael.gray', 'distributor'],
    ['insp.campbell', 'authority'], ['moss.officer', 'authority'],
  ]) {
    test(`${username} sees the same scope on list, search, details and totals`, async () => {
      const as = await login(username);
      const { rows } = await db.query(`SELECT s.id, s.sale_amount::float AS amount, d.name AS seller,
        du.username AS distributor, au.username AS authority FROM sales s
        JOIN distributors d ON d.id = s.distributor_id JOIN users du ON du.id = d.user_id
        LEFT JOIN authorities a ON a.id = s.authority_id LEFT JOIN users au ON au.id = a.user_id`);
      const own = rows.filter(row => row[relation] === username);
      const outside = rows.find(row => row[relation] !== username);
      assert.ok(own.length && outside);
      const list = await call('/api/sales?limit=100', { as });
      assert.equal(list.status, 200);
      assert.equal(list.body.meta.total, own.length);
      assert.deepEqual(ids(list.body.data), ids(own));
      assert.ok(list.body.data.every(s => s.distributor.dni && !s.distributor.email && !s.client.phone));
      const search = await call('/api/sales/search?by=distributor&q=Michael&limit=100', { as });
      assert.equal(search.status, 200);
      const matching = own.filter(row => row.seller.includes('Michael'));
      assert.equal(search.body.meta.total, matching.length);
      assert.deepEqual(ids(search.body.data), ids(matching));
      assert.equal((await call('/api/sales/' + own[0].id, { as })).status, 200);
      assert.equal((await call('/api/sales/' + outside.id, { as })).status, 404);
      const summary = await call('/api/sales/summary', { as });
      assert.equal(summary.status, 200);
      assert.equal(summary.body.data.data.reduce((a, b) => a + b, 0), own.reduce((sum, s) => sum + s.amount, 0));
    });
  }

  test('a linked partner can review all sales, but an operational role still narrows access', async () => {
    const as = await login('arthur.shelby');
    const all = await call('/api/sales?limit=100', { as: admin });
    const reviewed = await call('/api/sales/search?limit=100', { as });
    assert.equal(reviewed.status, 200);
    assert.deepEqual(ids(reviewed.body.data), ids(all.body.data));
    const distributor = await login('john.shelby');
    const { rows: [original] } = await db.query("SELECT roles FROM users WHERE username = 'john.shelby'");
    await db.query("UPDATE users SET roles = array_append(roles, 'PARTNER') WHERE username = 'john.shelby'");
    try {
      const limited = await call('/api/sales?limit=100', { as: distributor });
      assert.equal(limited.status, 200);
      assert.ok(limited.body.data.length && limited.body.data.every(sale => sale.distributor.dni === '45678901'));
    } finally {
      await db.query("UPDATE users SET roles = $1 WHERE username = 'john.shelby'", [original.roles]);
    }
  });

  for (const [username, table] of [
    ['john.shelby', 'distributors'], ['insp.campbell', 'authorities'], ['arthur.shelby', 'partners'],
  ]) {
    test(`${username} needs a linked profile even when the email matches`, async () => {
      const as = await login(username);
      const { rows: [user] } = await db.query('SELECT id FROM users WHERE username = $1', [username]);
      const { rows: [profile] } = await db.query(`UPDATE ${table} SET user_id = NULL WHERE user_id = $1 RETURNING id`, [user.id]);
      try {
        for (const path of ['', '/search?by=distributor&q=John', '/summary', '/1']) {
          assert.equal((await call('/api/sales' + path, { as })).status, 403);
        }
      } finally {
        await db.query(`UPDATE ${table} SET user_id = $1 WHERE id = $2`, [user.id, profile.id]);
      }
    });
  }

  test('buyers see their own history without staff fields', async () => {
    const { rows } = await db.query(`SELECT s.id FROM sales s JOIN clients c ON c.id = s.client_id
      JOIN users u ON u.id = c.user_id WHERE u.username = 'alfie.solomons'`);
    const purchases = await call('/api/sales/my-purchases', { as: client });
    assert.equal(purchases.status, 200);
    assert.ok(rows.length > 0);
    assert.deepEqual(ids(purchases.body.data), ids(rows));
    for (const sale of purchases.body.data) {
      assert.equal(sale.authority, null);
      assert.deepEqual(Object.keys(sale.client), ['name']);
      assert.deepEqual(Object.keys(sale.distributor).sort(), ['name', 'publicId', 'zone']);
    }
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
    await setPrice(52.5);
    const catalog = await call('/api/products?limit=100', { as: client });
    const offer = catalog.body.data.find(p => p.id === 1).distributors.find(d => d.name === 'John Shelby');
    assert.ok(offer.publicId && !Object.hasOwn(offer, 'dni'));
    assert.equal(offer.price, 52.5);
    const john = await order(client, {
      distributorId: offer.publicId, amount: 1, details: [{ productId: 1, quantity: 2, price: 0.5 }],
    });
    const charlie = await buy([{ productId: 1, quantity: 2 }], CHARLIE);
    assert.equal(john.status, 201);
    assert.equal(john.body.data.distributor.publicId, offer.publicId);
    assert.equal(Object.hasOwn(john.body.data.distributor, 'dni'), false);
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
    const { rows } = await db.query(`SELECT product_id FROM distributors_products dp
      JOIN distributors d ON d.id = dp.distributor_id WHERE d.dni = $1`, [JOHN]);
    const previous = rows.map(row => row.product_id);
    const assign = productsIds => call(`/api/distributors/${JOHN}`, { method: 'PATCH', as: admin, body: { productsIds } });
    await setPrice(52.5);
    try {
      assert.equal((await assign([...previous, 3])).status, 200);
      assert.equal(pricesOf(await listed())[JOHN], 52.5);
    } finally {
      assert.equal((await assign(previous)).status, 200);
      await setPrice(null);
    }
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
  const state = async () => (await db.query(`SELECT
    (SELECT sum(stock) FROM products) AS stock,
    (SELECT count(*) FROM sales) AS sales,
    (SELECT count(*) FROM sale_details) AS details,
    (SELECT count(*) FROM bribes) AS bribes`)).rows[0];

  test('requires exactly one distributor identifier and an existing offer for every line', async () => {
    const before = await state();
    const { rows: [john] } = await db.query("SELECT id FROM distributors WHERE dni = '45678901'");
    const details = [{ productId: 1, quantity: 1 }];
    for (const identifiers of [{}, { distributorId: 'invalid' }, { distributorDni: '45678901', distributorId: john.id }]) {
      assert.equal((await order(client, { ...identifiers, details })).status, 400);
    }
    const missing = await order(client, {
      distributorId: john.id, details: [...details, { productId: 5, quantity: 1 }],
    });
    assert.equal(missing.status, 400);
    assert.deepEqual(await state(), before);
  });

  test('only administrators and the assigned seller can record a purchase for another buyer', async () => {
    const seller = await login('john.shelby');
    const partner = await login('arthur.shelby');
    const body = { clientDni: '89012345', distributorDni: '45678901', details: [{ productId: 1, quantity: 1 }] };
    const before = await state();
    assert.equal((await order(client, body)).status, 403);
    assert.equal((await order(partner, body)).status, 403);
    assert.equal((await order(seller, { ...body, distributorDni: '33333333' })).status, 403);
    assert.deepEqual(await state(), before);
    for (const as of [seller, admin]) {
      const sale = await order(as, body);
      assert.equal(sale.status, 201);
      assert.equal(sale.body.data.client.dni, body.clientDni);
    }
    const { rows: [john] } = await db.query("SELECT roles FROM users WHERE username = 'john.shelby'");
    assert.equal(john.roles.includes('CLIENT'), false);
  });

  test('aggregates repeated lines and enforces quantity and amount limits before changing stock', async () => {
    const before = await stockOf(1);
    const combined = await buy([{ productId: 1, quantity: 1 }, { productId: 1, quantity: 2 }]);
    assert.equal(combined.status, 201);
    assert.equal(combined.body.data.amount, 3 * 45);
    assert.equal(combined.body.data.details.length, 1);
    assert.equal(await stockOf(1), before - 3);
    const price = value => db.query(`UPDATE distributors_products SET price = $1
      WHERE distributor_id = (SELECT id FROM distributors WHERE dni = '45678901') AND product_id = 14`, [value]);
    await price(100000);
    try {
      const snapshot = await state();
      const excessive = await buy([{ productId: 14, quantity: 10, price: 1 }, { productId: 1, quantity: 1 }]);
      assert.equal(excessive.status, 400);
      assert.equal(excessive.body.code, 'VALIDATION_ERROR');
      const repeated = await buy([{ productId: 1, quantity: 600 }, { productId: 1, quantity: 401 }]);
      assert.equal(repeated.status, 400);
      assert.match(repeated.body.message, /1000/);
      assert.deepEqual(await state(), snapshot);
      const atLimit = await buy([{ productId: 14, quantity: 10 }]);
      assert.equal(atLimit.status, 201);
      assert.equal(atLimit.body.data.amount, 1_000_000);
    } finally {
      await price(null);
    }
  });

  test('the summary adds up every sale', async () => {
    const res = await call('/api/sales/summary', { as: admin });
    const { rows } = await db.query('SELECT sum(sale_amount)::float AS total FROM sales');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.labels.length, res.body.data.data.length);
    assert.equal(res.body.data.data.reduce((a, b) => a + b, 0), rows[0].total);
  });

  test('a sale charges the products and takes them out of stock', async () => {
    const before = await stockOf(1);
    const res = await buy([{ productId: 1, quantity: 2 }, { productId: 2, quantity: 1 }]);
    assert.equal(res.status, 201);
    assert.equal(res.body.data.amount, 2 * 45 + 65);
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
    const before = await stockOf(1);
    const res = await buy([{ productId: 1, quantity: 1 }, { productId: 2, quantity: 999 }]);
    assert.equal(res.status, 400);
    assert.equal(await stockOf(1), before);
  });

  test('two buyers cannot get the last unit', async () => {
    const johnny = await login('johnny.dogs');
    await db.query('UPDATE products SET stock = 1 WHERE id = 5');
    const results = await Promise.all([client, johnny, client, johnny, client].map(
      buyer => buy([{ productId: 5, quantity: 1 }], '67890123', buyer),
    ));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 400, 400, 400, 400]);
    assert.equal(await stockOf(5), 0);
  });
});
