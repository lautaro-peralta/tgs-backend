/**
 * ============================================================================
 * THE GARRISON SYSTEM - Seed Test Data Script
 * ============================================================================
 *
 * Este script carga datos de prueba en la base de datos para evaluación.
 *
 * USO:
 *   pnpm seed        (o: node scripts/seed-test-data.mjs)
 *
 * REQUISITOS:
 *   - Base de datos PostgreSQL corriendo (docker-compose up -d)
 *   - Tablas creadas (levantar el backend una vez en modo dev)
 *
 * ============================================================================
 */

import pg from 'pg';
import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, isAbsolute, join } from 'path';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Configuración de la base de datos PostgreSQL
// El host es fijo a propósito: el script vacía todas las tablas antes de cargar
// los datos, así que nunca tiene que poder apuntar a una base remota.
const DB_CONFIG = {
  host: 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  user: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
  database: process.env.DB_NAME ?? 'tpdesarrollo'
};

const [mode, credentialsPath] = process.argv.slice(2);
const evaluation = mode === '--evaluation';
if (mode && (!evaluation || !credentialsPath || !isAbsolute(credentialsPath) ||
    !/^[a-z0-9_]+_evaluation$/.test(DB_CONFIG.database))) {
  console.error('Uso: DB_NAME=garrsys_evaluation pnpm seed --evaluation /ruta/privada/credenciales.json');
  process.exit(1);
}

async function loadTestData() {
  const client = new Client(DB_CONFIG);
  let savedCredentials = false;
  let committed = false;

  try {
    console.log('\n🔄 Conectando a PostgreSQL...');
    await client.connect();
    console.log('✅ Conectado a PostgreSQL\n');

    // Leer el archivo SQL
    const sqlFilePath = join(__dirname, 'seed-test-data.sql');
    console.log(`📄 Leyendo archivo: ${sqlFilePath}`);
    const sqlContent = readFileSync(sqlFilePath, 'utf-8');

    // Ejecutar el script SQL
    console.log('🚀 Cargando datos de prueba...\n');
    await client.query('BEGIN');
    if (evaluation) {
      await client.query('LOCK TABLE users, products IN ACCESS EXCLUSIVE MODE');
      const { rows: [state] } = await client.query(
        'SELECT EXISTS (SELECT FROM users UNION ALL SELECT FROM products) AS has_data',
      );
      if (state.has_data) throw new Error('La base de evaluación debe estar vacía.');
    }
    await client.query(sqlContent);
    if (evaluation) {
      const { rows } = await client.query('SELECT id, username, roles FROM users ORDER BY username');
      const credentials = [];
      for (const { id, username, roles } of rows) {
        const password = `Aa1!${randomBytes(24).toString('base64url')}`;
        await client.query('UPDATE users SET password = $1 WHERE id = $2', [
          await argon2.hash(password), id,
        ]);
        credentials.push({ username, roles, password });
      }
      await writeFile(credentialsPath, JSON.stringify(credentials, null, 2), { mode: 0o600, flag: 'wx' });
      savedCredentials = true;
    }
    await client.query('COMMIT');
    committed = true;

    console.log('✅ Datos de prueba cargados exitosamente!\n');
    if (evaluation) {
      console.log(`Credenciales individuales guardadas en ${credentialsPath}. Compartilas por un canal privado.`);
      return;
    }

    // Mostrar resumen
    const zones = await client.query('SELECT COUNT(*) as count FROM zones');
    const products = await client.query('SELECT COUNT(*) as count FROM products');
    const users = await client.query('SELECT COUNT(*) as count FROM users');
    const sales = await client.query('SELECT COUNT(*) as count FROM sales');
    const bribes = await client.query('SELECT COUNT(*) as count FROM bribes');
    const topics = await client.query('SELECT COUNT(*) as count FROM topics');
    const decisions = await client.query('SELECT COUNT(*) as count FROM strategic_decisions');
    const councils = await client.query('SELECT COUNT(*) as count FROM consejos_shelby');
    const reviews = await client.query('SELECT COUNT(*) as count FROM monthly_reviews');
    const agreements = await client.query('SELECT COUNT(*) as count FROM clandestine_agreements');

    console.log('📊 Resumen de datos cargados:');
    console.log(`   - Zonas: ${zones.rows[0].count}`);
    console.log(`   - Productos: ${products.rows[0].count}`);
    console.log(`   - Usuarios: ${users.rows[0].count}`);
    console.log(`   - Ventas: ${sales.rows[0].count}`);
    console.log(`   - Sobornos: ${bribes.rows[0].count}`);
    console.log(`   - Topics: ${topics.rows[0].count}`);
    console.log(`   - Strategic Decisions: ${decisions.rows[0].count}`);
    console.log(`   - Consejos Shelby: ${councils.rows[0].count}`);
    console.log(`   - Monthly Reviews: ${reviews.rows[0].count}`);
    console.log(`   - Clandestine Agreements: ${agreements.rows[0].count}`);
    console.log('\n✅ Script completado exitosamente!');
    console.log('\n📝 Usuarios de prueba (password: "password123"):');
    console.log('   ADMIN:');
    console.log('   - thomas.shelby');
    console.log('\n   PARTNERS (4):');
    console.log('   - arthur.shelby, polly.gray, ada.thorne, finn.shelby');
    console.log('\n   DISTRIBUTORS (8):');
    console.log('   - john.shelby, michael.gray, isaiah.jesus, charlie.strong');
    console.log('   - jeremiah.jesus, billy.kitchen, curly, danny.owen');
    console.log('\n   CLIENTS (8):');
    console.log('   - alfie.solomons, johnny.dogs, aberama.gold, darby.sabini');
    console.log('   - billy.kimber, luca.changretta, may.carleton, freddie.thorne');
    console.log('\n   AUTHORITIES (5):');
    console.log('   - insp.campbell, moss.officer, major.campbell, sgt.thorne, insp.davies\n');

  } catch (error) {
    if (savedCredentials && !committed) await unlink(credentialsPath);
    console.error('\n❌ Error al cargar datos de prueba:');

    if (error.code === 'ECONNREFUSED') {
      console.error('   ⚠️  No se pudo conectar a PostgreSQL.');
      console.error('   ℹ️  Asegurate de que Docker esté corriendo:');
      console.error('       cd infra && docker-compose up -d\n');
    } else if (error.code === '3D000') {
      console.error('   ⚠️  La base de datos no existe.');
      console.error('   ℹ️  Verifica que el backend haya creado la BD.\n');
    } else if (error.code === '42P01') {
      console.error('   ⚠️  Las tablas no existen.');
      console.error('   ℹ️  Primero levanta el backend en modo development:');
      console.error('       cd apps/backend && pnpm start:dev\n');
      console.error('   Espera a que el backend cree las tablas, luego ejecuta este script.\n');
    } else if (error.code === '23505') {
      console.error('   ⚠️  Los datos ya existen en la base de datos (duplicate key).');
      console.error('   ℹ️  Si querés recargar, primero borra los datos o recrea la BD:\n');
      console.error('       cd infra');
      console.error('       docker-compose down -v');
      console.error('       docker-compose up -d');
      console.error('       cd ../apps/backend');
      console.error('       pnpm start:dev (espera que cree tablas)');
      console.error('       node scripts/seed-test-data.mjs\n');
    } else {
      console.error('   ', error.message);
      console.error('\nStack trace:', error.stack);
    }

    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

// Ejecutar el script
loadTestData();
