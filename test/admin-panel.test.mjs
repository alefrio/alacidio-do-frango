import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createAdminApiHandler } from "../netlify/functions/admin-api.mjs";
import { createAdminHandler } from "../netlify/functions/admin.mjs";
import { createOrdersHandler } from "../netlify/functions/orders.mjs";
import { cloneDefaultCatalog, DEFAULT_STORE_SETTINGS } from "../netlify/functions/_shared/catalog.mjs";

class MemoryStore {
  constructor(value = null) {
    this.entries = new Map();
    if (value) this.entries.set("settings", { value: structuredClone(value), etag: '"settings"' });
  }

  async get(key) {
    const entry = this.entries.get(key);
    return entry ? structuredClone(entry.value) : null;
  }

  async getWithMetadata(key) {
    const entry = this.entries.get(key);
    return entry ? { data: structuredClone(entry.value), etag: entry.etag } : null;
  }

  async setJSON(key, value, options = {}) {
    const current = this.entries.get(key);
    if (options.onlyIfNew && current) return { modified: false, etag: current.etag };
    if (options.onlyIfMatch && current?.etag !== options.onlyIfMatch) {
      return { modified: false, etag: current?.etag };
    }
    const etag = `"${randomUUID()}"`;
    this.entries.set(key, { value: structuredClone(value), etag });
    return { modified: true, etag };
  }

  async delete(key) {
    this.entries.delete(key);
  }
}

async function setup() {
  const catalog = cloneDefaultCatalog();
  const mixed = catalog.flatMap((category) => category.products)
    .find((product) => product.id === "misturado");
  mixed.costCentsPerUnit = 400;
  mixed.trackStock = true;
  mixed.lowStockThresholdMilli = 1000;
  const settings = {
    pix: "",
    pixNome: "",
    zap: "5598981234567",
    precos: Object.fromEntries(catalog.flatMap((category) =>
      category.products.map((product) => [product.id, product.priceCents / 100]))),
    fotos: {},
    fechadoEm: "",
    catalog,
    store: structuredClone(DEFAULT_STORE_SETTINGS),
  };
  const stores = new Map([
    ["alacidio-site-config", new MemoryStore(settings)],
    ["alacidio-admin-security", new MemoryStore()],
  ]);
  const env = {
    ADMIN_PASSWORD: randomBytes(24).toString("base64url"),
    ADMIN_SESSION_SECRET: randomBytes(32).toString("base64url"),
  };
  const getStore = (name) => stores.get(name);
  const adminHandler = createAdminHandler({ env, getStore });
  const loginResponse = await adminHandler(new Request("https://shop.example/.netlify/functions/admin", {
    method: "POST",
    headers: { Origin: "https://shop.example", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "login", password: env.ADMIN_PASSWORD }),
  }), { ip: "198.51.100.10" });
  assert.equal(loginResponse.status, 200);
  const cookie = loginResponse.headers.get("set-cookie").split(";")[0];

  const db = new PGlite();
  const migration = await readFile(fileURLToPath(new URL("../db/migrations/001_initial_admin_schema.sql", import.meta.url)), "utf8");
  await db.exec(migration);
  const database = {
    async connect() {
      return {
        query: (sql, values) => db.query(sql, values),
        release() {},
      };
    },
    query: (sql, values) => db.query(sql, values),
  };
  return {
    db,
    cookie,
    env,
    getStore,
    database,
    adminApi: createAdminApiHandler({
      env,
      getStore,
      getDatabaseFn: () => database,
    }),
    orders: createOrdersHandler({
      getStore,
      getDatabaseFn: () => database,
    }),
  };
}

function request(path, { method = "GET", cookie, body } = {}) {
  const headers = new Headers({ Origin: "https://shop.example" });
  if (cookie) headers.set("Cookie", cookie);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return new Request(`https://shop.example/.netlify/functions/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function postAdmin(handler, resource, cookie, body) {
  return handler(request(`admin-api?resource=${resource}`, {
    method: "POST",
    cookie,
    body,
  }));
}

test("public order submission uses catalog prices, is idempotent, and persists before WhatsApp", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.db.close());

  const key = randomUUID();
  const orderBody = {
    submissionKey: key,
    customerName: "Cliente de teste",
    customerNote: "Separar em porções",
    paymentMethod: "Pix",
    items: [{ productId: "misturado", quantityMilli: 2500, unitPriceCents: 1 }],
  };
  const created = await fixture.orders(request("orders", { method: "POST", body: orderBody }));
  const createdBody = await created.json();
  assert.equal(created.status, 201, JSON.stringify(createdBody));
  assert.equal(createdBody.totalCents, 2500);
  assert.equal(createdBody.hasUnpricedItems, false);

  const retry = await fixture.orders(request("orders", { method: "POST", body: orderBody }));
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).orderNumber, createdBody.orderNumber);
  const keyConflict = await fixture.orders(request("orders", {
    method: "POST",
    body: { ...orderBody, customerName: "Outro cliente" },
  }));
  assert.equal(keyConflict.status, 409);
  const count = await fixture.db.query("SELECT COUNT(*)::int AS count FROM orders");
  assert.equal(count.rows[0].count, 1);
  const lines = await fixture.db.query(
    "SELECT quantity_milli, unit_price_cents, subtotal_cents FROM order_items",
  );
  assert.deepEqual(lines.rows[0], {
    quantity_milli: 2500,
    unit_price_cents: 1000,
    subtotal_cents: 2500,
  });
  const details = await fixture.adminApi(request(
    `admin-api?resource=orders&orderNumber=${createdBody.orderNumber}`,
    { cookie: fixture.cookie },
  ));
  const orderDetails = await details.json();
  assert.equal(orderDetails.orders.items[0].soldByWeight, true);
  assert.equal(orderDetails.orders.items[0].subtotalCents, 2500);

  const wrongOrigin = await fixture.orders(new Request("https://shop.example/.netlify/functions/orders", {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: JSON.stringify(orderBody),
  }));
  assert.equal(wrongOrigin.status, 403);
});

test("administrative operations require a session and account for stock and real product costs", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.db.close());

  const unauthorized = await fixture.adminApi(request("admin-api?resource=dashboard"));
  assert.equal(unauthorized.status, 401);

  const before = await fixture.adminApi(request("admin-api?resource=stock", { cookie: fixture.cookie }));
  const inventory = await before.json();
  assert.equal(inventory.products.find((product) => product.id === "misturado").quantityMilli, 0);

  const key = randomUUID();
  const order = await fixture.orders(request("orders", {
    method: "POST",
    body: {
      submissionKey: key,
      customerName: "Cliente",
      customerNote: "",
      paymentMethod: "Pix",
      items: [{ productId: "misturado", quantityMilli: 2500 }],
    },
  }));
  const { orderNumber } = await order.json();

  const insufficient = await postAdmin(fixture.adminApi, "orders", fixture.cookie, {
    action: "updateStatus", orderNumber, status: "confirmed",
  });
  assert.equal(insufficient.status, 409);
  const noSale = await fixture.db.query("SELECT COUNT(*)::int AS count FROM stock_movements");
  assert.equal(noSale.rows[0].count, 0);

  const stockKey = randomUUID();
  const movementBody = {
    action: "movement",
    productId: "misturado",
    movementType: "purchase",
    quantityMilli: 3000,
    reason: "Entrada real de mercadoria",
    idempotencyKey: stockKey,
  };
  const firstMovement = await postAdmin(fixture.adminApi, "stock", fixture.cookie, movementBody);
  assert.equal(firstMovement.status, 200, await firstMovement.clone().text());
  const duplicateMovement = await postAdmin(fixture.adminApi, "stock", fixture.cookie, movementBody);
  assert.equal(duplicateMovement.status, 200, await duplicateMovement.clone().text());
  const movements = await fixture.db.query("SELECT COUNT(*)::int AS count FROM stock_movements");
  assert.equal(movements.rows[0].count, 1);

  const confirmed = await postAdmin(fixture.adminApi, "orders", fixture.cookie, {
    action: "updateStatus", orderNumber, status: "confirmed",
  });
  assert.equal(confirmed.status, 200);
  const afterConfirmation = await fixture.adminApi(request("admin-api?resource=stock", { cookie: fixture.cookie }));
  const updatedInventory = await afterConfirmation.json();
  assert.equal(updatedInventory.products.find((product) => product.id === "misturado").quantityMilli, 500);

  const payment = { action: "updatePayment", orderNumber, paymentStatus: "paid" };
  assert.equal((await postAdmin(fixture.adminApi, "orders", fixture.cookie, payment)).status, 200);
  assert.equal((await postAdmin(fixture.adminApi, "orders", fixture.cookie, payment)).status, 200);
  const transactions = await fixture.db.query("SELECT COUNT(*)::int AS count FROM financial_transactions");
  assert.equal(transactions.rows[0].count, 1);

  const expense = {
    action: "create",
    description: "Embalagens",
    category: "Insumos",
    amountCents: 200,
    paymentMethod: "Dinheiro",
    idempotencyKey: randomUUID(),
  };
  assert.equal((await postAdmin(fixture.adminApi, "expenses", fixture.cookie, expense)).status, 200);
  assert.equal((await postAdmin(fixture.adminApi, "expenses", fixture.cookie, expense)).status, 200);
  const expenseCount = await fixture.db.query("SELECT COUNT(*)::int AS count FROM expenses");
  assert.equal(expenseCount.rows[0].count, 1);
  const financeResponse = await fixture.adminApi(request("admin-api?resource=finance", { cookie: fixture.cookie }));
  const finance = await financeResponse.json();
  assert.equal(finance.incomeCents, 2500);
  assert.equal(finance.expenseCents, 200);
  assert.equal(finance.balanceCents, 2300);
  assert.equal(finance.profitCents, 1300);

  const dashboardResponse = await fixture.adminApi(request("admin-api?resource=dashboard", { cookie: fixture.cookie }));
  assert.equal(dashboardResponse.status, 200);
  const dashboard = await dashboardResponse.json();
  assert.equal(dashboard.profitCents, 1300);

  const reportResponse = await fixture.adminApi(request("admin-api?resource=reports", { cookie: fixture.cookie }));
  assert.equal(reportResponse.status, 200);
  const report = await reportResponse.json();
  assert.ok(Array.isArray(report.sales));
  assert.ok(Array.isArray(report.transactions));
  assert.ok(Array.isArray(report.movements));

  const csv = await fixture.adminApi(request("admin-api?resource=reports&format=csv&type=products", { cookie: fixture.cookie }));
  assert.match(csv.headers.get("content-type"), /text\/csv/);

  const cancelled = await postAdmin(fixture.adminApi, "orders", fixture.cookie, {
    action: "updateStatus", orderNumber, status: "cancelled",
  });
  assert.equal(cancelled.status, 200);
  const restoredInventory = await fixture.adminApi(request("admin-api?resource=stock", { cookie: fixture.cookie }));
  const restored = await restoredInventory.json();
  assert.equal(restored.products.find((product) => product.id === "misturado").quantityMilli, 3000);
  const afterRefund = await fixture.adminApi(request("admin-api?resource=finance", { cookie: fixture.cookie }));
  assert.equal((await afterRefund.json()).refundCents, 2500);

  const cancelledOrder = await fixture.orders(request("orders", {
    method: "POST",
    body: {
      submissionKey: randomUUID(),
      customerName: "Pedido cancelado",
      customerNote: "",
      paymentMethod: "Pix",
      items: [{ productId: "figado", quantityMilli: 1000 }],
    },
  }));
  const cancelledOrderNumber = (await cancelledOrder.json()).orderNumber;
  assert.equal((await postAdmin(fixture.adminApi, "orders", fixture.cookie, {
    action: "updateStatus", orderNumber: cancelledOrderNumber, status: "cancelled",
  })).status, 200);
  const paymentOnCancelled = await postAdmin(fixture.adminApi, "orders", fixture.cookie, {
    action: "updatePayment", orderNumber: cancelledOrderNumber, paymentStatus: "paid",
  });
  assert.equal(paymentOnCancelled.status, 409);
});

test("public order validation rejects inactive products and invalid fractional unit quantities", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.db.close());
  const base = {
    submissionKey: randomUUID(),
    customerName: "Cliente",
    customerNote: "",
    paymentMethod: "Pix",
    items: [{ productId: "misturado", quantityMilli: 99 }],
  };
  const invalidWeight = await fixture.orders(request("orders", { method: "POST", body: base }));
  assert.equal(invalidWeight.status, 400);

  const unavailable = {
    ...base,
    submissionKey: randomUUID(),
    items: [{ productId: "does-not-exist", quantityMilli: 1000 }],
  };
  const invalidProduct = await fixture.orders(request("orders", { method: "POST", body: unavailable }));
  assert.equal(invalidProduct.status, 400);
});

test("administrative API distinguishes database authentication failures", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.db.close());
  const handler = createAdminApiHandler({
    env: fixture.env,
    getStore: fixture.getStore,
    getDatabaseFn() {
      throw Object.assign(new Error("private connection details"), { code: "28P01" });
    },
  });

  const result = await handler(request("admin-api?resource=dashboard", { cookie: fixture.cookie }));
  const body = await result.json();
  assert.equal(result.status, 503);
  assert.equal(body.code, "DATABASE_AUTHENTICATION_FAILED");
  assert.doesNotMatch(JSON.stringify(body), /private connection details/i);
});
