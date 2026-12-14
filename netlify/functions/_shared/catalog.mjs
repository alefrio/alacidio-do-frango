const PRODUCT_ID = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const CATEGORY_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const IMAGE_DATA = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_IMAGE_LENGTH = 450_000;

export const DEFAULT_CATALOG = [
  {
    id: "frangos",
    name: "Frangos",
    sortOrder: 0,
    products: [
      {
        id: "inteiro",
        name: "Frango inteiro",
        orderName: "Frango inteiro (sem tempero)",
        description: "Fresco e sem tempero.",
        priceCents: 1500,
        soldByWeight: true,
        active: true,
        available: true,
        trackStock: false,
        lowStockThresholdMilli: null,
        costCentsPerUnit: null,
        sortOrder: 0,
      },
      {
        id: "temperado",
        name: "Frango inteiro",
        orderName: "Frango inteiro (com tempero da casa)",
        description: "Com tempero da casa, cru e pronto para preparar.",
        priceCents: 1500,
        soldByWeight: true,
        active: true,
        available: true,
        trackStock: false,
        lowStockThresholdMilli: null,
        costCentsPerUnit: null,
        sortOrder: 1,
      },
    ],
  },
  {
    id: "miudos",
    name: "Miúdos",
    sortOrder: 1,
    products: [
      {
        id: "figado",
        name: "Fígado de Frango",
        orderName: "Fígado de Frango",
        description: "Fresco e selecionado.",
        priceCents: 1500,
        soldByWeight: true,
        active: true,
        available: true,
        trackStock: false,
        lowStockThresholdMilli: null,
        costCentsPerUnit: null,
        sortOrder: 0,
      },
      {
        id: "moela",
        name: "Moela de Frango",
        orderName: "Moela de Frango",
        description: "Limpa e pronta para preparar.",
        priceCents: 1500,
        soldByWeight: true,
        active: true,
        available: true,
        trackStock: false,
        lowStockThresholdMilli: null,
        costCentsPerUnit: null,
        sortOrder: 1,
      },
    ],
  },
  {
    id: "oferta",
    name: "Oferta especial",
    sortOrder: 2,
    products: [
      {
        id: "misturado",
        name: "Misturado de Frango",
        orderName: "Misturado de Frango",
        description: "Pé + Pescoço + Fígado + Moela",
        priceCents: 1000,
        soldByWeight: true,
        active: true,
        available: true,
        trackStock: false,
        lowStockThresholdMilli: null,
        costCentsPerUnit: null,
        sortOrder: 0,
      },
    ],
  },
];

export const DEFAULT_STORE_SETTINGS = {
  name: "Alacídio do Frango",
  tagline: "",
  description: "",
  address: "",
  openingHours: { start: "07:00", end: "12:00", days: [0, 1, 2, 3, 4, 5, 6] },
  footerText: "Desenvolvido por Alef R R Mendes",
  bannerText: "",
  logoData: "",
  coverData: "",
  paymentMethods: ["Dinheiro", "Cartão de crédito", "Cartão de débito", "Pix"],
  socialLinks: [],
};

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value, field, max, { required = false } = {}) {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new Error(`${field} inválido.`);
  }
  return value.trim();
}

function integer(value, field, { min = 0, max = 100_000_000 } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} inválido.`);
  }
  return value;
}

function boolean(value, field) {
  if (typeof value !== "boolean") throw new Error(`${field} inválido.`);
  return value;
}

function optionalInteger(value, field, options) {
  return value === null || value === undefined ? null : integer(value, field, options);
}

function normalizeImage(value, field) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > MAX_IMAGE_LENGTH || !IMAGE_DATA.test(value)) {
    throw new Error(`${field} deve ser uma imagem JPEG, PNG ou WebP de até 450 KB.`);
  }
  return value;
}

export function cloneDefaultCatalog() {
  return structuredClone(DEFAULT_CATALOG);
}

export function catalogForSettings(settings) {
  const source = Array.isArray(settings?.catalog) ? settings.catalog : cloneDefaultCatalog();
  if (Array.isArray(settings?.catalog)
    || !isRecord(settings?.precos)) return source;
  return source.map((category) => ({
    ...category,
    products: category.products.map((product) => {
      const price = settings.precos[product.id];
      return typeof price === "number" && Number.isFinite(price) && price >= 0
        ? { ...product, priceCents: Math.round(price * 100) }
        : product;
    }),
  }));
}

export function normalizeCatalog(value) {
  if (!Array.isArray(value) || value.length > 30) {
    throw new Error("Categorias inválidas.");
  }

  const categoryIds = new Set();
  const productIds = new Set();
  let totalProducts = 0;
  const catalog = value.map((category, categoryIndex) => {
    if (!isRecord(category)
      || typeof category.id !== "string"
      || !CATEGORY_ID.test(category.id)
      || categoryIds.has(category.id)
      || !Array.isArray(category.products)) {
      throw new Error("Categoria inválida.");
    }
    categoryIds.add(category.id);

    const products = category.products.map((product, productIndex) => {
      totalProducts += 1;
      if (totalProducts > 100 || !isRecord(product)
        || typeof product.id !== "string"
        || !PRODUCT_ID.test(product.id)
        || product.id === "custom"
        || productIds.has(product.id)) {
        throw new Error("Produto inválido ou duplicado.");
      }
      productIds.add(product.id);
      if (typeof product.soldByWeight !== "boolean") {
        throw new Error("Tipo de venda do produto inválido.");
      }

      const lowStockThresholdMilli = optionalInteger(
        product.lowStockThresholdMilli,
        "Limite de estoque baixo",
        { min: 0, max: 200_000_000 },
      );
      if (!product.soldByWeight && lowStockThresholdMilli !== null && lowStockThresholdMilli % 1000 !== 0) {
        throw new Error("O limite de estoque de produtos por unidade deve ser inteiro.");
      }

      return {
        id: product.id,
        name: text(product.name, "Nome do produto", 100, { required: true }),
        orderName: text(product.orderName ?? product.name, "Nome do produto no pedido", 120, { required: true }),
        description: text(product.description ?? "", "Descrição", 500),
        priceCents: integer(product.priceCents, "Preço"),
        soldByWeight: boolean(product.soldByWeight, "Tipo de venda"),
        active: boolean(product.active, "Estado do produto"),
        available: boolean(product.available, "Disponibilidade"),
        trackStock: boolean(product.trackStock, "Controle de estoque"),
        lowStockThresholdMilli,
        costCentsPerUnit: optionalInteger(product.costCentsPerUnit, "Custo", { min: 0 }),
        sortOrder: integer(product.sortOrder ?? productIndex, "Ordem do produto", { max: 10_000 }),
      };
    });

    return {
      id: category.id,
      name: text(category.name, "Nome da categoria", 60, { required: true }),
      sortOrder: integer(category.sortOrder ?? categoryIndex, "Ordem da categoria", { max: 10_000 }),
      active: category.active === undefined ? true : boolean(category.active, "Estado da categoria"),
      products,
    };
  });

  if (!totalProducts) throw new Error("Cadastre pelo menos um produto.");
  return catalog;
}

export function publicCatalog(catalog) {
  return normalizeCatalog(catalog)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .filter((category) => category.active)
    .map((category) => ({
      ...category,
      products: category.products
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .filter((product) => product.active)
        .map((product) => {
          const {
            costCentsPerUnit,
            trackStock,
            lowStockThresholdMilli,
            ...publicProduct
          } = product;
          return publicProduct;
        }),
    }))
    .filter((category) => category.products.length);
}

export function normalizeStoreSettings(value) {
  if (!isRecord(value)) throw new Error("Configurações da loja inválidas.");
  const hours = value.openingHours;
  if (!isRecord(hours)
    || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(hours.start)
    || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(hours.end)
    || !Array.isArray(hours.days)
    || !hours.days.length
    || hours.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error("Horário de funcionamento inválido.");
  }
  const paymentMethods = value.paymentMethods;
  if (!Array.isArray(paymentMethods)
    || !paymentMethods.length
    || paymentMethods.length > 12) {
    throw new Error("Selecione ao menos uma forma de pagamento.");
  }
  const socialLinks = value.socialLinks;
  if (!Array.isArray(socialLinks) || socialLinks.length > 8) {
    throw new Error("Redes sociais inválidas.");
  }

  const links = socialLinks.map((link) => {
    if (!isRecord(link)) throw new Error("Rede social inválida.");
    let url;
    try {
      url = new URL(link.url);
    } catch {
      throw new Error("Endereço de rede social inválido.");
    }
    if (url.protocol !== "https:") throw new Error("Redes sociais devem usar HTTPS.");
    return {
      name: text(link.name, "Nome da rede social", 40, { required: true }),
      url: url.toString(),
    };
  });

  return {
    name: text(value.name, "Nome da loja", 80, { required: true }),
    tagline: text(value.tagline ?? "", "Slogan", 150),
    description: text(value.description ?? "", "Descrição da loja", 500),
    address: text(value.address ?? "", "Endereço", 200),
    openingHours: {
      start: hours.start,
      end: hours.end,
      days: [...new Set(hours.days)].sort((a, b) => a - b),
    },
    footerText: text(value.footerText ?? "", "Texto do rodapé", 250),
    bannerText: text(value.bannerText ?? "", "Texto do banner", 200),
    logoData: normalizeImage(value.logoData, "Logotipo"),
    coverData: normalizeImage(value.coverData, "Capa"),
    paymentMethods: [...new Set(paymentMethods.map((method) => text(method, "Forma de pagamento", 40, { required: true })))],
    socialLinks: links,
  };
}

export function publicStoreSettings(value) {
  const settings = normalizeStoreSettings(value);
  return settings;
}
