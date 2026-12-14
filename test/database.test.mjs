import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createOrdersHandler } from "../netlify/functions/orders.mjs";
import {
  createDatabasePoolOptions,
  databaseFailure,
  DatabaseUnavailableError,
} from "../netlify/functions/_shared/database.mjs";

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

test("Supabase pooler URLs require verified TLS and preserve their connection mode", () => {
  const options = createDatabasePoolOptions({
    DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres?sslmode=require",
  });
  assert.equal(new URL(options.connectionString).port, "6543");
  assert.equal(new URL(options.connectionString).searchParams.has("sslmode"), false);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });

  assert.throws(
    () => createDatabasePoolOptions({
      DATABASE_URL: "postgresql://pooler.supabase.com:6543/postgres?sslmode=disable",
    }),
    (error) => error.code === "DATABASE_TLS_REQUIRED",
  );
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
    "DATABASE_CONNECTION_FAILED",
  );
  assert.equal(databaseFailure(new Error("application validation failed")), null);
});

test("public order endpoint reports missing DATABASE_URL before registering an order", async () => {
  const handler = createOrdersHandler({ env: {} });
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
