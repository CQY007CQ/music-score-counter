// 纯逻辑回归测试：从 src/music-score-counter.html 抽取内联脚本，在最小 DOM stub 下执行。
// 覆盖去极值平均、多人合并、旧存档迁移等核心场景。运行：node tests/test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const test = require("node:test");
const assert = require("node:assert");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src", "music-score-counter.html");

function makeEl() {
  const el = {
    value: "", textContent: "", innerHTML: "", id: "",
    dataset: {}, style: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(c) { this.children.push(c); },
    insertBefore() {}, remove() {}, focus() {}, select() {}, setSelectionRange() {},
    matches() { return false; }, closest() { return null; },
    querySelector() { return makeEl(); }, querySelectorAll() { return []; }
  };
  return el;
}

function loadSandbox() {
  const html = fs.readFileSync(SRC, "utf8");
  const m = html.match(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("未找到内联脚本");
  let js = m[1];
  // 截断启动段，避免执行 load()/initRoom() 触发真实 DOM 交互
  const cut = js.indexOf("// 启动：有历史数据则恢复");
  if (cut > 0) js = js.slice(0, cut);

  const cache = new Map();
  const document = {
    hidden: false,
    activeElement: null,
    addEventListener() {},
    getElementById(id) {
      if (!cache.has(id)) { const e = makeEl(); e.id = id; cache.set(id, e); }
      return cache.get(id);
    },
    createElement: makeEl,
    querySelector() { return null; },
    querySelectorAll() { return []; },
    body: makeEl()
  };
  const ctx = {
    document,
    window: { scrollY: 0, scrollTo() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: {},
    requestAnimationFrame(fn) { fn(); return 1; },
    setTimeout, clearTimeout, console, JSON, Math, Date, Object, Array, String, Number,
    isNaN, isFinite, parseFloat, parseInt, RegExp, Error
  };
  vm.createContext(ctx);
  vm.runInContext(js, ctx, { filename: "score-inline.js" });
  return ctx;
}

const S = loadSandbox();

function base(p) {
  return {
    groups: [{ uid: "g1", name: "A", p: p, d: "" }],
    finals: { g1: p + ".00" }, edited: { g1: true },
    ts: { "g1.p": 1000, "g1.name": 1000, "g1.fin": 1000 }, deleted: {}
  };
}

test("同时间戳合并双向收敛", () => {
  const A = base("90"), B = base("91");
  assert.strictEqual(S.mergePayload(A, B).groups[0].p, "91");
  assert.strictEqual(S.mergePayload(B, A).groups[0].p, "91");
});

test("时间戳新的字段胜出", () => {
  const C = base("92"); C.ts["g1.p"] = 2000;
  assert.strictEqual(S.mergePayload(C, base("91")).groups[0].p, "92");
});

test("空值不覆盖非空值", () => {
  const E = base(""); E.ts = { "g1.p": 1000, "g1.name": 1000, "g1.fin": 1000 };
  assert.strictEqual(S.mergePayload(E, base("91")).groups[0].p, "91");
});

test("删除墓碑阻止组复活", () => {
  const F = { groups: [], finals: {}, edited: {}, ts: {}, deleted: { g1: 2000 } };
  const G = {
    groups: [{ uid: "g1", name: "A", p: "90", d: "" }, { uid: "g2", name: "B", p: "88", d: "" }],
    finals: {}, edited: {}, ts: { "g1.p": 1000, "g2.p": 1000 }, deleted: {}
  };
  const r = S.mergePayload(F, G);
  assert.strictEqual(r.groups.some(x => x.uid === "g1"), false);
  assert.strictEqual(r.groups.some(x => x.uid === "g2"), true);
});

test("墓碑之后的字段改动允许复活", () => {
  const H = { groups: [], finals: {}, edited: {}, ts: { "g1.p": 3000 }, deleted: { g1: 2000 } };
  const G = {
    groups: [{ uid: "g1", name: "A", p: "90", d: "" }, { uid: "g2", name: "B", p: "88", d: "" }],
    finals: {}, edited: {}, ts: { "g1.p": 1000, "g2.p": 1000 }, deleted: {}
  };
  assert.strictEqual(S.mergePayload(H, G).groups.some(x => x.uid === "g1"), true);
});

test("正在输入的成绩被保留且时间戳刷新", () => {
  const s = { groups: [], finals: { g1: "87.00" }, edited: {}, ts: { "g1.fin": 1000 }, deleted: {} };
  const mk = S.mergeRemoteIntoLocal(s, { uid: "g1", value: "88.50", start: 3, end: 3 });
  assert.strictEqual(mk.finals.g1, "88.50");
  assert.strictEqual(mk.ts["g1.fin"] > 1000, true);
  assert.strictEqual(s.finals.g1, "87.00");
});

test("删中间组后新组号不重号", () => {
  S.document.querySelectorAll = () => ["第 1 组", "第 2 组", "第 4 组"].map(v => ({ value: v }));
  assert.strictEqual(S.nextDisplayNo(), 5);
  S.document.querySelectorAll = () => [];
});

test("自定义组名时组号回退到组数+1", () => {
  S.document.querySelectorAll = () => ["甲", "乙"].map(v => ({ value: v }));
  assert.strictEqual(S.nextDisplayNo(), 3);
  S.document.querySelectorAll = () => [];
});

test("全角数字与“分”字解析", () => {
  const ps = S.parseScores("９０，９１ 92分 93；abc");
  assert.deepStrictEqual([...ps.scores], [90, 91, 92, 93]);
  assert.deepStrictEqual([...ps.bad], ["abc"]);
});

test("去极值平均：>2 项去掉一高一低", () => {
  assert.strictEqual(S.trimmedMean([90, 91, 92, 93]), 91.5);
  assert.strictEqual(S.trimmedMean([90, 80]), 85);
  assert.strictEqual(S.trimmedMean([90]), 90);
  assert.strictEqual(S.trimmedMean([]), null);
});

test("两位小数格式化", () => {
  assert.strictEqual(S.fmt(91.5), "91.50");
  assert.strictEqual(S.fmt(90.004), "90.00");
  assert.strictEqual(S.fmt(90.996), "91.00");
  assert.strictEqual(S.fmt(null), "—");
});

test("并列极值双标记", () => {
  assert.strictEqual(S.cmpTags([90, 90, 88], 90), "max");
  assert.strictEqual(S.cmpTags([90, 88, 88], 88), "min");
  assert.strictEqual(S.cmpTags([90, 90], 90), "max / min");
  assert.strictEqual(S.cmpTags([90], 90), "");
});

test("合并保留本地区域组序，新增组追加在末尾", () => {
  const L = {
    groups: [{ uid: "a", name: "1", p: "90", d: "" }, { uid: "b", name: "2", p: "90", d: "" }],
    finals: {}, edited: {}, ts: { "a.p": 1000, "b.p": 1000 }, deleted: {}
  };
  const R = {
    groups: [{ uid: "c", name: "3", p: "90", d: "" }, { uid: "a", name: "1", p: "90", d: "" }],
    finals: {}, edited: {}, ts: { "c.p": 1000, "a.p": 1000 }, deleted: {}
  };
  assert.deepStrictEqual(Array.from(S.mergePayload(L, R).groups, g => g.uid), ["a", "b", "c"]);
});

test("严格解析：带字母的片段进跳过而不是静默取整数", () => {
  const r = S.parseScores("90 90abc 90.5 .5 90.");
  assert.deepStrictEqual([...r.scores], [90, 90.5, 0.5, 90]);
  assert.deepStrictEqual([...r.bad], ["90abc"]);
});

test("成绩框非法内容标红，合法与空值不标红", () => {
  const mk = v => {
    const set = new Set();
    return {
      value: v,
      classList: {
        add: c => set.add(c),
        remove: c => set.delete(c),
        contains: c => set.has(c),
        toggle: (c, on) => (on ? set.add(c) : set.delete(c))
      },
      _has: c => set.has(c)
    };
  };
  const good = mk("90.50"), empty = mk(""), bad = mk("9a"), dot = mk("90.");
  assert.strictEqual(S.markFinValid(good), true);
  assert.strictEqual(good._has("invalid"), false);
  assert.strictEqual(S.markFinValid(empty), true);
  assert.strictEqual(empty._has("invalid"), false);
  assert.strictEqual(S.markFinValid(bad), false);
  assert.strictEqual(bad._has("invalid"), true);
  assert.strictEqual(S.markFinValid(dot), true);
  assert.strictEqual(dot._has("invalid"), false);
});

test("旧存档按位置存 finals 时能迁移到 uid", () => {
  const st = {
    groups: [{ uid: "g1", name: "A", p: "90", d: "" }],
    finals: ["88.50"], edited: {}, ts: {}, deleted: {}
  };
  const html = fs.readFileSync(SRC, "utf8");
  const js = html.match(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/)[1];
  const cut = js.indexOf("// 启动：有历史数据则恢复");
  const fragment = js.slice(0, cut);
  const store = { scoreState: JSON.stringify(st) };
  const cache = new Map();
  const ctx = {
    document: {
      accepted: [],
      hidden: false, activeElement: null, addEventListener() {},
      getElementById(id) { if (!cache.has(id)) cache.set(id, makeEl()); return cache.get(id); },
      createElement: makeEl,
      querySelector() { return null; },
      querySelectorAll() { return []; },
      body: makeEl()
    },
    window: { scrollY: 0, scrollTo() {} },
    localStorage: {
      getItem(k) { return store[k] || null; },
      setItem(k, v) { store[k] = v; },
      removeItem(k) { delete store[k]; }
    },
    navigator: {},
    requestAnimationFrame(fn) { fn(); return 1; },
    setTimeout, clearTimeout, console, JSON, Math, Date, Object, Array, String, Number,
    isNaN, isFinite, parseFloat, parseInt, RegExp, Error
  };
  vm.createContext(ctx);
  vm.runInContext(
    fragment + "\nglobalThis.__probe = () => ({ savedFinals, editedFinals, deletedUids, fieldTs });",
    ctx, { filename: "score-inline.js" });
  assert.strictEqual(ctx.load(), true);
  const st2 = ctx.__probe();
  assert.strictEqual(st2.savedFinals.g1, "88.50");
  assert.strictEqual(st2.editedFinals.g1, true);
});

test("名次按成绩降序，同分并列，空值不参与", () => {
  assert.deepStrictEqual([...S.ranksOf([91.5, 94.33, 82.5])], [2, 1, 3]);
  assert.deepStrictEqual([...S.ranksOf([90, 90, 80])], [1, 1, 3]);
  assert.deepStrictEqual([...S.ranksOf([null, 88, null])], [null, 1, null]);
  assert.deepStrictEqual([...S.ranksOf([null, null])], [null, null]);
  assert.deepStrictEqual([...S.ranksOf([80, 90, 90, 70])], [3, 1, 1, 4]);
});

test("样例数据能被解析且分数都在 60~100 之间", () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "sample-groups.json"), "utf8"));
  const groups = raw.groups;
  assert.ok(groups.length >= 3, "样例数据至少三组");
  const names = new Set();
  for (const g of groups) {
    assert.strictEqual(names.has(g.name), false, "组名重复：" + g.name);
    names.add(g.name);
    const p = S.parseScores(g.p);
    const d = S.parseScores(g.d);
    assert.ok(p.scores.length >= 2, g.name + " 的音协分少于两条");
    assert.ok(d.scores.length >= 1, g.name + " 的民主分少于一条");
    assert.strictEqual(p.bad.length + d.bad.length, 0, g.name + " 有无法解析的片段");
    assert.strictEqual([...p.scores, ...d.scores].every(v => v >= 60 && v <= 100), true, g.name + " 有越界分数");
  }
});
