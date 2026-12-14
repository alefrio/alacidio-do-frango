const ADMIN_URL = "/.netlify/functions/admin";
const API_URL = "/.netlify/functions/admin-api";
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = {
  settings: null,
  catalog: [],
  store: null,
  currentPage: "dashboard",
  imageData: "",
  categoryEditId: null,
};

const pageNames = {
  dashboard: "Visão geral",
  products: "Produtos",
  orders: "Pedidos",
  stock: "Estoque",
  finance: "Financeiro",
  reports: "Relatórios",
  settings: "Configurações",
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function money(cents) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" })
    .format((Number(cents) || 0) / 100);
}

function decimal(value, fractionDigits = 3) {
  return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: fractionDigits })
    .format(Number(value) || 0);
}

function dateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short", timeStyle: "short",
  }).format(date);
}

function localDateString(date = new Date()) {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 10);
}

function toast(message) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.add("visible");
  window.clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => element.classList.remove("visible"), 2800);
}

function setGlobalMessage(message) {
  const element = $("#globalMessage");
  element.textContent = message || "";
  element.hidden = !message;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const type = response.headers.get("content-type") || "";
  if (!type.includes("application/json")) {
    throw new Error(`Resposta inesperada do servidor (${response.status}).`);
  }
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || "Não foi possível concluir a operação.");
    error.status = response.status;
    error.code = body.code;
    throw error;
  }
  return body;
}

async function adminApi(resource, { method = "GET", query = {}, body } = {}) {
  const url = new URL(API_URL, location.origin);
  url.searchParams.set("resource", resource);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, value);
  }
  return requestJson(url, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function apiError(error) {
  if (error.code === "DATABASE_NOT_CONFIGURED") {
    return "Banco de dados não configurado. Cadastre DATABASE_URL no Netlify e execute npm run db:migrate para ativar pedidos, estoque, financeiro e relatórios.";
  }
  return error.message || "Não foi possível carregar os dados.";
}

function showLogin(message = "") {
  $("#loginView").hidden = false;
  $("#adminApp").hidden = true;
  $("#loginMessage").textContent = message;
  $("#loginPassword").focus();
}

function showApp() {
  $("#loginView").hidden = true;
  $("#adminApp").hidden = false;
  $("#databaseState").textContent = "Dados administrativos protegidos";
  $("#databaseState").className = "connection-state";
}

async function checkSession() {
  try {
    const response = await requestJson(`${ADMIN_URL}?op=config`);
    if (!response.authenticated) {
      showLogin();
      return;
    }
    state.settings = response.settings || await initialSettings(response);
    state.catalog = structuredClone(state.settings.catalog || response.catalog || []);
    state.store = structuredClone(state.settings.store || response.store);
    showApp();
    await renderPage("dashboard");
    if (!state.settings.zap) {
      setGlobalMessage("Configure o WhatsApp da loja em Configurações antes de salvar alterações no catálogo.");
    }
  } catch (error) {
    showLogin(error.message || "Não foi possível verificar a sessão.");
  }
}

async function initialSettings(config) {
  let defaults = {};
  try {
    const response = await fetch("/", { credentials: "same-origin", cache: "no-store" });
    if (response.ok) {
      const html = await response.text();
      const documentPage = new DOMParser().parseFromString(html, "text/html");
      const data = documentPage.querySelector("#estado")?.textContent;
      if (data) defaults = JSON.parse(data);
    }
  } catch (error) {
    console.error("Could not load legacy public defaults:", error);
  }
  return {
    ...defaults,
    catalog: config.catalog || [],
    store: config.store,
    precos: defaults.precos || Object.fromEntries((config.catalog || []).flatMap((category) =>
      category.products.map((product) => [product.id, product.priceCents / 100]))),
    fotos: defaults.fotos || {},
    pix: defaults.pix || "",
    pixNome: defaults.pixNome || "",
    zap: defaults.zap || "",
    fechadoEm: defaults.fechadoEm || "",
  };
}

async function login(event) {
  event.preventDefault();
  const button = $("button[type=submit]", event.currentTarget);
  const password = $("#loginPassword").value;
  $("#loginMessage").textContent = "";
  button.disabled = true;
  try {
    await requestJson(ADMIN_URL, {
      method: "POST",
      body: JSON.stringify({ action: "login", password }),
    });
    $("#loginPassword").value = "";
    await checkSession();
  } catch (error) {
    $("#loginMessage").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function logout() {
  try {
    await requestJson(ADMIN_URL, {
      method: "POST",
      body: JSON.stringify({ action: "logout" }),
    });
    showLogin("Sessão encerrada.");
  } catch (error) {
    toast(error.message);
  }
}

async function saveSettings() {
  const settings = {
    ...state.settings,
    catalog: state.catalog,
    store: state.store,
    fotos: state.settings.fotos || {},
    precos: Object.fromEntries(state.catalog.flatMap((category) =>
      category.products.map((product) => [product.id, product.priceCents / 100]))),
  };
  const result = await requestJson(ADMIN_URL, {
    method: "POST",
    body: JSON.stringify({ action: "save", settings }),
  });
  state.settings = result.settings;
  state.catalog = structuredClone(result.settings.catalog);
  state.store = structuredClone(result.settings.store);
}

function setActivePage(page) {
  state.currentPage = pageNames[page] ? page : "dashboard";
  $("#pageTitle").textContent = pageNames[state.currentPage];
  $$(".side-nav [data-page]").forEach((button) => {
    button.classList.toggle("active", button.dataset.page === state.currentPage);
  });
  $("#sidebar").classList.remove("open");
}

async function renderPage(page = state.currentPage) {
  setActivePage(page);
  setGlobalMessage("");
  const content = $("#pageContent");
  content.innerHTML = '<div class="empty-state">Carregando…</div>';
  try {
    if (page === "dashboard") await renderDashboard(content);
    else if (page === "products") renderProducts(content);
    else if (page === "orders") await renderOrders(content);
    else if (page === "stock") await renderStock(content);
    else if (page === "finance") await renderFinance(content);
    else if (page === "reports") renderReports(content);
    else if (page === "settings") renderSettings(content);
  } catch (error) {
    content.innerHTML = `<div class="panel-card"><div class="empty-state"><strong>Não foi possível carregar esta área</strong>${escapeHtml(apiError(error))}</div></div>`;
    if (error.code === "DATABASE_NOT_CONFIGURED") {
      $("#databaseState").textContent = "Banco não configurado";
      $("#databaseState").className = "connection-state offline";
    }
    if (error.status === 401) showLogin("Sua sessão expirou. Entre novamente.");
  }
}

function statusBadge(value) {
  const labels = {
    submitted: ["Pendente", "pending"], confirmed: ["Confirmado", "confirmed"],
    preparing: ["Em preparo", "confirmed"], completed: ["Concluído", "confirmed"],
    cancelled: ["Cancelado", "cancelled"], pending: ["Pendente", "pending"],
    paid: ["Pago", "paid"], refunded: ["Estornado", "refunded"],
  };
  const [label, className] = labels[value] || [value || "—", ""];
  return `<span class="status ${className}">${escapeHtml(label)}</span>`;
}

function renderChart(rows) {
  const width = 660;
  const height = 190;
  const padding = 12;
  const values = rows.map((row) => Number(row.amountCents) || 0);
  const max = Math.max(...values, 1);
  const points = values.map((value, index) => {
    const x = padding + (index * (width - padding * 2)) / Math.max(values.length - 1, 1);
    const y = height - padding - (value / max) * (height - padding * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const last = rows.length ? rows[rows.length - 1].day : "";
  return `<div class="chart-wrap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Vendas registradas nos últimos 30 dias">
    <defs><linearGradient id="salesFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#c62828" stop-opacity=".2"/><stop offset="1" stop-color="#c62828" stop-opacity="0"/></linearGradient></defs>
    <path d="M ${points} L ${width - padding} ${height - padding} L ${padding} ${height - padding} Z" fill="url(#salesFill)"/>
    <polyline points="${points}" fill="none" stroke="#c62828" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
    <line x1="${padding}" x2="${width - padding}" y1="${height - padding}" y2="${height - padding}" stroke="#e8e8e8"/>
  </svg><div class="chart-labels"><span>30 dias atrás</span><span>${escapeHtml(last)}</span><span>Hoje</span></div></div>`;
}

async function renderDashboard(root) {
  const data = await adminApi("dashboard");
  $("#databaseState").textContent = "PostgreSQL conectado";
  $("#databaseState").className = "connection-state ready";
  const profit = data.profitCents === null
    ? '<span class="form-help">Cadastre custos reais para calcular.</span>'
    : `<strong>${money(data.profitCents)}</strong>`;
  root.innerHTML = `
    <div class="stat-grid">
      <article class="stat-card"><span class="label">Pedidos registrados</span><strong>${data.orders.total}</strong></article>
      <article class="stat-card"><span class="label">Pedidos pendentes</span><strong class="accent">${data.orders.pending}</strong></article>
      <article class="stat-card"><span class="label">Pedidos concluídos</span><strong>${data.orders.completed}</strong></article>
      <article class="stat-card"><span class="label">Produtos ativos</span><strong>${data.productCount}</strong></article>
      <article class="stat-card"><span class="label">Recebido hoje</span><strong>${money(data.revenueTodayCents)}</strong></article>
      <article class="stat-card"><span class="label">Recebido no mês</span><strong>${money(data.revenueMonthCents)}</strong></article>
      <article class="stat-card"><span class="label">Saldo financeiro</span><strong>${money(data.balanceCents)}</strong></article>
      <article class="stat-card"><span class="label">Lucro estimado</span>${profit}</article>
    </div>
    <div class="dashboard-grid">
      <section class="panel-card"><h3>Vendas registradas</h3>${renderChart(data.salesChart)}</section>
      <section class="panel-card"><h3>Estoque baixo</h3>
        ${data.lowStock.length ? `<div class="low-stock-list">${data.lowStock.map((item) => `<div class="low-stock-item"><span>${escapeHtml(item.name)}</span><b>${decimal(item.quantityMilli / 1000)} / ${decimal(item.thresholdMilli / 1000)}</b></div>`).join("")}</div>` : '<div class="empty-state">Nenhum produto com estoque baixo.</div>'}
      </section>
    </div>
    <section class="panel-card"><div class="page-heading"><div><h3>Últimos pedidos</h3><p>Pedidos registrados pela loja.</p></div><button class="button secondary small" data-go="orders">Ver pedidos</button></div>
      ${data.recentOrders.length ? `<div class="table-wrap"><table><thead><tr><th>Pedido</th><th>Cliente</th><th>Data</th><th>Situação</th><th>Total</th></tr></thead><tbody>${data.recentOrders.map((order) => `<tr><td>#${order.order_number}</td><td>${escapeHtml(order.customer_name)}</td><td>${dateTime(order.created_at)}</td><td>${statusBadge(order.status)}</td><td>${money(order.actual_total_cents ?? order.total_cents)}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Ainda não há pedidos persistidos. Os pedidos anteriores enviados pelo WhatsApp não ficam armazenados no site.</div>'}
    </section>`;
  $$("[data-go]", root).forEach((button) => button.addEventListener("click", () => renderPage(button.dataset.go)));
}

function slug(value, maxLength) {
  const normalized = value.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return normalized.slice(0, maxLength).replace(/-$/g, "") || "novo";
}

function sortedCatalog() {
  return [...state.catalog].sort((a, b) => a.sortOrder - b.sortOrder);
}

function renderProducts(root) {
  const products = sortedCatalog().flatMap((category) =>
    category.products.slice().sort((a, b) => a.sortOrder - b.sortOrder)
      .map((product) => ({ ...product, categoryName: category.name, categoryId: category.id })));
  root.innerHTML = `
    <div class="page-heading"><div><h2>Catálogo de produtos</h2><p>Gerencie os produtos que aparecem na loja pública.</p></div>
      <div class="button-row"><button id="manageCategories" class="button secondary">Categorias</button><button id="addProduct" class="button primary">+ Novo produto</button></div>
    </div>
    <div class="panel-card"><div class="toolbar"><label>Filtrar por categoria<select id="productFilter"><option value="">Todas as categorias</option>${sortedCatalog().map((category) => `<option value="${escapeHtml(category.id)}">${escapeHtml(category.name)}</option>`).join("")}</select></label></div>
      <div class="table-wrap"><table><thead><tr><th>Produto</th><th>Categoria</th><th>Preço</th><th>Disponibilidade</th><th>Estado</th><th>Ações</th></tr></thead><tbody id="productRows"></tbody></table></div>
    </div>`;
  const drawRows = () => {
    const filter = $("#productFilter").value;
    const filtered = products.filter((product) => !filter || product.categoryId === filter);
    $("#productRows").innerHTML = filtered.length ? filtered.map((product) => `<tr>
      <td><b>${escapeHtml(product.name)}</b><br><span class="form-help">${escapeHtml(product.orderName)}</span></td>
      <td>${escapeHtml(product.categoryName)}</td>
      <td>${money(product.priceCents)} / ${product.soldByWeight ? "kg" : "un."}</td>
      <td>${product.available ? "Disponível" : "Indisponível"}</td>
      <td>${product.active ? '<span class="status confirmed">Ativo</span>' : '<span class="status">Oculto</span>'}</td>
      <td><div class="table-actions"><button class="button secondary small" data-edit="${escapeHtml(product.id)}">Editar</button><button class="button warning small" data-toggle="${escapeHtml(product.id)}">${product.active ? "Desativar" : "Ativar"}</button><button class="button danger small" data-delete="${escapeHtml(product.id)}">Excluir</button></div></td>
      </tr>`).join("") : '<tr><td colspan="6"><div class="empty-state">Nenhum produto cadastrado.</div></td></tr>';
    $$("[data-edit]", root).forEach((button) => button.addEventListener("click", () => openProductDialog(button.dataset.edit)));
    $$("[data-toggle]", root).forEach((button) => button.addEventListener("click", () => toggleProduct(button.dataset.toggle)));
    $$("[data-delete]", root).forEach((button) => button.addEventListener("click", () => deleteProduct(button.dataset.delete)));
  };
  $("#productFilter").addEventListener("change", drawRows);
  $("#addProduct").addEventListener("click", () => openProductDialog());
  $("#manageCategories").addEventListener("click", () => renderCategories());
  drawRows();
}

function allProducts() {
  return state.catalog.flatMap((category) => category.products);
}

function openProductDialog(productId = "") {
  const product = productId ? allProducts().find((item) => item.id === productId) : null;
  if (!state.catalog.length) {
    toast("Crie uma categoria antes de cadastrar produtos.");
    return;
  }
  $("#productForm").reset();
  $("#productMessage").textContent = "";
  $("#productId").value = product?.id || "";
  $("#productDialogTitle").textContent = product ? "Editar produto" : "Novo produto";
  $("#productCategory").innerHTML = sortedCatalog().map((category) =>
    `<option value="${escapeHtml(category.id)}">${escapeHtml(category.name)}</option>`).join("");
  $("#productCategory").value = product
    ? state.catalog.find((category) => category.products.some((item) => item.id === product.id)).id
    : state.catalog[0].id;
  $("#productName").value = product?.name || "";
  $("#productOrderName").value = product?.orderName || "";
  $("#productDescription").value = product?.description || "";
  $("#productPrice").value = product ? decimal(product.priceCents / 100, 2) : "";
  $("#productCost").value = product?.costCentsPerUnit == null ? "" : decimal(product.costCentsPerUnit / 100, 2);
  $("#productSoldByWeight").checked = product ? product.soldByWeight : true;
  $("#productTrackStock").checked = product?.trackStock || false;
  $("#productLowStock").value = product?.lowStockThresholdMilli == null ? "" : decimal(product.lowStockThresholdMilli / 1000);
  $("#productAvailable").checked = product ? product.available : true;
  $("#productActive").checked = product ? product.active : true;
  state.imageData = "";
  const image = state.settings.fotos?.[productId];
  $("#productImagePreview").innerHTML = image ? `<img src="${image}" alt="Foto atual do produto">` : "";
  updateProductUnits();
  $("#productDialog").showModal();
}

function updateProductUnits() {
  const unit = $("#productSoldByWeight").checked ? "kg" : "unidade";
  $("#productPriceUnit").textContent = unit;
  $("#productCostUnit").textContent = unit;
}

function parseAmount(value, field, optional = false) {
  if (!String(value).trim()) {
    if (optional) return null;
    throw new Error(`${field}: informe um valor.`);
  }
  const normalized = String(value).trim().replace(/\s|R\$/g, "").replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", ".");
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) throw new Error(`${field}: informe um valor válido.`);
  return Math.round(amount * 100);
}

function imageFileToData(file) {
  return new Promise((resolve, reject) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      reject(new Error("Use uma imagem JPEG, PNG ou WebP."));
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      reject(new Error("A imagem deve ter até 8 MB."));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Não foi possível ler a imagem."));
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => reject(new Error("Arquivo de imagem inválido."));
      image.onload = () => {
        const scale = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
        let quality = 0.86;
        let data = canvas.toDataURL("image/webp", quality);
        while (data.length > 440_000 && quality > 0.48) {
          quality -= 0.08;
          data = canvas.toDataURL("image/webp", quality);
        }
        if (data.length > 450_000) reject(new Error("Imagem muito grande após otimização. Escolha uma imagem menor."));
        else resolve(data);
      };
      image.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function saveProduct() {
  const button = $("#productSave");
  button.disabled = true;
  $("#productMessage").textContent = "";
  try {
    const id = $("#productId").value || (() => {
      const base = slug($("#productName").value, 36);
      let candidate = base;
      let suffix = 2;
      while (allProducts().some((product) => product.id === candidate)) {
        candidate = `${base.slice(0, 46)}-${suffix++}`;
      }
      return candidate;
    })();
    const categoryId = $("#productCategory").value;
    const category = state.catalog.find((item) => item.id === categoryId);
    if (!category) throw new Error("Selecione uma categoria válida.");
    const existing = allProducts().find((item) => item.id === id);
    const soldByWeight = $("#productSoldByWeight").checked;
    const product = {
      id,
      name: $("#productName").value.trim(),
      orderName: $("#productOrderName").value.trim() || $("#productName").value.trim(),
      description: $("#productDescription").value.trim(),
      priceCents: parseAmount($("#productPrice").value, "Preço"),
      soldByWeight,
      active: $("#productActive").checked,
      available: $("#productAvailable").checked,
      trackStock: $("#productTrackStock").checked,
      lowStockThresholdMilli: $("#productLowStock").value.trim()
        ? Math.round(Number($("#productLowStock").value.replace(",", ".")) * 1000)
        : null,
      costCentsPerUnit: parseAmount($("#productCost").value, "Custo", true),
      sortOrder: existing?.sortOrder ?? category.products.length,
    };
    if (!product.name || product.name.length > 100) throw new Error("Informe um nome válido de até 100 caracteres.");
    if (!product.orderName || product.orderName.length > 120) throw new Error("Nome do pedido muito longo.");
    if (product.lowStockThresholdMilli !== null
      && (!Number.isSafeInteger(product.lowStockThresholdMilli) || product.lowStockThresholdMilli < 0)) {
      throw new Error("O limite de estoque deve ser uma quantidade válida.");
    }
    if (existing) {
      for (const group of state.catalog) group.products = group.products.filter((item) => item.id !== id);
    }
    category.products.push(product);
    if (state.imageData) {
      state.settings.fotos = { ...(state.settings.fotos || {}), [id]: state.imageData };
    }
    await saveSettings();
    $("#productDialog").close();
    toast("Produto salvo.");
    await renderPage("products");
  } catch (error) {
    $("#productMessage").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function toggleProduct(id) {
  const product = allProducts().find((item) => item.id === id);
  if (!product) return;
  product.active = !product.active;
  try {
    await saveSettings();
    toast(product.active ? "Produto ativado." : "Produto desativado.");
    await renderPage("products");
  } catch (error) {
    product.active = !product.active;
    toast(error.message);
  }
}

async function deleteProduct(id) {
  const product = allProducts().find((item) => item.id === id);
  if (!product || !window.confirm(`Excluir “${product.name}” do catálogo?`)) return;
  const category = state.catalog.find((item) => item.products.some((entry) => entry.id === id));
  category.products = category.products.filter((entry) => entry.id !== id);
  state.settings.fotos = { ...(state.settings.fotos || {}) };
  delete state.settings.fotos[id];
  try {
    await saveSettings();
    toast("Produto excluído do catálogo.");
    await renderPage("products");
  } catch (error) {
    toast(error.message);
    await checkSession();
  }
}

function renderCategories() {
  const root = $("#pageContent");
  root.innerHTML = `<div class="page-heading"><div><h2>Categorias do catálogo</h2><p>Organize produtos e sua ordem de exibição.</p></div><div class="button-row"><button id="categoriesBack" class="button secondary">← Produtos</button><button id="addCategory" class="button primary">+ Nova categoria</button></div></div>
    <div class="panel-card"><div class="table-wrap"><table><thead><tr><th>Categoria</th><th>Produtos</th><th>Ordem</th><th>Ações</th></tr></thead><tbody>${sortedCatalog().map((category) => `<tr><td><b>${escapeHtml(category.name)}</b></td><td>${category.products.length}</td><td><input aria-label="Ordem de ${escapeHtml(category.name)}" type="number" min="0" max="10000" value="${category.sortOrder}" data-sort-category="${escapeHtml(category.id)}" style="width:90px;min-height:34px"></td><td><div class="table-actions"><button class="button secondary small" data-rename-category="${escapeHtml(category.id)}">Renomear</button>${category.products.length === 0 ? `<button class="button danger small" data-delete-category="${escapeHtml(category.id)}">Excluir</button>` : ""}</div></td></tr>`).join("")}</tbody></table></div><div class="button-row" style="justify-content:flex-end;margin-top:14px"><button id="saveCategoryOrder" class="button primary">Salvar ordem</button></div></div>`;
  $("#categoriesBack").addEventListener("click", () => renderPage("products"));
  $("#addCategory").addEventListener("click", () => openCategoryDialog());
  $$("[data-rename-category]").forEach((button) => button.addEventListener("click", () => openCategoryDialog(button.dataset.renameCategory)));
  $$("[data-delete-category]").forEach((button) => button.addEventListener("click", () => deleteCategory(button.dataset.deleteCategory)));
  $("#saveCategoryOrder").addEventListener("click", async () => {
    $$("[data-sort-category]").forEach((input) => {
      const category = state.catalog.find((item) => item.id === input.dataset.sortCategory);
      const order = Number(input.value);
      if (category && Number.isSafeInteger(order) && order >= 0) category.sortOrder = order;
    });
    try {
      await saveSettings();
      toast("Ordem atualizada.");
      renderCategories();
    } catch (error) { toast(error.message); }
  });
}

function openCategoryDialog(categoryId = "") {
  const category = state.catalog.find((item) => item.id === categoryId);
  state.categoryEditId = categoryId || null;
  $("#categoryName").value = category?.name || "";
  $("#categoryMessage").textContent = "";
  $("#categoryDialog").showModal();
}

async function saveCategory() {
  const name = $("#categoryName").value.trim();
  if (!name || name.length > 60) {
    $("#categoryMessage").textContent = "Informe um nome de até 60 caracteres.";
    return;
  }
  if (state.categoryEditId) {
    state.catalog.find((item) => item.id === state.categoryEditId).name = name;
  } else {
    const base = slug(name, 36);
    let id = base;
    let suffix = 2;
    while (state.catalog.some((item) => item.id === id)) id = `${base.slice(0, 36)}-${suffix++}`;
    state.catalog.push({ id, name, sortOrder: state.catalog.length, active: true, products: [] });
  }
  try {
    await saveSettings();
    $("#categoryDialog").close();
    toast("Categoria salva.");
    renderCategories();
  } catch (error) { $("#categoryMessage").textContent = error.message; }
}

async function deleteCategory(id) {
  const category = state.catalog.find((item) => item.id === id);
  if (!category || category.products.length) return;
  if (!window.confirm(`Excluir a categoria “${category.name}”?`)) return;
  state.catalog = state.catalog.filter((item) => item.id !== id);
  try {
    await saveSettings();
    renderCategories();
    toast("Categoria excluída.");
  } catch (error) { toast(error.message); }
}

function orderItemLabel(item) {
  if (item.quantity_milli == null) return `${escapeHtml(item.name)} (a confirmar)`;
  const quantity = item.soldByWeight
    ? `${decimal(item.quantity_milli / 1000)} kg`
    : `${decimal(item.quantity_milli / 1000, 0)} un.`;
  return `${escapeHtml(item.name)} — ${quantity} — ${money(item.subtotal_cents)}`;
}

async function renderOrders(root) {
  const query = $("#ordersSearch")?.value || "";
  const status = $("#ordersStatus")?.value || "";
  const result = await adminApi("orders", { query: { q: query, status, limit: 150 } });
  const orders = result.orders;
  root.innerHTML = `<div class="page-heading"><div><h2>Pedidos</h2><p>Pedidos enviados pela loja após a ativação do banco de dados.</p></div><button id="refreshOrders" class="button secondary">Atualizar</button></div>
    <section class="panel-card"><div class="toolbar"><label>Buscar<input id="ordersSearch" value="${escapeHtml(query)}" placeholder="Cliente ou número"></label><label>Situação<select id="ordersStatus"><option value="">Todas</option>${["submitted", "confirmed", "preparing", "completed", "cancelled"].map((item) => `<option value="${item}" ${status === item ? "selected" : ""}>${statusBadge(item).replace(/<[^>]*>/g, "")}</option>`).join("")}</select></label><button id="applyOrderFilter" class="button secondary small">Filtrar</button></div>
    ${orders.length ? `<div class="table-wrap"><table><thead><tr><th>Número</th><th>Cliente</th><th>Data</th><th>Pagamento</th><th>Situação</th><th>Total</th><th>Ações</th></tr></thead><tbody>${orders.map((order) => `<tr>
      <td>#${order.order_number}</td><td>${escapeHtml(order.customer_name)}${order.customer_phone ? `<br>${escapeHtml(order.customer_phone)}` : ""}</td><td>${dateTime(order.created_at)}</td><td>${statusBadge(order.payment_status)}<br>${escapeHtml(order.payment_method)}</td><td>${statusBadge(order.status)}</td><td>${money(order.actual_total_cents ?? order.total_cents)}${order.has_unpriced_items ? '<br><small>A confirmar</small>' : ""}</td>
      <td><div class="table-actions"><button class="button secondary small" data-order-detail="${order.order_number}">Detalhes</button>${order.payment_status === "pending" ? `<button class="button warning small" data-pay="${order.order_number}" data-unpriced="${order.has_unpriced_items}">Registrar pagamento</button>` : ""}${order.payment_status === "paid" ? `<button class="button danger small" data-refund="${order.order_number}">Estornar</button>` : ""}${nextStatus(order.status) ? `<button class="button primary small" data-status="${order.order_number}" data-next="${nextStatus(order.status)}">${statusAction(nextStatus(order.status))}</button>` : ""}${["submitted", "confirmed", "preparing"].includes(order.status) ? `<button class="button danger small" data-cancel="${order.order_number}">Cancelar</button>` : ""}</div></td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Nenhum pedido encontrado.</div>'}
    </section>`;
  $("#applyOrderFilter").addEventListener("click", () => renderOrders(root));
  $("#ordersSearch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") renderOrders(root);
  });
  $("#refreshOrders").addEventListener("click", () => renderOrders(root));
  $$("[data-order-detail]").forEach((button) => button.addEventListener("click", () => showOrderDetails(button.dataset.orderDetail)));
  $$("[data-status]").forEach((button) => button.addEventListener("click", () => updateOrderStatus(button.dataset.status, button.dataset.next)));
  $$("[data-cancel]").forEach((button) => button.addEventListener("click", () => updateOrderStatus(button.dataset.cancel, "cancelled")));
  $$("[data-pay]").forEach((button) => button.addEventListener("click", () => updatePayment(button.dataset.pay, "paid", button.dataset.unpriced === "true")));
  $$("[data-refund]").forEach((button) => button.addEventListener("click", () => updatePayment(button.dataset.refund, "refunded", false)));
}

function nextStatus(status) {
  return { submitted: "confirmed", confirmed: "preparing", preparing: "completed" }[status] || "";
}

function statusAction(status) {
  return { confirmed: "Confirmar", preparing: "Iniciar preparo", completed: "Concluir" }[status] || "Atualizar";
}

async function showOrderDetails(orderNumber) {
  try {
    const { orders: order } = await adminApi("orders", { query: { orderNumber, limit: 200 } });
    $("#orderDialogTitle").textContent = `Pedido #${order.order_number}`;
    $("#orderDetailsContent").innerHTML = `<p><b>${escapeHtml(order.customer_name)}</b>${order.customer_phone ? `<br>${escapeHtml(order.customer_phone)}` : ""}<br>${dateTime(order.created_at)}</p>
      <p>Situação: ${statusBadge(order.status)}<br>Pagamento: ${statusBadge(order.payment_status)} ${escapeHtml(order.payment_method)}<br>Total: <b>${money(order.actual_total_cents ?? order.total_cents)}</b></p>
      ${order.customer_note ? `<p><b>Observação:</b> ${escapeHtml(order.customer_note)}</p>` : ""}
      <h3>Produtos</h3><ul class="detail-list">${(order.items || []).map((item) => `<li>${orderItemLabel(item)}</li>`).join("")}</ul>
      <h3>Histórico</h3>${order.history?.length ? `<ul class="detail-list">${order.history.map((entry) => `<li>${dateTime(entry.created_at)} — ${escapeHtml(entry.previous_status || "novo")} → ${escapeHtml(entry.new_status)}${entry.note ? ` · ${escapeHtml(entry.note)}` : ""}</li>`).join("")}</ul>` : '<div class="empty-state">Sem alterações registradas.</div>'}`;
    $("#orderDialog").showModal();
  } catch (error) { toast(error.message); }
}

async function updateOrderStatus(orderNumber, status) {
  if (status === "cancelled" && !window.confirm("Cancelar este pedido? O estoque e os valores registrados poderão ser revertidos.")) return;
  const note = window.prompt("Observação do histórico (opcional):", "");
  if (note === null) return;
  try {
    await adminApi("orders", { method: "POST", body: { action: "updateStatus", orderNumber: Number(orderNumber), status, note } });
    toast("Situação atualizada.");
    await renderOrders($("#pageContent"));
  } catch (error) { toast(error.message); }
}

async function updatePayment(orderNumber, paymentStatus, isUnpriced) {
  let actualTotalCents;
  if (paymentStatus === "paid" && isUnpriced) {
    const value = window.prompt("Informe o valor efetivamente recebido, em reais (ex.: 35,50):");
    if (value === null) return;
    try { actualTotalCents = parseAmount(value, "Valor recebido"); } catch (error) { toast(error.message); return; }
  } else if (!window.confirm(paymentStatus === "paid" ? "Registrar este pedido como pago?" : "Registrar o estorno deste pedido?")) {
    return;
  }
  try {
    await adminApi("orders", { method: "POST", body: {
      action: "updatePayment", orderNumber: Number(orderNumber), paymentStatus, actualTotalCents,
    } });
    toast(paymentStatus === "paid" ? "Pagamento registrado." : "Estorno registrado.");
    await renderOrders($("#pageContent"));
  } catch (error) { toast(error.message); }
}

async function renderStock(root) {
  const data = await adminApi("stock");
  const products = data.products.filter((product) => product.trackStock);
  root.innerHTML = `<div class="page-heading"><div><h2>Estoque</h2><p>O saldo é calculado a partir das movimentações persistidas.</p></div><button id="refreshStock" class="button secondary">Atualizar</button></div>
    <section class="panel-card"><div class="notice">O estoque só é descontado quando um pedido é confirmado. Cadastre a entrada inicial real como movimentação; nenhum saldo inicial fictício é criado.</div>
    ${products.length ? `<div class="table-wrap" style="margin-top:14px"><table><thead><tr><th>Produto</th><th>Saldo</th><th>Alerta</th></tr></thead><tbody>${products.map((product) => `<tr><td>${escapeHtml(product.name)}</td><td>${decimal(product.quantityMilli / 1000)} ${product.soldByWeight ? "kg" : "un."}</td><td>${product.low ? '<span class="status pending">Baixo</span>' : "Normal"}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Ative “Controlar estoque” nas configurações de um produto para movimentá-lo.</div>'}</section>
    <section class="panel-card" style="margin-top:15px"><h3>Registrar movimentação</h3><form id="stockForm" class="form-grid">
      <label>Produto<select name="productId" required>${products.map((product) => `<option value="${escapeHtml(product.id)}">${escapeHtml(product.name)} (${product.soldByWeight ? "kg" : "un."})</option>`).join("")}</select></label>
      <label>Tipo<select name="movementType"><option value="purchase">Entrada de mercadoria</option><option value="adjustment">Ajuste manual</option></select></label>
      <label>Quantidade<input name="quantity" inputmode="decimal" placeholder="Ex.: 2,5" required></label>
      <label>Motivo<input name="reason" maxlength="200" required placeholder="Ex.: compra do fornecedor"></label>
      <div class="span-2 button-row" style="justify-content:flex-end"><button class="button primary" type="submit" ${products.length ? "" : "disabled"}>Registrar entrada / ajuste</button></div>
    </form></section>
    <section class="panel-card" style="margin-top:15px"><h3>Movimentações recentes</h3>${data.movements.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Produto</th><th>Tipo</th><th>Quantidade</th><th>Motivo</th></tr></thead><tbody>${data.movements.map((item) => `<tr><td>${dateTime(item.created_at)}</td><td>${escapeHtml(item.product_name_snapshot)}</td><td>${escapeHtml(item.movement_type)}</td><td>${decimal(Number(item.quantity_milli) / 1000)}</td><td>${escapeHtml(item.reason)}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Nenhuma movimentação registrada.</div>'}</section>`;
  $("#refreshStock").addEventListener("click", () => renderStock(root));
  $("#stockForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const product = products.find((item) => item.id === form.get("productId"));
    try {
      const amount = Number(String(form.get("quantity")).replace(",", "."));
    if (!Number.isFinite(amount) || amount === 0) throw new Error("Informe uma quantidade diferente de zero.");
      const movementType = form.get("movementType");
    if (movementType === "purchase" && amount < 0) throw new Error("Uma entrada de mercadoria deve ser positiva.");
    const quantityMilli = Math.round(amount * 1000);
      if (!Number.isSafeInteger(quantityMilli) || quantityMilli === 0) throw new Error("Quantidade inválida.");
      await adminApi("stock", { method: "POST", body: {
        action: "movement", productId: product.id,
        quantityMilli, movementType, reason: form.get("reason"),
        idempotencyKey: crypto.randomUUID(),
      } });
      toast("Movimentação registrada.");
      await renderStock(root);
    } catch (error) { toast(error.message); }
  });
}

async function renderFinance(root) {
  const data = await adminApi("finance");
  const profitHtml = data.profitCents === null
    ? '<div class="notice">Lucro não calculado: informe custos reais nos produtos para obter esse indicador.</div>'
    : `<p><b>Lucro calculado com custos cadastrados:</b> ${money(data.profitCents)}</p>`;
  root.innerHTML = `<div class="page-heading"><div><h2>Financeiro</h2><p>Receitas, despesas e saldo registrados no sistema.</p></div><button id="refreshFinance" class="button secondary">Atualizar</button></div>
    <div class="stat-grid"><article class="stat-card"><span class="label">Receitas</span><strong>${money(data.incomeCents)}</strong></article><article class="stat-card"><span class="label">Despesas</span><strong>${money(data.expenseCents)}</strong></article><article class="stat-card"><span class="label">Estornos</span><strong>${money(data.refundCents)}</strong></article><article class="stat-card"><span class="label">Saldo de caixa</span><strong>${money(data.balanceCents)}</strong></article></div>
    <section class="panel-card">${profitHtml}</section>
    <section class="panel-card" style="margin-top:15px"><h3>Registrar despesa</h3><form id="expenseForm" class="form-grid">
      <label>Descrição<input name="description" maxlength="160" required></label><label>Categoria<input name="category" maxlength="60" required placeholder="Ex.: energia"></label>
      <label>Valor (R$)<input name="amount" inputmode="decimal" required></label><label>Forma de pagamento<input name="paymentMethod" maxlength="40"></label>
      <label>Data e hora<input name="occurredAt" type="datetime-local"></label>
      <div class="span-2 button-row" style="justify-content:flex-end"><button class="button primary" type="submit">Salvar despesa</button></div>
    </form></section>
    <section class="panel-card" style="margin-top:15px"><div class="page-heading"><div><h3>Histórico financeiro</h3><p>Registros efetivamente persistidos.</p></div><button id="exportFinance" class="button secondary small">Exportar CSV</button></div>
      ${data.transactions.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Tipo</th><th>Descrição</th><th>Categoria</th><th>Pagamento</th><th>Valor</th></tr></thead><tbody>${data.transactions.map((item) => `<tr><td>${dateTime(item.occurred_at)}</td><td>${escapeHtml(item.direction)}</td><td>${escapeHtml(item.description)}</td><td>${escapeHtml(item.category || "—")}</td><td>${escapeHtml(item.payment_method || "—")}</td><td>${money(item.amount_cents)}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Ainda não há movimentações financeiras.</div>'}
    </section>`;
  $("#refreshFinance").addEventListener("click", () => renderFinance(root));
  $("#exportFinance").addEventListener("click", () => downloadCsv({ type: "finance" }));
  $("#expenseForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const amountCents = parseAmount(form.get("amount"), "Valor");
      if (!amountCents) throw new Error("O valor deve ser maior que zero.");
      await adminApi("expenses", { method: "POST", body: {
        action: "create",
        description: form.get("description"),
        category: form.get("category"),
        amountCents,
        paymentMethod: form.get("paymentMethod"),
        occurredAt: form.get("occurredAt") ? new Date(form.get("occurredAt")).toISOString() : undefined,
        idempotencyKey: crypto.randomUUID(),
      } });
      toast("Despesa registrada.");
      await renderFinance(root);
    } catch (error) { toast(error.message); }
  });
}

function renderReports(root) {
  const today = localDateString();
  const from = new Date();
  from.setDate(from.getDate() - 29);
  const defaultFrom = localDateString(from);
  root.innerHTML = `<div class="page-heading"><div><h2>Relatórios</h2><p>Selecione um período para consultar vendas, produtos, financeiro e estoque.</p></div></div>
    <section class="panel-card"><div class="toolbar"><label>De<input id="reportFrom" type="date" value="${defaultFrom}"></label><label>Até<input id="reportTo" type="date" value="${today}"></label><button id="loadReport" class="button primary">Gerar relatório</button></div><div class="button-row" style="margin:12px 0 16px"><button class="button secondary small" data-export="sales">CSV vendas</button><button class="button secondary small" data-export="products">CSV produtos</button><button class="button secondary small" data-export="finance">CSV financeiro</button><button class="button secondary small" data-export="stock">CSV estoque</button></div><div id="reportResult" class="empty-state">Escolha o período e gere um relatório.</div></section>`;
  $("#loadReport").addEventListener("click", async () => {
    const fromDate = $("#reportFrom").value;
    const toDate = $("#reportTo").value;
    const result = $("#reportResult");
    result.textContent = "Carregando…";
    try {
      const data = await adminApi("reports", { query: { from: fromDate, to: toDate } });
      const total = data.sales.reduce((sum, item) => sum + Number(item.paid_cents), 0);
      result.innerHTML = `<div class="stat-grid"><article class="stat-card"><span class="label">Dias com vendas</span><strong>${data.sales.length}</strong></article><article class="stat-card"><span class="label">Recebido no período</span><strong>${money(total)}</strong></article><article class="stat-card"><span class="label">Produtos vendidos</span><strong>${data.topProducts.length}</strong></article><article class="stat-card"><span class="label">Movimentações de estoque</span><strong>${data.movements.length}</strong></article></div>
        <h3>Vendas por dia</h3>${data.sales.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Pedidos</th><th>Recebido</th></tr></thead><tbody>${data.sales.map((item) => `<tr><td>${escapeHtml(item.day)}</td><td>${item.orders}</td><td>${money(item.paid_cents)}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Nenhuma venda registrada no período.</div>'}
        <h3 style="margin-top:20px">Produtos mais vendidos</h3>${data.topProducts.length ? `<div class="table-wrap"><table><thead><tr><th>Produto</th><th>Quantidade</th><th>Subtotal registrado</th></tr></thead><tbody>${data.topProducts.map((item) => `<tr><td>${escapeHtml(item.name)}</td><td>${decimal(Number(item.quantity_milli) / 1000)} ${item.sold_by_weight ? "kg" : "un."}</td><td>${money(item.subtotal_cents)}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Sem produtos vendidos confirmados no período.</div>'}
        <h3 style="margin-top:20px">Movimentações financeiras</h3>${data.transactions.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Tipo</th><th>Descrição</th><th>Categoria</th><th>Valor</th></tr></thead><tbody>${data.transactions.map((item) => `<tr><td>${dateTime(item.occurred_at)}</td><td>${escapeHtml(item.direction)}</td><td>${escapeHtml(item.description)}</td><td>${escapeHtml(item.category || "—")}</td><td>${money(item.amount_cents)}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Nenhuma movimentação financeira no período.</div>'}
        <h3 style="margin-top:20px">Movimentações de estoque</h3>${data.movements.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Produto</th><th>Tipo</th><th>Quantidade</th><th>Motivo</th></tr></thead><tbody>${data.movements.map((item) => `<tr><td>${dateTime(item.created_at)}</td><td>${escapeHtml(item.product_name_snapshot)}</td><td>${escapeHtml(item.movement_type)}</td><td>${decimal(Number(item.quantity_milli) / 1000)}</td><td>${escapeHtml(item.reason)}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty-state">Nenhuma movimentação de estoque no período.</div>'}`;
    } catch (error) { result.textContent = apiError(error); }
  });
  $$("[data-export]").forEach((button) => button.addEventListener("click", () => downloadCsv({
    type: button.dataset.export,
    from: $("#reportFrom").value,
    to: $("#reportTo").value,
  })));
}

async function downloadCsv(query) {
  const url = new URL(API_URL, location.origin);
  url.searchParams.set("resource", "reports");
  url.searchParams.set("format", "csv");
  for (const [key, value] of Object.entries(query)) {
    if (value) url.searchParams.set(key, value);
  }
  try {
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) {
      const body = await response.json();
      throw new Error(body.error || "Falha na exportação.");
    }
    const blob = await response.blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${query.type || "relatorio"}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (error) { toast(error.message); }
}

function settingsPageMarkup() {
  const store = state.store;
  const paymentMethods = ["Dinheiro", "Cartão de crédito", "Cartão de débito", "Pix"];
  const selected = new Set(store.paymentMethods || []);
  const selectedDays = new Set(store.openingHours?.days || []);
  const socials = (store.socialLinks || []).map((item) => `${item.name}|${item.url}`).join("\n");
  return `<div class="page-heading"><div><h2>Dados da loja</h2><p>Personalize as informações públicas do catálogo e os meios de pagamento aceitos.</p></div><button id="saveStoreSettings" class="button primary">Salvar alterações</button></div>
    <div class="dashboard-grid">
      <section class="panel-card"><h3>Identidade e contato</h3><div class="form-grid">
        <label class="span-2">Nome da loja<input id="storeName" maxlength="100" value="${escapeHtml(store.name)}"></label>
        <label class="span-2">Frase de destaque<input id="storeTagline" maxlength="160" value="${escapeHtml(store.tagline)}"></label>
        <label class="span-2">Descrição<textarea id="storeDescription" rows="3" maxlength="500">${escapeHtml(store.description)}</textarea></label>
        <label>WhatsApp (somente números)<input id="storeWhatsapp" inputmode="numeric" maxlength="15" value="${escapeHtml(state.settings.zap || "")}"></label>
        <label>Endereço<input id="storeAddress" maxlength="250" value="${escapeHtml(store.address)}"></label>
        <label>Texto do banner<input id="storeBanner" maxlength="200" value="${escapeHtml(store.bannerText)}"></label>
        <label>Texto do rodapé<input id="storeFooter" maxlength="200" value="${escapeHtml(store.footerText)}"></label>
        <label>Início do atendimento<input id="openingStart" type="time" value="${escapeHtml(store.openingHours?.start || "07:00")}"></label>
        <label>Fim do atendimento<input id="openingEnd" type="time" value="${escapeHtml(store.openingHours?.end || "12:00")}"></label>
        <div class="span-2"><span class="field-label">Dias de atendimento</span><div class="button-row">${[["Dom", 0], ["Seg", 1], ["Ter", 2], ["Qua", 3], ["Qui", 4], ["Sex", 5], ["Sáb", 6]].map(([label, day]) => `<label class="checkbox-label"><input type="checkbox" name="openingDay" value="${day}" ${selectedDays.has(day) ? "checked" : ""}>${label}</label>`).join("")}</div></div>
        <label class="span-2">Redes sociais (uma por linha: nome|URL)<textarea id="storeSocials" rows="3" placeholder="Instagram|https://instagram.com/...">${escapeHtml(socials)}</textarea></label>
      </div></section>
      <section class="panel-card"><h3>Pagamentos e apresentação</h3><p class="form-help">Marque as formas aceitas. O Pix está preparado como opção; chave, favorecido e comprovantes não são processados nesta etapa.</p>
        <div>${paymentMethods.map((method) => `<label class="checkbox-label"><input type="checkbox" name="paymentMethod" value="${method}" ${selected.has(method) ? "checked" : ""}>${method}</label>`).join("")}</div>
        <label>Chave Pix informativa<input id="storePix" maxlength="200" value="${escapeHtml(state.settings.pix || "")}"></label>
        <label>Nome do favorecido<input id="storePixName" maxlength="200" value="${escapeHtml(state.settings.pixNome || "")}"></label>
        <label class="checkbox-label"><input id="storeClosedToday" type="checkbox" ${state.settings.fechadoEm === localDateString() ? "checked" : ""}> Pausar pedidos pelo restante de hoje</label>
        <label>Logotipo<input id="storeLogo" type="file" accept="image/jpeg,image/png,image/webp"></label>
        <label>Capa principal<input id="storeCover" type="file" accept="image/jpeg,image/png,image/webp"></label>
        <div class="image-preview" id="storeImagesPreview">${store.logoData ? `<img src="${store.logoData}" alt="Logotipo atual">` : ""}${store.coverData ? `<img src="${store.coverData}" alt="Capa atual">` : ""}</div>
        <div id="storePreview" class="notice" style="margin-top:15px"><b>Pré-visualização</b><div id="storePreviewContent"></div></div>
      </section>
    </div>`;
}

function renderSettings(root) {
  root.innerHTML = settingsPageMarkup();
  const preview = () => {
    $("#storePreviewContent").innerHTML = `<strong>${escapeHtml($("#storeName").value)}</strong><br>${escapeHtml($("#storeTagline").value)}<br>${escapeHtml($("#storeBanner").value)}`;
  };
  ["#storeName", "#storeTagline", "#storeBanner"].forEach((selector) => $(selector).addEventListener("input", preview));
  preview();
  $("#storeLogo").addEventListener("change", (event) => loadStoreImage(event, "logoData"));
  $("#storeCover").addEventListener("change", (event) => loadStoreImage(event, "coverData"));
  $("#saveStoreSettings").addEventListener("click", saveStoreSettings);
}

async function loadStoreImage(event, key) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    state.store[key] = await imageFileToData(file);
    $("#storeImagesPreview").innerHTML = `${state.store.logoData ? `<img src="${state.store.logoData}" alt="Logotipo">` : ""}${state.store.coverData ? `<img src="${state.store.coverData}" alt="Capa">` : ""}`;
  } catch (error) { toast(error.message); event.target.value = ""; }
}

async function saveStoreSettings() {
  try {
    const zap = $("#storeWhatsapp").value.replace(/\D/g, "");
    if (!/^\d{10,15}$/.test(zap)) throw new Error("Informe um número de WhatsApp com DDD e código do país, somente dígitos.");
    const socialLinks = $("#storeSocials").value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const separator = line.indexOf("|");
      if (separator <= 0) throw new Error("Redes sociais devem seguir o formato nome|URL.");
      return { name: line.slice(0, separator).trim(), url: line.slice(separator + 1).trim() };
    });
    if (socialLinks.some((item) => !item.name || !item.url)) throw new Error("Preencha nome e URL em cada rede social.");
    state.store = {
      ...state.store,
      name: $("#storeName").value.trim(),
      tagline: $("#storeTagline").value.trim(),
      description: $("#storeDescription").value.trim(),
      address: $("#storeAddress").value.trim(),
      bannerText: $("#storeBanner").value.trim(),
      footerText: $("#storeFooter").value.trim(),
      openingHours: {
        ...state.store.openingHours,
        start: $("#openingStart").value,
        end: $("#openingEnd").value,
        days: $$('input[name="openingDay"]:checked').map((input) => Number(input.value)),
      },
      socialLinks,
      paymentMethods: $$('input[name="paymentMethod"]:checked').map((input) => input.value),
    };
    if (!state.store.openingHours.days.length) throw new Error("Selecione ao menos um dia de atendimento.");
    state.settings = {
      ...state.settings,
      zap,
      pix: $("#storePix").value.trim(),
      pixNome: $("#storePixName").value.trim(),
      fechadoEm: $("#storeClosedToday").checked ? localDateString() : "",
    };
    await saveSettings();
    toast("Configurações da loja salvas.");
    await renderSettings($("#pageContent"));
  } catch (error) { toast(error.message); }
}

function init() {
  $("#loginForm").addEventListener("submit", login);
  $("#logoutButton").addEventListener("click", logout);
  $("#menuToggle").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
  $$(".side-nav [data-page]").forEach((button) => button.addEventListener("click", () => renderPage(button.dataset.page)));
  $("#productSoldByWeight").addEventListener("change", updateProductUnits);
  $("#productImage").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      state.imageData = await imageFileToData(file);
      $("#productImagePreview").innerHTML = `<img src="${state.imageData}" alt="Pré-visualização da imagem">`;
    } catch (error) {
      $("#productMessage").textContent = error.message;
      event.target.value = "";
    }
  });
  $("#productSave").addEventListener("click", saveProduct);
  $("#categorySave").addEventListener("click", saveCategory);
  $("#orderDialogClose").addEventListener("click", () => $("#orderDialog").close());
  document.addEventListener("click", (event) => {
    if (!$("#sidebar").contains(event.target) && !event.target.closest("#menuToggle")) {
      $("#sidebar").classList.remove("open");
    }
  });
  checkSession();
}

init();
