import { type Ledger, type Stock } from "./ledger.js";
import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";

/**
 * 双译本配套（阅读组材料套）。
 *
 * 一个套件需要同一书号（同一作品）两种语种的译本各一份；只有两种译本都齐备
 * 时才可领走。本模块是只读查询：实际占用仍由新的交换批次里的 send/receive/
 * return 记录完成，因此已经给出去（dispatched）的份数不会被再次承诺。
 */

export interface KitComponentRequest {
  sku: string;
  language: string;
}

export interface KitRequest {
  site: string;
  languages: string[];
  maximum?: number;
  components?: KitComponentRequest[];
}

interface ComponentSupply {
  sku: string;
  language: string;
  available: number;
  sources: {
    source: string;
    title: string;
    edition: number;
    current: number;
    proof: Stock["proof"];
  }[];
}

interface ComponentUse {
  source: string;
  title: string;
  edition: number;
  copies: number;
  proof: Stock["proof"];
}

interface PairResult {
  sku: string;
  languages: string[];
  kits: number;
  cappedBy: "maximum" | "capacity" | "stock" | null;
  components: {
    sku: string;
    language: string;
    needed: number;
    used: ComponentUse[];
    short: number;
    leftover: number;
  }[];
}

const order = (left: string, right: string) => (left < right ? -1 : Number(left > right));

function strictObject(value: unknown, fields: string[], at: number): Record<string, unknown> {
  requireInput(value && typeof value === "object" && !Array.isArray(value), "kit", at, "套件请求需要登记对象");
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  requireInput(
    fields.length === keys.length && fields.every((key) => Object.hasOwn(row, key)),
    "kit",
    at,
    "套件请求字段不符",
  );
  return row;
}

function readComponent(value: unknown, at: number): KitComponentRequest {
  const row = strictObject(value, ["sku", "language"], at);
  return { sku: identifier(row.sku, "sku", at), language: language(row.language, at) };
}

function readLanguages(value: unknown, at: number): string[] {
  requireInput(Array.isArray(value) && value.length === 2, "kit", at, "一套套件需要两种语种");
  const locales = value.map((item) => language(item, at));
  requireInput(new Set(locales).size === 2, "kit", at, "套件的两种语种必须不同");
  return locales;
}

function readRequest(value: unknown, at: number): KitRequest {
  requireInput(value && typeof value === "object" && !Array.isArray(value), "kit", at, "套件请求需要登记对象");
  const row = value as Record<string, unknown>;
  const optional = ["maximum", "components"] as const;
  const keys = Object.keys(row);
  requireInput(
    keys.includes("site") && keys.includes("languages") &&
      keys.every((key) => key === "site" || key === "languages" || (optional as readonly string[]).includes(key)),
    "kit",
    at,
    "套件请求字段不符",
  );
  const request: KitRequest = {
    site: identifier(row.site, "site", at),
    languages: readLanguages(row.languages, at),
  };
  if (row.maximum !== undefined) request.maximum = whole(row.maximum, 1, 1_000_000, "maximum", at);
  if (row.components !== undefined) {
    requireInput(Array.isArray(row.components) && row.components.length >= 2 && row.components.length <= 64,
      "kit", at, "套件部件清单需要至少两种译本");
    request.components = row.components.map(readComponent);
  }
  return request;
}

export function readKitRequests(value: unknown): KitRequest[] {
  requireInput(Array.isArray(value) && value.length > 0 && value.length <= 256, "kit", 0, "一次需要 1 到 256 项套件请求");
  const requests = value.map(readRequest);
  const labels = requests.map((item) => item.site + "/" + item.languages.slice().sort().join("+"));
  requireInput(new Set(labels).size === labels.length, "kit", 0, "同一书屋同一语种组合的请求重复");
  return requests;
}

/** 仅保留该来源有权向此书屋投放、且书屋可接收该语种的在库译本。 */
function eligibleSupplies(ledger: Ledger, site: string, sku: string, locale: string): ComponentSupply {
  const rows = ledger
    .books()
    .filter((row) => row.sku === sku && row.language === locale)
    .map((row) => ({ row, free: row.total - row.dispatched }))
    .filter(({ row, free }) => free > 0 && ledger.catalog.source(row.source, 0).sites.has(site));
  rows.sort((a, b) => order(a.row.source, b.row.source));
  return {
    sku,
    language: locale,
    available: rows.reduce((sum, item) => sum + item.free, 0),
    sources: rows.map(({ row, free }) => ({
      source: row.source,
      title: row.title,
      edition: row.edition,
      current: free,
      proof: row.proof,
    })),
  };
}

/** 自动配对：同一书号在两种语种下都有可投放在库译本时，才构成一个候选。 */
function discoverPairs(ledger: Ledger, request: KitRequest): KitComponentRequest[] {
  const wanted = new Set(request.languages);
  const bySku = new Map<string, Set<string>>();
  for (const row of ledger.books()) {
    if (!wanted.has(row.language) || row.total - row.dispatched <= 0) continue;
    if (!ledger.catalog.source(row.source, 0).sites.has(request.site)) continue;
    const group = bySku.get(row.sku) ?? new Set<string>();
    group.add(row.language);
    bySku.set(row.sku, group);
  }
  return [...bySku.keys()]
    .sort(order)
    .filter((sku) => bySku.get(sku)!.size === 2)
    .flatMap((sku) => request.languages.map((locale) => ({ sku, language: locale })));
}

function buildPair(
  ledger: Ledger,
  request: KitRequest,
  components: KitComponentRequest[],
  capacity: number,
): PairResult {
  // 每个部件（书号+语种）汇总可投放的在库译本，按来源确定顺序取料。
  const supplies = components
    .slice()
    .sort((a, b) => order(a.language, b.language) || order(a.sku, b.sku))
    .map((part) => eligibleSupplies(ledger, request.site, part.sku, part.language));
  const stockLimit = Math.min(...supplies.map((supply) => supply.available));
  const kits = Math.min(request.maximum ?? Number.MAX_SAFE_INTEGER, capacity, stockLimit);

  // 取最小约束；并列时优先归因为更靠后的硬性限制（存量/容量），
  // 因为“报名上限”不是阻挡零配套的原因。
  let reason: PairResult["cappedBy"] = null;
  if (kits === (request.maximum ?? Number.MAX_SAFE_INTEGER)) reason = "maximum";
  if (kits === capacity) reason = "capacity";
  if (kits === stockLimit) reason = "stock";

  const used = supplies.map((supply) => {
    let need = kits;
    const picks: ComponentUse[] = [];
    for (const source of supply.sources) {
      if (need <= 0) break;
      const copies = Math.min(need, source.current);
      if (copies <= 0) continue;
      need -= copies;
      picks.push({ source: source.source, title: source.title, edition: source.edition, copies, proof: source.proof });
    }
    return {
      sku: supply.sku,
      language: supply.language,
      needed: kits,
      used: picks,
      short: need,
      leftover: supply.available - kits,
    };
  });

  const sku = components[0].sku;
  return {
    sku,
    languages: [...new Set(components.map((part) => part.language))].sort(order),
    kits,
    cappedBy: reason,
    components: used,
  };
}

export function kits(ledger: Ledger, requests: KitRequest[]) {
  return requests.map((request) => {
    const site = ledger.catalog.site(request.site);
    requireInput(site, "site", 0, "未登记的书屋");
    const languages = [...request.languages].sort(order);
    // 任何时刻两种语种都不得超额占用：套件数同时受两种语种剩余容量约束。
    const limits = languages.map((locale) => {
      const limit = site.languages.get(locale);
      requireInput(limit !== undefined, "site_language", 0, "书屋没有登记此语种");
      return limit! - ledger.occupancy(request.site, locale);
    });
    const capacity = Math.min(...limits);

    let components = request.components;
    if (!components) components = discoverPairs(ledger, request);
    else {
      const given = new Set(components.map((part) => part.language));
      requireInput(given.size === 2 && request.languages.every((locale) => given.has(locale)),
        "kit", 0, "部件语种必须覆盖请求的两种语种");
      requireInput(
        new Set(components.map((part) => part.sku + "/" + part.language)).size === components.length,
        "kit", 0, "同一书号语种的部件重复",
      );
      const skuSet = new Set(components.map((part) => part.sku));
      requireInput(skuSet.size === 1, "kit", 0, "一套套件必须对应同一书号的两种译本");
      components = components.slice().sort((a, b) => order(a.language, b.language) || order(a.sku, b.sku));
    }

    const pairs: PairResult[] = [];
    if (capacity > 0 && components.length) {
      // 自动配对时 components 按 sku 分组；显式请求只有一个书号。
      const grouped = new Map<string, KitComponentRequest[]>();
      for (const part of components) {
        const list = grouped.get(part.sku) ?? [];
        list.push(part);
        grouped.set(part.sku, list);
      }
      for (const sku of [...grouped.keys()].sort(order)) {
        pairs.push(buildPair(ledger, request, grouped.get(sku)!, capacity));
      }
    }
    return { site: request.site, languages, capacity, requested: request.maximum ?? null, pairs };
  });
}
