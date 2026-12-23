/* e2e_tabs_smoke.mjs —— 端到端：真双标签页并发认领 + 整页刷新恢复
 * 两个独立 CDP target 共享同源 IndexedDB/localStorage（真并发），
 * 并对 slot_machine.html 执行真实 Page.reload 验证免费转恢复路径。 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EDGE = process.env.BROWSER_BIN || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const DBG = 9231;
const BASE = "http://127.0.0.1:8790";
const HARNESS = BASE + "/tools/verify/e2e_harness.html";
const SLOT = BASE + "/slot_machine.html";
const sleep = ms => new Promise(r => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), "e2e-tabs-"));
const edge = spawn(EDGE, [
  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  "--disable-dev-shm-usage", "--no-first-run", "--disable-extensions", "--disable-popup-blocking",
  `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=1200,900", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let errBuf = "";
if (edge.stderr) edge.stderr.on("data", d => { if (errBuf.length < 4000) errBuf += d.toString(); });

function makeConn(wsUrl) {
  let id = 0;
  const pending = new Map();
  const handlers = new Map();          /* CDP 事件监听: method -> [fn] (导航/刷新后的 load 屏障用) */
  const ws = new WebSocket(wsUrl);
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    } else if (msg.method && handlers.has(msg.method)) {
      const arr = handlers.get(msg.method);
      handlers.delete(msg.method);
      for (const fn of arr) { try { fn(msg.params || {}); } catch (e) {} }
    }
  };
  /* 等下一个 CDP 事件（如 Page.loadEventFired）；超时返回 false，不挂死 */
  const once = (method, timeoutMs = 15000) => new Promise(res => {
    const arr = handlers.get(method) || [];
    let done = false;
    const wrap = () => { if (done) return; done = true; res(true); };
    arr.push(wrap);
    handlers.set(method, arr);
    setTimeout(() => {
      if (done) return;
      done = true;
      const rest = (handlers.get(method) || []).filter(f => f !== wrap);
      if (rest.length) handlers.set(method, rest); else handlers.delete(method);
      res(false);
    }, timeoutMs);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate = async expression => {
    const r = await Promise.race([
      send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("evaluate 超时 15s: " + expression.slice(0, 80))), 15000)),
    ]);
    if (r.exceptionDetails) throw new Error("页面异常: " + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };
  return { ws, ready, send, evaluate, once };
}

/* R30+（去脆化）：harness 页加载屏障——等新文档 load 事件 + CasinoCore/E2E 就绪，再补足最小等待窗。
   避免慢机器上脚本尚未执行就 evaluate("CasinoCore...") 直接抛错（RUNNER ERROR）。 */
async function harnessLoad(c, action, minMs) {
  const t0 = Date.now();
  const loaded = c.once("Page.loadEventFired", 20000);
  await action();
  await loaded;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      ready = (await c.evaluate('(document.readyState === "complete" && !!window.CasinoCore && !!window.E2E)')) === true;
    } catch (e) { ready = false; }
    if (ready) break;
    await sleep(100);
  }
  const rest = (minMs || 0) - (Date.now() - t0);
  if (rest > 0) await sleep(rest);
  return ready;
}

const log = m => process.stderr.write("[e2e] " + m + "\n");
const results = [];
const T0 = Date.now();                    /* 逐用例耗时：定位慢机器上过头的时间点 */
function t(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail == null ? "" : String(detail), ms: Date.now() - T0 });
}

let conns = [];
try {
  log("start browser");
  /* 等浏览器就绪 */
  let list;
  for (let i = 0; i < 60; i++) {
    try { list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json()); break; }
    catch { await sleep(300); }
  }
  if (!list) throw new Error("浏览器未就绪: " + errBuf.slice(-300));
  const initial = list.find(x => x.type === "page");
  const first = makeConn(initial.webSocketDebuggerUrl);
  await first.ready;
  conns.push(first);
  await first.send("Runtime.enable");
  await first.send("Page.enable");

  /* ---------- FI-23：两个独立 target 真并发认领同一世代奖池 ---------- */
  /* 第二个 target 用 /json/new（PUT）创建——独立 JS 上下文，共享同源存储 */
  log("create second target");
  const t2 = await fetch(`http://127.0.0.1:${DBG}/json/new?${encodeURIComponent(HARNESS)}`, { method: "PUT" }).then(r => r.json());
  log("second target created: " + t2.id);
  const second = makeConn(t2.webSocketDebuggerUrl);
  await second.ready;
  conns.push(second);
  await second.send("Runtime.enable");
  await second.send("Page.enable");
  await sleep(800);

  await harnessLoad(first, () => first.send("Page.navigate", { url: HARNESS }), 800);
  log("prepare tabs");
  /* 内联展开（已验证的调用序列；E2E.prepare 包装在 CDP awaitPromise 下会挂起） */
  const prepareExpr = `(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits","100000");
    localStorage.setItem("slot_jackpot","1250000");
    var w=new CasinoCore.Wallet("slot");
    await w.ready;
    await w.setTo(100000,"E2E");
    await w.setJackpot(1250000);
    return await w.jackpotState();
  })()`;
  log("prepare tabA: " + JSON.stringify(await first.evaluate(prepareExpr)));
  /* tabB 不 reset（共享 IDB，重复删库会被 tabA 的连接阻塞）——只读共享账本 */
  const readExpr = `(async function(){
    var w=new CasinoCore.Wallet("slot"); await w.ready; return await w.jackpotState();
  })()`;
  log("prepare tabB: " + JSON.stringify(await second.evaluate(readExpr)));
  const epBefore = await first.evaluate("window.E2E.state()");
  t("FI-23a 双标签页共享账本（世代/池值一致）", epBefore.jackpot === 1250000 && epBefore.jpepoch >= 0,
    JSON.stringify(epBefore));

  /* 真并发：两个 ws 同时发起认领（各自独立 event loop） */
  log("concurrent claims");
  const [r1, r2] = await Promise.all([
    first.evaluate("window.E2E.claim('tabA')"),
    second.evaluate("window.E2E.claim('tabB')"),
  ]);
  const wins = [r1, r2].filter(r => r.ok === true).length;
  const rejects = [r1, r2].filter(r => r.already === "epoch_stale").length;
  t("FI-23b 真双标签页同时认领：仅一成功、另一 epoch_stale", wins === 1 && rejects === 1,
    JSON.stringify([r1, r2]));

  /* 世代同步：B 页从 IDB 读权威值（广播为刷新信号） */
  const sA = await first.evaluate("window.E2E.state()");
  const sB = await second.evaluate("window.E2E.state()");
  t("FI-23c 两标签页权威池值/世代一致（同步无陈旧）",
    sA.jackpot === 1250000 && sB.jackpot === 1250000 && sA.jpepoch === sB.jpepoch && sA.jpepoch === epBefore.jpepoch + 1,
    JSON.stringify({ A: sA, B: sB }));

  /* ---------- 整页刷新恢复：真实 reload slot_machine.html ---------- */
  log("reload scenarios");
  /* 关闭第二标签（释放 IDB 连接，否则后续 _resetForTest 被阻塞） */
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t2.id}`).catch(() => {});
  try { second.ws.close(); } catch {}
  await sleep(300);
  const page = first;
  /* R30+（去脆化）：老虎机页启动链屏障。导航/刷新后不再只等固定时长，而是
     1) 等新文档 load 事件（保证后续 evaluate 落在新上下文）2) 等 window.__slotBoot 完成
     （钱包就绪→奖池迁移→崩溃恢复→免费转恢复→统计补计）3) 再补足原有最小等待窗 minMs。
     快机器行为不变，慢机器不会在恢复完成前就断言（CI 偶发失败的根因）。 */
  async function waitSlotBoot(tries) {
    for (let i = 0; i < (tries || 150); i++) {
      let r = null;
      try {
        r = await page.evaluate(`(async function(){
          if (!window.__slotBoot) return "pending";
          return "done:" + (await window.__slotBoot);
        })()`);
      } catch (e) { r = null; }
      if (typeof r === "string" && r.indexOf("done:") === 0) return r;
      await sleep(100);
    }
    return "timeout";
  }
  async function slotLoad(action, minMs) {
    const t0 = Date.now();
    const loaded = page.once("Page.loadEventFired", 20000);
    await action();
    await loaded;
    const boot = await waitSlotBoot();
    const rest = (minMs || 0) - (Date.now() - t0);
    if (rest > 0) await sleep(rest);
    const used = Date.now() - t0;
    if (boot !== "done:ok") log("slotBoot=" + boot + " (" + used + "ms)");
    else if (used > (minMs || 0) + 1500) log("slotBoot slow: " + used + "ms（minMs=" + (minMs || 0) + "）");
    return boot;
  }
  const reloadSlot = (ignoreCache, minMs) =>
    slotLoad(() => page.send("Page.reload", { ignoreCache: !!ignoreCache }), minMs);
  const navSlot = minMs =>
    slotLoad(() => page.send("Page.navigate", { url: SLOT }), minMs);

  /* 导航并等到目标路径真正生效（固定 sleep 在慢机器上可能在旧页面上下文求值，导致串扰） */
  async function navWait(url, wantPath) {
    await page.send("Page.navigate", { url });
    for (let i = 0; i < 60; i++) {
      try {
        const pth = await page.evaluate("location.pathname");
        if (pth === wantPath) {
          await sleep(150);
          if (wantPath === "/slot_machine.html") await waitSlotBoot();
          else for (let k = 0; k < 100; k++) {
            let hOk = false;
            try { hOk = (await page.evaluate('(document.readyState === "complete" && !!window.CasinoCore && !!window.E2E)')) === true; } catch (e) { hOk = false; }
            if (hOk) break;
            await sleep(100);
          }
          return true;
        }
      } catch (e) {}
      await sleep(100);
    }
    return false;
  }
  /* 准备函数：在 harness 页设账本种子 + bonus 存档，然后导航到 slot 页 */
  async function prepareReload(bonus, topup) {
    await harnessLoad(page, () => page.send("Page.navigate", { url: HARNESS }), 500);
    await page.evaluate(`(async function(){
      await CasinoCore.IdbStore._resetForTest();
      Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
      localStorage.setItem("slot_credits", "${topup}");
      localStorage.setItem("slot_jackpot", "1250000");
      var w = new CasinoCore.Wallet("slot"); await w.ready;
      await w.setTo(${topup}, "E2E");
      await w.setJackpot(1250000);
      var st = await w.jackpotState();
      var b = ${JSON.stringify(bonus)};
      b.epoch = st.jpepoch;
      if (b.pending) b.pending.epoch = st.jpepoch;
      localStorage.setItem("slot_bonus", JSON.stringify(b));
      localStorage.removeItem("slot_hb_slot");
      return true;
    })()`);
    await page.send("Page.navigate", { url: SLOT });
    /* 等页面启动恢复完成：slot_bonus.pending 被清（或 idx 推进） */
    for (let i = 0; i < 60; i++) {
      const st = await page.evaluate(`(function(){
        var b=null; try{ b=JSON.parse(localStorage.getItem("slot_bonus")||"null"); }catch(e){}
        return { ready: document.readyState === "complete", b: b };
      })()`);
      if (st.ready && st.b && !st.b.pending) return st.b;
      await sleep(200);
    }
    return null;
  }
  function bonusP(idx, win, jp, left) {
    return { v: 1, id: "fbe2e", left: left, lines: 9, coin: 1, denom: 1,
             idx: idx, settledIdx: idx - 1, paid: 0,
             pending: { idx: idx, win: win, jp: jp } };
  }
  async function readState() {
    return await page.evaluate(`(async function(){
      var b=null; try{ b=JSON.parse(localStorage.getItem("slot_bonus")||"null"); }catch(e){}
      var w = new CasinoCore.Wallet("slot"); await w.ready;
      var jp = await w.jackpot();
      return { bonus: b, credits: w.balance(), jackpot: jp,
               mirror: Number(localStorage.getItem("slot_credits")||0),
               won: Number(localStorage.getItem("slot_won")||0),
               maxwin: Number(localStorage.getItem("slot_maxwin")||0),
               };
    })()`);
  }
  /* 5.1 中奖免费转：刷新后入账一次、pending 清、序号推进 */
  log("R-1");
  await prepareReload(bonusP(3, 800, 0, 0), 50000);
  let s = await readState();
  t("R-1 刷新恢复（中奖）：入账 +800、pending 清、idx 推进",
    s.credits === 50800 && s.mirror === 50800 && s.bonus && s.bonus.pending === null && s.bonus.idx === 4,
    JSON.stringify({ credits: s.credits, mirror: s.mirror, bonus: s.bonus }));
  /* 重放：再次 reload 不重复入账（幂等键） */
  await reloadSlot(false, 1200);
  s = await readState();
  t("R-2 重放刷新：同键 no-op，余额不变", s.credits === 50800 && s.bonus.pending === null,
    "credits=" + s.credits);

  /* 5.2 零中奖：刷新后也清 pending、不退还次数 */
  log("R-3");
  await prepareReload(bonusP(2, 0, 0, 0), 50000);
  s = await readState();
  t("R-3 刷新恢复（零中奖）：pending 清、idx 推进、不退还次数",
    s.credits === 50000 && s.bonus && s.bonus.pending === null && s.bonus.idx === 3 && s.bonus.left === 0,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));

  /* 5.3 最后一次免费转（left=0）：刷新后仍完成结算，不丢转 */
  log("R-4");
  await prepareReload(bonusP(7, 600, 0, 0), 50000);
  s = await readState();
  t("R-4 最后一次免费转刷新：结算 +600、idx 推进（不丢最后一转）",
    s.credits === 50600 && s.bonus && s.bonus.pending === null && s.bonus.idx === 8,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));

  /* 5.4 FI-24：停位已存、结果未存崩溃——刷新必须按停位固定结果结算，不重抽 */
  log("R-5");
  const posOnly = bonusP(4, null, 0, 0);
  posOnly.pending.pos = [1, 2, 3, 4, 5];
  await prepareReload(posOnly, 50000);
  s = await readState();
  const fixedWin = await page.evaluate(`(function(){
    var S=CasinoCore.slotRound;
    return S.spinOnce([1,2,3,4,5],{betPerLine:1,activeLines:9,FREE_TRIGGER:15,FREE_MULT:3,MAX_WIN_MULT:5000},true).win;
  })()`);
  t("FI-24 停位已存结果未存刷新：按停位固定结果结算（不重抽、不退还）",
    s.credits === 50000 + fixedWin && s.bonus && s.bonus.pending === null && s.bonus.idx === 5 && s.bonus.left === 0,
    JSON.stringify({ credits: s.credits, fixedWin: fixedWin, bonus: s.bonus }));
  /* 二次刷新：停位结果不变，不重复派彩 */
  await reloadSlot(false, 1200);
  s = await readState();
  t("FI-24b 固定停位重放：余额不变（同一转序号只一个结果）",
    s.credits === 50000 + fixedWin && s.bonus.pending === null,
    "credits=" + s.credits);

  /* 5.5 无停位无结果的在途转（取数前崩溃）：归还次数，不重复派彩 */
  await prepareReload(bonusP(6, null, 0, 0), 50000);
  s = await readState();
  t("R-7 无停位无结果在途转：归还次数、不重复派彩（兜底）",
    s.credits === 50000 && s.bonus && s.bonus.pending === null && s.bonus.left === 1,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));

  /* 5.5 入账已完成但 pending 未清：刷新走 already-settled 分支，不重复派彩且补齐 paid */
  log("R-6");
  /* 在 harness 页（无页面自动恢复）种子化 + 写 pending 存档，然后**真实认领 + 持有效令牌**完成结算 */
  await harnessLoad(page, () => page.send("Page.navigate", { url: HARNESS }), 500);
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    var b = ${JSON.stringify(bonusP(5, 900, 0, 0))};
    localStorage.setItem("slot_bonus", JSON.stringify(b));
    localStorage.removeItem("slot_hb_slot");
    return true;
  })()`);
  const r6pre = await page.evaluate(`(async function(){
    var w=new CasinoCore.Wallet("slot"); await w.ready;
    var c = await w.claimBonusSpin("fbe2e", 5);
    var r = await w.slotSettle(null, 900, "fbe2e#5",
      { jpPay: 0, jpBase: 1250000, claimTok: c.tok, claimTab: w._tabId });
    return { claim: c.ok, ok: r.ok, already: r.already || null, bal: w.balance() };
  })()`);
  t("R-6pre 预置：真实认领 + 持令牌结算成功入账（账本已 SETTLED）",
    r6pre && r6pre.claim === true && r6pre.ok === true && r6pre.bal === 50900, JSON.stringify(r6pre));
  await navSlot(1500);
  s = await readState();
  t("R-6 入账后未清 pending 刷新：already-settled 命中，余额不变 + paid 补齐 + idx 推进",
    s.credits === 50900 && s.bonus && s.bonus.pending === null && s.bonus.idx === 6 &&
    s.bonus.paid === 900,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));

  /* FI-41（R14）：免费转中奖 + JACKPOT 认领失败（旧世代）+ 普通奖金成功 + 随即刷新：
     实际到账仅普通奖金，bonus.paid 也只记普通奖金（不得把未派发的奖池统计进去）；
     再刷新一次不得重复累计。 */
  log("FI-41");
  await harnessLoad(page, () => page.send("Page.navigate", { url: HARNESS }), 500);
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    var st = await w.jackpotState();
    var b = { v: 1, id: "fbfi41", left: 0, lines: 9, coin: 1, denom: 1,
              idx: 7, settledIdx: 6, paid: 0,
              pending: { idx: 7, win: 1500, jp: 1000, epoch: st.jpepoch - 1 } };   /* 旧世代 */
    localStorage.setItem("slot_bonus", JSON.stringify(b));
    localStorage.removeItem("slot_hb_slot");
    return true;
  })()`);
  await navSlot(1800);
  s = await readState();
  t("FI-41a JACKPOT 认领失败：只入账普通奖金 500，bonus.paid=500、pending 清、idx 推进",
    s.credits === 50500 && s.bonus && s.bonus.pending === null && s.bonus.paid === 500 && s.bonus.idx === 8,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));
  await reloadSlot(true, 1500);
  s = await readState();
  t("FI-41b 再刷新不重复累计：余额 50500、paid 仍为 500",
    s.credits === 50500 && s.bonus && s.bonus.paid === 500 && s.bonus.pending === null,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));

  /* FI-23（R10/R11）：真实合格/不合格停位 + 精确金额断言。
     合格停位从条带中搜索（真实五连 7），不合格停位明确无七；两者都按
     pending 落盘的 jpEligible 恢复，验证资格判定与派彩精度。 */
  log("FI-23 jp eligible");
  const jpSearch = await page.evaluate(`(function(){
    var S=CasinoCore.slot;
    var seven=[];
    for (var i=0;i<5;i++){
      var f=-1;
      for (var j=0;j<S.REELS[i].length;j++) if (S.REELS[i][j]==="seven"||S.REELS[i][j]==="wild"){ f=j; break; }
      if (f<0) return null;
      seven.push(f);
    }
    var bad=[];
    for (var i=0;i<5;i++){
      var f=-1;
      for (var j=0;j<S.REELS[i].length;j++) if (S.REELS[i][j]!=="seven"&&S.REELS[i][j]!=="wild"){ f=j; break; }
      bad.push(f);
    }
    return { seven: seven, bad: bad };
  })()`);
  /* 合格停位：五轴均落在 seven/wild（对齐第 3 行中线） */
  const goodPos = jpSearch.seven.map(p => (p + 1) % 64);
  const jpBonus = bonusP(9, null, 0, 0);
  jpBonus.pending.pos = goodPos;
  jpBonus.pending.jpEligible = true;
  jpBonus.pending.jpSeen = 1250000;
  await prepareReload(jpBonus, 50000);
  s = await readState();
  const normalWin23 = await page.evaluate(`(function(){
    var S=CasinoCore.slotRound;
    return S.spinOnce(${JSON.stringify(goodPos)},{betPerLine:1,activeLines:9,FREE_TRIGGER:15,FREE_MULT:3,MAX_WIN_MULT:5000},true).win;
  })()`);
  const expect23 = 50000 + normalWin23 + 1250000;
  t("FI-23 合格停位恢复 Jackpot（精确金额/池重置/世代+1/bonus.paid）",
    s.credits === expect23 && s.jackpot === 1250000 && s.bonus &&
    s.bonus.pending === null && s.bonus.idx === 10 && s.bonus.paid === (normalWin23 + 1250000) &&
    s.bonus.epoch === 2,
    JSON.stringify({ credits: s.credits, expect: expect23, jackpot: s.jackpot, paid: s.bonus && s.bonus.paid, ep: s.bonus && s.bonus.epoch }));
  /* 二次刷新不重复入账 */
  await reloadSlot(false, 1200);
  s = await readState();
  t("FI-23b 合格停位存档重放：不重复派彩", s.credits === expect23 && s.bonus.pending === null,
    "credits=" + s.credits);
  /* 不合格停位 + jpEligible=false：只普通奖金，奖池/世代不变 */
  const badPos = jpSearch.bad.map(p => (p + 1) % 64);
  const badBonus = bonusP(12, null, 0, 0);
  badBonus.pending.pos = badPos;
  badBonus.pending.jpEligible = false;
  badBonus.pending.jpSeen = 1250000;
  await prepareReload(badBonus, 50000);
  s = await readState();
  const normalWinBad = await page.evaluate(`(function(){
    var S=CasinoCore.slotRound;
    return S.spinOnce(${JSON.stringify(badPos)},{betPerLine:1,activeLines:9,FREE_TRIGGER:15,FREE_MULT:3,MAX_WIN_MULT:5000},true).win;
  })()`);
  t("FI-23c 不合格停位不派 Jackpot（只普通奖金，池/世代不变）",
    s.credits === 50000 + normalWinBad && s.jackpot === 1250000 && s.bonus.pending === null,
    JSON.stringify({ credits: s.credits, expect: 50000 + normalWinBad, jackpot: s.jackpot }));

  /* FI-28：面额 5 的免费转，停位已存结果未存刷新——恢复派彩必须等于
     正常路径对同一停位的计算（coin × denom），不得漏乘面额。 */
  log("FI-28");
  const denomBonus = bonusP(11, null, 0, 0);
  denomBonus.coin = 2; denomBonus.denom = 5; denomBonus.lines = 9;
  denomBonus.pending.pos = [1, 2, 3, 4, 5];
  await prepareReload(denomBonus, 50000);
  s = await readState();
  const fixedWin28 = await page.evaluate(`(function(){
    var S=CasinoCore.slotRound;
    return S.spinOnce([1,2,3,4,5],{betPerLine:2*5,activeLines:9,FREE_TRIGGER:15,FREE_MULT:3,MAX_WIN_MULT:5000},true).win;
  })()`);
  t("FI-28 免费转恢复含面额倍率（coin×denom 与正常路径一致）",
    s.credits === 50000 + fixedWin28 && s.bonus && s.bonus.pending === null,
    JSON.stringify({ credits: s.credits, expect: 50000 + fixedWin28, fixedWin: fixedWin28 }));

  /* FI-27：两个真实页面同时认领同一免费转序号——只有一个取得认领权。
     用 harness 双 target 直接并发调用账本 claimBonusSpin（页面取数前也走同一接口）。 */
  log("FI-27");
  const t3 = await fetch(`http://127.0.0.1:${DBG}/json/new?${encodeURIComponent(HARNESS)}`, { method: "PUT" }).then(r => r.json());
  const third = makeConn(t3.webSocketDebuggerUrl);
  await third.ready;
  conns.push(third);
  await third.send("Runtime.enable");
  await sleep(500);
  await harnessLoad(first, () => first.send("Page.navigate", { url: HARNESS }), 500);
  await first.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    return true;
  })()`);
  const claimExpr = `(async function(){
    var w=new CasinoCore.Wallet("slot"); await w.ready;
    return await w.claimBonusSpin("fbfi27", 3, 15000);
  })()`;
  const [c1, c2] = await Promise.all([first.evaluate(claimExpr), third.evaluate(claimExpr)]);
  const won = [c1, c2].filter(r => r && r.ok === true).length;
  t("FI-27 双页面同时认领同一免费转序号 → 仅一个取得认领权",
    won === 1 && [c1, c2].some(r => r.ok === false && r.already === "claimed"),
    JSON.stringify([c1, c2]));
  /* done 后不可再认领。注意：并发认领的胜者可能是任一页（CI 调度下曾出现 third 胜出），
     必须在胜者上下文结束认领——否则 finish 因 tabId 不符被拒，账本未结算，第三页再次认领
     就是合法行为（测试侧竞态，非产品缺陷）。 */
  const winnerConn = (c1 && c1.ok === true) ? first : third;
  const fin = await winnerConn.evaluate(`(async function(){
    var w=new CasinoCore.Wallet("slot"); await w.ready;
    return await w.finishBonusSpin("fbfi27", 3, "done");
  })()`);
  const c3 = await third.evaluate(claimExpr);
  t("FI-27b 已结算序号永久不可再认领（防重复抽取）",
    fin && fin.ok === true && c3 && c3.ok === false && c3.already === "settled",
    JSON.stringify({ fin: fin, c3: c3 }));
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t3.id}`).catch(() => {});
  try { third.ws.close(); } catch {}
  await sleep(300);

  /* FI-46（R15）：账本已结算、全局统计尚未写入时崩溃刷新 → bonus.paid 与全局统计同时补齐且只补一次 */
  log("FI-46");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    var b = { v: 1, id: "fbfi46", left: 0, lines: 9, coin: 1, denom: 1,
              idx: 4, settledIdx: 3, paid: 0,
              pending: { idx: 4, win: 600, jp: 0 } };
    localStorage.removeItem("slot_won");
    localStorage.removeItem("slot_maxwin");
    localStorage.setItem("slot_seed_done", "1");   /* 禁用一次性 seed 导入（避免旧存档统计污染） */
    localStorage.setItem("slot_bonus", JSON.stringify(b));
    localStorage.removeItem("slot_hb_slot");
    return { won: localStorage.getItem("slot_won"), maxwin: localStorage.getItem("slot_maxwin") };
  })()`);
  const r46pre = await page.evaluate(`(async function(){
    var w=new CasinoCore.Wallet("slot"); await w.ready;
    var c = await w.claimBonusSpin("fbfi46", 4);
    var r = await w.slotSettle(null, 600, "fbfi46#4",
      { jpPay: 0, jpBase: 1250000, claimTok: c.tok, claimTab: w._tabId });
    return { ok: r.ok, already: r.already || null, bal: w.balance(),
             won: localStorage.getItem("slot_won") };
  })()`);
  t("FI-46pre 预置：账本已结算 600（全局统计尚未写入）",
    r46pre && r46pre.ok === true && r46pre.bal === 50600 && r46pre.won === null, JSON.stringify(r46pre));
  await navWait(SLOT, "/slot_machine.html");
  await sleep(1600);
  s = await readState();
  t("FI-46a 恢复补统计：paid=600 且 slot_won/slot_maxwin 同步补齐",
    s.credits === 50600 && s.bonus && s.bonus.pending === null &&
    s.bonus.paid === 600 && s.bonus.idx === 5 && s.won === 600 && s.maxwin === 600,
    JSON.stringify({ credits: s.credits, paid: s.bonus && s.bonus.paid, idx: s.bonus && s.bonus.idx, won: s.won, maxwin: s.maxwin }));
  await reloadSlot(true, 1400);
  s = await readState();
  t("FI-46b 再刷新不重复计统计：won 仍 600、paid 仍 600",
    s.won === 600 && s.maxwin === 600 && s.bonus && s.bonus.paid === 600,
    JSON.stringify({ won: s.won, maxwin: s.maxwin, paid: s.bonus && s.bonus.paid }));

  /* FI-48（R16）：真双页面混合后端同时认领同一免费转序号——IDB 页 vs 强制 legacy 页并发，
     仅一个成功（Web Locks / 跨页锁覆盖检查+认领+镜像全流程）。 */
  log("FI-48");
  const t48 = await fetch(`http://127.0.0.1:${DBG}/json/new?${encodeURIComponent(HARNESS)}`, { method: "PUT" }).then(r => r.json());
  const tabB48 = makeConn(t48.webSocketDebuggerUrl);
  await tabB48.ready;
  conns.push(tabB48);
  await tabB48.send("Runtime.enable");
  await tabB48.send("Page.enable");
  await sleep(600);
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await harnessLoad(tabB48, () => tabB48.send("Page.navigate", { url: HARNESS }), 700);
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_seed_done", "1");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "TOPUP");
    return true;
  })()`);
  /* B 页：强制 IDB 打开失败 → legacy 后端 */
  const b48pre = await tabB48.evaluate(`(async function(){
    CasinoCore.IdbStore.open = function () { return Promise.reject(new Error("IDB down for tabB")); };
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    return { backend: w.backend };
  })()`);
  /* 屏障同时发起认领（同一并集 bonus|fbfi48#3） */
  const claim48 = `(async function(){
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await new Promise(function(r){ setTimeout(r, 150); });
    var r = await w.claimBonusSpin("fbfi48", 3);
    return { ok: r.ok, already: r.already || null, backend: w.backend, tok: r.tok || null };
  })()`;
  const [c48a, c48b] = await Promise.all([page.evaluate(claim48), tabB48.evaluate(claim48)]);
  const won48 = [c48a, c48b].filter(x => x && x.ok === true).length;
  t("FI-48 混合后端真并发认领：仅一成功、另一 claimed（无双所有权）",
    b48pre && b48pre.backend === "legacy" && won48 === 1 &&
    [c48a, c48b].some(x => x && x.ok === false && x.already === "claimed"),
    JSON.stringify([c48a, c48b]));
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t48.id}`).catch(() => {});
  try { tabB48.ws.close(); } catch {}
  await sleep(300);

  /* FI-50（R16）：中奖统计事件账本多阶段崩溃——
     (a) 事件账本已写（marks 命中）但 pending 未清 → 刷新恢复不重复计统计、paid 仍补齐；
     (b) 事件账本未写但 pending 未清（已结算）→ 刷新恢复补计一次且只补一次。 */
  log("FI-50");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    localStorage.setItem("slot_seed_done", "1");
    localStorage.setItem("slot_bonus", JSON.stringify({ v: 1, id: "fbfi50", left: 0, lines: 9, coin: 1, denom: 1,
      idx: 4, settledIdx: 3, paid: 0, pending: { idx: 4, win: 600, jp: 0 } }));
    localStorage.removeItem("slot_hb_slot");
    return true;
  })()`);
  const r50pre = await page.evaluate(`(async function(){
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    var c = await w.claimBonusSpin("fbfi50", 4);
    var r = await w.slotSettle(null, 600, "fbfi50#4",
      { jpPay: 0, jpBase: 1250000, claimTok: c.tok, claimTab: w._tabId });
    /* 模拟崩溃在「事件账本已写、pending 未清」之间：直接写入账本标记+金额 */
    localStorage.setItem("slot_winledger", JSON.stringify({ won: 600, maxwin: 600, marks: { "fbfi50#4": 600 } }));
    return { ok: r.ok, bal: w.balance() };
  })()`);
  await navWait(SLOT, "/slot_machine.html");
  await sleep(1600);
  s = await readState();
  t("FI-50a 事件账本已写 + pending 未清刷新：统计不重复（won=600）、paid 补齐 600",
    r50pre && r50pre.ok === true && s.credits === 50600 && s.bonus && s.bonus.pending === null &&
    s.bonus.paid === 600 && s.won === 600 && s.maxwin === 600,
    JSON.stringify({ credits: s.credits, paid: s.bonus && s.bonus.paid, won: s.won }));

  /* (b) 事件账本未写：恢复补计一次且再刷新不重复 */
  log("FI-50b");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    localStorage.setItem("slot_seed_done", "1");
    localStorage.setItem("slot_bonus", JSON.stringify({ v: 1, id: "fbfi50b", left: 0, lines: 9, coin: 1, denom: 1,
      idx: 4, settledIdx: 3, paid: 0, pending: { idx: 4, win: 700, jp: 0 } }));
    localStorage.removeItem("slot_hb_slot");
    return true;
  })()`);
  const r50bpre = await page.evaluate(`(async function(){
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    var c = await w.claimBonusSpin("fbfi50b", 4);
    var r = await w.slotSettle(null, 700, "fbfi50b#4",
      { jpPay: 0, jpBase: 1250000, claimTok: c.tok, claimTab: w._tabId });
    return { ok: r.ok, ledger: localStorage.getItem("slot_winledger") };
  })()`);
  await navWait(SLOT, "/slot_machine.html");
  await sleep(1600);
  s = await readState();
  const eff50a = s.won === 700 && s.maxwin === 700 && s.bonus && s.bonus.paid === 700 && r50bpre && r50bpre.ok === true && r50bpre.ledger === null;
  await reloadSlot(true, 1400);
  s = await readState();
  t("FI-50b 事件账本未写刷新：补计一次（700）且再刷新不重复",
    eff50a && s.won === 700 && s.maxwin === 700 && s.bonus && s.bonus.paid === 700,
    JSON.stringify({ won: s.won, maxwin: s.maxwin, paid: s.bonus && s.bonus.paid, pre: r50bpre && r50bpre.ledger }));

  /* FI-57（R17）：中奖统计事件账本跨页并发——两个真实页面同时 applyWinStats，合计不丢失 */
  log("FI-57");
  const t57 = await fetch(`http://127.0.0.1:${DBG}/json/new?${encodeURIComponent(SLOT)}`, { method: "PUT" }).then(r => r.json());
  const tabB57 = makeConn(t57.webSocketDebuggerUrl);
  await tabB57.ready;
  conns.push(tabB57);
  await tabB57.send("Runtime.enable");
  await tabB57.send("Page.enable");
  await sleep(1200);
  await page.evaluate(`localStorage.setItem("slot_winledger", JSON.stringify({ won: 100, maxwin: 100, marks: {} })); true`);
  const p57a = page.evaluate(`(async function(){ return await window.__applyWinStats(50, "evA"); })()`);
  const p57b = tabB57.evaluate(`(async function(){ return await window.__applyWinStats(80, "evB"); })()`);
  const [r57a, r57b] = await Promise.all([p57a, p57b]);
  const led57 = await page.evaluate(`JSON.parse(localStorage.getItem("slot_winledger")||"{}")`);
  t("FI-57 跨页并发累计不丢事件（won=230、marks 含 evA/evB）",
    r57a === true && r57b === true && led57 && led57.won === 230 &&
    led57.marks && led57.marks.evA === 50 && led57.marks.evB === 80,
    JSON.stringify({ a: r57a, b: r57b, led: led57 }));
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t57.id}`).catch(() => {});
  try { tabB57.ws.close(); } catch {}
  await sleep(300);

  /* FI-58（R17）：统计事件账本写入失败 → 保留 pending（不推进序号/不清在途），恢复后补计一次 */
  log("FI-58");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  const sc58 = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(function(){var o=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(sessionStorage.getItem("blockWL")==="1"&&String(k)==="slot_winledger")throw new DOMException("QuotaExceededError");return o.apply(this,arguments);};})();`,
  });
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    localStorage.setItem("slot_seed_done", "1");
    localStorage.setItem("slot_bonus", JSON.stringify({ v: 1, id: "fbfi58", left: 0, lines: 9, coin: 1, denom: 1,
      idx: 4, settledIdx: 3, paid: 0, pending: { idx: 4, win: 500, jp: 0 } }));
    localStorage.removeItem("slot_winledger");
    localStorage.removeItem("slot_won"); localStorage.removeItem("slot_maxwin");
    localStorage.removeItem("slot_hb_slot");
    return true;
  })()`);
  const r58pre = await page.evaluate(`(async function(){
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    var c = await w.claimBonusSpin("fbfi58", 4);
    var r = await w.slotSettle(null, 500, "fbfi58#4",
      { jpPay: 0, jpBase: 1250000, claimTok: c.tok, claimTab: w._tabId });
    sessionStorage.setItem("blockWL", "1");
    return { ok: r.ok, bal: w.balance() };
  })()`);
  await navWait(SLOT, "/slot_machine.html");
  await sleep(1700);
  s = await readState();
  t("FI-58a 统计账本写入失败 → 保留 pending、paid 不虚增（待恢复重试）",
    r58pre && r58pre.ok === true && s.credits === 50500 && s.bonus &&
    s.bonus.pending !== null && s.bonus.paid === 0 && s.won === 0,
    JSON.stringify({ credits: s.credits, pending: s.bonus && s.bonus.pending, paid: s.bonus && s.bonus.paid, won: s.won }));
  await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: sc58.identifier }).catch(() => {});
  await page.evaluate(`sessionStorage.removeItem("blockWL"); true`);
  await reloadSlot(true, 1700);
  s = await readState();
  t("FI-58b 解除阻塞后恢复：补计 500 一次、pending 清、paid=500",
    s.bonus && s.bonus.pending === null && s.bonus.paid === 500 && s.won === 500 && s.maxwin === 500,
    JSON.stringify({ pending: s.bonus && s.bonus.pending, paid: s.bonus && s.bonus.paid, won: s.won }));

  /* FI-59（R17）：付费下注统计崩溃恢复——账本已结算、统计未写 → 启动扫描补计一次；再刷新不重复 */
  log("FI-59");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  const r59pre = await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    localStorage.setItem("slot_seed_done", "1");
    localStorage.removeItem("slot_winledger");
    localStorage.removeItem("slot_won"); localStorage.removeItem("slot_maxwin");
    localStorage.removeItem("slot_hb_slot");
    var tx = await w.bet(1000);
    await w.settle(tx, 1500);   /* 付费注单已结算，但统计事件未写 */
    return { tid: tx.id, bal: w.balance(), ledger: localStorage.getItem("slot_winledger") };
  })()`);
  await navWait(SLOT, "/slot_machine.html");
  await sleep(1700);
  s = await readState();
  t("FI-59a 付费下注统计崩溃恢复：启动扫描补计 1500 一次",
    r59pre && r59pre.bal === 50500 && r59pre.ledger === null &&
    s.credits === 50500 && s.won === 1500 && s.maxwin === 1500,
    JSON.stringify({ credits: s.credits, won: s.won, maxwin: s.maxwin, pre: r59pre && r59pre.ledger }));
  await reloadSlot(true, 1500);
  s = await readState();
  t("FI-59b 再刷新不重复计：won 仍 1500", s.won === 1500 && s.maxwin === 1500,
    JSON.stringify({ won: s.won, maxwin: s.maxwin }));

  /* FI-64（R18）：统计积压 60 条（>50）→ 启动消费持久化队列全部补计并 ack；再刷新不重复 */
  log("FI-64");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  const r64pre = await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    await w.setTo(50000, "E2E");
    await w.setJackpot(1250000);
    localStorage.setItem("slot_seed_done", "1");
    localStorage.removeItem("slot_winledger");
    localStorage.removeItem("slot_won"); localStorage.removeItem("slot_maxwin");
    localStorage.removeItem("slot_hb_slot");
    for (var i = 0; i < 60; i++) {
      var tx = await w.bet(10);
      await w.settle(tx, 20);
    }
    var q = await w.listWinEvents(0);
    return { n: q.length, bal: w.balance(), ledger: localStorage.getItem("slot_winledger") };
  })()`);
  await navWait(SLOT, "/slot_machine.html");
  await sleep(2600);
  s = await readState();
  const q64 = await page.evaluate(`(async function(){ var w = new CasinoCore.Wallet("slot"); await w.ready; var q = await w.listWinEvents(0); return q.length; })()`);
  t("FI-64a 60 条统计积压（>50）启动后全部补计（won=1200）且队列清空",
    r64pre && r64pre.n === 60 && r64pre.bal === 50600 && r64pre.ledger === null &&
    s.won === 1200 && s.maxwin === 20 && q64 === 0,
    JSON.stringify({ pre: r64pre && { n: r64pre.n, bal: r64pre.bal }, won: s.won, maxwin: s.maxwin, q: q64 }));
  await reloadSlot(true, 1700);
  s = await readState();
  t("FI-64b 刷新后不重复计：won 仍 1200", s.won === 1200 && s.maxwin === 20,
    JSON.stringify({ won: s.won, maxwin: s.maxwin }));

  /* FI-65（R18）：无 Web Locks → 统计账本 fail-closed（返回 false，不写无锁读改写） */
  log("FI-65");
  const fi65 = await page.evaluate(`(async function(){
    localStorage.setItem("slot_winledger", JSON.stringify({ won: 100, maxwin: 100, marks: {} }));
    var _lv = navigator.locks;
    var _ok = true;
    try { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); } catch (e) { _ok = false; }
    var r = null;
    if (_ok) r = await window.__applyWinStats(50, "fi65-nolock");
    try { if (_ok) Object.defineProperty(navigator, "locks", { value: _lv, configurable: true }); } catch (e) {}
    var led = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    return { ok: _ok, r: r, won: led.won, has: !!(led.marks && led.marks["fi65-nolock"]) };
  })()`);
  t("FI-65 无 Web Locks 时 applyWinStats 返回 false 且账本不变",
    fi65 && fi65.ok === true && fi65.r === false && fi65.won === 100 && fi65.has === false,
    JSON.stringify(fi65));

  /* FI-67c（R19）：页面收到 slotBet 失败对象（旧 legacy 形状）不得启动旋转/记中奖统计 */
  log("FI-67c");
  const fi67c = await page.evaluate(`(async function(){
    var WP = CasinoCore.Wallet.prototype;
    var orig = WP.slotBet;
    var before = {
      credits: localStorage.getItem("slot_credits"),
      won: localStorage.getItem("slot_won"),
      led: localStorage.getItem("slot_winledger")
    };
    WP.slotBet = function(){ return Promise.resolve({ ok:false, already:"persist_failed", balance: 0 }); };
    try {
      var btn = document.getElementById("spinBtn");
      var wasDisabled = btn.disabled;
      btn.click();
      await new Promise(function(r){ setTimeout(r, 350); });
      return { wasDisabled: wasDisabled, disabledAfter: btn.disabled,
               creditsBefore: before.credits, creditsAfter: localStorage.getItem("slot_credits"),
               wonBefore: before.won, wonAfter: localStorage.getItem("slot_won"),
               ledBefore: before.led, ledAfter: localStorage.getItem("slot_winledger") };
    } finally { WP.slotBet = orig; }
  })()`);
  t("FI-67c slotBet 返回失败对象时不启动旋转、余额/中奖统计不变",
    fi67c && fi67c.wasDisabled === false && fi67c.disabledAfter === false &&
    fi67c.creditsAfter === fi67c.creditsBefore && fi67c.wonAfter === fi67c.wonBefore &&
    fi67c.ledAfter === fi67c.ledBefore, JSON.stringify(fi67c));

  /* FI-66（R18）：两个真实页面并发执行 legacy 资金操作 → Web Locks 互斥，余额/流水守恒 */
  log("FI-66");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await page.evaluate(`(function(){
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_wallet_state", JSON.stringify({
      v: 2, credits: 10000, card: 0, journal: [], settlements: {}, jackpot: 1250000, jpepoch: 1 }));
    localStorage.setItem("slot_credits", "10000");
    localStorage.setItem("slot_seed_done", "1");
    return true;
  })()`);
  const t66 = await fetch(`http://127.0.0.1:${DBG}/json/new?${encodeURIComponent(HARNESS)}`, { method: "PUT" }).then(r => r.json());
  const tabB66 = makeConn(t66.webSocketDebuggerUrl);
  await tabB66.ready;
  conns.push(tabB66);
  await tabB66.send("Runtime.enable");
  await tabB66.send("Page.enable");
  await sleep(1400);
  const mkLegacy = `(async function(){
    var o = CasinoCore.IdbStore.open;
    CasinoCore.IdbStore.open = function(){ return Promise.reject(new Error("IDB down for FI-66")); };
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    CasinoCore.IdbStore.open = o;
    window.__wl66 = w;
    return w.backend;
  })()`;
  const bA66 = await page.evaluate(mkLegacy);
  const bB66 = await tabB66.evaluate(mkLegacy);
  const fire66 = `(async function(){
    var ps = [];
    for (var i = 0; i < 5; i++) ps.push(window.__wl66.bet(100));
    var arr = await Promise.all(ps);
    return arr.map(function(t){ return t && t.id; });
  })()`;
  const [idsA66, idsB66] = await Promise.all([page.evaluate(fire66), tabB66.evaluate(fire66)]);
  /* 跨进程 localStorage 可见性按写入顺序最终传播：等待两页状态与镜像收敛（真实不一致不会收敛） */
  const read66 = `(function(){
    var st = JSON.parse(localStorage.getItem("slot_wallet_state") || "{}");
    var pend = (st.journal || []).filter(function(t){ return t && t.type === "BET" && t.status === "PENDING"; });
    var uniq = {};
    pend.forEach(function(t){ uniq[t.id] = 1; });
    var chainOk = pend.every(function(t){ return +t.after === +t.before - +t.amount; });
    return { credits: st.credits, n: pend.length, uniq: Object.keys(uniq).length, bal: window.__wl66.balance(), chainOk: chainOk };
  })()`;
  let st66 = null;
  /* 收敛窗口 40×50ms=2s 在 CI 慢机上偶发不足（run #60 FI-66 假失败：10 笔下注全成功、
     10 条唯一 PENDING、chainOk，仅跨进程合并视图晚到一笔扣款 9100/10——148b893 注释
     记载的既有竞态形态）。100×120ms=12s 后 run #80 仍偶发（credits=9100 即最后一笔
     扣款视图晚到超过 12s）。改为事件驱动收敛：每轮从两个页面同时触发 storage 跨页
     同步重读（dispatchEvent storage），并把窗口放大到 200×120ms=24s。真实数据丢失
     不会收敛（链守恒断言兜底）。审计要求：单独记录同步耗时与钱包路径模式，
     以观察收敛是否只靠加长等待掩盖。 */
  const t66_start = Date.now();
  let sync66_ms = -1;
  let sync66_rounds = -1;
  for (let i66 = 0; i66 < 200; i66++) {
    st66 = await page.evaluate(read66);
    if (st66 && st66.credits === 9000 && st66.n === 10 && st66.bal === 9000 && st66.chainOk) {
      sync66_ms = Date.now() - t66_start;
      sync66_rounds = i66 + 1;   // 直接记录循环轮次（不用 ms/120 估算，循环内含页面调用耗时）
      break;
    }
    if (i66 % 10 === 5) {
      /* 从另一页写一个无关 storage 事件，促使本页 legacy 合并视图重新拉取 */
      await tabB66.evaluate(`(function(){ localStorage.setItem("slot_fi66_poke", String(Date.now())); return true; })()`).catch(() => {});
    }
    await sleep(120);
  }
  const all66 = (idsA66 || []).concat(idsB66 || []);
  t("FI-66 双页面 legacy 并发 10 次下注全部成功且余额/流水守恒（10000→9000，10 条唯一 PENDING）",
    bA66 === "legacy" && bB66 === "legacy" &&
    all66.length === 10 && all66.every(function(x){ return !!x; }) &&
    new Set(all66).size === 10 &&
    st66 && st66.credits === 9000 && st66.n === 10 && st66.uniq === 10 && st66.bal === 9000 && st66.chainOk,
    JSON.stringify({ bA: bA66, bB: bB66, ids: all66.length, st: st66 }));
  /* 审计观察项：legacy 跨页同步耗时 + 精确收敛轮次（[OBS] 标记使 ci_runner.sh 在成功时也保留） */
  log(`[OBS] FI-66 legacy 跨页同步耗时 ${sync66_ms} ms（收敛轮次 ${sync66_rounds}，backend=A/B=${bA66}/${bB66}）`);
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t66.id}`).catch(() => {});
  try { tabB66.ws.close(); } catch {}
  await sleep(300);

  /* FI-70（R19）：两个页面 legacy 初始化——旧页缓存 _st 后另一页下注，再 ensureJackpot 不得覆盖新状态 */
  log("FI-70");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await page.evaluate(`(function(){
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_wallet_state", JSON.stringify({
      v: 2, credits: 10000, card: 0, journal: [], settlements: {}, jpepoch: 1 }));
    localStorage.setItem("slot_credits", "10000");
    localStorage.setItem("slot_seed_done", "1");
    localStorage.removeItem("slot_jackpot");
    localStorage.removeItem("slot_jp_epoch");
    return true;
  })()`);
  const t70 = await fetch(`http://127.0.0.1:${DBG}/json/new?${encodeURIComponent(HARNESS)}`, { method: "PUT" }).then(r => r.json());
  const tabB70 = makeConn(t70.webSocketDebuggerUrl);
  await tabB70.ready;
  conns.push(tabB70);
  await tabB70.send("Runtime.enable");
  await tabB70.send("Page.enable");
  await sleep(1400);
  const mkLegacy70 = `(async function(){
    var o = CasinoCore.IdbStore.open;
    CasinoCore.IdbStore.open = function(){ return Promise.reject(new Error("IDB down for FI-70")); };
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    CasinoCore.IdbStore.open = o;
    window.__wl70 = w;
    w._legacyEnsure();              /* 模拟旧页面已缓存 _st（credits=10000, jackpot 缺失） */
    return w.backend;
  })()`;
  const bA70 = await page.evaluate(mkLegacy70);
  const bB70 = await tabB70.evaluate(mkLegacy70);
  const sb70 = await tabB70.evaluate(`window.__wl70.slotBet(100, { jpBase:1250000, jpMax:9999999, rate:0.015 })`);
  const jp70 = await page.evaluate(`window.__wl70.ensureJackpot(1250000)`);
  const st70 = await page.evaluate(`(function(){
    var st = JSON.parse(localStorage.getItem("slot_wallet_state") || "{}");
    var pend = (st.journal || []).filter(function(t){ return t && t.type === "BET" && t.status === "PENDING"; });
    return { credits: st.credits, jackpot: st.jackpot, jep: st.jpepoch, pend: pend.length,
             bal: window.__wl70.balance(), pendKeys: Object.keys(localStorage).filter(function(k){ return k.indexOf("slot_pend_") === 0; }).length };
  })()`);
  t("FI-70 旧页 ensureJackpot 锁内重读：不覆盖另一页下注（余额 9900、奖池 1250001、1 条 PENDING）",
    bA70 === "legacy" && bB70 === "legacy" && sb70 && sb70.ok === true &&
    jp70 === 1250001 && st70 && st70.credits === 9900 && st70.jackpot === 1250001 &&
    st70.pend === 1 && st70.bal === 9900 && st70.pendKeys === 1,
    JSON.stringify({ bA: bA70, bB: bB70, jp: jp70, sb: sb70 && sb70.ok, st: st70 }));
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t70.id}`).catch(() => {});
  try { tabB70.ws.close(); } catch {}
  await sleep(300);

  /* FI-72（R19）：v3→v4 升级回填 slot 已结算注单；已统计过的不重复累计 */
  log("FI-72");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  const r72pre = await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_seed_done", "1");
    localStorage.setItem("slot_credits", "50000");
    localStorage.setItem("slot_jackpot", "1250000");
    localStorage.setItem("slot_winledger", JSON.stringify({ won: 300, maxwin: 300, marks: { "v3evt1": 300 } }));
    await new Promise(function(res, rej){
      var del = indexedDB.deleteDatabase("casino_wallet");
      del.onsuccess = function(){
        var req = indexedDB.open("casino_wallet", 3);
        req.onupgradeneeded = function(){
          var db = req.result;
          db.createObjectStore("accounts");
          db.createObjectStore("txns", { keyPath: "id" });
          db.createObjectStore("log", { autoIncrement: true });
          db.createObjectStore("rounds");
          db.createObjectStore("settlements");
          var tx = req.transaction;
          tx.objectStore("accounts").put(50000, "credits");
          tx.objectStore("accounts").put(1, "seq");
          tx.objectStore("txns").put({ id:"v3evt1", game:"slot", type:"BET", amount:100, status:"SETTLED", payout:300, t:1000, closedAt:1000 });
          tx.objectStore("txns").put({ id:"v3evt2", game:"slot", type:"BET", amount:100, status:"SETTLED", payout:500, t:2000, closedAt:2000 });
          tx.objectStore("txns").put({ id:"v3dice", game:"dice", type:"BET", amount:100, status:"SETTLED", payout:700, t:3000, closedAt:3000 });
        };
        req.onsuccess = function(){ req.result.close(); res(true); };
        req.onerror = function(){ rej(req.error); };
      };
      del.onerror = function(){ rej(del.error); };
    });
    return true;
  })()`);
  await navWait(SLOT, "/slot_machine.html");
  await sleep(2200);
  s = await readState();
  const q72 = await page.evaluate(`(async function(){ var w = new CasinoCore.Wallet("slot"); await w.ready; var q = await w.listWinEvents(0); return q.length; })()`);
  t("FI-72 v3→v4 升级回填：仅补计未统计的 v3evt2（won 300+500=800），已统计 v3evt1 不重复，dice 不入队",
    r72pre === true && s.won === 800 && s.maxwin === 500 && q72 === 0,
    JSON.stringify({ won: s.won, maxwin: s.maxwin, q: q72 }));

  /* FI-73a（R20）：随机源失败且 slotRefund 失败时，不得用通用退款兜底（积分退了奖池没退） */
  log("FI-73a");
  const fi73a = await page.evaluate(`(async function(){
    var WP = CasinoCore.Wallet.prototype;
    var origRefund = WP.slotRefund, origRefundTx = WP.refundTx, origRefundById = WP.refundById;
    var calls = { slotRefund: 0, refundTx: 0, refundById: 0 };
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    var beforeJp = await w.jackpot();
    var beforeCredits = w.balance();
    var beforeWon = localStorage.getItem("slot_won");
    var origFetch = window.fetch;
    window.fetch = function(u, o){
      var _u = String(u);
      if (_u.indexOf("/status") >= 0) {
        return Promise.resolve(new Response(JSON.stringify({ buffered: 2, reconnects: 0, mode: "offline", ok: true, strict: false }),
          { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (_u.indexOf("/rnd") >= 0) return Promise.reject(new Error("FI-73a rnd down"));
      return origFetch(u, o);
    };
    WP.slotRefund = function(){ calls.slotRefund++; return Promise.resolve(null); };
    WP.refundTx = function(){ calls.refundTx++; return Promise.resolve({ ok: true, balance: 999999, txnId: "x" }); };
    WP.refundById = function(){ calls.refundById++; return Promise.resolve(999999); };
    try {
      document.getElementById("spinBtn").click();
      await new Promise(function(r){ setTimeout(r, 1400); });
    } finally {
      WP.slotRefund = origRefund; WP.refundTx = origRefundTx; WP.refundById = origRefundById;
      window.fetch = origFetch;
    }
    var afterJp = await w.jackpot();
    var store = await CasinoCore.IdbStore.open();
    var txns = await new Promise(function(res){
      var tx = store.db.transaction(["txns"], "readonly");
      tx.objectStore("txns").getAll().onsuccess = function(e){ res(e.target.result || []); };
    });
    var pendBet = txns.filter(function(t){ return t && t.game === "slot" && t.status === "PENDING"; }).length;
    var out = { calls: calls, beforeJp: beforeJp, afterJp: afterJp, beforeCredits: beforeCredits,
                bal: w.balance(), mirror: localStorage.getItem("slot_credits"), pendBet: pendBet,
                wonBefore: beforeWon, wonAfter: localStorage.getItem("slot_won") };
    try { await w.recoverTx({ game: "slot", minAgeMs: 0 }); } catch(e){}
    return out;
  })()`);
  t("FI-73a slotRefund 失败不走通用退款兜底：不调用 refundTx/refundById，PENDING 保留、奖池账本未被假回滚",
    fi73a && fi73a.calls.slotRefund === 1 && fi73a.calls.refundTx === 0 && fi73a.calls.refundById === 0 &&
    fi73a.pendBet === 1 && fi73a.afterJp >= fi73a.beforeJp &&
    fi73a.bal < fi73a.beforeCredits && String(fi73a.bal) === fi73a.mirror &&
    fi73a.wonAfter === fi73a.wonBefore,
    JSON.stringify(fi73a));

  /* FI-73c（R20）：v3 旧连接占库阻塞 v4 升级 → 新页钱包 blocked（不回退 legacy），旧连接关闭后可升级成功 */
  log("FI-73c");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await page.evaluate(`(async function(){
    await CasinoCore.IdbStore._resetForTest();
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_seed_done", "1");
    localStorage.setItem("slot_credits", "7777");
    await new Promise(function(res, rej){
      var req = indexedDB.open("casino_wallet", 3);
      req.onupgradeneeded = function(){
        var db = req.result;
        db.createObjectStore("accounts");
        db.createObjectStore("txns", { keyPath: "id" });
        db.createObjectStore("log", { autoIncrement: true });
        db.createObjectStore("rounds");
        db.createObjectStore("settlements");
        req.transaction.objectStore("accounts").put(7777, "credits");
      };
      req.onsuccess = function(){ window.__v3db = req.result; res(true); };
      req.onerror = function(){ rej(req.error); };
    });
    return true;
  })()`);
  const t73c = await fetch(`http://127.0.0.1:${DBG}/json/new?${encodeURIComponent(HARNESS)}`, { method: "PUT" }).then(r => r.json());
  const tabB73 = makeConn(t73c.webSocketDebuggerUrl);
  await tabB73.ready;
  conns.push(tabB73);
  await tabB73.send("Runtime.enable");
  await tabB73.send("Page.enable");
  await sleep(1400);
  const b73 = await tabB73.evaluate(`(async function(){
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    var betRes = await w.bet(100);
    return { backend: w.backend, bet: betRes,
             state: localStorage.getItem("slot_wallet_state"),
             credits: localStorage.getItem("slot_credits"),
             pend: Object.keys(localStorage).filter(function(k){ return k.indexOf("slot_pend_") === 0; }).length };
  })()`);
  await page.evaluate(`(function(){ try { window.__v3db.close(); } catch(e){} window.__v3db = null; return true; })()`);
  await sleep(600);
  const b73b = await tabB73.evaluate(`(async function(){
    var w2 = new CasinoCore.Wallet("slot"); await w2.ready;
    return { backend: w2.backend, bal: w2.balance() };
  })()`);
  t("FI-73c 升级阻塞时新页钱包 blocked 且不写 legacy；旧连接关闭后重试升级为 idb",
    b73 && b73.backend === "blocked" && b73.bet === null &&
    b73.state === null && b73.credits === "7777" && b73.pend === 0 &&
    b73b && b73b.backend === "idb" && b73b.bal === 7777,
    JSON.stringify({ blocked: b73, after: b73b }));
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t73c.id}`).catch(() => {});
  try { tabB73.ws.close(); } catch {}
  await sleep(300);

  /* FI-74（R20）：无 Web Locks + 无 IndexedDB 的页面启动 → 非资金 UI 仍完成初始化，钱包只读并提示 */
  log("FI-74");
  await navWait(HARNESS, "/tools/verify/e2e_harness.html");
  await page.evaluate(`(function(){
    Object.keys(localStorage).forEach(function(k){ localStorage.removeItem(k); });
    localStorage.setItem("slot_seed_done", "1");
    localStorage.setItem("slot_credits", "5000");
    localStorage.setItem("slot_jackpot", "1250000");
    return true;
  })()`);
  const sc74 = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(function(){ try { Object.defineProperty(window, "indexedDB", { value: undefined, configurable: true }); } catch(e){} try { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); } catch(e){} })();`
  });
  await navWait(SLOT, "/slot_machine.html");
  await sleep(1600);
  const fi74 = await page.evaluate(`(async function(){
    var banner = document.getElementById("walletReadOnlyBanner");
    var spin = document.getElementById("spinBtn");
    var c0 = localStorage.getItem("slot_credits");
    var st0 = localStorage.getItem("slot_wallet_state");
    if (spin) spin.click();
    await new Promise(function(r){ setTimeout(r, 300); });
    return { banner: !!banner, text: banner ? banner.textContent : "",
             spinDisabled: !!(spin && spin.disabled),
             creditsBefore: c0, creditsAfter: localStorage.getItem("slot_credits"),
             stateBefore: st0, stateAfter: localStorage.getItem("slot_wallet_state"),
             pageReady: typeof window.__applyWinStats === "function",
             hud: !!document.getElementById("credits") };
  })()`);
  t("FI-74 无 Web Locks/IDB 启动：页面完整初始化并显示只读提示，资金入口禁用且不写账本",
    fi74 && fi74.banner === true && /Wallet unavailable/.test(fi74.text) &&
    fi74.spinDisabled === true && fi74.pageReady === true && fi74.hud === true &&
    fi74.creditsAfter === fi74.creditsBefore && fi74.stateAfter === fi74.stateBefore,
    JSON.stringify(fi74));
  await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: sc74.identifier }).catch(() => {});

  /* FI-77（R23）：slot_winledger.marks 分段压缩——热表有界、旧标记入段仍幂等、待处理队列 id 钉住 */
  log("FI-77");
  await navWait(SLOT, "/slot_machine.html");
  await sleep(1300);
  const fi77 = await page.evaluate(`(async function(){
    var marks = { "pinEvt": 77 };
    for (var i = 0; i < 700; i++) marks["ev" + i] = 1;
    localStorage.setItem("slot_winledger", JSON.stringify({ won: 777, maxwin: 77, marks: marks }));
    var st = await CasinoCore.IdbStore.open();
    await new Promise(function(res, rej){
      var tx = st.db.transaction(["winEvents"], "readwrite");
      tx.objectStore("winEvents").put({ id: "pinEvt", game: "slot", amount: 77, t: 1 });
      tx.oncomplete = function(){ res(true); };
      tx.onerror = function(){ rej(tx.error); };
    });
    var cr = await window.__compactWinLedger({ hotMax: 100, segSize: 50, segMax: 2 });
    var led = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    var segKeys = Object.keys(localStorage).filter(function(k){ return k.indexOf("slot_winledger_seg_") === 0; });
    var segIds = [];
    segKeys.forEach(function(k){ try { segIds = segIds.concat(JSON.parse(localStorage.getItem(k)) || []); } catch(e){} });
    var wonBefore = led.won;
    var rArch = await window.__applyWinStats(999, "ev520");
    var wonAfterArch = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var rPin = await window.__applyWinStats(999, "pinEvt");
    var wonAfterPin = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var rNew = await window.__applyWinStats(25, "evNew77");
    var ledEnd = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    return { cr: cr, hotCount: Object.keys(led.marks || {}).length,
             hasPin: !!(led.marks && led.marks.pinEvt),
             segKeys: segKeys.length, segCount: segIds.length,
             segHasArch: segIds.indexOf("ev520") >= 0, segHasPin: segIds.indexOf("pinEvt") >= 0,
             wonBefore: wonBefore, rArch: rArch, wonAfterArch: wonAfterArch,
             rPin: rPin, wonAfterPin: wonAfterPin, rNew: rNew,
             wonEnd: ledEnd.won, marksEnd: Object.keys(ledEnd.marks || {}).length };
  })()`);
  t("FI-77a marks 分段压缩：热表 101（含钉住的 pinEvt）、2 段 100 条、淘汰 500；归档/钉住 id 幂等、新事件正常累计",
    fi77 && fi77.cr && fi77.cr.ok === true && fi77.cr.hot === 101 && fi77.cr.archived === 100 &&
    fi77.cr.dropped === 500 && fi77.cr.segments === 2 &&
    fi77.hotCount === 101 && fi77.hasPin === true &&
    fi77.segKeys === 2 && fi77.segCount === 100 &&
    fi77.segHasArch === true && fi77.segHasPin === false &&
    fi77.rArch === true && fi77.wonAfterArch === 777 &&
    fi77.rPin === true && fi77.wonAfterPin === 777 &&
    fi77.rNew === true && fi77.wonEnd === 802 && fi77.marksEnd === 102,
    JSON.stringify(fi77));
  await reloadSlot(true, 1700);
  const fi77b = await page.evaluate(`(async function(){
    var wonBefore = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var rArch = await window.__applyWinStats(999, "ev520");
    var rPin = await window.__applyWinStats(999, "pinEvt");
    var led = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    var q = await w.listWinEvents(0);
    return { wonBefore: wonBefore, rArch: rArch, rPin: rPin, wonAfter: led.won, qLen: q.length };
  })()`);
  t("FI-77b 刷新后压缩段仍参与幂等（ev520 不重复），启动消费 pinEvt 并 ack 后不重复累计",
    fi77b && fi77b.wonBefore === 802 && fi77b.rArch === true && fi77b.rPin === true &&
    fi77b.wonAfter === 802 && fi77b.qLen === 0,
    JSON.stringify(fi77b));

  /* FI-77c（R24）：超过 2500 个事件后，最老压缩段被淘汰的 ID 仍由 IDB 永久回执精确判重 */
  log("FI-77c");
  const fi77c = await page.evaluate(`(async function(){
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    Object.keys(localStorage).filter(function(k){ return k.indexOf("slot_winledger_seg_") === 0; })
      .forEach(function(k){ localStorage.removeItem(k); });
    localStorage.removeItem("slot_winledger_seg_persisted");
    var marks = {}, ids = [];
    for (var i = 0; i < 3000; i++) { var id = "ev" + i; marks[id] = 1; ids.push(id); }
    localStorage.setItem("slot_winledger", JSON.stringify({ won: 3000, maxwin: 1, marks: marks }));
    var putOk = await w.putWinMarks(ids);
    var cr = await window.__compactWinLedger();
    var led0 = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    var segKeys = Object.keys(localStorage).filter(function(k){ return k.indexOf("slot_winledger_seg_") === 0; });
    var r0 = await window.__applyWinStats(500, "ev0");
    var wonAfter0 = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var rSeg = await window.__applyWinStats(500, "ev1200");
    var wonAfterSeg = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var rHot = await window.__applyWinStats(500, "ev2900");
    var wonAfterHot = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var rNew = await window.__applyWinStats(5, "evNew77c");
    var ledEnd = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    return { putOk: putOk, cr: cr, segKeys: segKeys.length,
             hot0: Object.keys(led0.marks || {}).length,
             hasEv0Hot: !!(led0.marks && led0.marks.ev0),
             r0: r0, wonAfter0: wonAfter0, rSeg: rSeg, wonAfterSeg: wonAfterSeg,
             rHot: rHot, wonAfterHot: wonAfterHot, rNew: rNew,
             wonEnd: ledEnd.won, hasNew: !!(ledEnd.marks && ledEnd.marks.evNew77c) };
  })()`);
  t("FI-77c 3000 事件压缩后淘汰最老段 500 条；重放被淘汰 ev0 仍幂等（won 保持 3000），新事件正常累计 3005",
    fi77c && fi77c.putOk === true && fi77c.cr && fi77c.cr.ok === true &&
    fi77c.cr.persisted === true && fi77c.cr.hot === 500 && fi77c.cr.archived === 2000 &&
    fi77c.cr.dropped === 500 && fi77c.cr.segments === 4 && fi77c.segKeys === 4 &&
    fi77c.hot0 === 500 && fi77c.hasEv0Hot === false &&
    fi77c.r0 === true && fi77c.wonAfter0 === 3000 &&
    fi77c.rSeg === true && fi77c.wonAfterSeg === 3000 &&
    fi77c.rHot === true && fi77c.wonAfterHot === 3000 &&
    fi77c.rNew === true && fi77c.wonEnd === 3005 && fi77c.hasNew === true,
    JSON.stringify(fi77c));
  await reloadSlot(true, 1700);
  const fi77d = await page.evaluate(`(async function(){
    var wonBefore = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var r0 = await window.__applyWinStats(500, "ev0");
    var led = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    return { wonBefore: wonBefore, r0: r0, wonAfter: led.won };
  })()`);
  t("FI-77d 刷新后被淘汰的 ev0 仍由 IDB 回执判重（won 保持 3005）",
    fi77d && fi77d.wonBefore === 3005 && fi77d.r0 === true && fi77d.wonAfter === 3005,
    JSON.stringify(fi77d));

  /* FI-81d（R27）：永久中奖回执查询失败（unavailable）时 fail-closed——不累计、不写 mark、返回 false */
  log("FI-81d");
  const fi81d = await page.evaluate(`(async function(){
    var w = new CasinoCore.Wallet("slot"); await w.ready;
    var triFound = await w.hasWinMark("ev0");
    var triNone = await w.hasWinMark("no-such-ev-81d");
    var wonBefore = JSON.parse(localStorage.getItem("slot_winledger") || "{}").won;
    var WP = CasinoCore.Wallet.prototype;
    var origHas = WP.hasWinMark;
    WP.hasWinMark = function () { return Promise.resolve("unavailable"); };
    var rFail;
    try { rFail = await window.__applyWinStats(500, "ev0"); }
    finally { WP.hasWinMark = origHas; }
    var ledAfterFail = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    var rOk = await window.__applyWinStats(500, "ev0");
    var ledAfterOk = JSON.parse(localStorage.getItem("slot_winledger") || "{}");
    return { triFound: triFound, triNone: triNone, wonBefore: wonBefore,
             rFail: rFail, wonAfterFail: ledAfterFail.won,
             hasEv0AfterFail: !!(ledAfterFail.marks && ledAfterFail.marks.ev0),
             rOk: rOk, wonAfterOk: ledAfterOk.won,
             hasEv0AfterOk: !!(ledAfterOk.marks && ledAfterOk.marks.ev0) };
  })()`);
  t("FI-81d winMarks 三态：found/not_found 准确；查询 unavailable 时 applyWinStats 返回 false、不累计、不写 mark",
    fi81d && fi81d.triFound === "found" && fi81d.triNone === "not_found" &&
    fi81d.wonBefore === 3005 && fi81d.rFail === false &&
    fi81d.wonAfterFail === 3005 && fi81d.hasEv0AfterFail === false &&
    fi81d.rOk === true && fi81d.wonAfterOk === 3005 && fi81d.hasEv0AfterOk === false,
    JSON.stringify(fi81d));

  /* FI-24：__jackpot.payout 认领失败（epoch_stale）时不得通过 adjust 派发整池 */
  log("FI-24");
  await navSlot(1200);
  const fi24 = await page.evaluate(`(async function(){
    var st = await CasinoCore.IdbStore.open();
    var proto = Object.getPrototypeOf(st);
    var orig = proto.slotSettle;
    proto.slotSettle = function () { return Promise.resolve({ ok:false, already:"epoch_stale",
                                    balance:0, jackpot:1250000 }); };
    try {
      var before = Number(localStorage.getItem("slot_credits") || 0);
      var paid = await window.__jackpot.payout();
      var after = Number(localStorage.getItem("slot_credits") || 0);
      return { paid: paid, before: before, after: after };
    } finally { proto.slotSettle = orig; }
  })()`);
  t("FI-24c 调试认领失败不派奖（余额不变）",
    fi24 && fi24.after === fi24.before && fi24.paid > 0, JSON.stringify(fi24));

  /* FI-35（R13）：同页双击——普通下注异步等待期间只允许一次下注成功；完成后锁释放可再转 */
  log("FI-35");
  const fi35 = await page.evaluate(`(async function(){
    await new Promise(function(r){ setTimeout(r, 300); });
    var OrigFetch = window.fetch;
    window.fetch = function (u, o) {
      var s = String(u);
      if (s.indexOf("/status") >= 0 && s.indexOf("8790") < 0) {
        return Promise.resolve(new Response(JSON.stringify({ buffered: 2, reconnects: 0, mode: "offline", ok: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      return OrigFetch(u, o);
    };
    var WP = CasinoCore.Wallet.prototype;
    var origBet = WP.slotBet;
    var calls = 0, resolvers = [];
    WP.slotBet = function () { calls++; return new Promise(function (res) { resolvers.push(res); }); };
    try {
      var btn = document.getElementById("spinBtn");
      btn.click(); btn.click();                       /* 同步连点两次 */
      await new Promise(function (r) { setTimeout(r, 250); });
      var afterTwo = calls;
      if (resolvers.length) resolvers[0](null);       /* 结束第一注（余额不足路径）→ 释放锁 */
      await new Promise(function (r) { setTimeout(r, 300); });
      btn.click();
      await new Promise(function (r) { setTimeout(r, 250); });
      var afterThird = calls;
      if (resolvers.length > 1) resolvers[1](null);
      await new Promise(function (r) { setTimeout(r, 150); });
      return { afterTwo: afterTwo, afterThird: afterThird };
    } finally { WP.slotBet = origBet; window.fetch = OrigFetch; }
  })()`);
  t("FI-35 同页双击普通下注仅成功一次；完成后锁释放可再转",
    fi35 && fi35.afterTwo === 1 && fi35.afterThird === 2, JSON.stringify(fi35));

} catch (e) {
  t("RUNNER ERROR", false, e.message);
} finally {
  for (const c of conns) { try { c.ws.close(); } catch {} }
  edge.kill();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

let fails = 0;
const showTime = !!process.env.E2E_TIMING;
for (const it of results) {
  if (!it.ok) fails++;
  /* 耗时默认只在失败行输出（+12.3s），E2E_TIMING=1 时全量输出，便于对照慢机器时间线 */
  const tag = (showTime || !it.ok) ? ` [+${(it.ms / 1000).toFixed(1)}s]` : "";
  console.log(`${it.ok ? "OK  " : "FAIL"} ${it.name}${it.detail ? " — " + it.detail : ""}${tag}`);
}
console.log(`\n${results.length - fails} 通过, ${fails} 失败`);
process.exitCode = fails ? 1 : 0;
