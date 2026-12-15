import pg from "pg";
import { X509Certificate } from "node:crypto";
import { checkServerIdentity } from "node:tls";
import { TextDecoder } from "node:util";

const { Pool } = pg;
let pool;

export class DatabaseUnavailableError extends Error {
  constructor(code, message, databaseCaDiagnostic) {
    super(message);
    this.name = "DatabaseUnavailableError";
    this.code = code;
    this.status = 503;
    if (databaseCaDiagnostic) this.databaseCaDiagnostic = databaseCaDiagnostic;
  }
}

function safeLogValue(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) return null;
  return value;
}

export function databaseErrorLogFields(error) {
  const message = typeof error?.message === "string" ? error.message : "unknown error";
  const sanitizedMessage = message
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/gi, "[URI_REDACTED]")
    .replace(/\b(?:DATABASE_URL|connectionString|password|passwd|pwd|user|username|role|token|access[_-]?token|refresh[_-]?token|secret|authorization)\b\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[REDACTED]")
    .replace(/\b(?:for\s+)?(?:user|role)\s+["'][^"']+["']/gi, "user [REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[TOKEN_REDACTED]");

  return {
    name: safeLogValue(error?.name),
    code: safeLogValue(error?.code),
    causeCode: safeLogValue(error?.cause?.code),
    message: sanitizedMessage,
  };
}

export function normalizeDatabaseCaPem(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/^\uFEFF/, "")
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\n")
    .replace(/\r\n?/g, "\n")
    .trim();
}

export function databaseCaDiagnosticFields(
  value,
  blockCount,
  validationStage,
  source = "pem",
  inspectedValue = value,
) {
  const received = typeof value === "string" ? value : "";
  const inspected = typeof inspectedValue === "string" ? inspectedValue : received;
  const newlineTypes = [];
  const actualWithoutCrlf = inspected.replace(/\r\n/g, "");
  const escapedWithoutCrlf = inspected.replace(/\\r\\n/g, "");
  if (inspected.includes("\r\n")) newlineTypes.push("CRLF");
  if (actualWithoutCrlf.includes("\n")) newlineTypes.push("LF");
  if (actualWithoutCrlf.includes("\r")) newlineTypes.push("CR");
  if (inspected.includes("\\r\\n")) newlineTypes.push("escaped-CRLF");
  if (escapedWithoutCrlf.includes("\\n")) newlineTypes.push("escaped-LF");
  if (escapedWithoutCrlf.includes("\\r")) newlineTypes.push("escaped-CR");

  return {
    length: received.length,
    source,
    hasBeginCertificate: inspected.includes("-----BEGIN CERTIFICATE-----"),
    hasEndCertificate: inspected.includes("-----END CERTIFICATE-----"),
    blockCount,
    hasBOM: inspected.includes("\uFEFF"),
    hasNonASCII: /[^\x00-\x7F]/.test(inspected),
    newlineType: newlineTypes.length ? newlineTypes.join("+") : "none",
    validationStage,
  };
}

function caValidationError(code, message, value, blockCount, stage, source, inspectedValue) {
  return new DatabaseUnavailableError(
    code,
    message,
    databaseCaDiagnosticFields(value, blockCount, stage, source, inspectedValue),
  );
}

function decodeDatabaseCaBase64(value) {
  const strictBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  if (typeof value !== "string" || !value || !strictBase64.test(value)) {
    throw caValidationError(
      "DATABASE_CA_BASE64_INVALID",
      "DATABASE_SSL_CA_BASE64 não contém Base64 válido em uma única linha.",
      value,
      0,
      "base64_decode_failed",
      "base64",
    );
  }

  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw caValidationError(
      "DATABASE_CA_BASE64_INVALID",
      "DATABASE_SSL_CA_BASE64 não contém Base64 canônico válido.",
      value,
      0,
      "base64_decode_failed",
      "base64",
    );
  }

  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw caValidationError(
      "DATABASE_CA_UTF8_INVALID",
      "DATABASE_SSL_CA_BASE64 não decodifica para texto UTF-8 válido.",
      value,
      0,
      "utf8_decode_failed",
      "base64",
    );
  }
}

export function allCertificatesAreCAs(certificates) {
  return certificates.every((certificate) => certificate.ca === true);
}

function databaseCaCertificate(env) {
  const configuredBase64 = env?.DATABASE_SSL_CA_BASE64;
  const hasBase64 = configuredBase64 !== undefined;
  const configuredPem = env?.DATABASE_SSL_CA;
  const source = hasBase64 ? "base64" : "pem";
  const configuredValue = hasBase64 ? configuredBase64 : configuredPem;
  if (!hasBase64 && (typeof configuredPem !== "string" || !configuredPem.trim())) {
    throw caValidationError(
      "DATABASE_CA_NOT_CONFIGURED",
      "Configure DATABASE_SSL_CA_BASE64 ou, para compatibilidade, DATABASE_SSL_CA.",
      configuredValue,
      0,
      "variable_missing",
      "none",
    );
  }

  const pem = hasBase64
    ? decodeDatabaseCaBase64(configuredBase64)
    : normalizeDatabaseCaPem(configuredPem);
  const certificates = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  const remainder = pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, "");
  if (!certificates.length || !/^[\t\r\n ]*$/.test(remainder)) {
    throw caValidationError(
      "DATABASE_CA_PEM_MALFORMED",
      "A CA configurada precisa conter blocos PEM completos, sem conteúdo adicional.",
      configuredValue,
      certificates.length,
      "pem_block_extraction_failed",
      source,
      pem,
    );
  }

  let parsedCertificates;
  try {
    parsedCertificates = certificates.map((certificate) => new X509Certificate(certificate));
  } catch {
    throw caValidationError(
      "DATABASE_CA_X509_INVALID",
      "Um bloco PEM da CA configurada não pode ser interpretado como certificado X.509.",
      configuredValue,
      certificates.length,
      "x509_parse_failed",
      source,
      pem,
    );
  }
  if (!allCertificatesAreCAs(parsedCertificates)) {
    throw caValidationError(
      "DATABASE_CA_NOT_CA",
      "A CA configurada contém um certificado X.509 que não é uma autoridade certificadora.",
      configuredValue,
      certificates.length,
      "x509_parsed_not_ca",
      source,
      pem,
    );
  }

  return hasBase64 ? pem : certificates.join("\n");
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

  const ca = databaseCaCertificate(env);
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase().startsWith("ssl") || key.toLowerCase() === "uselibpqcompat") {
      url.searchParams.delete(key);
    }
  }

  return {
    connectionString: url.toString(),
    ssl: {
      ca,
      rejectUnauthorized: true,
      checkServerIdentity,
    },
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  };
}

export function getDatabase(env = process.env) {
  const options = createDatabasePoolOptions(env);
  if (!pool) {
    console.info("Database CA validation", {
      ...databaseCaDiagnosticFields(
        env?.DATABASE_SSL_CA_BASE64 !== undefined
          ? env.DATABASE_SSL_CA_BASE64
          : env?.DATABASE_SSL_CA,
        (options.ssl.ca.match(/-----BEGIN CERTIFICATE-----/g) || []).length,
        "ca_valid",
        env?.DATABASE_SSL_CA_BASE64 !== undefined ? "base64" : "pem",
        options.ssl.ca,
      ),
    });
    pool = new Pool(options);
  }
  return pool;
}

export function databaseFailure(error) {
  if (error instanceof DatabaseUnavailableError) return error;

  let cause = error;
  while (cause && !cause.code && cause.cause) cause = cause.cause;
  const code = typeof cause?.code === "string" ? cause.code : "";
  const message = typeof cause?.message === "string" ? cause.message : "";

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
  if (/^(?:ENOTFOUND|EAI_AGAIN|EAI_FAIL|ENODATA)$/.test(code)
    || /getaddrinfo.*(?:not found|temporary failure)|could not translate host name|name or service not known/i.test(message)) {
    return new DatabaseUnavailableError(
      "DATABASE_DNS_FAILED",
      "Não foi possível resolver o endereço DNS do PostgreSQL. Confira o host e o DNS configurados.",
    );
  }
  if (code === "ETIMEDOUT" || code === "ERR_SOCKET_CONNECTION_TIMEOUT"
    || /timed?\s*out|timeout expired/i.test(message)) {
    return new DatabaseUnavailableError(
      "DATABASE_TIMEOUT",
      "A conexão com o PostgreSQL excedeu o tempo limite.",
    );
  }
  if (code === "ECONNREFUSED" || /connection refused/i.test(message)) {
    return new DatabaseUnavailableError(
      "DATABASE_CONNECTION_REFUSED",
      "O host do PostgreSQL recusou a conexão na porta configurada.",
    );
  }
  if (/^(?:ERR_TLS|ERR_SSL|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO)/.test(code)
    || /\b(?:tls|ssl|certificate)\b/i.test(message)) {
    return new DatabaseUnavailableError(
      "DATABASE_TLS_FAILED",
      "A negociação ou validação TLS com o PostgreSQL falhou.",
    );
  }
  if (["53300", "57P01", "57P02", "57P03", "57P04", "08004"].includes(code)
    || /database system is (?:starting up|shutting down)|too many connections|server is unavailable/i.test(message)) {
    return new DatabaseUnavailableError(
      "DATABASE_UNAVAILABLE",
      "O PostgreSQL está indisponível no momento ou sem conexões disponíveis.",
    );
  }
  if (code.startsWith("08")
    || /^(?:ECONN|EHOST|ENETUNREACH)/.test(code)) {
    return new DatabaseUnavailableError(
      "DATABASE_CONNECTION_FAILED",
      "Não foi possível estabelecer uma conexão com o PostgreSQL.",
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
      throw new AggregateError([error, rollbackError], "Transaction failed and rollback could not complete.", {
        cause: error,
      });
    }
    throw error;
  } finally {
    client.release();
  }
}
