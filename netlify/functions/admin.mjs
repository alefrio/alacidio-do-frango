import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { getStore as netlifyGetStore } from "@netlify/blobs";
import {
  DEFAULT_STORE_SETTINGS,
  catalogForSettings,
  cloneDefaultCatalog,
  normalizeCatalog,
  normalizeStoreSettings,
  publicCatalog,
  publicStoreSettings,
} from "./_shared/catalog.mjs";

export const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const RATE_WINDOW_MS = 15 * 60 * 1000;
export const MAX_LOGIN_ATTEMPTS = 5;

const COOKIE_NAME = "admin_session";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_PHOTO_BYTES = 450_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function response(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      Vary: "Cookie",
      ...extraHeaders,
    },
  });
}

function configured(env) {
  return typeof env.ADMIN_PASSWORD === "string"
    && env.ADMIN_PASSWORD.length >= 16
    && typeof env.ADMIN_SESSION_SECRET === "string"
    && Buffer.byteLength(env.ADMIN_SESSION_SECRET) >= 32;
}

function hmac(secret, value) {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

function cookieValue(request) {
  const cookies = request.headers.get("cookie") || "";
  for (const part of cookies.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE_NAME) return value.join("=");
  }
  return "";
}

function isSameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function sessionCookie(token, request, env) {
  const secure = new URL(request.url).protocol === "https:"
    || (env.NETLIFY === "true" && env.CONTEXT !== "dev");
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`;
}

function clearSessionCookie(request, env) {
  const secure = new URL(request.url).protocol === "https:"
    || (env.NETLIFY === "true" && env.CONTEXT !== "dev");
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

function createSessionToken(secret, now, sid) {
  const payload = Buffer.from(JSON.stringify({
    sid,
    iat: now,
    exp: now + SESSION_TTL_MS,
  })).toString("base64url");
  return `${payload}.${hmac(secret, payload)}`;
}

function verifySessionToken(token, secret, now) {
  if (!token || token.length > 1024) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const expected = Buffer.from(hmac(secret, parts[0]), "base64url");
  const supplied = Buffer.from(parts[1], "base64url");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;

  try {
    const session = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (typeof session.sid !== "string"
      || !/^[A-Za-z0-9_-]{40,}$/.test(session.sid)
      || !Number.isSafeInteger(session.iat)
      || !Number.isSafeInteger(session.exp)
      || session.iat > now
      || session.exp <= now
      || session.exp - session.iat !== SESSION_TTL_MS) return null;
    return session;
  } catch {
    return null;
  }
}

function validDate(value) {
  if (value === "") return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function normalizeSettings(input, current) {
  if (!isRecord(input)) throw new HttpError(400, "Configuração inválida.");
  const previous = isRecord(current) ? current : {};

  for (const key of ["pix", "pixNome"]) {
    if (typeof input[key] !== "string" || input[key].length > 200) {
      throw new HttpError(400, "Dados de pagamento inválidos.");
    }
  }
  if (typeof input.zap !== "string" || !/^\d{10,15}$/.test(input.zap)) {
    throw new HttpError(400, "WhatsApp inválido.");
  }
  if (!validDate(input.fechadoEm)) throw new HttpError(400, "Data de fechamento inválida.");
  if (!isRecord(input.precos)) throw new HttpError(400, "Preços inválidos.");

  const previousCatalog = catalogForSettings(previous);
  let catalogInput = input.catalog ?? previousCatalog;
  if (input.catalog === undefined) {
    catalogInput = previousCatalog.map((category) => ({
      ...category,
      products: category.products.map((product) => {
        const value = input.precos[product.id];
        if (value === undefined) return product;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000) {
          throw new HttpError(400, "Um ou mais preços são inválidos.");
        }
        return { ...product, priceCents: Math.round(value * 100) };
      }),
    }));
  }

  let catalog;
  let store;
  try {
    catalog = normalizeCatalog(catalogInput);
    store = normalizeStoreSettings(input.store ?? previous.store ?? DEFAULT_STORE_SETTINGS);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : "Catálogo ou loja inválidos.");
  }
  const productIds = new Set(catalog.flatMap((category) => category.products.map((product) => product.id)));
  if (Object.keys(input.precos).some((id) => !productIds.has(id))) {
    throw new HttpError(400, "Há preços associados a produtos inexistentes.");
  }
  const precos = Object.fromEntries(catalog.flatMap((category) => category.products.map((product) => [
    product.id,
    product.priceCents / 100,
  ])));

  const fotos = Object.fromEntries(
    Object.entries(isRecord(previous.fotos) ? previous.fotos : {})
      .filter(([id]) => productIds.has(id)),
  );
  if (input.fotos !== undefined) {
    if (!isRecord(input.fotos)) throw new HttpError(400, "Fotos inválidas.");
    for (const [id, value] of Object.entries(input.fotos)) {
      if (!productIds.has(id)) throw new HttpError(400, "Produto de foto inválido.");
      if (value === null) {
        delete fotos[id];
        continue;
      }
      if (typeof value !== "string"
        || value.length > MAX_PHOTO_BYTES
        || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) {
        throw new HttpError(400, "A foto deve ser JPEG, PNG ou WebP válida e ter até 450 KB.");
      }
      fotos[id] = value;
    }
  }

  return {
    pix: input.pix.trim(),
    pixNome: input.pixNome.trim(),
    zap: input.zap,
    precos,
    fotos,
    fechadoEm: input.fechadoEm,
    catalog,
    store,
  };
}

async function recordLoginAttempt(store, secret, ip, now) {
  const key = `login:${hmac(secret, `ip:${ip}`)}`;
  for (let retry = 0; retry < 8; retry += 1) {
    const entry = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
    const previous = entry?.data;
    if (previous && previous.resetAt > now && previous.attempts >= MAX_LOGIN_ATTEMPTS) {
      return { blocked: true, retryAfter: Math.ceil((previous.resetAt - now) / 1000) };
    }

    const active = previous && previous.resetAt > now
      ? previous
      : { attempts: 0, resetAt: now + RATE_WINDOW_MS };
    const next = { attempts: active.attempts + 1, resetAt: active.resetAt };
    const options = entry?.etag ? { onlyIfMatch: entry.etag } : { onlyIfNew: true };
    const result = await store.setJSON(key, next, options);
    if (result.modified) {
      return {
        blocked: false,
        attempts: next.attempts,
        retryAfter: Math.ceil((next.resetAt - now) / 1000),
      };
    }
  }
  throw new Error("Could not update login rate limit after concurrent writes.");
}

function passwordMatches(attempt, expected) {
  const actualHash = createHash("sha256").update(attempt).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

export async function isAdminAuthenticated(request, {
  securityStore,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  if (!configured(env)) return false;
  const session = verifySessionToken(cookieValue(request), env.ADMIN_SESSION_SECRET, now());
  if (!session) return false;
  const key = `session:${hmac(env.ADMIN_SESSION_SECRET, `sid:${session.sid}`)}`;
  const stored = await securityStore.get(key, { type: "json", consistency: "strong" });
  return stored?.expiresAt === session.exp && stored.expiresAt > now();
}

function publicSettings(settings) {
  if (!settings) return null;
  return {
    pix: settings.pix,
    pixNome: settings.pixNome,
    zap: settings.zap,
    precos: settings.precos,
    fotos: settings.fotos,
    fechadoEm: settings.fechadoEm,
    catalog: publicCatalog(catalogForSettings(settings)),
    store: publicStoreSettings(settings.store ?? DEFAULT_STORE_SETTINGS),
  };
}

export function createAdminHandler({
  getStore = netlifyGetStore,
  env = process.env,
  now = () => Date.now(),
  randomBytesFn = randomBytes,
} = {}) {
  return async function adminHandler(request, context = {}) {
    try {
      const url = new URL(request.url);
      const configStore = getStore("alacidio-site-config");
      const securityStore = getStore("alacidio-admin-security");

      if (request.method === "GET" && url.searchParams.get("op") === "config") {
        const settings = await configStore.get("settings", { type: "json", consistency: "strong" });
        const authenticated = await isAdminAuthenticated(request, { securityStore, env, now });
        const catalog = catalogForSettings(settings);
        const store = settings?.store ?? DEFAULT_STORE_SETTINGS;
        return response({
          settings: authenticated ? settings : publicSettings(settings),
          catalog: authenticated ? normalizeCatalog(catalog) : publicCatalog(catalog),
          store: publicStoreSettings(store),
          authenticated,
        });
      }

      if (request.method !== "POST") {
        return response({ error: "Método não permitido." }, 405, { Allow: "GET, POST" });
      }
      if (!isSameOrigin(request)) return response({ error: "Origem não autorizada." }, 403);
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
        return response({ error: "Envie dados JSON." }, 415);
      }
      const declaredLength = Number(request.headers.get("content-length") || 0);
      if (declaredLength > MAX_BODY_BYTES) return response({ error: "Requisição muito grande." }, 413);
      const rawBody = await request.text();
      if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) return response({ error: "Requisição muito grande." }, 413);

      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return response({ error: "JSON inválido." }, 400);
      }
      if (!isRecord(body) || typeof body.action !== "string") {
        return response({ error: "Operação inválida." }, 400);
      }

      if (body.action === "login") {
        if (!configured(env)) {
          return response({ error: "Painel indisponível: configure as variáveis de autenticação no servidor." }, 503);
        }
        if (typeof body.password !== "string" || body.password.length > 256) {
          return response({ error: "Credenciais inválidas." }, 401);
        }
        const ip = context.ip || request.headers.get("x-nf-client-connection-ip") || "local";
        const attempt = await recordLoginAttempt(securityStore, env.ADMIN_SESSION_SECRET, ip, now());
        if (attempt.blocked) {
          return response({ error: "Muitas tentativas. Tente novamente mais tarde." }, 429, {
            "Retry-After": String(attempt.retryAfter),
          });
        }
        if (!passwordMatches(body.password, env.ADMIN_PASSWORD)) {
          const limited = attempt.attempts >= MAX_LOGIN_ATTEMPTS;
          return response(
            { error: limited ? "Limite de tentativas atingido. Tente novamente mais tarde." : "Credenciais inválidas." },
            limited ? 429 : 401,
            limited ? { "Retry-After": String(attempt.retryAfter) } : {},
          );
        }

        const sid = randomBytesFn(32).toString("base64url");
        const issuedAt = now();
        const expiresAt = issuedAt + SESSION_TTL_MS;
        const key = `session:${hmac(env.ADMIN_SESSION_SECRET, `sid:${sid}`)}`;
        await securityStore.setJSON(key, { expiresAt });
        const token = createSessionToken(env.ADMIN_SESSION_SECRET, issuedAt, sid);
        return response({ ok: true }, 200, { "Set-Cookie": sessionCookie(token, request, env) });
      }

      if (body.action !== "save" && body.action !== "logout") {
        return response({ error: "Operação inválida." }, 400);
      }
      if (!configured(env)) return response({ error: "Autenticação do painel não configurada." }, 503);

      if (!await isAdminAuthenticated(request, { securityStore, env, now })) {
        return response({ error: "Sessão inválida ou expirada." }, 401);
      }

      if (body.action === "logout") {
        const session = verifySessionToken(cookieValue(request), env.ADMIN_SESSION_SECRET, now());
        const sessionKey = `session:${hmac(env.ADMIN_SESSION_SECRET, `sid:${session.sid}`)}`;
        await securityStore.delete(sessionKey);
        return response({ ok: true }, 200, { "Set-Cookie": clearSessionCookie(request, env) });
      }

      const currentEntry = await configStore.getWithMetadata("settings", {
        type: "json",
        consistency: "strong",
      });
      const current = currentEntry?.data;
      const settings = normalizeSettings(body.settings, current);
      const writeOptions = currentEntry?.etag
        ? { onlyIfMatch: currentEntry.etag }
        : { onlyIfNew: true };
      const saved = await configStore.setJSON("settings", settings, writeOptions);
      if (!saved.modified) {
        return response({ error: "As configurações mudaram em outra sessão. Recarregue e tente novamente." }, 409);
      }
      return response({ ok: true, settings, catalog: publicCatalog(settings.catalog) });
    } catch (error) {
      if (error instanceof HttpError) return response({ error: error.message }, error.status);
      console.error("Admin function failed:", error instanceof Error ? error.message : "unknown error");
      return response({ error: "Não foi possível concluir a operação administrativa." }, 500);
    }
  };
}

export default createAdminHandler();
