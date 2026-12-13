// 全量场景检查：在真实浏览器里按用户实际操作路径跑一遍，覆盖录入、计算、名次、
// 删除撤销、清空、刷新恢复、脏值、全角、键盘跳格、复制、打印、XSS、极窄视口、
// 大规模组数与损坏存档。
// 运行：node tests/full-check.mjs（需要本机有 Chrome，找不到会自动跳过）（需要本机 Chrome；找不到则跳过）
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src", "music-score-counter.html");
const PORT = 9421;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME && fs.existsSync(process.env.CHROME)) return process.env.CHROME;
  const base = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const list = [];
  if (fs.existsSync(base)) {
    fs.readdirSync(base).filter(d => /^chromium-\d+$/.test(d)).forEach(d => {
      list.push(path.join(base, d, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"));
      list.push(path.join(base, d, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"));
    });
  }
  list.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  return list.find(p => fs.existsSync(p)) || null;
}

let pass = 0, fail = 0;
const problems = [];
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; problems.push(name + (detail ? " → " + detail : "")); console.log(`  FAIL ${name}${detail ? "  → " + detail : ""}`); }
}

const SAMPLES = [
  { name: "第 1 组", p: "90 91 92 93", d: "88 89 90" },
  { name: "第 2 组", p: "95 94 96", d: "93 94" },
  { name: "第 3 组", p: "80 85", d: "82 83" },
  { name: "第 4 组", p: "87 88 89 90 91", d: "86 87 88" },
  { name: "第 5 组", p: "92 93", d: "91 92 93 94" }
];

async function main() {
  const chromePath = findChrome();
  if (!chromePath) { console.log("找不到 Chrome，跳过全量场景检查"); process.exit(0); }
  const chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(os.tmpdir(), "score-full-check")}`, "--no-first-run", "about:blank"
  ], { stdio: "ignore" });

  let up = false;
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); up = true; break; } catch { await sleep(150); } }
  if (!up) { chrome.kill(); throw new Error("chrome 未启动"); }

  const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (m, p = {}) => new Promise(res => { const mid = ++id; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method: m, params: p })); });
  const ev = async e => {
    const r = await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error("页面异常：" + JSON.stringify(r.result.exceptionDetails.text) + " " + (r.result.exceptionDetails.exception?.description || ""));
    return r.result?.result?.value;
  };
  const reload = async () => { await send("Page.reload", {}); await sleep(1200); };

  await send("Page.enable"); await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__err=[];window.addEventListener('error',e=>window.__err.push(String(e.message)));" });
  await send("Page.navigate", { url: "file://" + SRC });
  await sleep(3000);

  // —— 场景 1：初始状态 ——
  console.log("初始状态");
  let r = await ev(`(() => {
    try { localStorage.clear(); } catch (e) {}
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {};
    seq = 0; lastRows = null;
    document.getElementById("groups").innerHTML = "";
    addGroup();
    return JSON.stringify({
      groups: document.querySelectorAll(".group-card").length,
      name: document.querySelector(".group-name").value,
      empty: document.getElementById("resultArea").textContent.trim().slice(0, 20),
      err: window.__err.length
    });
  })()`).then(JSON.parse);
  check("初始只有一组且自动编号", r.groups === 1 && r.name === "第 1 组", JSON.stringify(r));
  check("成绩表初始为空态", r.empty.includes("录入分数"), r.empty);
  check("初始无脚本错误", r.err === 0, "err=" + r.err);

  // —— 场景 1b：切页时无障碍状态同步 ——
  console.log("切页语义");
  r = await ev(`(() => {
    go(2);
    const a = [document.getElementById("tab1").getAttribute("aria-selected"), document.getElementById("tab2").getAttribute("aria-selected")];
    go(1);
    const b = [document.getElementById("tab1").getAttribute("aria-selected"), document.getElementById("tab2").getAttribute("aria-selected")];
    return JSON.stringify({ a, b });
  })()`).then(JSON.parse);
  check("切页时 aria-selected 同步", r.a.join() === "false,true" && r.b.join() === "true,false", JSON.stringify(r));

  // —— 场景 2：录入五组并计算 ——
  console.log("录入与计算");
  r = await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    ${JSON.stringify(SAMPLES)}.forEach((g, i) => addGroup({ uid: "s" + (i + 1), name: g.name, p: g.p, d: g.d }));
    const t0 = performance.now();
    calc();
    const ms = performance.now() - t0;
    const tb = document.querySelector("#resultArea table");
    const ths = [...tb.rows[0].cells].map(c => c.textContent.trim());
    const cellText = td => { const i = td.querySelector("input"); return (i ? i.value : td.textContent).trim(); };
    const rows = [...tb.rows].slice(1).map(tr => [...tr.cells].map(cellText));
    return JSON.stringify({ ms: Math.round(ms), ths, rows, page: document.querySelector(".page.active").id, err: window.__err.length });
  })()`).then(JSON.parse);
  check("计算后进入成绩表", r.page === "pageResult");
  check("表头八列顺序正确", r.ths.join(",") === "组别,名次,成绩,极值,原始,音协,最高,最低", r.ths.join(","));
  check("五组各一行", r.rows.length === 5, "rows=" + r.rows.length);
  check("名次按成绩降序", r.rows.map(x => x[1]).join(",") === "3,1,5,4,2", r.rows.map(x => x[1]).join(","));
  check("成绩默认音协均分", r.rows.map(x => x[2]).join(",") === "91.50,95.00,82.50,89.00,92.50", r.rows.map(x => x[2]).join(","));
  check("极值标记跟随最高最低", r.rows[1][3] === "max" && r.rows[2][3] === "min", r.rows[1][3] + "/" + r.rows[2][3]);
  check("五组计算耗时低于 200ms", r.ms < 200, r.ms + "ms");
  check("计算过程无错误", r.err === 0, "err=" + r.err);

  // —— 场景 3：手动改成绩造成并列 ——
  console.log("并列名次");
  r = await ev(`(() => {
    const a = document.querySelector('#resultArea input.fin[data-uid="s1"]');
    const b = document.querySelector('#resultArea input.fin[data-uid="s4"]');
    a.value = "92.50"; a.dispatchEvent(new Event("input", { bubbles: true }));
    b.value = "92.50"; b.dispatchEvent(new Event("input", { bubbles: true }));
    const tb = document.querySelector("#resultArea table");
    const cellText = td => { const i = td.querySelector("input"); return (i ? i.value : td.textContent).trim(); };
    const rows = [...tb.rows].slice(1).map(tr => [...tr.cells].map(cellText));
    return JSON.stringify({ ranks: rows.map(x => x[1]).join(","), scores: rows.map(x => x[2]).join(",") });
  })()`).then(JSON.parse);
  check("同分并列名次按密集排名（1,2,2,2,5）", r.ranks === "2,1,5,2,2", "ranks=" + r.ranks + " scores=" + r.scores);

  // —— 场景 4/5：删除与撤销 ——
  console.log("删除与撤销");
  r = await ev(`(() => {
    const cards = [...document.querySelectorAll(".group-card")];
    const target = cards[2];
    target.querySelector(".del").click();
    const afterDelete = document.querySelectorAll(".group-card").length;
    const tomb = Object.keys(deletedUids).length;
    undoDelete();
    const cards2 = [...document.querySelectorAll(".group-card")];
    return JSON.stringify({
      afterDelete, tomb,
      afterUndo: cards2.length,
      order: cards2.map(c => c.querySelector(".group-name").value).join(","),
      tombCleared: Object.keys(deletedUids).length,
      focusName: cards2[2] ? cards2[2].querySelector(".group-name").value : ""
    });
  })()`).then(JSON.parse);
  check("删除后组数减一", r.afterDelete === 4, "n=" + r.afterDelete);
  check("删除写入墓碑", r.tomb === 1, "tomb=" + r.tomb);
  check("撤销恢复组数与位置", r.afterUndo === 5 && r.focusName === "第 3 组", JSON.stringify(r));
  check("撤销清除墓碑", r.tombCleared === 0, "tomb=" + r.tombCleared);

  // —— 场景 6：清空全部 ——
  console.log("清空全部");
  r = await ev(`(() => {
    window.confirm = () => true;
    clearAll();
    return JSON.stringify({
      groups: document.querySelectorAll(".group-card").length,
      name: document.querySelector(".group-name").value,
      empty: document.getElementById("resultArea").textContent.trim().slice(0, 20),
      saved: Object.keys(savedFinals).length,
      page: document.querySelector(".page.active").id
    });
  })()`).then(JSON.parse);
  check("清空后只剩一个空组", r.groups === 1 && r.name === "第 1 组", JSON.stringify(r));
  check("清空后成绩表回到空态", r.empty.includes("录入分数"), r.empty);
  check("清空后回到录入页", r.page === "pageInput");

  // —— 场景 7：脏值 ——
  console.log("脏值与解析");
  r = await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    addGroup({ uid: "d1", name: "甲", p: "90 91 92", d: "88 89" });
    calc();
    const fin = document.querySelector('#resultArea input.fin[data-uid="d1"]');
    fin.value = "9x"; fin.dispatchEvent(new Event("input", { bubbles: true }));
    const bad = { invalid: fin.classList.contains("invalid"), rank: document.getElementById("rank0").textContent.trim() };
    fin.value = "abc"; fin.dispatchEvent(new Event("change", { bubbles: true }));
    const changed = { toast: document.getElementById("toast").textContent.trim(), rank: document.getElementById("rank0").textContent.trim() };
    fin.value = "88.5"; fin.dispatchEvent(new Event("change", { bubbles: true }));
    const good = { value: fin.value, rank: document.getElementById("rank0").textContent.trim() };
    const ps = parseScores("９０，９１ 92分 93；abc");
    return JSON.stringify({ bad, changed, good, parse: { ok: [...ps.scores].join(","), bad: [...ps.bad].join(",") } });
  })()`).then(JSON.parse);
  check("非法成绩标红且名次置空", r.bad.invalid === true && r.bad.rank === "—", JSON.stringify(r.bad));
  check("非法成绩失焦给出提示", r.changed.toast.includes("需填数字"), r.changed.toast);
  check("合法成绩规范为两位小数并恢复名次", r.good.value === "88.50" && r.good.rank === "1", JSON.stringify(r.good));
  check("全角与「分」字解析正确", r.parse.ok === "90,91,92,93" && r.parse.bad === "abc", JSON.stringify(r.parse));

  // —— 场景 8：键盘跳格 ——
  console.log("键盘跳格");
  r = await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    addGroup({ uid: "k1", name: "甲", p: "90 91", d: "88" });
    addGroup({ uid: "k2", name: "乙", p: "85 86", d: "84" });
    addGroup({ uid: "k3", name: "丙", p: "80 81", d: "79" });
    calc();
    const fin0 = document.getElementById("fin0");
    fin0.focus();
    const send = k => fin0.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    send("Enter");
    const afterEnter = document.activeElement.id;
    document.getElementById("fin0").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    const afterUp = document.activeElement.id;
    return JSON.stringify({ afterEnter, afterUp });
  })()`).then(JSON.parse);
  check("成绩框回车跳到下一格", r.afterEnter === "fin1", r.afterEnter);
  check("上方向键从第一行循环到末行", r.afterUp === "fin2", r.afterUp);

  // —— 场景 9：复制与打印 ——
  console.log("复制与打印");
  r = await ev(`(() => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    document.execCommand = () => {
      const ta = [...document.querySelectorAll("textarea")].find(t => t.style.position === "fixed");
      copied = ta ? ta.value : "";
      return true;
    };
    copyTable();
    let printed = 0;
    window.print = () => { printed++; };
    printTable();
    return new Promise(res => setTimeout(() => {
      res(JSON.stringify({
        head: copied.split("\\n")[0],
        cols: copied.split("\\n")[0].split("\\t").length,
        lineCount: copied.split("\\n").length,
        printed,
        groups: document.querySelectorAll(".group-card").length,
        toast: document.getElementById("toast").textContent.trim()
      }));
    }, 120));
  })()`, ).then(JSON.parse);
  check("复制出的表头含名次", r.head === "组别\t名次\t成绩\t极值\t原始\t音协\t最高\t最低", r.head);
  check("复制八列且行数与组数一致", r.cols === 8 && r.lineCount === r.groups + 1, JSON.stringify(r));
  check("打印按钮调用 window.print 一次", r.printed === 1, "printed=" + r.printed);

  // —— 场景 10：组名 XSS ——
  console.log("XSS 防护");
  r = await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    addGroup({ uid: "x1", name: '<img src=x onerror="window.__xss=1">', p: "90 91", d: "88" });
    calc();
    const cell = document.querySelector("#resultArea table tr:nth-child(2) td");
    return JSON.stringify({
      xss: !!window.__xss,
      text: cell.textContent.slice(0, 20),
      imgCount: document.querySelectorAll("#resultArea img").length
    });
  })()`).then(JSON.parse);
  check("组名里的 HTML 被转义，不生成 img", r.xss === false && r.imgCount === 0, JSON.stringify(r));
  check("组名按字面文本显示", r.text.includes("<img"), r.text);

  // —— 场景 11：单组超过 40 个分数 ——
  console.log("数量提醒");
  r = await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    const many = Array.from({ length: 45 }, (_, i) => 80 + (i % 10)).join(" ");
    addGroup({ uid: "m1", name: "大组", p: many, d: "85" });
    calc();
    const warn = document.querySelector("#resultArea .warn");
    return JSON.stringify({ count: parseScores(many).scores.length, warn: warn ? warn.textContent.trim().slice(0, 30) : "" });
  })()`).then(JSON.parse);
  check("45 个分数被完整解析", r.count === 45, "count=" + r.count);
  check("超过 40 个给出提醒", r.warn.includes("超过 40") || r.warn.includes("40"), r.warn);

  // —— 场景 12：100 组规模 ——
  console.log("大规模");
  r = await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    const t0 = performance.now();
    for (let i = 1; i <= 100; i++) {
      addGroup({ uid: "big" + i, name: "第 " + i + " 组", p: (60 + i % 40) + " " + (65 + i % 30) + " " + (70 + i % 25), d: (62 + i % 35) + " " + (68 + i % 20) });
    }
    const addMs = performance.now() - t0;
    const t1 = performance.now();
    calc();
    const calcMs = performance.now() - t1;
    return JSON.stringify({
      groups: document.querySelectorAll(".group-card").length,
      rows: document.querySelectorAll("#resultArea table tr").length,
      addMs: Math.round(addMs), calcMs: Math.round(calcMs),
      err: window.__err.length, msg: window.__err.slice(0, 3)
    });
  })()`).then(JSON.parse);
  check("100 组全部建立", r.groups === 100, "groups=" + r.groups);
  check("100 组计算与渲染低于 2000ms", r.calcMs < 2000, r.calcMs + "ms");
  check("大规模下无脚本错误", r.err === 0, JSON.stringify(r.msg));

  // —— 场景 13：刷新恢复 ——
  console.log("刷新恢复");
  await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    ${JSON.stringify(SAMPLES)}.forEach((g, i) => addGroup({ uid: "r" + (i + 1), name: g.name, p: g.p, d: g.d }));
    calc();
    const fin = document.querySelector('#resultArea input.fin[data-uid="r2"]');
    fin.value = "96.00"; fin.dispatchEvent(new Event("input", { bubbles: true }));
    save();
    return "saved";
  })()`);
  await reload();
  r = await ev(`(() => {
    const cards = [...document.querySelectorAll(".group-card")];
    go(2);
    const tb = document.querySelector("#resultArea table");
    const cellText = td => { const i = td.querySelector("input"); return (i ? i.value : td.textContent).trim(); };
    const rows = tb ? [...tb.rows].slice(1).map(tr => [...tr.cells].map(cellText)) : [];
    return JSON.stringify({
      groups: cards.length,
      first: cards[0] ? cards[0].querySelector(".group-name").value : "",
      rows: rows.length,
      scores: rows.map(x => x[2]).join(","),
      ranks: rows.map(x => x[1]).join(","),
      err: window.__err.length
    });
  })()`).then(JSON.parse);
  check("刷新后五组恢复", r.groups === 5 && r.first === "第 1 组", JSON.stringify({ g: r.groups, f: r.first }));
  check("刷新后手改的成绩保留", r.scores.split(",")[1] === "96.00", r.scores);
  check("刷新后名次重算正确", r.ranks === "3,1,5,4,2", r.ranks);
  check("恢复过程无错误", r.err === 0, "err=" + r.err);

  // —— 场景 14：损坏存档 ——
  console.log("损坏存档");
  await ev(`localStorage.setItem("scoreState", "{bad json")`);
  await reload();
  r = await ev(`(() => JSON.stringify({
    groups: document.querySelectorAll(".group-card").length,
    usable: !!document.querySelector(".group-name"),
    err: window.__err.length
  }))()`).then(JSON.parse);
  check("存档损坏时不崩溃并给出可用空表", r.groups >= 1 && r.usable === true, JSON.stringify(r));

  // —— 场景 15：旧存档按位置存成绩 ——
  console.log("旧存档迁移");
  await ev(`(() => {
    localStorage.setItem("scoreState", JSON.stringify({
      groups: [{ uid: "o1", name: "旧组", p: "90 91", d: "88" }],
      finals: ["87.50"], edited: {}, ts: {}, deleted: {}
    }));
    return "ok";
  })()`);
  await reload();
  r = await ev(`(() => {
    go(2);
    const cellText = td => { const i = td.querySelector("input"); return (i ? i.value : td.textContent).trim(); };
    const rows = [...document.querySelectorAll("#resultArea table tr")].slice(1).map(tr => [...tr.cells].map(cellText));
    return JSON.stringify({ groups: document.querySelectorAll(".group-card").length, score: rows[0] ? rows[0][2] : "", rank: rows[0] ? rows[0][1] : "" });
  })()`).then(JSON.parse);
  check("旧存档成绩迁移到 uid 并显示", r.groups === 1 && r.score === "87.50", JSON.stringify(r));

  // —— 场景 16：320 极窄视口 ——
  console.log("320 极窄视口");
  await reload();
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 640, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  r = await ev(`(() => {
    document.getElementById("groups").innerHTML = "";
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {}; seq = 0; lastRows = null;
    ${JSON.stringify(SAMPLES)}.forEach((g, i) => addGroup({ uid: "n" + (i + 1), name: g.name, p: g.p, d: g.d }));
    calc();
    const ra = document.getElementById("resultArea");
    const tb = ra.querySelector("table");
    return JSON.stringify({
      vw: innerWidth, docSW: document.documentElement.scrollWidth,
      raCW: ra.clientWidth, raSW: ra.scrollWidth, tableW: tb ? tb.offsetWidth : 0,
      thHeights: tb ? [...tb.rows[0].cells].map(c => c.offsetHeight) : []
    });
  })()`).then(JSON.parse);
  check("320 宽无整页横向溢出", r.docSW <= r.vw, `docSW=${r.docSW} vw=${r.vw}`);
  check("320 宽表格最多在容器内小幅滚动", r.raSW - r.raCW <= 60, `raSW=${r.raSW} raCW=${r.raCW}`);
  check("320 宽表头不折行", r.thHeights.every(h => h < 40), r.thHeights.join(","));

  ws.close(); chrome.kill();
  console.log(`\n全量场景检查：${pass} 通过，${fail} 失败`);
  if (problems.length) { console.log("\n未通过项："); problems.forEach(p => console.log("  - " + p)); }
  if (fail) process.exit(1);
}

main().catch(e => { console.error("检查中断：", e.message); process.exit(1); });
