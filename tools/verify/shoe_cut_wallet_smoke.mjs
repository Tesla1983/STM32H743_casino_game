/* shoe_cut_wallet_smoke.mjs —— 生产页面「按剩余牌数切牌」× 钱包事务回归
 * 真浏览器加载 blackjack.html / baccarat.html，注入受控余牌数与确定性随机桥
 * （8765~8784 首个空闲端口），在切牌阈值两侧执行真实下注/发牌/结算：
 *   BJ  CUT_AT=78：len<=78 洗牌，len=79 不洗牌
 *   BAC CUT_CARD=26：len<26 洗牌，len=26 不洗牌（存档偶数约束：25 不可持久化，取 24）
 * 并验证洗牌拿不到熵时：BJ 全额退款且牌靴不变；BAC 扣注前取消、余额不变。
 * 校验点同时覆盖钱包账本（无悬空 PENDING、扣款/结算守恒）与牌靴余牌数。 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EDGE = process.env.BROWSER_BIN || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const DBG = 9233;
const BASE = "http://127.0.0.1:8790";
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 确定性随机桥（离线快照模式；/rnd 返回可复现字节，绝不调用 Math.random） */
let rndFail = false;
let bridgeState = { seed: 0x9e3779b9, requests: 0, failedRequests: 0 };
function nextBytes(n) {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    bridgeState.seed ^= bridgeState.seed << 13;
    bridgeState.seed ^= bridgeState.seed >>> 17;
    bridgeState.seed ^= bridgeState.seed << 5;
    out[i] = (bridgeState.seed >>> 16) & 0xFF;
  }
  return out;
}
function startBridge() {
  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  return new Promise((resolve, reject) => {
    const srv = createServer((req, res) => {
      if (req.method === "OPTIONS") { res.writeHead(204, CORS); res.end(); return; }
      if (req.url && req.url.startsWith("/status")) {
        res.writeHead(200, { "Content-Type": "application/json", ...CORS });
        res.end(JSON.stringify({ mode: "offline", ok: true, strict: false,
          buffered: 4096, reconnects: 0, proto: "1.1", port: 0 }));
        return;
      }
      const m = /^\/rnd\?n=(\d+)/.exec(req.url || "");
      if (m) {
        if (rndFail) { bridgeState.failedRequests++; res.writeHead(503, CORS); res.end("unavailable"); return; }
        const n = Math.max(1, Math.min(4096, parseInt(m[1], 10) || 0));
        bridgeState.requests++;
        res.writeHead(200, { "Content-Type": "application/octet-stream", ...CORS });
        res.end(nextBytes(n));
        return;
      }
      res.writeHead(404); res.end();
    });
    let tried = 8765;
    const tryListen = () => {
      srv.once("error", () => {
        tried++;
        if (tried > 8784) { reject(new Error("8765~8784 无空闲端口")); return; }
        tryListen();
      });
      srv.listen(tried, "127.0.0.1", () => {
        srv.removeAllListeners("error");
        resolve({ srv, port: tried });
      });
    };
    tryListen();
  });
}

const profile = mkdtempSync(join(tmpdir(), "shoe-cut-"));
const edge = spawn(EDGE, [
  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  "--disable-dev-shm-usage", "--no-first-run", "--disable-extensions", "--disable-popup-blocking",
  `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=1366,1000", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let errBuf = "";
if (edge.stderr) edge.stderr.on("data", d => { if (errBuf.length < 4000) errBuf += d.toString(); });

let ws, id = 0;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}
async function evalJs(expr) {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("页面异常: " + JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r.result.value;
}
const results = [];
function t(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail == null ? "" : String(detail) });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
}

let bridgeSrv = null;
try {
  const { srv, port } = await startBridge();
  bridgeSrv = srv;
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
  };
  await send("Runtime.enable");
  await send("Page.enable");

  /* 注入受控牌靴 + 权威钱包余额；清掉进行中手局快照，重载后页面从该余牌数开始 */
  async function prepare(file, game, roundGame, shoeKey, handKey, shoeLen, balance) {
    await send("Page.navigate", { url: `${BASE}/${file}` });
    /* 等 core 脚本装载完成，避免慢机上固定 sleep 后 CasinoCore 尚未就绪 */
    for (let i = 0; i < 80; i++) {
      const ready = await evalJs(`location.pathname === ${JSON.stringify("/" + file)} && document.readyState === "complete" && typeof CasinoCore !== "undefined" && !!CasinoCore.IdbStore && !!CasinoCore.RoundStore`);
      if (ready === true) break;
      await sleep(100);
    }
    const seed = await evalJs(`(async function(){
      var RANKS=["A","2","3","4","5","6","7","8","9","10","J","Q","K"];
      var SUITS=["S","H","D","C"];
      var decks = ${game === "bj" ? 6 : 8};
      var a = [], cnt = {};
      for (var d = 0; d < decks; d++)
        for (var s = 0; s < 4; s++)
          for (var r = 0; r < 13; r++){
            var code = RANKS[r] + SUITS[s];
            if ((cnt[code] || 0) >= decks) continue;
            cnt[code] = (cnt[code] || 0) + 1;
            a.push(${game === "bj"
              ? '{ code:code, suit:SUITS[s], rank:RANKS[r], value:(RANKS[r]==="A"?11:((RANKS[r]==="10"||RANKS[r]==="J"||RANKS[r]==="Q"||RANKS[r]==="K")?10:parseInt(RANKS[r],10))) }'
              : 'code'});
          }
      a = a.slice(0, ${shoeLen});
      localStorage.setItem("slot_seed_done", "1");
      /* 每个用例独立 IDB（清掉上例流水/牌靴备份），再双写受控余牌数与手局墓碑，
         否则 roundMerge 会用 IDB 旧档覆盖刚注入的受控余牌数 */
      await CasinoCore.IdbStore._resetForTest();
      await CasinoCore.RoundStore.clear(${JSON.stringify(roundGame)}, ${JSON.stringify(handKey)});
      await CasinoCore.RoundStore.persist(${JSON.stringify(roundGame)}, ${JSON.stringify(shoeKey)}, { v:1, cards:a });
      return a.length;
    })()`);
    if (seed !== shoeLen) throw new Error(`注入牌靴失败: ${file} ${shoeLen} -> ${seed}`);
    await evalJs(`(async function(){
      var s = await CasinoCore.IdbStore.open();
      await s.setTo(${balance}, "SHOE-CUT-TEST", ${JSON.stringify(game)});
      return 1;
    })()`);
    await evalJs(`location.reload(); 1`);
    for (let i = 0; i < 80; i++) {
      const ready = await evalJs(`document.readyState === "complete" && typeof CasinoCore !== "undefined" && !!CasinoCore.IdbStore`);
      if (ready === true) break;
      await sleep(100);
    }
    await sleep(400);
    return await evalJs(`(async function(){
      var s = await CasinoCore.IdbStore.open();
      var snap = await s.snapshot();
      var pend = (snap.txns || []).filter(function(x){ return x && x.type === "BET" && x.status === "PENDING"; });
      return { shoe: JSON.parse(localStorage.getItem(${JSON.stringify(shoeKey)}) || "{}").cards.length,
               hud: document.getElementById("shoeLeft") ? document.getElementById("shoeLeft").textContent : null,
               credits: snap.credits,
               pending: pend.length };
    })()`);
  }

  async function placeAndDeal(game) {
    if (game === "bj") {
      await evalJs(`(function(){
        document.querySelector('#chipTray .chip[data-idx="2"]').click();   // 100 筹码
        document.querySelector('.bspot.main').click();
        return 1;
      })()`);
      /* 21 点：placeBet() 在发牌前就调用 wallet.bet(d)，等 BET 落账再点发牌 */
      const t0 = Date.now();
      while (Date.now() - t0 < 8000) {
        const ok = await evalJs(`(async function(){
          var s = await CasinoCore.IdbStore.open();
          var log = await s.recentLog(10);
          return log.some(function(x){ return x && x.type === "BET" && x.amount === 100; });
        })()`);
        if (ok) break;
        await sleep(80);
      }
    } else {
      /* 百家乐：addBet() 是同步下注界面状态，doDeal() 内先检查余牌/洗牌、
         再调用 wallet.bet(total)——发牌前不可能有 BET 记录，等下注圈金额到位即可 */
      await evalJs(`(function(){
        document.querySelector('#chipTray .chip[data-idx="2"]').click();
        document.querySelector('.bspot[data-spot="b"]').click();            // 庄注
        return 1;
      })()`);
      const t0 = Date.now();
      while (Date.now() - t0 < 8000) {
        const ok = await evalJs(`(function(){
          var el = document.querySelector('.bspot[data-spot="b"]');
          var amt = el && el.querySelector('.bs-amt');
          return !!el && el.classList.contains('hot') && !!amt && amt.textContent === '100';
        })()`);
        if (ok) break;
        await sleep(80);
      }
    }
    /* 捕获 dealBtn 的禁用瞬间（含 503 快速失败后立刻恢复的情况），
       证明本次点击确实进入了 doDeal/deal 流程 */
    await evalJs(`(function(){
      window.__sawDealDisabled = false;
      var btn = document.getElementById('dealBtn');
      if (btn && btn.disabled) window.__sawDealDisabled = true;
      if (btn && typeof MutationObserver !== 'undefined'){
        var ob = new MutationObserver(function(list){
          for (var i = 0; i < list.length; i++){
            if (list[i].attributeName === 'disabled'
                && (list[i].oldValue === null || btn.disabled)) window.__sawDealDisabled = true;
          }
        });
        ob.observe(btn, { attributes: true, attributeFilter: ['disabled'], attributeOldValue: true });
        window.__dealDisabledObserver = ob;
      }
      return 1;
    })()`);
    await evalJs(`document.getElementById('dealBtn').click(); 1`);
  }

  /* 等手局收口：BJ 玩家回合自动点停牌；
     expect="settled"/"refunded" 等下注落账并结算；"cancelled" 等 503 已发生且发牌未扣注 */
  async function settle(game, expect = "settled", minFailed = 0, timeoutMs = 20000) {
    const t0 = Date.now();
    let started = false, stood = false;
    while (Date.now() - t0 < timeoutMs) {
      const st = await evalJs(`(async function(){
        var s = await CasinoCore.IdbStore.open();
        var snap = await s.snapshot();
        var bets = (snap.txns || []).filter(function(x){ return x && x.type === "BET"; });
        var pend = bets.filter(function(x){ return x.status === "PENDING"; });
        return { dealDisabled: document.getElementById('dealBtn').disabled,
                 sawDisabled: window.__sawDealDisabled === true,
                 standDisabled: document.getElementById('actStand') ? document.getElementById('actStand').disabled : true,
                 bets: bets.length,
                 pending: pend.length,
                 settled: bets.filter(function(x){ return x.status === "SETTLED"; }).length,
                 refunded: bets.filter(function(x){ return x.status === "REFUNDED"; }).length,
                 credits: snap.credits };
      })()`);
      if (st.dealDisabled || st.bets > 0) started = true;
      if (expect === "cancelled") {
        /* 503 计数由桥侧真实累计，证明洗牌确实拿不到熵、而非发牌未执行 */
        if (bridgeState.failedRequests > minFailed && !st.dealDisabled && st.bets === 0) return st;
      } else if (started && !st.dealDisabled && st.standDisabled && st.bets > 0 && st.pending === 0) {
        return st;
      }
      /* 玩家回合 dealBtn 恒禁用，只看 actStand 是否启用 */
      if (expect !== "cancelled" && game === "bj" && !st.standDisabled && !stood) {
        stood = true;
        await evalJs(`document.getElementById('actStand').click(); 1`);
      }
      await sleep(150);
    }
    return null;
  }

  async function snapshot(shoeKey) {
    return await evalJs(`(async function(){
      var s = await CasinoCore.IdbStore.open();
      var snap = await s.snapshot();
      var bets = (snap.txns || []).filter(function(x){ return x && x.type === "BET"; });
      var pend = bets.filter(function(x){ return x.status === "PENDING"; });
      /* 账本守恒：严格检查每条余额流水格式 + 逐行差额 + 相邻 before===上一条 after
         + 终余额===最后一条 after（无数值 before/after 视为账本格式异常，不放行） */
      var log = snap.log || [];
      var chainOk = true, badRows = [], prevAfter = null;
      for (var i = 0; i < log.length; i++){
        var x = log[i];
        if (!x || typeof x.before !== "number" || typeof x.after !== "number"
            || typeof x.amount !== "number"){
          chainOk = false; badRows.push(i); continue;
        }
        var rowOk = x.type === "BET"
          ? (+x.after === +x.before - +x.amount)
          : (+x.after === +x.before + +x.amount);
        if (!rowOk || (prevAfter !== null && +x.before !== prevAfter)) chainOk = false;
        prevAfter = +x.after;
      }
      var balanceOk = (prevAfter === null) || (snap.credits === prevAfter);
      return { shoe: JSON.parse(localStorage.getItem(${JSON.stringify(shoeKey)}) || "{}").cards.length,
               credits: snap.credits,
               pending: pend.length,
               settled: bets.filter(function(x){ return x.status === "SETTLED"; }).length,
               refunded: bets.filter(function(x){ return x.status === "REFUNDED"; }).length,
               chainOk: chainOk, balanceOk: balanceOk, badRows: badRows };
    })()`);
  }

  /* ---------- 21 点：CUT_AT=78 ---------- */
  for (const [len, wantShuffle] of [[78, true], [79, false]]) {
    const pre = await prepare("blackjack.html", "bj", "blackjack", "bj_shoe", "bj_hand", len, 10000);
    t(`BJ 初始余牌=${len} 与 HUD 一致`, pre.shoe === len && pre.hud === String(len),
      JSON.stringify({ shoe: pre.shoe, hud: pre.hud, credits: pre.credits }));
    await placeAndDeal("bj");
    const st = await settle("bj", "settled");
    const post = await snapshot("bj_shoe");
    const reshuffled = post.shoe > 100;   // 洗牌后 312−发牌数 ≈ 308；不洗牌则 ≤75
    /* 平局时余额可回到 10000：以已结算注数（settled）+ 账本守恒证明结算发生 */
    t(`BJ 余牌=${len} ${wantShuffle ? "触发换靴" : "沿用原靴"}（钱包正常结算）`,
      !!st && reshuffled === wantShuffle && post.pending === 0 && post.settled >= 1
      && post.chainOk && post.balanceOk,
      JSON.stringify({ before: pre.credits, after: post.credits, shoe: post.shoe,
        pending: post.pending, settled: post.settled, chainOk: post.chainOk, balanceOk: post.balanceOk }));
  }

  /* ---------- 百家乐：CUT_CARD=26（存档偶数约束，取 24/26） ---------- */
  for (const [len, wantShuffle] of [[24, true], [26, false]]) {
    const pre = await prepare("baccarat.html", "baccarat", "baccarat", "bacc_shoe", "bacc_hand", len, 10000);
    t(`BAC 初始余牌=${len} 与 HUD 一致`, pre.shoe === len && pre.hud === String(len),
      JSON.stringify({ shoe: pre.shoe, hud: pre.hud, credits: pre.credits }));
    await placeAndDeal("baccarat");
    const st = await settle("baccarat", "settled");
    const post = await snapshot("bacc_shoe");
    const reshuffled = post.shoe > 400;   // 洗牌后 416−4/6；不洗牌则 ≤22
    t(`BAC 余牌=${len} ${wantShuffle ? "触发换靴" : "沿用原靴"}（钱包正常结算）`,
      !!st && reshuffled === wantShuffle && post.pending === 0 && post.settled >= 1
      && post.chainOk && post.balanceOk,
      JSON.stringify({ before: pre.credits, after: post.credits, shoe: post.shoe,
        pending: post.pending, settled: post.settled, chainOk: post.chainOk, balanceOk: post.balanceOk }));
  }

  /* ---------- 洗牌拿不到熵：钱包不丢钱、牌靴不变，且 503 真实发生过 ---------- */
  rndFail = true;
  {
    await prepare("blackjack.html", "bj", "blackjack", "bj_shoe", "bj_hand", 78, 10000);
    const failedBefore = bridgeState.failedRequests;   /* 基准放在页面准备完成后、点击发牌前 */
    await placeAndDeal("bj");
    const st = await settle("bj", "refunded");
    const post = await snapshot("bj_shoe");
    const failed503 = bridgeState.failedRequests - failedBefore;
    /* BJ 洗牌失败走 closeRoundTx 全额返还注额（txns 状态为 SETTLED、payout=注额），
       由 sawDisabled + failed503>0 + 牌靴未换 + 余额回 10000 共同证明退款路径 */
    t("BJ 切牌点洗牌失败 → 503 触发全额退款且牌靴保持 78 张",
      !!st && st.sawDisabled && failed503 > 0 && post.shoe === 78 && post.credits === 10000
      && post.pending === 0 && post.settled >= 1 && post.chainOk && post.balanceOk,
      JSON.stringify({ ...post, failed503, sawDisabled: st && st.sawDisabled }));
  }
  {
    await prepare("baccarat.html", "baccarat", "baccarat", "bacc_shoe", "bacc_hand", 24, 10000);
    const failedBefore = bridgeState.failedRequests;   /* 基准放在页面准备完成后、点击发牌前 */
    await placeAndDeal("baccarat");
    const st = await settle("baccarat", "cancelled", failedBefore);
    const post = await snapshot("bacc_shoe");
    const failed503 = bridgeState.failedRequests - failedBefore;
    /* sawDisabled 证明点击发牌确实进入 doDeal（按钮禁用→恢复），
       failed503>0 证明洗牌请求收到 503，随后取消本局且未扣注 */
    t("BAC 切牌点洗牌失败 → 503 触发扣注前取消、余额 10000 且牌靴保持 24 张",
      !!st && st.sawDisabled && failed503 > 0 && post.shoe === 24 && post.credits === 10000
      && post.pending === 0 && post.chainOk && post.balanceOk,
      JSON.stringify({ ...post, failed503, sawDisabled: st && st.sawDisabled }));
  }
  rndFail = false;

  console.log(`[OBS] 桥端口=${port}，/rnd 成功=${bridgeState.requests}，503=${bridgeState.failedRequests}`);
  const fails = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - fails} 通过, ${fails} 失败`);
  process.exitCode = fails ? 1 : 0;
} catch (e) {
  console.error("SMOKE ERROR:", e.message);
  process.exitCode = 2;
} finally {
  try { bridgeSrv && bridgeSrv.close(); } catch {}
  try { ws && ws.close(); } catch {}
  edge.kill();
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
