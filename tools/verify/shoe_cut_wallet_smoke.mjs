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
let bridgeState = { seed: 0x9e3779b9, requests: 0 };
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
        if (rndFail) { res.writeHead(503, CORS); res.end("unavailable"); return; }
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
    await sleep(1800);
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
    await sleep(2000);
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

  async function placeAndDeal(game, startCredits) {
    if (game === "bj") {
      await evalJs(`(function(){
        document.querySelector('#chipTray .chip[data-idx="2"]').click();   // 100 筹码
        document.querySelector('.bspot.main').click();
        return 1;
      })()`);
    } else {
      await evalJs(`(function(){
        document.querySelector('#chipTray button[data-idx="2"], #chipTray button:nth-child(3)').click();
        document.querySelector('.bspot[data-spot="b"]').click();            // 庄注
        return 1;
      })()`);
    }
    /* wallet.bet 是异步 IDB 事务：必须等 PENDING 下注落账再点发牌，
       否则同一 tick 内发牌读到的 bet.main 仍为 0，静默跳过并留下悬空流水 */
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
    await evalJs(`document.getElementById('dealBtn').click(); 1`);
  }

  /* 等手局收口：BJ 玩家回合自动点停牌；轮询直到发牌键恢复且无 PENDING 流水 */
  async function settle(game, timeoutMs = 20000) {
    const t0 = Date.now();
    let started = false, stood = false;
    while (Date.now() - t0 < timeoutMs) {
      const st = await evalJs(`(async function(){
        var s = await CasinoCore.IdbStore.open();
        var snap = await s.snapshot();
        var bets = (snap.txns || []).filter(function(x){ return x && x.type === "BET"; });
        var pend = bets.filter(function(x){ return x.status === "PENDING"; });
        return { dealDisabled: document.getElementById('dealBtn').disabled,
                 standDisabled: document.getElementById('actStand') ? document.getElementById('actStand').disabled : true,
                 bets: bets.length,
                 pending: pend.length,
                 credits: snap.credits };
      })()`);
      if (st.dealDisabled || st.bets > 0) started = true;
      if (started && !st.dealDisabled && st.standDisabled && st.bets > 0 && st.pending === 0) return st;
      /* 玩家回合 dealBtn 恒禁用，只看 actStand 是否启用 */
      if (game === "bj" && !st.standDisabled && !stood) {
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
      var pend = (snap.txns || []).filter(function(x){ return x && x.type === "BET" && x.status === "PENDING"; });
      var chainOk = (snap.log || []).every(function(x){
        if (!x || typeof x.before !== "number" || typeof x.after !== "number") return true;
        return x.type === "BET" ? (+x.after === +x.before - +x.amount) : (+x.after === +x.before + +x.amount);
      });
      return { shoe: JSON.parse(localStorage.getItem(${JSON.stringify(shoeKey)}) || "{}").cards.length,
               credits: snap.credits,
               pending: pend.length, chainOk: chainOk };
    })()`);
  }

  /* ---------- 21 点：CUT_AT=78 ---------- */
  for (const [len, wantShuffle] of [[78, true], [79, false]]) {
    const pre = await prepare("blackjack.html", "bj", "blackjack", "bj_shoe", "bj_hand", len, 10000);
    t(`BJ 初始余牌=${len} 与 HUD 一致`, pre.shoe === len && pre.hud === String(len),
      JSON.stringify({ shoe: pre.shoe, hud: pre.hud, credits: pre.credits }));
    await placeAndDeal("bj");
    const st = await settle("bj");
    const post = await snapshot("bj_shoe");
    const reshuffled = post.shoe > 100;   // 洗牌后 312−发牌数 ≈ 308；不洗牌则 ≤75
    t(`BJ 余牌=${len} ${wantShuffle ? "触发换靴" : "沿用原靴"}（钱包正常结算）`,
      !!st && reshuffled === wantShuffle && post.pending === 0 && post.chainOk
      && post.credits !== 10000,
      JSON.stringify({ before: pre.credits, after: post.credits, shoe: post.shoe, pending: post.pending }));
  }

  /* ---------- 百家乐：CUT_CARD=26（存档偶数约束，取 24/26） ---------- */
  for (const [len, wantShuffle] of [[24, true], [26, false]]) {
    const pre = await prepare("baccarat.html", "baccarat", "baccarat", "bacc_shoe", "bacc_hand", len, 10000);
    t(`BAC 初始余牌=${len} 与 HUD 一致`, pre.shoe === len && pre.hud === String(len),
      JSON.stringify({ shoe: pre.shoe, hud: pre.hud, credits: pre.credits }));
    await placeAndDeal("baccarat");
    const st = await settle("baccarat");
    const post = await snapshot("bacc_shoe");
    const reshuffled = post.shoe > 400;   // 洗牌后 416−4/6；不洗牌则 ≤22
    t(`BAC 余牌=${len} ${wantShuffle ? "触发换靴" : "沿用原靴"}（钱包正常结算）`,
      !!st && reshuffled === wantShuffle && post.pending === 0 && post.chainOk
      && post.credits !== 10000,
      JSON.stringify({ before: pre.credits, after: post.credits, shoe: post.shoe, pending: post.pending }));
  }

  /* ---------- 洗牌拿不到熵：钱包不丢钱、牌靴不变 ---------- */
  rndFail = true;
  {
    const pre = await prepare("blackjack.html", "bj", "blackjack", "bj_shoe", "bj_hand", 78, 10000);
    await placeAndDeal("bj");
    const st = await settle("bj");
    const post = await snapshot("bj_shoe");
    t("BJ 切牌点洗牌失败 → 全额退款且牌靴保持 78 张",
      !!st && post.shoe === 78 && post.credits === 10000 && post.pending === 0 && post.chainOk,
      JSON.stringify(post));
  }
  {
    const pre = await prepare("baccarat.html", "baccarat", "baccarat", "bacc_shoe", "bacc_hand", 24, 10000);
    await placeAndDeal("baccarat");
    await sleep(1200);
    const post = await snapshot("bacc_shoe");
    t("BAC 切牌点洗牌失败 → 扣注前取消、余额 10000 且牌靴保持 24 张",
      post.shoe === 24 && post.credits === 10000 && post.pending === 0 && post.chainOk,
      JSON.stringify(post));
  }
  rndFail = false;

  console.log(`[OBS] 桥端口=${port}，/rnd 请求=${bridgeState.requests}`);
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
