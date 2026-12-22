/* =====================================================================
 *  casino core — RngAudit：统一随机消费记录 / 每手审计日志 / 状态可视化
 * ---------------------------------------------------------------------
 *  职责（低耦合，不依赖具体游戏）：
 *    1) 统一桥状态快照（mode/ok/strict/buffered/port/proto）与 strict 健康门；
 *    2) 每手随机消费记录：取了多少字节、映射结果、时间戳、桥状态、是否异常退款；
 *    3) localStorage 环形缓冲（默认保留最近 500 手），导出 JSON / CSV；
 *    4) 可选浮动状态条：源/缓冲/门闩/协议 + 导出口。
 *  导出格式与 rng_audit.py --source game 衔接：
 *    - JSON 导出含完整 entries；CSV 列含 result/detail/bytes/bridge 等；
 *    - 骰宝等整数结果的 result 列可直接作为 --source game 输入（只取 result 列）。
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var KEY = "casino_rng_audit_v1";
  var MAX = 500;
  var _status = null;
  var _widget = null;
  var _listeners = [];
  var _seq = 0;

  function num(v, d) {
    var n = Number(v);
    return isFinite(n) ? n : (d || 0);
  }
  function readAll() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }
  function writeAll(arr) {
    try { localStorage.setItem(KEY, JSON.stringify(arr)); return true; }
    catch (e) { return false; }
  }
  function notify() {
    for (var i = 0; i < _listeners.length; i++) {
      try { _listeners[i](); } catch (e) {}
    }
    refreshWidget();
  }
  function onUpdate(fn) { if (typeof fn === "function") _listeners.push(fn); }

  /* ---------------- 桥状态统一口径 ---------------- */
  function normStatus(st) {
    if (!st || typeof st !== "object") return null;
    var mode = String(st.mode || st.source || "");
    var ok = (st.ok !== false);
    return {
      mode: mode,
      ok: ok,
      strict: !!st.strict,
      buffered: num(st.buffered, 0),
      port: st.port == null ? "" : String(st.port),
      proto: st.proto == null ? "" : String(st.proto),
      err: st.err == null ? (st.last_error == null ? "" : String(st.last_error)) : String(st.err)
    };
  }
  function setStatus(st) {
    var s = normStatus(st);
    if (!s) return null;
    _status = s;
    refreshWidget();
    return s;
  }
  function getStatus() {
    if (!_status) return null;
    var s = _status;
    return { mode: s.mode, ok: s.ok, strict: s.strict, buffered: s.buffered,
             port: s.port, proto: s.proto, err: s.err };
  }
  /* strict 健康门：strict 桥只允许在线且 ok 的源；其余一律视为降级（禁止下注/拒供数）。
     页面统一调用本函数，避免五个游戏各复制一份判定口径而漂移。 */
  function strictDenied(st, selectedMode) {
    var s = normStatus(st);
    if (!s || !s.strict) return false;
    var mode = selectedMode || s.mode;
    return !(mode === "online" && s.ok);
  }

  /* ---------------- 异常退款统一分类 / 记录 ---------------- */
  function classifyError(err) {
    var msg = String((err && err.message) || err || "");
    if (/DATA:entropy bias/i.test(msg)) return "entropy_bias";
    if (/DATA:(short|bad)/i.test(msg)) return "data_bad";
    if (/settle_failed|settleFail/i.test(msg)) return "settle_failed";
    if (/SRC:|no bridge|timeout|http \d+|short|fetch|network|503|无法|不可用/i.test(msg)) return "source_unavailable";
    return "error";
  }
  /* 异常退款公共入口：生成统一 reason 并结束本手记录（资金退款仍由各游戏按自身
     wallet 语义执行，这里只统一日志/口径，不改变账本事务）。 */
  function refund(hand, err, extra) {
    var info = extra || {};
    var reason = info.reason || classifyError(err);
    var out = { refunded: true, reason: reason };
    for (var k in info) if (k !== "refunded" && k !== "reason") out[k] = info[k];
    return hand && hand.finish ? hand.finish(out) : record({
      game: info.game || "", bytes: info.bytes, result: info.result,
      detail: info.detail, refunded: true, reason: reason,
      source: info.source, bridge: info.bridge
    });
  }

  /* ---------------- 每手审计记录 ---------------- */
  function iso(t) { try { return new Date(t).toISOString(); } catch (e) { return ""; } }
  function compact(v) {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v === "string") return v.length > 300 ? v.slice(0, 300) : v;
    if (typeof v === "number" || typeof v === "boolean") return v;
    try {
      var s = JSON.stringify(v);
      if (s.length > 600) s = s.slice(0, 600);
      return JSON.parse(s);
    } catch (e) { return String(v); }
  }
  function record(entry) {
    entry = entry || {};
    var t = entry.t || Date.now();
    var st = normStatus(entry.bridge) || _status;
    var e = {
      t: t,
      iso: entry.iso || iso(t),
      game: String(entry.game || ""),
      hand_id: String(entry.hand_id || ""),
      bytes: num(entry.bytes, 0),
      fetched: num(entry.fetched, 0),
      fetches: num(entry.fetches, 0),
      source: String(entry.source || (st && st.mode) || ""),
      result: compact(entry.result),
      detail: compact(entry.detail),
      refunded: !!entry.refunded,
      reason: entry.reason ? String(entry.reason) : "",
      bridge: st
    };
    var arr = readAll();
    arr.push(e);
    if (arr.length > MAX) arr = arr.slice(arr.length - MAX);
    writeAll(arr);
    notify();
    return e;
  }
  function list() { return readAll(); }
  function count() { return readAll().length; }
  function clear() { writeAll([]); notify(); }

  /* 本手会话：start 时对 ByteQueue 取 mark，finish/refund 时结算消费字节。
     无队列（如牌靴按整靴洗牌消耗）时可显式传 bytes/detail。 */
  function makeHand(game, opts) {
    opts = opts || {};
    var q = opts.queue || null;
    var mark = (q && typeof q.mark === "function") ? q.mark() : null;
    var used = 0;
    var closed = false;
    return {
      game: game,
      finish: function (res) {
        res = res || {};
        if (closed) return null;
        closed = true;
        var s = (q && mark && typeof q.since === "function") ? q.since(mark) : null;
        return record({
          game: game,
          hand_id: res.handId || opts.handId || "",
          bytes: res.bytes != null ? res.bytes : (s ? s.bytes : used),
          fetched: res.fetched != null ? res.fetched : (s ? s.fetched : used),
          fetches: res.fetches != null ? res.fetches : (s ? s.fetches : 0),
          source: res.source || opts.source || "",
          result: res.result,
          detail: res.detail,
          refunded: !!res.refunded,
          reason: res.reason || "",
          bridge: res.bridge || (typeof opts.status === "function" ? opts.status() : null)
        });
      },
      /* 手动记入额外消耗（例如洗牌阶段临时创建的队列） */
      addBytes: function (n) { used += num(n, 0); return used; }
    };
  }

  /* ---------------- 导出 ---------------- */
  function csvCell(v) {
    if (v === null || v === undefined) return "";
    var s = typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportJSON() {
    var arr = readAll();
    return JSON.stringify({ version: 1, tool: "CasinoCore.RngAudit",
                            count: arr.length, entries: arr }, null, 2);
  }
  function exportCSV() {
    var arr = readAll();
    var head = ["t","iso","game","hand_id","bytes","fetched","fetches","source",
                "mode","strict","bridge_ok","buffered","port","proto","refunded","reason","result","detail"];
    var lines = [head.join(",")];
    for (var i = 0; i < arr.length; i++) {
      var e = arr[i], b = e.bridge || {};
      var row = [
        e.t, e.iso, e.game, e.hand_id, e.bytes, e.fetched, e.fetches, e.source,
        b.mode || "", b.strict ? 1 : 0, b.ok === false ? 0 : (b.mode ? 1 : ""),
        b.buffered == null ? "" : b.buffered, b.port || "", b.proto || "",
        e.refunded ? 1 : 0, e.reason || "", e.result == null ? "" : e.result,
        e.detail == null ? "" : e.detail
      ].map(csvCell);
      lines.push(row.join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }
  function download(fmt) {
    var isCsv = String(fmt || "json").toLowerCase() === "csv";
    var text = isCsv ? exportCSV() : exportJSON();
    var mime = isCsv ? "text/csv" : "application/json";
    var name = "rng_audit_" + new Date().toISOString().replace(/[:.]/g, "-") + (isCsv ? ".csv" : ".json");
    try {
      var blob = new Blob([text], { type: mime + ";charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click();
      setTimeout(function () {
        try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch (e) {}
      }, 200);
      return true;
    } catch (e) { return false; }
  }

  /* ---------------- 前端缓冲 / 状态可视化（轻量浮动条） ---------------- */
  var CSS = [
    ".rng-audit-bar{position:fixed;left:10px;bottom:8px;z-index:2147483000;",
    "display:flex;align-items:center;gap:6px;flex-wrap:wrap;max-width:calc(100vw - 24px);",
    "padding:4px 8px;border-radius:8px;background:rgba(18,18,22,.82);color:#e9e4d8;",
    "font:11px/1.35 system-ui,-apple-system,'Segoe UI',sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.35);",
    "backdrop-filter:blur(4px);opacity:.82}",
    ".rng-audit-bar:hover{opacity:1}",
    ".rng-audit-bar b{font-weight:600;color:#f3d98b}",
    ".rng-audit-bar .rng-dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:#888}",
    ".rng-audit-bar .rng-dot.ok{background:#4ade80}",
    ".rng-audit-bar .rng-dot.warn{background:#fbbf24}",
    ".rng-audit-bar .rng-dot.bad{background:#f87171}",
    ".rng-audit-bar button{cursor:pointer;border:1px solid rgba(255,255,255,.22);border-radius:5px;",
    "background:rgba(255,255,255,.08);color:#e9e4d8;font:11px/1.2 inherit;padding:2px 6px}",
    ".rng-audit-bar button:hover{background:rgba(255,255,255,.18)}"
  ].join("");

  function ensureStyle() {
    if (typeof document === "undefined" || document.getElementById("rngAuditStyle")) return;
    var st = document.createElement("style");
    st.id = "rngAuditStyle"; st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }
  function installWidget() {
    if (typeof document === "undefined" || _widget) return _widget;
    if (!document.body) {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", function () { installWidget(); });
      }
      return null;
    }
    ensureStyle();
    var bar = document.createElement("div");
    bar.className = "rng-audit-bar";
    bar.id = "rngAuditBar";
    bar.innerHTML =
      '<span class="rng-dot" id="rngAuditDot"></span>' +
      '<span id="rngAuditTxt">RNG 审计</span>' +
      '<span>日志 <b id="rngAuditCnt">0</b> 手</span>' +
      '<button type="button" id="rngAuditCsv">CSV</button>' +
      '<button type="button" id="rngAuditJson">JSON</button>' +
      '<button type="button" id="rngAuditClr">清空</button>';
    document.body.appendChild(bar);
    bar.querySelector("#rngAuditCsv").addEventListener("click", function () { download("csv"); });
    bar.querySelector("#rngAuditJson").addEventListener("click", function () { download("json"); });
    bar.querySelector("#rngAuditClr").addEventListener("click", function () {
      if (typeof confirm === "function" && !confirm("清空本地 RNG 审计日志？")) return;
      clear();
    });
    _widget = bar;
    refreshWidget();
    return bar;
  }
  function refreshWidget() {
    if (!_widget || typeof document === "undefined") return;
    var cnt = document.getElementById("rngAuditCnt");
    if (cnt) cnt.textContent = String(readAll().length);
    var dot = document.getElementById("rngAuditDot");
    var txt = document.getElementById("rngAuditTxt");
    if (!dot || !txt) return;
    var s = _status;
    var cls = "rng-dot", label = "未探测";
    if (s) {
      if (s.ok && (s.mode === "online" || !s.strict)) cls += " ok";
      else if (s.ok) cls += " warn";
      else cls += " bad";
      label = (s.mode === "online" ? "在线" : s.mode === "offline" ? "离线" : (s.mode || "?")) +
              " · " + (s.ok ? "就绪" : "异常") +
              " · 缓冲 " + s.buffered + "B" +
              (s.strict ? " · strict" : "") +
              (s.proto ? " · 协议 " + s.proto : "") +
              (s.port ? " · " + s.port : "");
      dot.className = cls;
    } else {
      dot.className = cls;
    }
    txt.textContent = "RNG " + label;
  }

  window.CasinoCore.RngAudit = {
    MAX: MAX,
    record: record,
    list: list,
    count: count,
    clear: clear,
    makeHand: makeHand,
    refund: refund,
    classifyError: classifyError,
    normStatus: normStatus,
    setStatus: setStatus,
    getStatus: getStatus,
    strictDenied: strictDenied,
    exportJSON: exportJSON,
    exportCSV: exportCSV,
    download: download,
    installWidget: installWidget,
    onUpdate: onUpdate,
    _KEY: KEY
  };
})();
