import pg from "pg";

const { Pool } = pg;
let pool;

export class DatabaseUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "DatabaseUnavailableError";
    this.status = 503;
  }
}

export function getDatabase(env = process.env) {
  if (!env.DATABASE_URL) {
    throw new DatabaseUnavailableError(
      "O banco administrativo ainda não está configurado. Defina DATABASE_URL e aplique as migrations.",
    );
  }

  if (!pool) {
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      allowExitOnIdle: true,
    });
  }
  return pool;
}

export async function inTransaction(database, work) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error(
        "Database rollback failed:",
        rollbackError instanceof Error ? rollbackError.message : "unknown error",
      );
      throw new AggregateError([error, rollbackError], "Transaction failed and rollback could not complete.", {
        cause: error,
      });
    }
    throw error;
  } finally {
    client.release();
  }
}
