import { getStore as netlifyGetStore } from "@netlify/blobs";
import { createHash } from "node:crypto";
import { catalogForSettings, DEFAULT_STORE_SETTINGS } from "./_shared/catalog.mjs";
import {
  databaseErrorLogFields,
  databaseFailure,
  getDatabase,
  inTransaction,
} from "./_shared/database.mjs";

const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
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

function text(value, field, max, required = false) {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new HttpError(400, `${field} inválido.`);
  }
  return value.trim();
}

function integer(value, field, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} inválido.`);
  }
  return value;
}

function flattenProducts(catalog) {
  return catalog.flatMap((category) => category.products.map((product) => ({
    ...product,
    categoryId: category.id,
    categoryActive: category.active !== false,
  })));
}

function validateItems(items, catalog) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw new HttpError(400, "O pedido deve conter de 1 a 50 itens.");
  }
  const products = new Map(flattenProducts(catalog)
    .filter((product) => product.categoryActive && product.active && product.available)
    .map((product) => [product.id, product]));
  let totalCents = 0;
  let hasUnpricedItems = false;
  const normalized = items.map((item) => {
    if (!isRecord(item)) throw new HttpError(400, "Item do pedido inválido.");
    if (item.custom !== undefined) {
      if (!isRecord(item.custom)) throw new HttpError(400, "Pedido personalizado inválido.");
      const name = text(item.custom.name, "Produto personalizado", 100, true);
      if (item.custom.details !== undefined
        && (!Array.isArray(item.custom.details) || item.custom.details.length > 8)) {
        throw new HttpError(400, "Detalhes do pedido personalizado inválidos.");
      }
      const details = (item.custom.details || []).map((detail) => text(detail, "Detalhe", 120, true));
      hasUnpricedItems = true;
      return {
        productId: null,
        productName: name,
        quantityMilli: null,
        unitPriceCents: null,
        unitCostCents: null,
        soldByWeight: false,
        stockTracked: false,
        subtotalCents: 0,
        details,
      };
    }

    const productId = text(item.productId, "Produto", 50, true);
    const product = products.get(productId);
    if (!product) throw new HttpError(400, "Um produto do pedido está indisponível.");
    const quantityMilli = integer(item.quantityMilli, "Quantidade", product.soldByWeight ? 100 : 1000, product.soldByWeight ? 200_000 : 999_000);
    if (!product.soldByWeight && quantityMilli % 1000 !== 0) {
      throw new HttpError(400, "Produtos vendidos por unidade exigem quantidade inteira.");
    }
    const subtotalCents = Math.round(quantityMilli * product.priceCents / 1000);
    if (product.priceCents === 0) hasUnpricedItems = true;
    totalCents += subtotalCents;
    return {
      productId,
      productName: product.orderName || product.name,
      quantityMilli,
      unitPriceCents: product.priceCents,
      unitCostCents: product.costCentsPerUnit,
      soldByWeight: product.soldByWeight,
      stockTracked: product.trackStock,
      subtotalCents,
      details: [],
    };
  });
  return { items: normalized, totalCents, hasUnpricedItems };
}

function fingerprintRequest({ customerName, customerNote, paymentMethod, items }) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw new HttpError(400, "O pedido deve conter de 1 a 50 itens.");
  }
  const canonicalItems = items.map((item) => {
    if (!isRecord(item)) throw new HttpError(400, "Item do pedido inválido.");
    if (item.custom !== undefined) {
      if (!isRecord(item.custom)
        || (item.custom.details !== undefined
          && (!Array.isArray(item.custom.details) || item.custom.details.length > 8))) {
        throw new HttpError(400, "Pedido personalizado inválido.");
      }
      return {
        custom: text(item.custom.name, "Produto personalizado", 100, true),
        details: (item.custom.details || []).map((detail) => text(detail, "Detalhe", 120, true)),
      };
    }
    return {
      productId: text(item.productId, "Produto", 50, true),
      quantityMilli: integer(item.quantityMilli, "Quantidade", 100, 999_000),
    };
  });
  return createHash("sha256").update(JSON.stringify({
    customerName,
    customerNote,
    paymentMethod,
    items: canonicalItems,
  })).digest("hex");
}

export function createOrdersHandler({
  getDatabaseFn = getDatabase,
  getStore = netlifyGetStore,
  env = process.env,
  logger = console.error,
} = {}) {
  return async function ordersHandler(request) {
    try {
      if (request.method !== "POST") {
        return response({ error: "Método não permitido." }, 405);
      }
      if (!sameOrigin(request)) return response({ error: "Origem não autorizada." }, 403);
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
        return response({ error: "Envie dados JSON." }, 415);
      }
      const declaredLength = Number(request.headers.get("content-length") || 0);
      if (declaredLength > MAX_BODY_BYTES) return response({ error: "Requisição muito grande." }, 413);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return response({ error: "Requisição muito grande." }, 413);

      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return response({ error: "JSON inválido." }, 400);
      }
      if (!isRecord(body)) return response({ error: "Dados do pedido inválidos." }, 400);
      const submissionKey = body.submissionKey;
      if (typeof submissionKey !== "string" || !REQUEST_ID.test(submissionKey)) {
        throw new HttpError(400, "Chave de envio inválida.");
      }
      const customerName = text(body.customerName, "Nome do cliente", 60, true);
      const customerNote = text(body.customerNote ?? "", "Observação", 300);
      const paymentMethod = text(body.paymentMethod, "Forma de pagamento", 40, true);
      const requestFingerprint = fingerprintRequest({
        customerName,
        customerNote,
        paymentMethod,
        items: body.items,
      });
      const database = getDatabaseFn(env);
      const existing = await database.query(
        "SELECT order_number, request_fingerprint FROM orders WHERE submission_key = $1",
        [submissionKey],
      );
      if (existing.rows.length) {
        if (existing.rows[0].request_fingerprint !== requestFingerprint) {
          throw new HttpError(409, "A chave de envio já foi usada para outro pedido.");
        }
        return response({
          orderNumber: Number(existing.rows[0].order_number),
          duplicate: true,
        });
      }

      const settings = await getStore("alacidio-site-config").get("settings", {
        type: "json",
        consistency: "strong",
      });
      const catalog = catalogForSettings(settings);
      const storeSettings = settings?.store ?? DEFAULT_STORE_SETTINGS;
      if (!storeSettings.paymentMethods.includes(paymentMethod)) {
        throw new HttpError(400, "A forma de pagamento selecionada não está disponível.");
      }
      const order = validateItems(body.items, catalog);
      const result = await inTransaction(database, async (client) => {
        const findDuplicate = async () => {
          const existing = await client.query(`
            SELECT order_number, request_fingerprint
            FROM orders WHERE submission_key = $1
          `, [submissionKey]);
          if (!existing.rows.length) return null;
          const previous = existing.rows[0];
          if (previous.request_fingerprint !== requestFingerprint) {
            throw new HttpError(409, "A chave de envio já foi usada para outro pedido.");
          }
          return { orderNumber: Number(previous.order_number), duplicate: true };
        };
        const duplicate = await findDuplicate();
        if (duplicate) return duplicate;

        const inserted = await client.query(`
          INSERT INTO orders
            (customer_name, customer_note, payment_method, submission_key, request_fingerprint, total_cents, has_unpriced_items)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (submission_key) DO NOTHING
          RETURNING order_number
        `, [
          customerName,
          customerNote,
          paymentMethod,
          submissionKey,
          requestFingerprint,
          order.totalCents,
          order.hasUnpricedItems,
        ]);
        if (!inserted.rows.length) {
          const duplicate = await findDuplicate();
          if (!duplicate) throw new Error("Pedido concorrente não encontrado após conflito de chave.");
          return duplicate;
        }
        const orderNumber = Number(inserted.rows[0].order_number);
        for (const item of order.items) {
          await client.query(`
            INSERT INTO order_items
              (order_number, product_id, product_name_snapshot, quantity_milli,
               unit_price_cents, unit_cost_cents, sold_by_weight, stock_tracked, subtotal_cents, details)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
          `, [
            orderNumber,
            item.productId,
            item.productName,
            item.quantityMilli,
            item.unitPriceCents,
            item.unitCostCents,
            item.soldByWeight,
            item.stockTracked,
            item.subtotalCents,
            JSON.stringify(item.details),
          ]);
        }
        await client.query(`
          INSERT INTO order_status_history (order_number, previous_status, new_status, note)
          VALUES ($1, NULL, 'submitted', 'Pedido enviado pelo catálogo')
        `, [orderNumber]);
        return { orderNumber, duplicate: false };
      });
      return response({
        orderNumber: result.orderNumber,
        duplicate: result.duplicate,
        totalCents: result.duplicate ? undefined : order.totalCents,
        hasUnpricedItems: result.duplicate ? undefined : order.hasUnpricedItems,
      }, result.duplicate ? 200 : 201);
    } catch (error) {
      if (error instanceof HttpError) {
        return response({
          error: error.message,
          code: error.code,
        }, error.status);
      }
      const databaseError = databaseFailure(error);
      if (databaseError) {
        if (error?.databaseCaDiagnostic) {
          logger("Database CA validation", error.databaseCaDiagnostic);
        } else {
          logger("Order database failure", databaseErrorLogFields(error));
        }
        return response({ error: databaseError.message, code: databaseError.code }, databaseError.status);
      }
      console.error(
        "Order submission failed:",
        error instanceof Error ? error.name : "unknown error",
        typeof error?.code === "string" ? error.code : "",
      );
      return response({ error: "Não foi possível registrar o pedido." }, 500);
    }
  };
}

export default createOrdersHandler();
