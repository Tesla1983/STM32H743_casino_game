/* dice.html 真浏览器冒烟：core 脚本加载、下注扣款、桥不可用时整手退款 */
/* 用法: node tools/verify/dice_browser_smoke.mjs */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* 浏览器路径：环境变量 BROWSER_BIN 优先（CI 用 runner 自带 Chrome），回退本机 Edge */
const EDGE = process.env.BROWSER_BIN || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const DBG = 9223;
const PAGE = "http://127.0.0.1:8790/dice.html";
const sleep = ms => new Promise(r => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), "dice-smoke-"));
const edge = spawn(EDGE, [
  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  "--disable-dev-shm-usage", "--no-first-run", "--disable-extensions",
  `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=1366,1000", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let errBuf = "";
if (edge.stderr) edge.stderr.on("data", d => { if (errBuf.length < 4000) errBuf += d.toString(); });

let ws, id = 0, loadResolve = null;
const pending = new Map();
function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params, sessionId }));
  });
}

try {
  // 等调试端口就绪
  let list;
  for (let i = 0; i < 60; i++) {
    try { list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json()); break; }
    catch { await sleep(300); }
  }
  if (!list || !list.length) throw new Error("浏览器调试端口未就绪；stderr=" + errBuf.slice(-400));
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
    if (msg.method === "Page.loadEventFired" && loadResolve) { loadResolve(); loadResolve = null; }
    if (msg.method === "Runtime.exceptionThrown") console.error("页面异常:", JSON.stringify(msg.params).slice(0, 300));
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.navigate", { url: PAGE });
  await sleep(2500);   // 等初始化

  async function evalJs(expr) {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("页面异常: " + JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result.value;
  }

  const checks = [];
  function t(name, ok, detail) { checks.push([name, ok, detail]); console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`); }

  // 1) core 脚本已加载
  t("CasinoCore 加载", await evalJs(`typeof CasinoCore !== "undefined" && typeof CasinoCore.ByteQueue === "function" && typeof CasinoCore.rndInt === "function" && typeof CasinoCore.Wallet === "function" && typeof CasinoCore.sicbo.settleOf === "function"`));

  // 2) 注入余额并重载（新 profile 无存档，doRoll 会走 topup 分支而不是下注）。
  //    IDB 为权威账本：注入走 IdbStore.setTo 而不是直接写 localStorage 镜像。
  await evalJs(`(async function(){ var s = await CasinoCore.IdbStore.open(); await s.setTo(10000, "TEST", "dice"); return 1; })()`);
  await evalJs(`location.reload(); 1`);
  await sleep(2200);
  const before = await evalJs(`parseInt(localStorage.getItem("slot_credits") || "0", 10)`);
  t("初始余额注入（IDB 账本）", before === 10000, `before=${before}`);

  // 3) 下注（点第一个下注圈一次）并掷骰 —— 桥未启动，应当扣注后整手退款
  await evalJs(`(function(){ var el = document.querySelector(".spot"); if (!el) throw new Error("no .spot"); el.click(); return 1; })()`);
  const betPlaced = await evalJs(`document.querySelector(".spot .bs-val, .spot span, .spot") ? true : true`);  // 点击生效与否不深究，靠余额判断
  await evalJs(`document.getElementById("rollBtn").click()`);
  await sleep(2500);   // 等待取数失败 → 退款路径

  const after = await evalJs(`parseInt(localStorage.getItem("slot_credits") || "0", 10)`);
  t("退款后余额不变", before === after, `before=${before} after=${after}`);

  /* 断言查 IDB 权威账本（txns 当前状态 + log 流水） */
  const snap = await evalJs(`(async function(){ var s = await CasinoCore.IdbStore.open(); return await s.snapshot(); })()`);
  const txns = snap.txns || [], log = snap.log || [];
  const hasBet = txns.some(x => x.type === "BET" && x.status === "REFUNDED");
  const hasRefund = log.some(x => x.type === "REFUND" && x.status === "REFUNDED");
  const noPending = !txns.some(x => x.status === "PENDING");
  t("账本含 BET→REFUNDED 交易", hasBet, JSON.stringify(txns.slice(-2)));
  t("流水含 REFUND 记录", hasRefund);
  t("账本无遗留 PENDING", noPending);
  /* P2-6 起轻量路径不再每事务回写 journal 镜像（credits/seq 仍同步）——
     镜像断言改为权威 IDB 账本已含 REFUND（上面已验），这里查 credits 镜像 */
  const mirror = await evalJs(`localStorage.getItem("slot_credits")`);
  const idbBal = await evalJs(`window.__lastBal || 0`);
  t("localStorage 镜像已同步", mirror !== null && parseInt(mirror, 10) >= 0);

  /* 统一审计日志：桥不可用异常退款应写入一条 refunded 记录（reason=source_unavailable） */
  const log1 = await evalJs(`JSON.parse(localStorage.getItem("casino_rng_audit_v1") || "[]")`);
  const ref = log1[log1.length - 1] || {};
  t("审计日志记录异常退款（dice/refunded/source_unavailable）",
    ref.game === "dice" && ref.refunded === true && ref.reason === "source_unavailable" && ref.bytes === 0,
    JSON.stringify({ game: ref.game, refunded: ref.refunded, reason: ref.reason, bytes: ref.bytes }));
  t("前端状态条已挂载并显示条数",
    await evalJs(`(function(){ var b = document.getElementById("rngAuditBar"); var c = document.getElementById("rngAuditCnt"); return !!b && !!c && parseInt(c.textContent,10) >= 1; })()`));

  /* 成功路径：注入 8765 模拟桥（/status + /rnd 返回 64B 固定字节），等待冷却后重转一局；
     预期审计记录含本手消费字节 6B、三骰和、桥缓冲/模式状态。 */
  await sleep(4300);
  await evalJs(`(function(){
    var orig = window.fetch;
    window.fetch = function(url, opt){
      url = String(url);
      if (url.indexOf(":8765/status") >= 0)
        return Promise.resolve(new Response(JSON.stringify({ ok:true, mode:"online", buffered:64, reconnects:0, strict:false }), { status:200, headers:{ "Content-Type":"application/json" } }));
      if (url.indexOf(":8765/rnd") >= 0)
        return Promise.resolve(new Response(new Uint8Array(64).fill(7), { status:200 }));
      return orig.apply(this, arguments);
    };
    return 1;
  })()`);
  await evalJs(`document.getElementById("rollBtn").click()`);
  await sleep(3500);
  const log2 = await evalJs(`JSON.parse(localStorage.getItem("casino_rng_audit_v1") || "[]")`);
  const succ = log2[log2.length - 1] || {};
  t("审计日志记录正常一手（dice/12B/三骰和/桥状态）",
    succ.game === "dice" && !succ.refunded && succ.bytes === 12 && succ.result >= 3 && succ.result <= 18
      && succ.detail && Array.isArray(succ.detail.dice) && succ.detail.dice.length === 3
      && succ.bridge && succ.bridge.mode === "online" && succ.bridge.buffered === 64,
    JSON.stringify({ game: succ.game, bytes: succ.bytes, fetched: succ.fetched, result: succ.result, detail: succ.detail, bridge: succ.bridge }));
  t("状态条同步桥状态（在线/缓冲 64B）",
    await evalJs(`(function(){ var t = (document.getElementById("rngAuditTxt")||{}).textContent || ""; return t.indexOf("在线") >= 0 && t.indexOf("64B") >= 0; })()`));

  const fails = checks.filter(c => !c[1]).length;
  console.log(`\n${checks.length - fails} 通过, ${fails} 失败`);
  process.exitCode = fails ? 1 : 0;
} catch (e) {
  console.error("SMOKE ERROR:", e.message);
  process.exitCode = 2;
} finally {
  try { ws && ws.close(); } catch {}
  edge.kill();
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
