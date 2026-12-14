import { getStore as netlifyGetStore } from "@netlify/blobs";
import { isAdminAuthenticated } from "./admin.mjs";
import { catalogForSettings, cloneDefaultCatalog } from "./_shared/catalog.mjs";
import { databaseFailure, getDatabase, inTransaction } from "./_shared/database.mjs";

const STATUSES = ["submitted", "confirmed", "preparing", "completed", "cancelled"];
const STATUS_TRANSITIONS = {
  submitted: ["confirmed", "cancelled"],
  confirmed: ["preparing", "completed", "cancelled"],
  preparing: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};
const MAX_BODY_BYTES = 64 * 1024;
const TIME_ZONE = "America/Fortaleza";

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      Vary: "Cookie",
    },
  });
}

function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function text(value, field, max, { required = false } = {}) {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new HttpError(400, `${field} inválido.`);
  }
  return value.trim();
}

function integer(value, field, { min = 0, max = 2_000_000_000 } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} inválido.`);
  }
  return value;
}

function validDate(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(400, `${field} inválida.`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${field} inválida.`);
  }
  return value;
}

function localDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function csvCell(value) {
  let result = String(value ?? "");
  if (/^[=+\-@]/.test(result)) result = `'${result}`;
  return `"${result.replace(/"/g, '""')}"`;
}

function csvResponse(rows, headers, filename) {
  const body = [
    headers.map((header) => csvCell(header.label)).join(";"),
    ...rows.map((row) => headers.map((header) => csvCell(row[header.key])).join(";")),
  ].join("\r\n");
  return new Response(`\uFEFF${body}`, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      Vary: "Cookie",
    },
  });
}

async function loadCatalog(getStore) {
  const settings = await getStore("alacidio-site-config").get("settings", {
    type: "json",
    consistency: "strong",
  });
  return catalogForSettings(settings);
}

function flattenProducts(catalog) {
  return catalog.flatMap((category) => category.products.map((product) => ({
    ...product,
    categoryId: category.id,
    categoryName: category.name,
    categoryActive: category.active !== false,
  })));
}

async function stockBalances(database) {
  const result = await database.query(`
    SELECT product_id, SUM(quantity_milli)::bigint AS quantity_milli
    FROM stock_movements
    GROUP BY product_id
  `);
  return Object.fromEntries(result.rows.map((row) => [row.product_id, Number(row.quantity_milli)]));
}

async function getDashboard(database, getStore, today) {
  const catalog = await loadCatalog(getStore);
  const [counts, revenue, finance, costs, recent, chart, balances] = await Promise.all([
    database.query(`
      SELECT COUNT(*)::int AS total_orders,
        COUNT(*) FILTER (WHERE status = 'submitted')::int AS pending_orders,
        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_orders
      FROM orders
    `),
    database.query(`
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'income' THEN amount_cents
                          WHEN direction = 'refund' THEN -amount_cents ELSE 0 END)
          FILTER (WHERE (occurred_at AT TIME ZONE $2)::date = $1::date), 0)::bigint AS today_cents,
        COALESCE(SUM(CASE WHEN direction = 'income' THEN amount_cents
                          WHEN direction = 'refund' THEN -amount_cents ELSE 0 END)
          FILTER (WHERE date_trunc('month', occurred_at AT TIME ZONE $2)::date =
                  date_trunc('month', $1::date)::date), 0)::bigint AS month_cents
      FROM financial_transactions
    `, [today, TIME_ZONE]),
    database.query(`
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'income' THEN amount_cents
                          WHEN direction = 'refund' THEN -amount_cents ELSE 0 END), 0)::bigint AS revenue_cents,
        COALESCE(SUM(CASE WHEN direction = 'expense' THEN amount_cents ELSE 0 END), 0)::bigint AS expense_cents
      FROM financial_transactions
    `),
    database.query(`
      SELECT
        EXISTS (
          SELECT 1 FROM orders o
          WHERE o.payment_status = 'paid' AND o.status <> 'cancelled'
            AND (o.has_unpriced_items OR EXISTS (
              SELECT 1 FROM order_items i
              WHERE i.order_number = o.order_number
                AND i.quantity_milli IS NOT NULL
                AND i.unit_cost_cents IS NULL
            ))
        ) AS missing_cost,
        COALESCE((
          SELECT SUM((i.quantity_milli::numeric * i.unit_cost_cents / 1000)::bigint)
          FROM order_items i JOIN orders o USING (order_number)
          WHERE o.payment_status = 'paid' AND o.status <> 'cancelled'
        ), 0)::bigint AS cost_cents
    `),
    database.query(`
      SELECT order_number, status, payment_status, total_cents, actual_total_cents,
             customer_name, created_at
      FROM orders
      ORDER BY created_at DESC
      LIMIT 10
    `),
    database.query(`
      WITH days AS (
        SELECT generate_series($1::date, $2::date, INTERVAL '1 day')::date AS day
      )
      SELECT days.day::text AS day,
        COALESCE(SUM(CASE WHEN f.direction = 'income' THEN f.amount_cents
                          WHEN f.direction = 'refund' THEN -f.amount_cents ELSE 0 END), 0)::bigint AS amount_cents
      FROM days
      LEFT JOIN financial_transactions f
        ON (f.occurred_at AT TIME ZONE $3)::date = days.day
      GROUP BY days.day ORDER BY days.day
    `, [shiftDate(today, -29), today, TIME_ZONE]),
    stockBalances(database),
  ]);
  const products = flattenProducts(catalog);
  const lowStock = products
    .filter((product) => product.categoryActive && product.active && product.trackStock && product.lowStockThresholdMilli !== null)
    .map((product) => ({
      id: product.id,
      name: product.name,
      quantityMilli: balances[product.id] ?? 0,
      thresholdMilli: product.lowStockThresholdMilli,
    }))
    .filter((product) => product.quantityMilli <= product.thresholdMilli);
  const revenueCents = Number(finance.rows[0].revenue_cents);
  const expenseCents = Number(finance.rows[0].expense_cents);
  const costCents = Number(costs.rows[0].cost_cents);

  return {
    orders: {
      total: counts.rows[0].total_orders,
      pending: counts.rows[0].pending_orders,
      completed: counts.rows[0].completed_orders,
    },
    revenueTodayCents: Number(revenue.rows[0].today_cents),
    revenueMonthCents: Number(revenue.rows[0].month_cents),
    productCount: products.filter((product) => product.categoryActive && product.active).length,
    lowStock,
    balanceCents: revenueCents - expenseCents,
    profitCents: costs.rows[0].missing_cost
      ? null
      : revenueCents - expenseCents - costCents,
    recentOrders: recent.rows,
    salesChart: chart.rows.map((row) => ({
      day: row.day,
      amountCents: Number(row.amount_cents),
    })),
  };
}

function shiftDate(date, offset) {
  const value = new Date(`${date}T12:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

async function getOrders(database, url) {
  const status = url.searchParams.get("status");
  const search = text(url.searchParams.get("q") || "", "Busca", 80);
  const limitValue = Number(url.searchParams.get("limit") || 100);
  if (!Number.isSafeInteger(limitValue)) throw new HttpError(400, "Limite inválido.");
  const limit = integer(limitValue, "Limite", { min: 1, max: 200 });
  const orderNumber = url.searchParams.get("orderNumber");
  const conditions = [];
  const values = [];
  if (status) {
    if (!STATUSES.includes(status)) throw new HttpError(400, "Situação inválida.");
    values.push(status);
    conditions.push(`o.status = $${values.length}`);
  }
  if (search) {
    values.push(`%${search.replace(/[\\%_]/g, "\\$&")}%`);
    conditions.push(`(o.customer_name ILIKE $${values.length} ESCAPE '\\' OR o.order_number::text = $${values.length})`);
  }
  if (orderNumber) {
    const id = integer(Number(orderNumber), "Número do pedido", { min: 1 });
    values.push(id);
    conditions.push(`o.order_number = $${values.length}`);
  }
  values.push(limit);
  const result = await database.query(`
    SELECT o.order_number, o.status, o.payment_status, o.customer_name, o.customer_phone,
           o.customer_note, o.payment_method, o.total_cents, o.actual_total_cents,
           o.has_unpriced_items, o.created_at, o.updated_at,
           COALESCE(json_agg(json_build_object(
             'productId', i.product_id,
             'name', i.product_name_snapshot,
             'quantityMilli', i.quantity_milli,
             'unitPriceCents', i.unit_price_cents,
             'subtotalCents', i.subtotal_cents,
             'soldByWeight', i.sold_by_weight,
             'details', i.details
           )) FILTER (WHERE i.id IS NOT NULL), '[]'::json) AS items
    FROM orders o
    LEFT JOIN order_items i USING (order_number)
    ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
    GROUP BY o.order_number
    ORDER BY o.created_at DESC
    LIMIT $${values.length}
  `, values);
  if (!orderNumber) return result.rows;
  const order = result.rows[0];
  if (!order) throw new HttpError(404, "Pedido não encontrado.");
  const history = await database.query(`
    SELECT previous_status, new_status, note, changed_by, created_at
    FROM order_status_history
    WHERE order_number = $1
    ORDER BY created_at ASC, id ASC
  `, [Number(orderNumber)]);
  return { ...order, history: history.rows };
}

async function getInventory(database, getStore) {
  const catalog = flattenProducts(await loadCatalog(getStore));
  const movements = await database.query(`
    SELECT id, product_id, product_name_snapshot, movement_type, quantity_milli,
           reason, order_number, created_by, created_at
    FROM stock_movements
    ORDER BY created_at DESC, id DESC
    LIMIT 300
  `);
  const balances = await stockBalances(database);
  return {
    products: catalog.map((product) => ({
      id: product.id,
      name: product.name,
      soldByWeight: product.soldByWeight,
      trackStock: product.trackStock,
      quantityMilli: balances[product.id] ?? 0,
      lowStockThresholdMilli: product.lowStockThresholdMilli,
      low: product.trackStock
        && product.lowStockThresholdMilli !== null
        && (balances[product.id] ?? 0) <= product.lowStockThresholdMilli,
    })),
    movements: movements.rows,
  };
}

async function getFinance(database) {
  const [totals, transactions, missingCost] = await Promise.all([
    database.query(`
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'income' THEN amount_cents ELSE 0 END), 0)::bigint AS income_cents,
        COALESCE(SUM(CASE WHEN direction = 'expense' THEN amount_cents ELSE 0 END), 0)::bigint AS expense_cents,
        COALESCE(SUM(CASE WHEN direction = 'refund' THEN amount_cents ELSE 0 END), 0)::bigint AS refund_cents
      FROM financial_transactions
    `),
    database.query(`
      SELECT id, direction, amount_cents, description, category, payment_method,
             source_type, source_id, occurred_at
      FROM financial_transactions
      ORDER BY occurred_at DESC, id DESC
      LIMIT 300
    `),
    database.query(`
      SELECT EXISTS (
        SELECT 1 FROM orders o
        WHERE o.payment_status = 'paid' AND o.status <> 'cancelled'
          AND (o.has_unpriced_items OR EXISTS (
            SELECT 1 FROM order_items i
            WHERE i.order_number = o.order_number
              AND i.quantity_milli IS NOT NULL
              AND i.unit_cost_cents IS NULL
          ))
      ) AS missing_cost,
      COALESCE((
        SELECT SUM((i.quantity_milli::numeric * i.unit_cost_cents / 1000)::bigint)
        FROM order_items i JOIN orders o USING (order_number)
        WHERE o.payment_status = 'paid' AND o.status <> 'cancelled'
      ), 0)::bigint AS cost_cents
    `),
  ]);
  const income = Number(totals.rows[0].income_cents);
  const expenses = Number(totals.rows[0].expense_cents);
  const refunds = Number(totals.rows[0].refund_cents);
  return {
    incomeCents: income,
    expenseCents: expenses,
    refundCents: refunds,
    balanceCents: income - expenses - refunds,
    profitCents: missingCost.rows[0].missing_cost
      ? null
      : income - expenses - refunds - Number(missingCost.rows[0].cost_cents),
    transactions: transactions.rows,
  };
}

async function getReport(database, url) {
  const today = localDate();
  const to = validDate(url.searchParams.get("to") || today, "Data final");
  const from = validDate(url.searchParams.get("from") || shiftDate(to, -29), "Data inicial");
  if (from > to || shiftDate(from, 366) < to) {
    throw new HttpError(400, "O intervalo deve ter de 1 a 367 dias.");
  }
  const [sales, topProducts, transactions, movements] = await Promise.all([
    database.query(`
      SELECT (created_at AT TIME ZONE $3)::date::text AS day,
             COUNT(*)::int AS orders,
             COALESCE(SUM(CASE WHEN payment_status = 'paid'
               THEN COALESCE(actual_total_cents, total_cents) ELSE 0 END), 0)::bigint AS paid_cents
      FROM orders
      WHERE (created_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
      GROUP BY day ORDER BY day
    `, [from, to, TIME_ZONE]),
    database.query(`
      SELECT i.product_id, i.product_name_snapshot AS name,
             i.sold_by_weight,
             COALESCE(SUM(i.quantity_milli), 0)::bigint AS quantity_milli,
             COALESCE(SUM(i.subtotal_cents), 0)::bigint AS subtotal_cents
      FROM order_items i JOIN orders o USING (order_number)
      WHERE o.status IN ('confirmed', 'preparing', 'completed')
        AND (o.created_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
        AND i.product_id IS NOT NULL
      GROUP BY i.product_id, i.product_name_snapshot, i.sold_by_weight
      ORDER BY quantity_milli DESC LIMIT 50
    `, [from, to, TIME_ZONE]),
    database.query(`
      SELECT direction, category, description, amount_cents, payment_method,
             source_type, source_id, occurred_at
      FROM financial_transactions
      WHERE (occurred_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
      ORDER BY occurred_at DESC, id DESC
    `, [from, to, TIME_ZONE]),
    database.query(`
      SELECT product_id, product_name_snapshot, movement_type, quantity_milli, reason,
             order_number, created_by, created_at
      FROM stock_movements
      WHERE (created_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
      ORDER BY created_at DESC, id DESC
    `, [from, to, TIME_ZONE]),
  ]);
  return {
    from,
    to,
    sales: sales.rows,
    topProducts: topProducts.rows,
    transactions: transactions.rows,
    movements: movements.rows,
  };
}

function ensureIdempotencyKey(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new HttpError(400, "Chave de idempotência inválida.");
  }
  return value;
}

async function lockInventoryProduct(client, productId) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [productId]);
}

async function moveStock(database, catalog, body) {
  if (body.action !== "movement") throw new HttpError(400, "Operação de estoque inválida.");
  const productId = text(body.productId, "Produto", 50, { required: true });
  const product = flattenProducts(catalog).find((item) => item.id === productId);
  if (!product || !product.trackStock) {
    throw new HttpError(400, "Ative o controle de estoque do produto antes de movimentá-lo.");
  }
  const quantityMilli = integer(body.quantityMilli, "Quantidade", { min: -200_000_000, max: 200_000_000 });
  if (!quantityMilli) throw new HttpError(400, "A quantidade não pode ser zero.");
  if (!product.soldByWeight && quantityMilli % 1000 !== 0) {
    throw new HttpError(400, "Produtos controlados por unidade exigem uma quantidade inteira.");
  }
  const movementType = body.movementType;
  if (!["purchase", "adjustment"].includes(movementType)
    || (movementType === "purchase" && quantityMilli < 0)) {
    throw new HttpError(400, "Tipo de movimentação inválido.");
  }
  const reason = text(body.reason, "Motivo", 200, { required: true });
  const idempotencyKey = ensureIdempotencyKey(body.idempotencyKey);

  return inTransaction(database, async (client) => {
    await lockInventoryProduct(client, productId);
    const duplicate = await client.query(`
      SELECT id, product_id, movement_type, quantity_milli, reason
      FROM stock_movements WHERE idempotency_key = $1
    `, [`manual-stock:${idempotencyKey}`]);
    if (duplicate.rows.length) {
      const previous = duplicate.rows[0];
      if (previous.product_id !== productId
        || previous.movement_type !== movementType
        || previous.quantity_milli !== quantityMilli
        || previous.reason !== reason) {
        throw new HttpError(409, "A chave da movimentação já foi usada com outros dados.");
      }
      return { ...previous, duplicate: true };
    }

    const balance = await client.query(`
      SELECT COALESCE(SUM(quantity_milli), 0)::bigint AS quantity_milli
      FROM stock_movements WHERE product_id = $1
    `, [productId]);
    if (Number(balance.rows[0].quantity_milli) + quantityMilli < 0) {
      throw new HttpError(409, "A movimentação deixaria o estoque negativo.");
    }

    const inserted = await client.query(`
      INSERT INTO stock_movements
        (product_id, product_name_snapshot, movement_type, quantity_milli, reason, idempotency_key)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id, product_id, movement_type, quantity_milli, created_at
    `, [product.id, product.name, movementType, quantityMilli, reason, `manual-stock:${idempotencyKey}`]);
    if (inserted.rows.length) return inserted.rows[0];
    const existing = await client.query(`
      SELECT id, product_id, movement_type, quantity_milli, reason
      FROM stock_movements WHERE idempotency_key = $1
    `, [`manual-stock:${idempotencyKey}`]);
    const previous = existing.rows[0];
    if (previous.product_id !== productId
      || previous.movement_type !== movementType
      || previous.quantity_milli !== quantityMilli
      || previous.reason !== reason) {
      throw new HttpError(409, "A chave da movimentação já foi usada com outros dados.");
    }
    return { ...previous, duplicate: true };
  });
}

async function createExpense(database, body) {
  if (body.action !== "create") throw new HttpError(400, "Operação financeira inválida.");
  const description = text(body.description, "Descrição", 160, { required: true });
  const category = text(body.category, "Categoria", 60, { required: true });
  const amountCents = integer(body.amountCents, "Valor", { min: 1, max: 2_000_000_000 });
  const paymentMethod = text(body.paymentMethod ?? "", "Forma de pagamento", 40);
  const occurredAt = body.occurredAt
    ? new Date(body.occurredAt)
    : new Date();
  if (!Number.isFinite(occurredAt.getTime())) throw new HttpError(400, "Data da despesa inválida.");
  const idempotencyKey = ensureIdempotencyKey(body.idempotencyKey);
  const occurredIso = occurredAt.toISOString();

  return inTransaction(database, async (client) => {
    const key = `expense:${idempotencyKey}`;
    const duplicate = await client.query(`
      SELECT e.id, e.description, e.category, e.amount_cents, e.payment_method, e.occurred_at
      FROM financial_transactions f
      JOIN expenses e ON e.financial_transaction_id = f.id
      WHERE f.idempotency_key = $1
    `, [key]);
    if (duplicate.rows.length) {
      const previous = duplicate.rows[0];
      if (previous.description !== description
        || previous.category !== category
        || previous.amount_cents !== amountCents
        || previous.payment_method !== paymentMethod) {
        throw new HttpError(409, "A chave da despesa já foi utilizada com outros dados.");
      }
      return { ...previous, duplicate: true };
    }

    const financial = await client.query(`
      INSERT INTO financial_transactions
        (direction, amount_cents, description, category, payment_method, source_type, source_id, idempotency_key, occurred_at)
      VALUES ('expense', $1, $2, $3, $4, 'expense', $5, $6, $7)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id
    `, [amountCents, description, category, paymentMethod, idempotencyKey, key, occurredIso]);
    if (!financial.rows.length) {
      const existing = await client.query(`
        SELECT e.id, e.description, e.category, e.amount_cents, e.payment_method, e.occurred_at
        FROM financial_transactions f
        JOIN expenses e ON e.financial_transaction_id = f.id
        WHERE f.idempotency_key = $1
      `, [key]);
      const previous = existing.rows[0];
      if (!previous || previous.description !== description
        || previous.category !== category
        || previous.amount_cents !== amountCents
        || previous.payment_method !== paymentMethod) {
        throw new HttpError(409, "A chave da despesa já foi utilizada com outros dados.");
      }
      return { ...previous, duplicate: true };
    }
    const expense = await client.query(`
      INSERT INTO expenses
        (description, category, amount_cents, payment_method, occurred_at, financial_transaction_id)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id, description, category, amount_cents, occurred_at
    `, [description, category, amountCents, paymentMethod, occurredIso, financial.rows[0].id]);
    return expense.rows[0];
  });
}

async function updateOrderStatus(database, catalog, body) {
  if (body.action !== "updateStatus" || !STATUSES.includes(body.status)) {
    throw new HttpError(400, "Atualização de pedido inválida.");
  }
  const orderNumber = integer(body.orderNumber, "Número do pedido", { min: 1 });
  const note = text(body.note ?? "", "Observação", 500);
  return inTransaction(database, async (client) => {
    const orderResult = await client.query(
      "SELECT * FROM orders WHERE order_number = $1 FOR UPDATE",
      [orderNumber],
    );
    if (!orderResult.rows.length) throw new HttpError(404, "Pedido não encontrado.");
    const order = orderResult.rows[0];
    if (order.status === body.status) return { ...order, duplicate: true };
    if (!STATUS_TRANSITIONS[order.status]?.includes(body.status)) {
      throw new HttpError(409, "Transição de situação não permitida.");
    }

    const items = await client.query(`
      SELECT product_id, product_name_snapshot, quantity_milli, stock_tracked
      FROM order_items WHERE order_number = $1 ORDER BY id
    `, [orderNumber]);

    if (body.status === "confirmed") {
      const totals = new Map();
      for (const item of items.rows) {
        if (!item.stock_tracked || !item.product_id || !item.quantity_milli) continue;
        const current = totals.get(item.product_id) || {
          name: item.product_name_snapshot,
          quantity: 0,
        };
        current.quantity += item.quantity_milli;
        totals.set(item.product_id, current);
      }
      for (const [productId, item] of totals) {
        await lockInventoryProduct(client, productId);
        const balance = await client.query(`
          SELECT COALESCE(SUM(quantity_milli), 0)::bigint AS quantity_milli
          FROM stock_movements WHERE product_id = $1
        `, [productId]);
        if (Number(balance.rows[0].quantity_milli) < item.quantity) {
          throw new HttpError(409, `Estoque insuficiente para ${item.name}. Registre a entrada antes de confirmar.`);
        }
        await client.query(`
          INSERT INTO stock_movements
            (product_id, product_name_snapshot, movement_type, quantity_milli, reason, order_number, idempotency_key)
          VALUES ($1, $2, 'sale', $3, 'Pedido confirmado', $4, $5)
          ON CONFLICT (idempotency_key) DO NOTHING
        `, [productId, item.name, -item.quantity, orderNumber, `order-confirm:${orderNumber}:${productId}`]);
      }
    }

    let paymentStatus = order.payment_status;
    if (body.status === "cancelled" && ["confirmed", "preparing"].includes(order.status)) {
      const totals = new Map();
      for (const item of items.rows) {
        if (!item.stock_tracked || !item.product_id || !item.quantity_milli) continue;
        const current = totals.get(item.product_id) || {
          name: item.product_name_snapshot,
          quantity: 0,
        };
        current.quantity += item.quantity_milli;
        totals.set(item.product_id, current);
      }
      for (const [productId, item] of totals) {
        await lockInventoryProduct(client, productId);
        await client.query(`
          INSERT INTO stock_movements
            (product_id, product_name_snapshot, movement_type, quantity_milli, reason, order_number, idempotency_key)
          VALUES ($1, $2, 'order_cancel_reversal', $3, 'Cancelamento de pedido', $4, $5)
          ON CONFLICT (idempotency_key) DO NOTHING
        `, [productId, item.name, item.quantity, orderNumber, `order-cancel:${orderNumber}:${productId}`]);
      }
    }

    if (body.status === "cancelled" && order.payment_status === "paid") {
      const amount = order.actual_total_cents ?? order.total_cents;
      if (amount > 0) {
        await client.query(`
          INSERT INTO financial_transactions
            (direction, amount_cents, description, payment_method, source_type, source_id, idempotency_key)
          VALUES ('refund', $1, $2, $3, 'order', $4, $5)
          ON CONFLICT (idempotency_key) DO NOTHING
        `, [amount, `Estorno do pedido ${orderNumber}`, order.payment_method, String(orderNumber), `order-refund:${orderNumber}`]);
      }
      paymentStatus = "refunded";
    }

    const updated = await client.query(`
      UPDATE orders
      SET status = $2, payment_status = $3, updated_at = NOW()
      WHERE order_number = $1
      RETURNING *
    `, [orderNumber, body.status, paymentStatus]);
    await client.query(`
      INSERT INTO order_status_history (order_number, previous_status, new_status, note)
      VALUES ($1, $2, $3, $4)
    `, [orderNumber, order.status, body.status, note]);
    return updated.rows[0];
  });
}

async function updateOrderPayment(database, body) {
  if (body.action !== "updatePayment" || !["paid", "refunded"].includes(body.paymentStatus)) {
    throw new HttpError(400, "Atualização de pagamento inválida.");
  }
  const orderNumber = integer(body.orderNumber, "Número do pedido", { min: 1 });
  const amountProvided = body.actualTotalCents !== undefined && body.actualTotalCents !== null;
  const actualTotalCents = amountProvided
    ? integer(body.actualTotalCents, "Valor recebido", { min: 0, max: 2_000_000_000 })
    : null;

  return inTransaction(database, async (client) => {
    const result = await client.query(
      "SELECT * FROM orders WHERE order_number = $1 FOR UPDATE",
      [orderNumber],
    );
    if (!result.rows.length) throw new HttpError(404, "Pedido não encontrado.");
    const order = result.rows[0];
    if (order.payment_status === body.paymentStatus) return { ...order, duplicate: true };
    if (body.paymentStatus === "paid" && order.status === "cancelled") {
      throw new HttpError(409, "Um pedido cancelado não pode ser marcado como pago.");
    }
    if (body.paymentStatus === "paid" && order.payment_status !== "pending") {
      throw new HttpError(409, "O pagamento já foi atualizado.");
    }
    if (body.paymentStatus === "refunded" && order.payment_status !== "paid") {
      throw new HttpError(409, "Somente pedidos pagos podem ser estornados.");
    }

    if (body.paymentStatus === "paid") {
      if (order.has_unpriced_items && actualTotalCents === null) {
        throw new HttpError(400, "Informe o valor efetivamente recebido para um pedido com itens a confirmar.");
      }
      const amount = actualTotalCents ?? order.total_cents;
      if (amount > 0) {
        await client.query(`
          INSERT INTO financial_transactions
            (direction, amount_cents, description, payment_method, source_type, source_id, idempotency_key)
          VALUES ('income', $1, $2, $3, 'order', $4, $5)
          ON CONFLICT (idempotency_key) DO NOTHING
        `, [amount, `Recebimento do pedido ${orderNumber}`, order.payment_method, String(orderNumber), `order-payment:${orderNumber}`]);
      }
    } else {
      const amount = order.actual_total_cents ?? actualTotalCents ?? order.total_cents;
      if (amount > 0) {
        await client.query(`
          INSERT INTO financial_transactions
            (direction, amount_cents, description, payment_method, source_type, source_id, idempotency_key)
          VALUES ('refund', $1, $2, $3, 'order', $4, $5)
          ON CONFLICT (idempotency_key) DO NOTHING
        `, [amount, `Estorno do pedido ${orderNumber}`, order.payment_method, String(orderNumber), `order-refund:${orderNumber}`]);
      }
    }

    const updated = await client.query(`
      UPDATE orders
      SET payment_status = $2,
          actual_total_cents = COALESCE($3, actual_total_cents),
          updated_at = NOW()
      WHERE order_number = $1
      RETURNING *
    `, [orderNumber, body.paymentStatus, actualTotalCents]);
    return updated.rows[0];
  });
}

export function createAdminApiHandler({
  getDatabaseFn = getDatabase,
  getStore = netlifyGetStore,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  return async function adminApiHandler(request) {
    try {
      const url = new URL(request.url);
      if (!["GET", "POST"].includes(request.method)) {
        return jsonResponse({ error: "Método não permitido." }, 405);
      }
      if (request.method === "POST") {
        if (!sameOrigin(request)) return jsonResponse({ error: "Origem não autorizada." }, 403);
        if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
          return jsonResponse({ error: "Envie dados JSON." }, 415);
        }
      }

      const securityStore = getStore("alacidio-admin-security");
      if (!await isAdminAuthenticated(request, { securityStore, env, now })) {
        return jsonResponse({ error: "Autenticação administrativa necessária." }, 401);
      }

      let body = {};
      if (request.method === "POST") {
        const raw = await request.text();
        if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
          return jsonResponse({ error: "Requisição muito grande." }, 413);
        }
        try {
          body = JSON.parse(raw);
        } catch {
          return jsonResponse({ error: "JSON inválido." }, 400);
        }
        if (!isRecord(body)) return jsonResponse({ error: "Dados inválidos." }, 400);
      }

      const resource = url.searchParams.get("resource");
      if (request.method === "POST" && resource === "orders") {
        const database = getDatabaseFn(env);
        if (body.action === "updateStatus") {
          return jsonResponse({ order: await updateOrderStatus(database, await loadCatalog(getStore), body) });
        }
        if (body.action === "updatePayment") {
          return jsonResponse({ order: await updateOrderPayment(database, body) });
        }
        throw new HttpError(400, "Operação de pedido inválida.");
      }

      if (request.method === "POST" && resource === "stock") {
        const database = getDatabaseFn(env);
        const catalog = await loadCatalog(getStore);
        return jsonResponse({ movement: await moveStock(database, catalog, body) });
      }

      if (request.method === "POST" && resource === "expenses") {
        return jsonResponse({ expense: await createExpense(getDatabaseFn(env), body) });
      }

      if (request.method !== "GET") throw new HttpError(404, "Recurso administrativo não encontrado.");
      const database = getDatabaseFn(env);
      if (resource === "dashboard") {
        return jsonResponse(await getDashboard(database, getStore, localDate(new Date(now()))));
      }
      if (resource === "orders") return jsonResponse({ orders: await getOrders(database, url) });
      if (resource === "stock") return jsonResponse(await getInventory(database, getStore));
      if (resource === "finance") return jsonResponse(await getFinance(database));
      if (resource === "reports") {
        const report = await getReport(database, url);
        if (url.searchParams.get("format") === "csv") {
          const type = url.searchParams.get("type") || "sales";
          if (type === "sales") {
            return csvResponse(report.sales, [
              { key: "day", label: "Data" },
              { key: "orders", label: "Pedidos" },
              { key: "paid_cents", label: "Recebido (centavos)" },
            ], "vendas.csv");
          }
          if (type === "products") {
            return csvResponse(report.topProducts, [
              { key: "product_id", label: "Produto ID" },
              { key: "name", label: "Produto" },
              { key: "quantity_milli", label: "Quantidade em milésimos" },
              { key: "subtotal_cents", label: "Subtotal (centavos)" },
            ], "produtos-mais-vendidos.csv");
          }
          if (type === "finance") {
            return csvResponse(report.transactions, [
              { key: "direction", label: "Tipo" },
              { key: "category", label: "Categoria" },
              { key: "description", label: "Descrição" },
              { key: "amount_cents", label: "Valor (centavos)" },
              { key: "payment_method", label: "Pagamento" },
              { key: "occurred_at", label: "Data" },
            ], "financeiro.csv");
          }
          if (type === "stock") {
            return csvResponse(report.movements, [
              { key: "product_id", label: "Produto ID" },
              { key: "product_name_snapshot", label: "Produto" },
              { key: "movement_type", label: "Movimentação" },
              { key: "quantity_milli", label: "Quantidade em milésimos" },
              { key: "reason", label: "Motivo" },
              { key: "created_at", label: "Data" },
            ], "estoque.csv");
          }
          throw new HttpError(400, "Tipo de relatório inválido.");
        }
        return jsonResponse(report);
      }
      throw new HttpError(404, "Recurso administrativo não encontrado.");
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse({
          error: error.message,
          code: error.code,
        }, error.status);
      }
      const databaseError = databaseFailure(error);
      if (databaseError) {
        return jsonResponse({ error: databaseError.message, code: databaseError.code }, databaseError.status);
      }
      console.error(
        "Admin API failed:",
        error instanceof Error ? error.name : "unknown error",
        typeof error?.code === "string" ? error.code : "",
      );
      return jsonResponse({ error: "Não foi possível concluir a operação administrativa." }, 500);
    }
  };
}

export default createAdminApiHandler();
