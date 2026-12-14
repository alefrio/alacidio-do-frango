import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;
const migrationFile = "001_initial_admin_schema.sql";
const migrationPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "db",
  "migrations",
  migrationFile,
);

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set before applying database migrations.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 10_000,
});

try {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [8_642_019]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const alreadyApplied = await client.query(
      "SELECT version FROM schema_migrations WHERE version = $1",
      [migrationFile],
    );
    if (alreadyApplied.rowCount) {
      await client.query("COMMIT");
      console.log(`${migrationFile} already applied.`);
    } else {
      const sql = await readFile(migrationPath, "utf8");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (version) VALUES ($1)",
        [migrationFile],
      );
      await client.query("COMMIT");
      console.log(`Applied ${migrationFile}.`);
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
