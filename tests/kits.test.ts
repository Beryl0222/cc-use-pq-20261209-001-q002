import assert from "node:assert/strict";
import test from "node:test";
import { kits, readKitRequests } from "../src/kits.js";
import { InputError } from "../src/markup.js";
import { batch, book, load, move, samples } from "./fixtures.js";

/** 双译本材料：同一书号两种语种，来源 donor 可投 sun/river。 */
function bilingual(zh = 5, km = 3) {
  return batch("B1", 1,
    book("Myths", "zh", zh, 2, "山谷与河流") + book("Myths", "km", km, 1, "ជ្រលងភ្នំ"));
}

test("只有两种译本齐备才成套，实际版次随各语种来源分别标注", async () => {
  const { catalog } = await samples();
  const ledger = load(bilingual(5, 3), catalog);
  const [report] = kits(ledger, readKitRequests([{ site: "sun", languages: ["zh", "km"], maximum: 10 }]));
  const pair = report.pairs[0];
  assert.equal(pair.kits, 3);
  assert.equal(pair.cappedBy, "stock");
  const [km, zh] = pair.components;
  assert.equal(km.language, "km");
  assert.equal(km.used[0].edition, 1);
  assert.equal(zh.used[0].edition, 2);
  assert.equal(zh.leftover, 2);
  assert.equal(km.leftover, 0);
  // 只到一种译本时不成套。
  const half = load(batch("B1", 1, book("Myths", "zh", 5, 2)), catalog);
  assert.deepEqual(kits(half, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]))[0].pairs, []);
});

test("已经给出去的份数不会被再次承诺，撤回后释放留下的译本", async () => {
  const { catalog } = await samples();
  // zh 共 5 本，先调拨并点收 4 本（已给另一个活动），只剩 1 本可配。
  const given = load(
    batch("B1", 1, book("Myths", "zh", 5, 2) + book("Myths", "km", 4, 1)
      + move("send", "Z1", 4) + move("receive", "Z1", 4)),
    catalog,
  );
  const first = kits(given, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]))[0];
  assert.equal(first.pairs[0].kits, 1);
  // 撤回尚未点收的 3 本：zh 在库恢复为 4，可配 3 套（受 sun 的 km 余量 3 约束）。
  const released = load(
    batch("B1", 1, book("Myths", "zh", 5, 2) + book("Myths", "km", 4, 1) + move("send", "Z1", 4))
    + batch("B2", 2, move("return", "Z1", 3)),
    catalog,
  );
  const again = kits(released, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]))[0];
  assert.equal(again.pairs[0].kits, 3);
  assert.equal(again.pairs[0].cappedBy, "capacity");
});

test("任何时刻两种语种都不得超额占用，容量按更紧的语种收口", async () => {
  const { catalog } = await samples();
  // sun 的 km 容量 3，先占 2，只剩 1；zh 余量充足。
  const ledger = load(batch("B1", 1,
    book("Myths", "zh", 5, 2) + book("Myths", "km", 5, 1) + move("send", "K1", 2, "sun", "km")), catalog);
  const report = kits(ledger, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]))[0];
  assert.equal(report.capacity, 1);
  assert.equal(report.pairs[0].kits, 1);
  assert.equal(report.pairs[0].cappedBy, "capacity");
});

test("同一书号在多来源下按来源顺序取料，并排除无权投放该书屋的来源", async () => {
  const { catalog } = await samples();
  const ledger = load(
    batch("D1", 1, book("Myths", "km", 2, 1, "ជ្រលងភ្នំ"), "donor", "2026-12-01")
    + batch("L1", 1, book("Myths", "km", 3, 2, "ជ្រលងភ្នំ បោះពុម្ព"), "local", "2026-12-02")
    + batch("D2", 2, book("Myths", "zh", 4, 2, "山谷与河流"), "donor", "2026-12-03"),
    catalog,
  );
  // sun：local 只能投 river，故 km 仅 donor 的 2 本可用。
  const sun = kits(ledger, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]))[0];
  assert.equal(sun.pairs[0].kits, 2);
  assert.deepEqual(sun.pairs[0].components.find(c => c.language === "km")!.used.map(u => u.source), ["donor"]);
  // river：km 先用 donor 2 本（版次1）再用 local 2 本（版次2），实际版次都要交代。
  const river = kits(ledger, readKitRequests([{ site: "river", languages: ["zh", "km"] }]))[0];
  const km = river.pairs[0].components.find(c => c.language === "km")!;
  assert.equal(river.pairs[0].kits, 4);
  assert.deepEqual(km.used.map(u => [u.source, u.edition, u.copies]),
    [["donor", 1, 2], ["local", 2, 2]]);
});

test("相同书号的重传不额外产生资格，只读查询不改动账目", async () => {
  const { catalog } = await samples();
  const once = bilingual(5, 3);
  const ledger = load(once + once, catalog, 7); // 同批次重放记为 duplicate
  assert.deepEqual(ledger.history().map(r => r.outcome), ["accepted", "duplicate"]);
  const report = kits(ledger, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]))[0];
  assert.equal(report.pairs[0].kits, 3);
  assert.equal(ledger.tickets().length, 0);
  assert.equal(ledger.books().length, 2);
});

test("显式部件请求与自动配对结果一致，且同一上报在重复调用下稳定", async () => {
  const { catalog } = await samples();
  const ledger = load(bilingual(5, 3), catalog);
  const auto = kits(ledger, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]));
  const explicit = kits(ledger, readKitRequests([{
    site: "sun", languages: ["zh", "km"],
    components: [
      { sku: "Myths", language: "zh" },
      { sku: "Myths", language: "km" },
    ],
  }]));
  assert.deepEqual(explicit, auto);
  assert.deepEqual(kits(ledger, readKitRequests([{ site: "sun", languages: ["zh", "km"] }])), auto);
});

test("报名上限收口；任一语种无余量时不成套", async () => {
  const { catalog } = await samples();
  const ledger = load(bilingual(5, 3), catalog);
  const capped = kits(ledger, readKitRequests([{ site: "sun", languages: ["zh", "km"], maximum: 2 }]))[0];
  assert.equal(capped.pairs[0].kits, 2);
  assert.equal(capped.pairs[0].cappedBy, "maximum");
  // sun 的 km 容量 3 被占满：剩余容量为 0，不产生任何套件（两种语种都不超额）。
  const full = load(batch("B1", 1,
    book("Myths", "zh", 5, 2) + book("Myths", "km", 5, 1) + move("send", "K", 3, "sun", "km")), catalog);
  const none = kits(full, readKitRequests([{ site: "sun", languages: ["zh", "km"] }]))[0];
  assert.equal(none.capacity, 0);
  assert.deepEqual(none.pairs, []);
});

test("请求字段与语种组合逐项校验", async () => {
  const { catalog } = await samples();
  const ledger = load(bilingual(5, 3), catalog);
  const bad: [unknown, RegExp][] = [
    [{ site: "sun", languages: ["zh"] }, /两种语种/],
    [{ site: "sun", languages: ["zh", "zh"] }, /必须不同/],
    [{ site: "nowhere", languages: ["zh", "km"] }, /未登记/],
    [{ site: "river", languages: ["zh", "en"] }, /没有登记/],
  ];
  for (const [request, match] of bad) {
    assert.throws(() => kits(ledger, readKitRequests([request])), match);
  }
  assert.throws(() => readKitRequests([
    { site: "sun", languages: ["zh", "km"] },
    { site: "sun", languages: ["km", "zh"] },
  ]), /请求重复/);
  assert.throws(() => kits(ledger, readKitRequests([{
    site: "sun", languages: ["zh", "km"],
    components: [{ sku: "A", language: "zh" }, { sku: "B", language: "km" }],
  }])), /同一书号/);
  assert.throws(() => readKitRequests("nope" as unknown), InputError);
});
