import fs from 'fs';
import path from 'path';
import { closeDatabase, pool, withTransaction } from '../config/db';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'db', 'migrations');

async function ensureMigrationsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function getAppliedMigrations(): Promise<Set<string>> {
  const result = await pool.query<{ filename: string }>(
    'SELECT filename FROM schema_migrations ORDER BY filename ASC',
  );
  return new Set(result.rows.map((row) => row.filename));
}

async function runMigrations(): Promise<void> {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`Migrations directory not found: ${MIGRATIONS_DIR}`);
  }

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  await ensureMigrationsTable();
  const applied = await getAppliedMigrations();

  let count = 0;
  for (const filename of files) {
    if (applied.has(filename)) {
      console.log(`Skipping already applied migration: ${filename}`);
      continue;
    }

    const fullPath = path.join(MIGRATIONS_DIR, filename);
    const sql = fs.readFileSync(fullPath, 'utf8');

    console.log(`Applying migration: ${filename}`);
    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
    });

    console.log(`Applied migration: ${filename}`);
    count += 1;
  }

  console.log(count === 0 ? 'Database is already up to date.' : `Applied ${count} migration(s).`);
}

runMigrations()
  .catch((err) => {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
