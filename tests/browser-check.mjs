// 浏览器端回归检查：用无头 Chrome + CDP 真跑页面，验证表格结构（含名次列）、默认成绩、滑动翻页、
// 快捷键、非法成绩标红、手机视口不横向溢出、打印媒体隐藏工具栏。
// 运行：node tests/browser-check.mjs（需要本机有 Chrome，找不到会自动跳过）
// 需要本机有 Chrome（Playwright 缓存或系统安装均可），可用 CHROME=/path/to/chrome 指定。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src", "music-score-counter.html");
const PORT = 9411;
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
  list.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
  return list.find(p => fs.existsSync(p)) || null;
}

let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? "  → " + detail : ""}`); }
}

async function main() {
  const chromePath = findChrome();
  if (!chromePath) { console.log("找不到 Chrome，跳过浏览器检查"); process.exit(0); }
  const profile = path.join(os.tmpdir(), "score-e2e-profile");
  const chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"
  ], { stdio: "ignore" });

  let up = false;
  for (let i = 0; i < 50; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/json/version`); up = true; break; } catch { await sleep(150); }
  }
  if (!up) { chrome.kill(); throw new Error("chrome 未启动"); }

  const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise(res => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evalJs = async expression => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r.result?.result?.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__err=[];window.addEventListener('error',e=>{window.__err.push(String(e.message))});"
  });
  await send("Page.navigate", { url: "file://" + SRC });
  await sleep(6000);

  console.log("桌面视口");
  const desk = await evalJs(`(() => {
    // 固定 profile 会留下上次的存档，先清本地存储再把内存状态一起重置，保证每次从空表开始
    try { localStorage.clear(); } catch (e) {}
    savedFinals = {}; editedFinals = {}; fieldTs = {}; deletedUids = {};
    seq = 0; lastRows = null; pushedSig = null; lastRemote = null;
    document.getElementById("groups").innerHTML = "";
    addGroup({ uid: "e1", name: "第 1 组", p: "90 91 92 93", d: "88 89 90" });
    addGroup({ uid: "e2", name: "第 2 组", p: "95 94 96", d: "93 94" });
    addGroup({ uid: "e3", name: "第 3 组", p: "80 85", d: "82" });
    calc();
    const tb = document.querySelector("#resultArea table");
    const ths = tb ? [...tb.tHead ? tb.tHead.rows[0].cells : tb.rows[0].cells].map(c => c.textContent.trim()) : [];
    return JSON.stringify({
      page: document.querySelector(".page.active").id,
      rows: tb ? tb.rows.length : 0,
      cols: ths,
      fin1: document.querySelector("#resultArea input.fin") ? document.querySelector("#resultArea input.fin").value : null,
      btns: [...document.querySelectorAll("#pageResult .btn")].map(b => b.textContent),
      err: window.__err.length
    });
  })()`);
  const d = JSON.parse(desk);
  check("计算后切到成绩表", d.page === "pageResult", d.page);
  check("表头八列顺序正确", d.cols.join(",") === "组别,名次,成绩,极值,原始,音协,最高,最低", d.cols.join(","));
  check("三个有数据的组各一行", d.rows === 4, "rows=" + d.rows);
  check("成绩默认填音协均分", d.fin1 === "91.50", d.fin1);
  check("成绩表工具栏有复制与打印", d.btns.includes("复制表格") && d.btns.includes("打印"), d.btns.join("/"));
  check("渲染无脚本错误", d.err === 0, "err=" + d.err);

  console.log("交互");
  const inter = await evalJs(`(() => {
    const out = {};
    const touch = (el, type, x, y) => {
      const t = [new Touch({ identifier: 1, target: el, clientX: x, clientY: y })];
      el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === "touchend" ? [] : t, changedTouches: t }));
    };
    const tab = document.querySelector("#resultArea table");
    touch(tab, "touchstart", 100, 300); touch(tab, "touchend", 400, 300);
    out.onTable = page;
    const blank = document.getElementById("pageResult");
    touch(blank, "touchstart", 100, 300); touch(blank, "touchend", 400, 300);
    out.backToInput = page;
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    out.afterHotkey = page;
    const fin = document.querySelector("#resultArea input.fin");
    fin.value = "9x"; fin.dispatchEvent(new Event("input", { bubbles: true }));
    out.invalid = fin.classList.contains("invalid");
    fin.value = "90.5"; fin.dispatchEvent(new Event("input", { bubbles: true }));
    out.cleared = !fin.classList.contains("invalid");
    out.err = window.__err.length;
    return JSON.stringify(out);
  })()`);
  const i2 = JSON.parse(inter);
  check("表格上横向滑动不误翻页", i2.onTable === 2, "page=" + i2.onTable);
  check("空白处滑动仍能翻回录入页", i2.backToInput === 1, "page=" + i2.backToInput);
  check("Ctrl+Enter 直接出成绩表", i2.afterHotkey === 2, "page=" + i2.afterHotkey);
  check("非法成绩标红", i2.invalid === true);
  check("改回合法值清除标红", i2.cleared === true);
  check("交互过程无脚本错误", i2.err === 0, "err=" + i2.err);

  console.log("手机视口 390×844");
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const mob = JSON.parse(await evalJs(`(() => {
    const ra = document.getElementById("resultArea");
    const tb = ra.querySelector("table");
    return JSON.stringify({
      vw: innerWidth, docSW: document.documentElement.scrollWidth,
      raCW: ra.clientWidth, raSW: ra.scrollWidth,
      tableW: tb.offsetWidth,
      thSingleLine: [...tb.rows[0].cells].every(c => c.offsetHeight < 40)
    });
  })()`));
  check("页面整体不横向溢出", mob.docSW <= mob.vw, `docSW=${mob.docSW} vw=${mob.vw}`);
  check("八列挤在一屏内，无需横向滚动", mob.raSW <= mob.raCW + 1, `raSW=${mob.raSW} raCW=${mob.raCW}`);
  check("手机表头单行不折行", mob.thSingleLine === true);

  console.log("打印媒体");
  await send("Emulation.setEmulatedMedia", { media: "print" });
  await sleep(200);
  const pr = JSON.parse(await evalJs(`(() => {
    const vis = sel => { const el = document.querySelector(sel); return el ? getComputedStyle(el).display !== "none" : false; };
    const fin = document.querySelector("#resultArea input.fin");
    return JSON.stringify({
      tabs: vis(".tabs"), toolbar: vis("#pageResult .toolbar"), inputPage: vis("#pageInput"),
      finBorder: fin ? getComputedStyle(fin).borderBottomColor : null
    });
  })()`));
  check("打印时隐藏标签栏", pr.tabs === false);
  check("打印时隐藏工具栏按钮", pr.toolbar === false);
  check("打印时隐藏录入页", pr.inputPage === false);
  check("打印时成绩框无可见边框", /rgba\(0, 0, 0, 0\)|transparent/.test(String(pr.finBorder)), pr.finBorder);

  ws.close();
  chrome.kill();
  console.log(`\n浏览器检查：${pass} 通过，${fail} 失败`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error("检查失败：", e.message); process.exit(1); });
