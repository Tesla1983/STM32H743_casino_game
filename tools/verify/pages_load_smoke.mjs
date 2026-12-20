/* 五游戏页面加载冒烟：CasinoCore/wallet 装载、无运行时异常 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* 浏览器路径：环境变量 BROWSER_BIN 优先（CI 用 runner 自带 Chrome），回退本机 Edge */
const EDGE = process.env.BROWSER_BIN || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const DBG = 9227;
const BASE = "http://127.0.0.1:8790";
const sleep = ms => new Promise(r => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), "load-smoke-"));
const edge = spawn(EDGE, [
  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  "--disable-dev-shm-usage", "--no-first-run", "--disable-extensions",
  `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=1366,1000", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let errBuf = "";
if (edge.stderr) edge.stderr.on("data", d => { if (errBuf.length < 4000) errBuf += d.toString(); });

let ws, id = 0;
const pending = new Map();
let pageErrors = [];
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}

try {
  let list;
  for (let i = 0; i < 60; i++) {
    try { list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json()); break; }
    catch { await sleep(300); }
  }
  const page = list.find(t => t.type === "page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
    if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      const txt = (d.exception && d.exception.description || d.text || "").slice(0, 160);
      /* "no bridge" 是页面探测随机桥未启动时的预期路径，不算迁移缺陷 */
      if (!/no bridge/i.test(txt)) pageErrors.push(txt);
    }
  };

  await send("Runtime.enable");
  await send("Page.enable");

  const checks = [];
  async function loadPage(file, evals) {
    pageErrors = [];
    await send("Page.navigate", { url: `${BASE}/${file}` });
    await sleep(2200);
    const results = {};
    for (const [name, expr] of Object.entries(evals)) {
      const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true });
      results[name] = r.result ? r.result.value : null;
    }
    checks.push([file, results, pageErrors.slice()]);
    console.log(`${file}: ` + JSON.stringify(results) + (pageErrors.length ? ` 异常=${pageErrors.join(" | ")}` : " 无运行时异常"));
  }

  await loadPage("slot_machine.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.Wallet === "function"`,
    slotEngine: `typeof CasinoCore !== "undefined" && !!CasinoCore.slot && typeof CasinoCore.slot.evaluate === "function"`,
    slotRound: `typeof CasinoCore !== "undefined" && !!CasinoCore.slotRound && typeof CasinoCore.slotRound.playRound === "function"`,
    text: `document.body && document.body.innerText.length > 50`,
  });
  await loadPage("baccarat.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.baccarat.settleOf === "function" && typeof CasinoCore.baccarat.needBankerDraw === "function" && typeof CasinoCore.Wallet === "function"`,
  });
  await loadPage("blackjack.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.rndInt === "function"`,
    engine: `typeof BJ !== "undefined" && typeof BJ.handValue === "function"`,
  });
  await loadPage("dice.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.sicbo.settleOf === "function" && typeof CasinoCore.Wallet === "function"`,
  });
  await loadPage("texas_holdem.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.rndInt === "function"`,
    holdemEngine: `typeof CasinoCore !== "undefined" && !!CasinoCore.holdem && typeof CasinoCore.holdem.bestOf === "function" && typeof CasinoCore.holdem.eval5 === "function"`,
  });

  const fail = checks.some(c => Object.values(c[1]).some(v => v !== true) || c[2].length > 0);
  console.log(fail ? "\n存在失败项" : "\n五页面加载冒烟全部通过");
  process.exitCode = fail ? 1 : 0;
} catch (e) {
  console.error("SMOKE ERROR:", e.message);
  process.exitCode = 2;
} finally {
  try { ws && ws.close(); } catch {}
  edge.kill();
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
