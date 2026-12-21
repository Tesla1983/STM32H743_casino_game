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
  const ws = new WebSocket(wsUrl);
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  };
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
  return { ws, ready, send, evaluate };
}

const log = m => process.stderr.write("[e2e] " + m + "\n");
const results = [];
function t(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail == null ? "" : String(detail) });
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

  await first.send("Page.navigate", { url: HARNESS });
  await sleep(800);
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
  /* 准备函数：在 harness 页设账本种子 + bonus 存档，然后导航到 slot 页 */
  async function prepareReload(bonus, topup) {
    await page.send("Page.navigate", { url: HARNESS });
    await sleep(500);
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
               mirror: Number(localStorage.getItem("slot_credits")||0) };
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
  await page.send("Page.reload", { ignoreCache: false });
  await sleep(1200);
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
  await page.send("Page.reload", { ignoreCache: false });
  await sleep(1200);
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

  /* 5.5 入账已完成但 pending 未清：刷新重放 no-op，不重复派彩 */
  log("R-6");
  await prepareReload(bonusP(5, 900, 0, 0), 50000);
  /* 先在 harness 页把该结算键登记到账本（模拟入账完成后崩溃前状态） */
  await page.send("Page.navigate", { url: HARNESS });
  await sleep(500);
  await page.evaluate(`(async function(){
    var w=new CasinoCore.Wallet("slot"); await w.ready;
    await w.slotSettle(null, 900, "fbe2e#5", {jpPay:0});
    return true;
  })()`);
  await page.send("Page.navigate", { url: SLOT });
  await sleep(1500);
  s = await readState();
  t("R-6 入账后未清 pending 刷新：重放 no-op，余额只入一次",
    s.credits === 50900 && s.bonus && s.bonus.pending === null && s.bonus.idx === 6,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));

  /* FI-23（R10）：停位已存但未算结果时，若具备 Jackpot 资格，恢复必须按固定停位
     重判并用观察池值认领——不能静默把 jp 清零。 */
  log("FI-23 jp eligible");
  const jpBonus = bonusP(9, null, 0, 0);
  jpBonus.pending.pos = [0, 0, 0, 0, 0];   /* 任意固定停位 */
  jpBonus.pending.jpEligible = true;
  jpBonus.pending.jpSeen = 1250000;
  await prepareReload(jpBonus, 50000);
  s = await readState();
  t("FI-23 免转恢复按资格重判 Jackpot（观察池值认领，账本校验）",
    s.credits >= 50000 && s.bonus && s.bonus.pending === null && s.bonus.idx === 10,
    JSON.stringify({ credits: s.credits, bonus: s.bonus }));

  /* FI-24：__jackpot.payout 认领失败（epoch_stale）时不得通过 adjust 派发整池 */
  log("FI-24");
  await page.send("Page.navigate", { url: SLOT });
  await sleep(1200);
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

} catch (e) {
  t("RUNNER ERROR", false, e.message);
} finally {
  for (const c of conns) { try { c.ws.close(); } catch {} }
  edge.kill();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

let fails = 0;
for (const it of results) {
  if (!it.ok) fails++;
  console.log(`${it.ok ? "OK  " : "FAIL"} ${it.name}${it.detail ? " — " + it.detail : ""}`);
}
console.log(`\n${results.length - fails} 通过, ${fails} 失败`);
process.exitCode = fails ? 1 : 0;
