import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rootCertificates } from "node:tls";
import test from "node:test";
import pg from "pg";
import { createOrdersHandler } from "../netlify/functions/orders.mjs";
import {
  allCertificatesAreCAs,
  createDatabasePoolOptions,
  databaseCaBase64DiagnosticFields,
  databaseCaDiagnosticFields,
  databaseErrorLogFields,
  databaseFailure,
  DatabaseUnavailableError,
  getDatabase,
  normalizeDatabaseCaPem,
} from "../netlify/functions/_shared/database.mjs";

const validCa = rootCertificates[0];

test("database configuration distinguishes missing and invalid PostgreSQL URLs", () => {
  assert.throws(
    () => createDatabasePoolOptions({}),
    (error) => error instanceof DatabaseUnavailableError
      && error.code === "DATABASE_NOT_CONFIGURED",
  );
  assert.throws(
    () => createDatabasePoolOptions({ DATABASE_URL: "   " }),
    (error) => error instanceof DatabaseUnavailableError
      && error.code === "DATABASE_NOT_CONFIGURED",
  );
  assert.throws(
    () => createDatabasePoolOptions({ DATABASE_URL: "mysql://db.example/catalog" }),
    (error) => error instanceof DatabaseUnavailableError
      && error.code === "DATABASE_URL_INVALID",
  );
});

test("a valid CA configures mandatory verified TLS and preserves URL connection details", () => {
  const options = createDatabasePoolOptions({
    DATABASE_URL: "postgresql://pool-user:p%40ss%3Aword@pooler.supabase.com:6543/store"
      + "?sslmode=no-verify&ssl=0&sslrootcert=/unused/ca.pem&sslcert=/unused/client.pem"
      + "&sslkey=/unused/client-key.pem&sslnegotiation=direct&uselibpqcompat=true&application_name=orders",
    DATABASE_SSL_CA: validCa,
  });
  const parsedUrl = new URL(options.connectionString);
  const client = new pg.Client(options);

  assert.equal(parsedUrl.hostname, "pooler.supabase.com");
  assert.equal(parsedUrl.port, "6543");
  assert.equal(parsedUrl.username, "pool-user");
  assert.equal(decodeURIComponent(parsedUrl.password), "p@ss:word");
  assert.equal(parsedUrl.pathname, "/store");
  assert.equal(parsedUrl.searchParams.get("application_name"), "orders");
  assert.deepEqual([...parsedUrl.searchParams.keys()], ["application_name"]);
  assert.equal(client.connectionParameters.ssl.ca === validCa, true);
  assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
  assert.equal(client.connectionParameters.ssl.checkServerIdentity.name, "checkServerIdentity");
});

test("database TLS configuration rejects a missing CA", () => {
  assert.throws(
    () => createDatabasePoolOptions({
      DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
    }),
    (error) => error instanceof DatabaseUnavailableError
      && error.code === "DATABASE_CA_NOT_CONFIGURED",
  );
});

test("valid strict Base64 CA takes priority over legacy PEM", () => {
  // Buffer's canonical Base64 output matches Convert.ToBase64String(byte[]) on Windows.
  const encoded = Buffer.from(validCa, "utf8").toString("base64");
  const options = createDatabasePoolOptions({
    DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
    DATABASE_SSL_CA_BASE64: encoded,
    DATABASE_SSL_CA: "not a PEM certificate",
  });

  assert.equal(options.ssl.ca === validCa, true);
  assert.equal(options.ssl.rejectUnauthorized, true);

  const crlfPem = validCa.replace(/\n/g, "\r\n");
  const crlfOptions = createDatabasePoolOptions({
    DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
    DATABASE_SSL_CA_BASE64: Buffer.from(crlfPem, "utf8").toString("base64"),
  });
  assert.equal(crlfOptions.ssl.ca === crlfPem, true);
});

test("invalid configured Base64 is rejected instead of falling back to legacy PEM", () => {
  for (const invalidBase64 of ["not*base64", "QQ==\n", "AB=="]) {
    assert.throws(
      () => createDatabasePoolOptions({
        DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
        DATABASE_SSL_CA_BASE64: invalidBase64,
        DATABASE_SSL_CA: validCa,
      }),
      (error) => error instanceof DatabaseUnavailableError
        && error.code === "DATABASE_CA_BASE64_INVALID"
        && error.databaseCaDiagnostic.structuralBase64Valid === false
        && error.databaseCaDiagnostic.utf8DecodeValid === null
        && error.databaseCaDiagnostic.x509ValidationResult === "not_attempted",
    );
  }
});

test("Base64 diagnostics identify whitespace, newlines, and surrounding quotes without accepting them", () => {
  const encoded = Buffer.from(validCa, "utf8").toString("base64");
  const invalidInputs = [
    { value: ` ${encoded} `, newlines: 0, quotes: false },
    { value: `"${encoded}"`, newlines: 0, quotes: true },
    { value: `${encoded.slice(0, 100)}\r\n${encoded.slice(100)}`, newlines: 1, quotes: false },
  ];

  for (const { value, newlines, quotes } of invalidInputs) {
    assert.throws(
      () => createDatabasePoolOptions({
        DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
        DATABASE_SSL_CA_BASE64: value,
      }),
      (error) => {
        const diagnostic = error.databaseCaDiagnostic;
        return error.code === "DATABASE_CA_BASE64_INVALID"
          && diagnostic.receivedLength === value.length
          && diagnostic.trimmedLength === value.trim().length
          && diagnostic.invalidCharacterPresent
          && diagnostic.newlineCount === newlines
          && diagnostic.surroundingQuotesPresent === quotes
          && diagnostic.structuralBase64Valid === false;
      },
    );
  }
});

test("Base64 rejects invalid UTF-8 and X.509 data", () => {
  const invalidUtf8 = Buffer.from([0xff, 0xfe]).toString("base64");
  assert.throws(
    () => createDatabasePoolOptions({
      DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
      DATABASE_SSL_CA_BASE64: invalidUtf8,
    }),
    (error) => error.code === "DATABASE_CA_UTF8_INVALID"
      && error.databaseCaDiagnostic.structuralBase64Valid === true
      && error.databaseCaDiagnostic.utf8DecodeValid === false
      && error.databaseCaDiagnostic.x509ValidationResult === "not_attempted",
  );

  const invalidX509 = Buffer.from(
    "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----",
    "utf8",
  ).toString("base64");
  assert.throws(
    () => createDatabasePoolOptions({
      DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
      DATABASE_SSL_CA_BASE64: invalidX509,
    }),
    (error) => error instanceof DatabaseUnavailableError
      && error.code === "DATABASE_CA_X509_INVALID"
      && error.databaseCaDiagnostic.structuralBase64Valid === true
      && error.databaseCaDiagnostic.utf8DecodeValid === true
      && error.databaseCaDiagnostic.x509ValidationResult === "invalid",
  );
});

test("Base64 PEM with a BOM is not silently modified", () => {
  const encoded = Buffer.from(`\uFEFF${validCa}`, "utf8").toString("base64");
  assert.throws(
    () => createDatabasePoolOptions({
      DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
      DATABASE_SSL_CA_BASE64: encoded,
    }),
    (error) => error.code === "DATABASE_CA_PEM_MALFORMED"
      && error.databaseCaDiagnostic.structuralBase64Valid === true
      && error.databaseCaDiagnostic.utf8DecodeValid === true
      && error.databaseCaDiagnostic.x509ValidationResult === "not_attempted",
  );
});

test("certificates without the CA flag are rejected", () => {
  assert.equal(allCertificatesAreCAs([{ ca: true }, { ca: true }]), true);
  assert.equal(allCertificatesAreCAs([{ ca: true }, { ca: false }]), false);
});

test("CA PEM accepts LF, CRLF, escaped newlines, BOM, and surrounding whitespace", () => {
  const certificate = validCa.trim();
  const variants = [
    certificate,
    certificate.replace(/\r?\n/g, "\r\n"),
    certificate.replace(/\r?\n/g, "\\n"),
    certificate.replace(/\r?\n/g, "\\r\\n"),
    ` \uFEFF  ${certificate}  \r\n`,
  ];

  for (const DATABASE_SSL_CA of variants) {
    const options = createDatabasePoolOptions({
      DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
      DATABASE_SSL_CA,
    });
    assert.equal(options.ssl.ca === certificate, true);
  }
});

test("CA normalizer and diagnostics report formatting without exposing the PEM", () => {
  const escapedCrlf = validCa.replace(/\r?\n/g, "\\r\\n");
  const normalized = normalizeDatabaseCaPem(escapedCrlf);
  const fields = databaseCaDiagnosticFields(escapedCrlf, 1, "x509_parse_failed");

  assert.equal(normalized, validCa);
  assert.deepEqual(Object.keys(fields), [
    "length",
    "source",
    "hasBeginCertificate",
    "hasEndCertificate",
    "blockCount",
    "hasBOM",
    "hasNonASCII",
    "newlineType",
    "validationStage",
  ]);
  assert.equal(fields.hasBeginCertificate, true);
  assert.equal(fields.hasEndCertificate, true);
  assert.equal(fields.blockCount, 1);
  assert.equal(fields.hasBOM, false);
  assert.equal(fields.hasNonASCII, false);
  assert.equal(fields.newlineType, "escaped-CRLF");
  assert.equal(fields.validationStage, "x509_parse_failed");
  assert.equal(JSON.stringify(fields).includes("BEGIN CERTIFICATE"), false);
});

test("CA PEM accepts multiple valid CA certificates", () => {
  const certificates = rootCertificates.slice(0, 2).map((certificate) => certificate.trim());
  const options = createDatabasePoolOptions({
    DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
    DATABASE_SSL_CA: certificates.join("\r\n \r\n"),
  });

  assert.equal(options.ssl.ca === certificates.join("\n"), true);
});

test("database TLS diagnostics distinguish malformed PEM and invalid X.509", () => {
  const invalidCases = [
    ["not a PEM certificate", "DATABASE_CA_PEM_MALFORMED", "pem_block_extraction_failed"],
    [
      "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----",
      "DATABASE_CA_X509_INVALID",
      "x509_parse_failed",
    ],
    [
      "-----BEGIN CERTIFICATE-----\nnot a CA\n-----END CERTIFICATE-----",
      "DATABASE_CA_X509_INVALID",
      "x509_parse_failed",
    ],
  ];

  for (const [invalidCa, expectedCode, expectedStage] of invalidCases) {
    assert.throws(
      () => createDatabasePoolOptions({
        DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres",
        DATABASE_SSL_CA: invalidCa,
      }),
      (error) => error instanceof DatabaseUnavailableError
        && error.code === expectedCode
        && !error.message.includes(invalidCa)
        && error.databaseCaDiagnostic.validationStage === expectedStage,
    );
  }
});

test("valid CA diagnostics expose status and count without certificate or connection data", () => {
  const logs = [];
  const originalInfo = console.info;
  console.info = (...args) => logs.push(args);
  const encoded = Buffer.from(validCa, "utf8").toString("base64");
  try {
    getDatabase({
      DATABASE_URL: "postgresql://private-user:private-password@pooler.supabase.com:6543/postgres",
      DATABASE_SSL_CA_BASE64: encoded,
      DATABASE_SSL_CA: "ignored legacy value",
    });
  } finally {
    console.info = originalInfo;
  }
  const serializedLogs = JSON.stringify(logs);

  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], [
    "Database CA validation",
    databaseCaBase64DiagnosticFields(encoded, {
      structuralBase64Valid: true,
      utf8DecodeValid: true,
      x509ValidationResult: "valid_ca",
    }),
  ]);
  assert.deepEqual(Object.keys(logs[0][1]), [
    "receivedLength",
    "trimmedLength",
    "invalidCharacterPresent",
    "newlineCount",
    "surroundingQuotesPresent",
    "structuralBase64Valid",
    "utf8DecodeValid",
    "x509ValidationResult",
  ]);
  for (const secret of [
    "BEGIN CERTIFICATE",
    encoded,
    "private-user",
    "private-password",
    "postgresql://",
  ]) {
    assert.equal(serializedLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test("TLS settings reject untrusted certificates and verify the database hostname", () => {
  const options = createDatabasePoolOptions({
    DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres?sslmode=disable",
    DATABASE_SSL_CA: validCa,
  });
  const client = new pg.Client(options);

  assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
  assert.equal(
    client.connectionParameters.ssl.checkServerIdentity.name,
    "checkServerIdentity",
  );
  assert.equal(new URL(options.connectionString).searchParams.has("sslmode"), false);
});

test("database failures are reported without exposing connection details", () => {
  const authentication = databaseFailure(Object.assign(new Error("credentials must stay private"), {
    code: "28P01",
  }));
  assert.equal(authentication.code, "DATABASE_AUTHENTICATION_FAILED");
  assert.doesNotMatch(authentication.message, /credentials must stay private/i);

  assert.equal(
    databaseFailure(Object.assign(new Error("missing relation"), { code: "42P01" })).code,
    "DATABASE_MIGRATION_REQUIRED",
  );
  assert.equal(
    databaseFailure(Object.assign(new Error("unreachable"), { code: "ECONNREFUSED" })).code,
    "DATABASE_CONNECTION_REFUSED",
  );
  assert.equal(databaseFailure(new Error("application validation failed")), null);
});

test("database failure categories distinguish DNS, timeout, refusal, TLS, and unavailable servers", () => {
  const failures = [
    ["ENOTFOUND", "DATABASE_DNS_FAILED"],
    ["ETIMEDOUT", "DATABASE_TIMEOUT"],
    ["ECONNREFUSED", "DATABASE_CONNECTION_REFUSED"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "DATABASE_TLS_FAILED"],
    ["57P03", "DATABASE_UNAVAILABLE"],
  ];

  for (const [code, expectedCode] of failures) {
    assert.equal(databaseFailure(Object.assign(new Error("technical failure"), { code })).code, expectedCode);
  }
});

test("database error log fields redact URLs, credentials, bearer tokens, and JWTs", () => {
  const error = Object.assign(new Error([
    "connect ECONNREFUSED",
    "postgresql://db-user:db-password@db.example:5432/store?token=url-token",
    "DATABASE_URL=postgresql://another-user:another-password@other.example/store",
    "password=plain-password",
    'password authentication failed for user "private-role"',
    "Bearer bearer-token",
    "eyJhbGci.eyJzdWIi.signature",
  ].join(" ")), {
    code: "ECONNREFUSED",
    cause: Object.assign(new Error("nested failure"), { code: "EAI_AGAIN" }),
  });
  const fields = databaseErrorLogFields(error);
  const serialized = JSON.stringify(fields);

  assert.deepEqual(Object.keys(fields), ["name", "code", "causeCode", "message"]);
  assert.equal(fields.name, "Error");
  assert.equal(fields.code, "ECONNREFUSED");
  assert.equal(fields.causeCode, "EAI_AGAIN");
  assert.match(fields.message, /ECONNREFUSED/);
  for (const secret of [
    "db-user",
    "db-password",
    "url-token",
    "another-user",
    "another-password",
    "plain-password",
    "private-role",
    "bearer-token",
    "eyJhbGci",
  ]) {
    assert.equal(serialized.includes(secret), false, `log leaked ${secret}`);
  }
});

test("public order endpoint reports missing DATABASE_URL before registering an order", async () => {
  const handler = createOrdersHandler({ env: {}, logger: () => {} });
  const response = await handler(new Request("https://shop.example/.netlify/functions/orders", {
    method: "POST",
    headers: {
      Origin: "https://shop.example",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      submissionKey: randomUUID(),
      customerName: "Teste",
      customerNote: "",
      paymentMethod: "Pix",
      items: [{ productId: "misturado", quantityMilli: 1000 }],
    }),
  }));
  const result = await response.json();

  assert.equal(response.status, 503);
  assert.equal(result.code, "DATABASE_NOT_CONFIGURED");
  assert.match(result.error, /escopo Functions/i);
  assert.equal("orderNumber" in result, false);
});

test("public order endpoint logs sanitized database diagnostics and does not report an order number", async () => {
  const logs = [];
  const databaseError = Object.assign(new Error(
    "connect ECONNREFUSED postgresql://db-user:db-password@db.example/store token=private-token",
  ), {
    code: "ECONNREFUSED",
    cause: Object.assign(new Error("nested network failure"), { code: "EAI_AGAIN" }),
  });
  const handler = createOrdersHandler({
    env: { DATABASE_URL: "postgresql://private-user:private-password@private.example/store" },
    getDatabaseFn: () => ({
      query: async () => {
        throw databaseError;
      },
    }),
    logger: (...args) => logs.push(args),
  });
  const response = await handler(new Request("https://shop.example/.netlify/functions/orders", {
    method: "POST",
    headers: {
      Origin: "https://shop.example",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      submissionKey: randomUUID(),
      customerName: "Teste",
      customerNote: "",
      paymentMethod: "Pix",
      items: [{ productId: "misturado", quantityMilli: 1000 }],
    }),
  }));
  const result = await response.json();
  const serializedLogs = JSON.stringify(logs);

  assert.equal(response.status, 503);
  assert.equal(result.code, "DATABASE_CONNECTION_REFUSED");
  assert.equal("orderNumber" in result, false);
  assert.equal(logs.length, 1);
  assert.deepEqual(Object.keys(logs[0][1]), ["name", "code", "causeCode", "message"]);
  assert.equal(logs[0][1].code, "ECONNREFUSED");
  assert.equal(logs[0][1].causeCode, "EAI_AGAIN");
  for (const secret of [
    "db-user",
    "db-password",
    "private-user",
    "private-password",
    "private-token",
    "postgresql://",
  ]) {
    assert.equal(serializedLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test("invalid CA diagnostics never log the certificate or connection credentials", async () => {
  const logs = [];
  const certificate = "-----BEGIN CERTIFICATE-----\nprivate-ca-content\n-----END CERTIFICATE-----";
  const encodedCertificate = Buffer.from(certificate, "utf8").toString("base64");
  const handler = createOrdersHandler({
    env: {
      DATABASE_URL: "postgresql://private-user:private-password@pooler.supabase.com:6543/postgres",
      DATABASE_SSL_CA_BASE64: encodedCertificate,
      DATABASE_SSL_CA: validCa,
    },
    logger: (...args) => logs.push(args),
  });
  const response = await handler(new Request("https://shop.example/.netlify/functions/orders", {
    method: "POST",
    headers: {
      Origin: "https://shop.example",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      submissionKey: randomUUID(),
      customerName: "Teste",
      customerNote: "",
      paymentMethod: "Pix",
      items: [{ productId: "misturado", quantityMilli: 1000 }],
    }),
  }));
  const result = await response.json();
  const serializedLogs = JSON.stringify(logs);

  assert.equal(response.status, 503);
  assert.equal(result.code, "DATABASE_CA_X509_INVALID");
  assert.equal(logs.length, 1);
  for (const secret of [
    "private-ca-content",
    encodedCertificate,
    "private-user",
    "private-password",
    "postgresql://",
  ]) {
    assert.equal(serializedLogs.includes(secret), false, `log leaked ${secret}`);
  }
});
