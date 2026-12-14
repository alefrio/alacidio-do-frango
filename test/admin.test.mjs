import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  createAdminHandler,
  MAX_LOGIN_ATTEMPTS,
  RATE_WINDOW_MS,
  SESSION_TTL_MS,
} from "../netlify/functions/admin.mjs";

class MemoryStore {
  entries = new Map();
  revision = 0;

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
    const etag = `"${++this.revision}"`;
    this.entries.set(key, { value: structuredClone(value), etag });
    return { modified: true, etag };
  }

  async delete(key) {
    this.entries.delete(key);
  }
}

function fixture() {
  const stores = new Map();
  const env = {
    ADMIN_PASSWORD: randomBytes(24).toString("base64url"),
    ADMIN_SESSION_SECRET: randomBytes(32).toString("base64url"),
  };
  let time = Date.now();
  const handler = createAdminHandler({
    env,
    now: () => time,
    getStore(name) {
      if (!stores.has(name)) stores.set(name, new MemoryStore());
      return stores.get(name);
    },
  });
  return { handler, env, setTime(value) { time = value; } };
}

function request(method, body, options = {}) {
  const headers = new Headers();
  if (options.origin !== null) headers.set("Origin", options.origin || "https://shop.example");
  if (options.cookie) headers.set("Cookie", options.cookie);
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  return new Request("https://shop.example/.netlify/functions/admin?op=config", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function settings() {
  return {
    pix: "chave-pix-exemplo",
    pixNome: "Banco exemplo",
    zap: "5598981234567",
    precos: { inteiro: 15, temperado: 15, figado: 15, moela: 15, misturado: 10 },
    fotos: {},
    fechadoEm: "",
  };
}

async function login(handler, env, ip = "198.51.100.10") {
  const result = await handler(request("POST", {
    action: "login",
    password: env.ADMIN_PASSWORD,
  }), { ip });
  return {
    response: result,
    cookie: result.headers.get("set-cookie")?.split(";")[0] || "",
  };
}

test("public config contains no credential and mutations require an authenticated same-origin session", async () => {
  const { handler, env } = fixture();
  const publicResponse = await handler(request("GET"), { ip: "198.51.100.10" });
  const publicData = await publicResponse.json();
  assert.equal(publicResponse.status, 200);
  assert.equal(publicData.authenticated, false);
  assert.equal("password" in publicData, false);
  assert.equal("senha" in publicData, false);
  const publicProduct = publicData.catalog[0].products[0];
  assert.equal("costCentsPerUnit" in publicProduct, false);
  assert.equal("trackStock" in publicProduct, false);

  const unauthorized = await handler(request("POST", { action: "save", settings: settings() }));
  assert.equal(unauthorized.status, 401);

  const csrf = await handler(request("POST", {
    action: "login",
    password: env.ADMIN_PASSWORD,
  }, { origin: "https://attacker.example" }));
  assert.equal(csrf.status, 403);

  const loggedIn = await login(handler, env);
  assert.equal(loggedIn.response.status, 200);
  assert.match(loggedIn.response.headers.get("set-cookie"), /HttpOnly/);
  assert.match(loggedIn.response.headers.get("set-cookie"), /Secure/);
  assert.match(loggedIn.response.headers.get("set-cookie"), /SameSite=Strict/);

  const authenticated = await handler(request("GET", undefined, { cookie: loggedIn.cookie }), { ip: "198.51.100.10" });
  const authenticatedData = await authenticated.json();
  assert.equal(authenticatedData.authenticated, true);
  assert.equal("trackStock" in authenticatedData.catalog[0].products[0], true);

  const saved = await handler(request("POST", { action: "save", settings: settings() }, { cookie: loggedIn.cookie }), { ip: "198.51.100.10" });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).settings.precos.misturado, 10);

  const logout = await handler(request("POST", { action: "logout" }, { cookie: loggedIn.cookie }), { ip: "198.51.100.10" });
  assert.equal(logout.status, 200);
  const afterLogout = await handler(request("POST", { action: "save", settings: settings() }, { cookie: loggedIn.cookie }), { ip: "198.51.100.10" });
  assert.equal(afterLogout.status, 401);
});

test("login attempts are atomically limited per IP and the limit expires", async () => {
  const { handler, env, setTime } = fixture();
  const ip = "198.51.100.20";
  for (let attempt = 1; attempt <= MAX_LOGIN_ATTEMPTS; attempt += 1) {
    const result = await handler(request("POST", {
      action: "login",
      password: randomBytes(12).toString("hex"),
    }), { ip });
    assert.equal(result.status, attempt === MAX_LOGIN_ATTEMPTS ? 429 : 401);
  }
  const blocked = await login(handler, env, ip);
  assert.equal(blocked.response.status, 429);

  setTime(Date.now() + RATE_WINDOW_MS + 1);
  const availableAgain = await login(handler, env, ip);
  assert.equal(availableAgain.response.status, 200);
});

test("sessions expire and settings validation rejects unapproved product fields", async () => {
  const { handler, env, setTime } = fixture();
  const loggedIn = await login(handler, env, "198.51.100.30");
  assert.equal(loggedIn.response.status, 200);

  const invalidSettings = settings();
  invalidSettings.fotos.coracao = "data:image/jpeg;base64,ZmFrZQ==";
  const invalid = await handler(request("POST", {
    action: "save",
    settings: invalidSettings,
  }, { cookie: loggedIn.cookie }), { ip: "198.51.100.30" });
  assert.equal(invalid.status, 400);

  setTime(Date.now() + SESSION_TTL_MS + 1);
  const expired = await handler(request("POST", {
    action: "save",
    settings: settings(),
  }, { cookie: loggedIn.cookie }), { ip: "198.51.100.30" });
  assert.equal(expired.status, 401);
});
