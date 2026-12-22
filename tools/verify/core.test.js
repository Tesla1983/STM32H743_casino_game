/* casino core 单测：node tools/verify/core.test.js
 * 注意：Node 里没有 indexedDB → Wallet 自动回退到 legacy(localStorage) 后端；
 * 钱包的 API 是异步的（返回 Promise），因此按异步断言。
 * IndexedDB 原子账本路径由浏览器测试 tools/verify/wallet_idb_smoke.mjs 覆盖。 */
"use strict";
const assert = require("assert");

/* localStorage 桩 */
function makeLS() {
  const m = new Map();
  global.localStorage = {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k),
  };
}

/* P1（R18）：Node 无 Web Locks——提供同源串行语义的最小测试桩（legacy 资金操作改为
 * 只使用 Web Locks，不可用时 fail-closed，因此测试环境需显式提供该能力）。 */
function makeLocks() {
  const queues = new Map();
  return {
    request(name, opts, fn) {
      if (typeof opts === "function") { fn = opts; opts = {}; }
      const prev = queues.get(name) || Promise.resolve();
      let release;
      const hold = new Promise(r => { release = r; });
      queues.set(name, prev.then(() => hold));
      return prev.then(() => {
        let out;
        try { out = fn(); } catch (e) { release(); throw e; }
        return Promise.resolve(out).then(v => { release(); return v; }, e => { release(); throw e; });
      });
    },
  };
}

function loadCore() {
  makeLS();
  Object.defineProperty(globalThis, "navigator", { value: { locks: makeLocks() }, configurable: true });
  global.window = global;               // core 模块挂在 window 上
  const fs = require("fs"), path = require("path");
  const dir = path.join(__dirname, "..", "..", "core");
  for (const f of ["byte_queue.js", "random.js", "seal_auth.js", "seal_segments.js", "wallet.js", "rng_audit.js"]) {
    new Function(fs.readFileSync(path.join(dir, f), "utf8")).call(global);
  }
  const eng = path.join(__dirname, "..", "..", "engines", "sicbo_engine.js");
  new Function(fs.readFileSync(eng, "utf8")).call(global);
  return global.CasinoCore;
}

/* 合成随机源：按给定 16bit 序列出数 */
function queueFrom(u16s) {
  const C = global.CasinoCore;
  const bytes = new Uint8Array(u16s.length * 2);
  u16s.forEach((v, i) => { bytes[2 * i] = v >> 8; bytes[2 * i + 1] = v & 0xff; });
  let p = 0;
  return new C.ByteQueue(async n => {
    if (p >= bytes.length) throw new Error("exhausted");
    const out = bytes.subarray(p, Math.min(bytes.length, p + n));
    p += out.length;
    return out;
  }, { minFetch: 4 });
}

const C = loadCore();
let pass = 0, fail = 0;
function t(name, ok, detail) {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  pass += ok ? 1 : 0; fail += ok ? 0 : 1;
}

(async () => {
  /* ---------- rndInt / ByteQueue（同步逻辑，与原测试一致） ---------- */
  {
    const q = queueFrom([100, 200, 300, 10]);
    assert(await C.rndInt(6, q) === 100 % 6);
    assert(await C.rndInt(6, q) === 200 % 6);
    assert((await C.rndInt(6, q)) < 6);
    t("rndInt 基本范围", true);
  }
  {
    const q = queueFrom([65535, 65535, 3]);   // k=6 时 M=65532，前两个被拒
    assert(await C.rndInt(6, q) === 3);
    t("rndInt 拒绝采样生效", true);
  }
  {
    const q = queueFrom(new Array(600).fill(65535));
    let threw = false;
    try { await C.rndInt(6, q); } catch (e) { threw = /entropy bias/.test(e.message); }
    t("rndInt 512 次上限抛 DATA:entropy bias", threw);
  }
  {
    makeLS();
    const C2 = loadCore();
    let fetches = 0;
    const q = new C2.ByteQueue(async n => { fetches++; return new Uint8Array(Math.max(n, 0)).fill(7); }, { minFetch: 64 });
    assert(await q.u16() === 0x0707);
    assert(fetches === 1);
    t("ByteQueue minFetch 生效", true);
    let threw = false;
    try { new C2.ByteQueue(); } catch (e) { threw = /fetchBytes/.test(e.message); }
    t("ByteQueue 缺来源时报错", threw);
  }

  /* ---------- Wallet 基本生命周期（legacy 回退后端） ---------- */
  {
    makeLS();
    const C3 = loadCore();
    localStorage.setItem("slot_credits", "1000");
    const w = new C3.Wallet("dice");
    t("Node 环境自动回退 legacy 后端", (await w.ready) === "legacy", "backend=" + w.backend);

    assert(await w.recover() === 0);
    const tx = await w.bet(200);
    assert(tx && tx.status === "PENDING");
    assert(w.balance() === 800);
    assert(await w.bet(5000) === null);
    assert(await w.settle(tx, 400) === 1200);
    assert(tx.status === "SETTLED");
    assert(await w.settle(tx, 400) === 1200, "重复结算幂等");
    assert(await w.refund(tx) === 1200, "已 SETTLED 拒绝退款");
    const tx2 = await w.bet(100);
    assert(await w.refund(tx2) === 1200);
    const tx3 = await w.bet(300);
    const w2 = new C3.Wallet("dice");
    assert(await w2.recover() === 1);
    assert(w2.balance() === 1200);
    const j = JSON.parse(localStorage.getItem("slot_wallet_journal"));
    assert(j.some(x => x.id === tx3.id && x.status === "REFUNDED"));
    t("Wallet 全生命周期 + 幂等 + 崩溃恢复", true);

    /* stake / closeRound / byId */
    localStorage.setItem("slot_credits", "5000");
    makeLS(); localStorage.setItem("slot_credits", "5000");
    const wC = new C3.Wallet("blackjack");
    const s1 = await wC.stake(100);
    assert(s1.status === "PENDING" && wC.balance() === 5000);
    const s2 = await wC.bet(50);
    assert(wC.balance() === 4950);
    assert((await wC.byId(s1.id)).amount === 100);
    assert((await wC.byId("nope")) === null);
    assert(await wC.closeRound([s1.id, s2.id], 220) === 5170);
    assert((await wC.byId(s1.id)).status === "SETTLED");
    assert(await wC.closeRound([s1.id, s2.id], 220) === 5170, "重复 closeRound 不加钱");
    const s3 = await wC.stake(80);
    assert(await wC.closeRound([s3.id], 0) === 5170);
    assert((await wC.byId(s3.id)).status === "SETTLED");
    t("Wallet stake/closeRound/byId（整局幂等 + 零返还关闭）", true);
  }

  /* ---------- Wallet 安全回归：recover 作用域 / 租约 / 跨实例 / 零返还 ---------- */
  {
    makeLS();
    const C5 = loadCore();
    localStorage.setItem("slot_credits", "10000");

    const wB = new C5.Wallet("baccarat");
    const txB = await wB.bet(500);
    const wD = new C5.Wallet("dice");
    assert(await wD.recover({ game: "dice" }) === 0, "dice recover 不得退 baccarat 的注");
    const jB = JSON.parse(localStorage.getItem("slot_wallet_state")).journal;  /* legacy 权威：单键状态 */
    assert(jB.find(x => x.id === txB.id).status === "PENDING");

    const wD2 = new C5.Wallet("dice");
    const txD = await wD2.bet(100);
    assert(await new C5.Wallet("dice").recover({ game: "dice", minAgeMs: 60000 }) === 0, "租约内不误退");
    const stD = JSON.parse(localStorage.getItem("slot_wallet_state"));        /* 权威键：旧三键已降级为镜像 */
    stD.journal.find(x => x.id === txD.id).t = Date.now() - 120000;
    localStorage.setItem("slot_wallet_state", JSON.stringify(stD));
    assert(await new C5.Wallet("dice").recover({ game: "dice", minAgeMs: 60000 }) === 1);
    assert(wD2.balance() === 9500);

    const wA = new C5.Wallet("holdem");
    const wB2 = new C5.Wallet("holdem");
    const txH = await wA.bet(300);
    assert((await wB2.byId(txH.id)).status === "PENDING");
    assert(await wB2.settleById(txH.id, 450) === 9650);
    assert(await wA.settle(txH, 450) === 9650, "旧对象再结算幂等");

    const wZ = new C5.Wallet("baccarat");
    const tz = await wZ.bet(200);
    await wZ.settleById(tz.id, 0);
    assert((await wZ.byId(tz.id)).status === "SETTLED");
    t("Wallet 安全回归：recover 作用域/租约、跨实例同步、零返还关闭", true);
  }

  /* ---------- Wallet 旁路原子入口（legacy 回退实现；IDB 同接口由浏览器测试覆盖） ---------- */
  {
    makeLS();
    const C6 = loadCore();
    localStorage.setItem("slot_credits", "1000");
    localStorage.setItem("slot_card", "500");
    const w = new C6.Wallet("slot");
    await w.ready;
    assert(await w.adjust(250, "JACKPOT") === 1250);
    assert(await w.adjust(-99999, "TEST") === 1250, "不足则拒绝");
    assert(await w.setTo(2000, "START") === 2000);
    const r1 = await w.transferCard("in", 300);
    assert(r1.ok && r1.credits === 1700 && r1.card === 800);
    const r2 = await w.transferCard("out");
    assert(r2.ok && r2.credits === 2500 && r2.card === 0);
    t("Wallet adjust/setTo/transferCard（legacy 实现）", true);
  }

  /* ---------- P0-1 legacy 跨游戏拒绝回归 ---------- */
  {
    makeLS();
    const C6 = loadCore();
    localStorage.setItem("slot_credits", "8000");
    const wA = new C6.Wallet("baccarat");
    const tx = await wA.bet(400);
    const wB = new C6.Wallet("holdem");
    await wB.settleById(tx.id, 9999);
    assert(wA.balance() === 7600, "跨游戏 settle 后 baccarat 余额不变");
    const e1 = await wB.byId(tx.id);
    assert(e1 && e1.status === "PENDING", "交易未被跨游戏结算");
    await wB.refundById(tx.id);
    assert(wA.balance() === 7600, "跨游戏 refund 后余额不变");
    await wB.closeRound([tx.id], 5000);
    assert(wA.balance() === 7600, "跨游戏 closeRound 后余额不变");
    /* 本游戏正常收口不受影响 */
    await wA.closeRound([tx.id], 0);
    const e2 = await wA.byId(tx.id);
    assert(e2.status === "SETTLED" && wA.balance() === 7600, "本游戏 closeRound 正常");
    t("legacy 跨游戏攻击拒绝（settle/refund/closeRound）", true);
  }

  /* ---------- P1-1 legacy roundKey 幂等 ---------- */
  {
    makeLS();
    const C7 = loadCore();
    localStorage.setItem("slot_credits", "3000");
    const wL = new C7.Wallet("holdem");
    const b1 = await wL.closeRound([], 500, "k1");
    const b2 = await wL.closeRound([], 500, "k1");
    assert(b1 === 3500 && b2 === 3500, "同 roundKey 不重复派彩");
    const b3 = await wL.closeRound([], 999);
    assert(b3 === 3500, "空 id 无 key 非零结算拒绝");
    t("legacy closeRound roundKey 幂等", true);
  }

  /* ---------- P1-2（R5）旧档 roundKey 稳定迁移：反复恢复不得重复退款 ----------
     模拟 blackjack resumeHand 的三分支：旧档缺 key 时——
       ① 有交易 id → 由首交易 id 派生确定性 key（跨恢复恒定）
       ② 无交易 id → 落盘稳定迁移 key（此处以 localStorage 存档模拟落盘）
     验收：同一份病态旧档反复恢复，退款只发生一次。 */
  {
    makeLS();
    const C8 = loadCore();
    localStorage.setItem("slot_credits", "10000");
    const wB = new C8.Wallet("blackjack");
    /* 旧档：无 key、无交易 id、需退本金 200（病态旧档） */
    function deriveKey(raw, firstTxId) {
      if (raw.roundKey) return raw.roundKey;
      return firstTxId ? ("rkt" + firstTxId)
                       : "rkm" + (raw.migKey || "");
    }
    /* 第一次恢复：生成迁移 key 并落盘（模拟 saveHand），然后 closeRound 退款 */
    var rawDoc = { txs: [] };
    if (!rawDoc.roundKey && !(rawDoc.txs && rawDoc.txs[0])) {
      rawDoc.migKey = "mig-fixed-123";
      rawDoc.roundKey = deriveKey(rawDoc, null);
      localStorage.setItem("blackjack:hand", JSON.stringify(rawDoc));   /* 落盘 */
    }
    var rk1 = deriveKey(rawDoc, null);
    var b1 = await wB.closeRound([], 200, rk1);
    assert(b1 === 10200, "首次恢复退款一次");
    /* 第二次恢复：从落盘存档读回同一 key（模拟崩溃后重入），不得再退 */
    var reloaded = JSON.parse(localStorage.getItem("blackjack:hand"));
    var rk2 = deriveKey(reloaded, null);
    assert(rk1 === rk2, "迁移 key 跨恢复稳定（不再随机生成）");
    var b2 = await wB.closeRound([], 200, rk2);
    assert(b2 === 10200, "二次恢复不重复退款");
    /* 反例：若沿用旧的"临时随机 key"，两次会不同并重复派彩 */
    var bNaive = await wB.closeRound([], 200, "rk" + Math.random());
    assert(bNaive === 10400, "（对照）随机 key 会重复派彩——说明旧实现确有窗口");
    t("P1-2 旧档 roundKey 稳定迁移（反复恢复不重复退款）", true,
      "rk1=" + rk1 + " rk2=" + rk2);
  }

  /* ---------- sicbo 引擎 ---------- */
  {
    const S = C.sicbo;
    let r = S.settleOf([1, 2, 3], { small: 10, odd: 5 });
    assert(r.sum === 6 && r.payout === 20);
    r = S.settleOf([1, 2, 3], { small: 10, even: 5 });
    assert(r.payout === 30);
    r = S.settleOf([4, 4, 4], { large: 10, even: 5, triple: 2, f4: 3 });
    assert(r.triple === true && r.payout === 2 * 31 + 3 * 4);
    assert(S.settleOf([1, 1, 2], { sum4: 1 }).payout === 51);
    assert(S.settleOf([6, 6, 5], { sum17: 1 }).payout === 51);
    assert(S.settleOf([1, 1, 3], { sum5: 1 }).payout === 31);
    assert(S.settleOf([6, 6, 4], { sum16: 1 }).payout === 31);
    assert(S.settleOf([1, 2, 3], {}).payout === 0);
    t("sicbo 引擎赔率边界（含和4/17=50、和5/16=30）", true);
  }


  /* ---------- 统一随机消费审计（core/rng_audit.js + ByteQueue 计数） ---------- */
  {
    const A = C.RngAudit;
    assert(A && typeof A.makeHand === "function", "RngAudit 已加载");
    localStorage.removeItem(A._KEY);
    assert(A.count() === 0, "初始日志为空");
    A.setStatus({ mode: "online", ok: true, buffered: 512, port: "H743:COM9", proto: "1.1", strict: true });
    assert(A.strictDenied({ mode: "online", ok: true, strict: true }, "online") === false, "strict 在线健康放行");
    assert(A.strictDenied({ mode: "offline", ok: true, strict: true }, "offline") === true, "strict 离线拒绝");
    assert(A.strictDenied({ mode: "online", ok: false, strict: true }, "online") === true, "strict 板子不健康拒绝");
    assert(A.strictDenied({ mode: "offline", ok: true, strict: false }, "offline") === false, "非 strict 不拦");
    assert(A.classifyError(new Error("DATA:entropy bias")) === "entropy_bias", "退款分类 bias");
    assert(A.classifyError(new Error("SRC:no bridge")) === "source_unavailable", "退款分类源不可用");
    assert(A.classifyError(new Error("settle_failed:x")) === "settle_failed", "退款分类结算失败");

    /* ByteQueue 计数 + makeHand 按消费字节记账（不是按预取批量） */
    let qs = queueFrom([1, 2, 3, 4]);
    const h1 = A.makeHand("dice", { queue: qs, handId: "t1", status: () => A.getStatus() });
    await (async () => {
      const a = await qs.u16(), b = await qs.u16(), c = await qs.u16();
      assert(a === 1 && b === 2 && c === 3, "队列取样正确");
      const e = h1.finish({ result: a + b + c, detail: { dice: [a, b, c] } });
      assert(e.game === "dice" && e.bytes === 6 && e.fetched === 8, "本手消费 6B / 预取 8B 分开记");
      assert(e.result === 6 && e.detail.dice.length === 3 && e.bridge && e.bridge.buffered === 512,
        "结果/明细/桥状态入账");
      assert(e.source === "online" && e.refunded === false && e.iso, "来源/退款/时间");

      /* 异常退款公共入口：统一 reason + refunded 标记 */
      const h2 = A.makeHand("dice", { queue: qs, handId: "t2" });
      const e2 = A.refund(h2, new Error("DATA:entropy bias"), { detail: { note: "bias" } });
      assert(e2.refunded === true && e2.reason === "entropy_bias" && e2.bytes === 0, "异常退款公共化记录");
      assert(A.refund(h2, new Error("x")) === null, "同一手重复 finish 幂等（不重复写）");

      /* JSON / CSV 导出包含关键字段，CSV 可转义逗号与引号 */
      A.record({ game: "test", result: "a,b\"c", bytes: 2, detail: { k: "v" } });
      const js = JSON.parse(A.exportJSON());
      assert(js.count === 3 && js.entries.length === 3, "JSON 导出条数");
      const csv = A.exportCSV();
      assert(csv.split("\r\n")[0].includes("result") && csv.includes('"a,b""c"'), "CSV 表头与转义");
      assert(!csv.includes("undefined"), "CSV 不出现 undefined");

      /* 环形缓冲只保留最近 MAX 条 */
      localStorage.removeItem(A._KEY);
      for (let i = 0; i < A.MAX + 5; i++) A.record({ game: "cap", result: i });
      assert(A.count() === A.MAX && A.list()[0].result === 5, "日志环形缓冲保留最近 MAX 条");
      A.clear();
      assert(A.count() === 0, "清空日志");
      t("RngAudit 统一随机消费记录 / 异常退款 / 导出 / 环形缓冲", true);
    })();
  }

  console.log(`\n${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("SUITE ERROR:", e); process.exit(1); });
