import pg from "pg";

const { Pool } = pg;
let pool;

export class DatabaseUnavailableError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DatabaseUnavailableError";
    this.code = code;
    this.status = 503;
  }
}

export function createDatabasePoolOptions(env = process.env) {
  const configuredUrl = env?.DATABASE_URL;
  if (typeof configuredUrl !== "string" || !configuredUrl.trim()) {
    throw new DatabaseUnavailableError(
      "DATABASE_NOT_CONFIGURED",
      "DATABASE_URL não foi definida ou está vazia. No Netlify, use o escopo Functions e publique novamente; para migrations locais, forneça-a ao comando.",
    );
  }

  let url;
  try {
    url = new URL(configuredUrl.trim());
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURIComponent(url.pathname);
  } catch {
    throw new DatabaseUnavailableError(
      "DATABASE_URL_INVALID",
      "DATABASE_URL não tem um formato válido de URI PostgreSQL.",
    );
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)
    || !url.hostname
    || !url.pathname || url.pathname === "/") {
    throw new DatabaseUnavailableError(
      "DATABASE_URL_INVALID",
      "DATABASE_URL precisa ser uma URI PostgreSQL completa com host e nome do banco.",
    );
  }

  const supabaseHost = url.hostname.endsWith(".supabase.com")
    || url.hostname.endsWith(".supabase.co");
  let ssl;
  if (supabaseHost) {
    const sslMode = url.searchParams.get("sslmode")?.toLowerCase();
    const sslFlag = url.searchParams.get("ssl")?.toLowerCase();
    if (["disable", "no-verify"].includes(sslMode) || ["0", "false", "no-verify"].includes(sslFlag)) {
      throw new DatabaseUnavailableError(
        "DATABASE_TLS_REQUIRED",
        "A conexão com o Supabase precisa usar TLS com validação do certificado.",
      );
    }

    url.searchParams.delete("sslmode");
    url.searchParams.delete("ssl");
    ssl = { rejectUnauthorized: true };
  }

  return {
    connectionString: url.toString(),
    ...(ssl ? { ssl } : {}),
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  };
}

export function getDatabase(env = process.env) {
  const options = createDatabasePoolOptions(env);
  if (!pool) pool = new Pool(options);
  return pool;
}

export function databaseFailure(error) {
  if (error instanceof DatabaseUnavailableError) return error;

  let cause = error;
  while (cause && !cause.code && cause.cause) cause = cause.cause;
  const code = typeof cause?.code === "string" ? cause.code : "";

  if (["28P01", "28000"].includes(code)) {
    return new DatabaseUnavailableError(
      "DATABASE_AUTHENTICATION_FAILED",
      "O PostgreSQL recusou as credenciais de DATABASE_URL. Confira usuário, senha e o projeto Supabase.",
    );
  }
  if (code === "3D000") {
    return new DatabaseUnavailableError(
      "DATABASE_NAME_NOT_FOUND",
      "O banco indicado em DATABASE_URL não existe ou não está acessível.",
    );
  }
  if (code === "42P01") {
    return new DatabaseUnavailableError(
      "DATABASE_MIGRATION_REQUIRED",
      "As tabelas administrativas não foram encontradas no banco indicado por DATABASE_URL. Confira o projeto e o schema em que as migrations foram aplicadas.",
    );
  }
  if (code === "42501") {
    return new DatabaseUnavailableError(
      "DATABASE_PERMISSION_DENIED",
      "O usuário de DATABASE_URL não tem permissão para acessar as tabelas administrativas.",
    );
  }
  if (code.startsWith("08")
    || ["53300", "57P01", "57P03"].includes(code)
    || /^(?:ECONN|ETIMEDOUT|EHOST|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ERR_TLS|ERR_SSL|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO)/.test(code)) {
    return new DatabaseUnavailableError(
      "DATABASE_CONNECTION_FAILED",
      "Não foi possível conectar ao PostgreSQL. Confira host, porta, TLS e disponibilidade do Supabase.",
    );
  }
  return null;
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
