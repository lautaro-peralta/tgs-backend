import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { startApi } from './setup.mjs';

const { db } = await startApi();
const sql = await readFile(new URL('../scripts/link-verified-distributors.sql', import.meta.url), 'utf8');
const run = async () => (await db.query(sql)).rows[0];

test('link only unique, approved, verified distributor profiles without overwriting existing links', async () => {
  await db.query('BEGIN');
  try {
    await db.query('LOCK TABLE users, persons, distributors IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await db.query(`
      SELECT u.id, d.id AS profile FROM distributors d
      JOIN users u ON u.id = d.user_id JOIN persons p ON p.id = u.person_id
      WHERE u.is_active AND u.is_verified AND u.email_verified
        AND u.email = p.email AND p.email = d.email AND d.dni = p.dni
      ORDER BY u.id LIMIT 4`);
    assert.equal(rows.length, 4);
    const ids = rows.map(r => r.id);
    await db.query('UPDATE distributors SET user_id = NULL WHERE user_id = ANY($1::uuid[])', [ids]);
    await db.query('UPDATE users SET email_verified = false WHERE id = $1', [ids[2]]);
    await db.query("UPDATE distributors SET email = 'mismatch@example.test' WHERE id = $1", [rows[3].profile]);
    assert.deepEqual(await run(), { eligible: 2, linked: 0 });
    await db.query("SET LOCAL garrsys.approved_distributor_count = '1'");
    assert.deepEqual(await run(), { eligible: 2, linked: 0 });
    await db.query("SET LOCAL garrsys.approved_distributor_count = '2'");
    assert.deepEqual(await run(), { eligible: 2, linked: 2 });
    assert.deepEqual(await run(), { eligible: 0, linked: 0 });
    for (const [index, row] of rows.entries()) {
      const result = await db.query('SELECT user_id FROM distributors WHERE id = $1', [row.profile]);
      assert.equal(result.rows[0].user_id, index < 2 ? ids[index] : null);
    }
  } finally {
    await db.query('ROLLBACK');
  }
});
