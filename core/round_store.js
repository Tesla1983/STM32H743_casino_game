/* =====================================================================
 * casino core — RoundStore：牌局存档双写（IDB 权威备份 + localStorage 镜像）
 * ---------------------------------------------------------------------
 * 阶段4 架构收敛：此前 roundPersist/roundClear/roundMerge 在
 * baccarat / blackjack / texas_holdem 三页各复制一份（典型复制漂移），
 * 统一收敛到这里。语义：
 *   - persist：镜像同步写（恢复主源，同步、必达）+ IDB rounds 后台写
 *     （权威备份）；doc.t 时间戳 + doc.rev 单调版本供启动合并取新者。
 *   - clear：**先写 IDB 墓碑并等待事务提交，再清镜像**（P1-4/R5）。
 *   - merge：启动恢复前调用——IDB 与镜像按 rev（退化到 t）取更新者回写镜像；
 *     镜像有而 IDB 无（首次升级）自动迁入 IDB。
 * 纯函数、无页面依赖；IDB 不可用时静默降级为仅镜像（与旧行为一致）。
 *
 * P1-4（R5）修复要点：
 *   - 旧实现 clear() 里 IDB 墓碑是 fire-and-forget，紧接 ldel(key) 立即执行；
 *     IDB 墓碑未提交就崩溃 → merge 见镜像已删、IDB 旧档仍在 → 旧牌局复活。
 *     现在 clear() 返回 Promise，await 墓碑事务 oncomplete 后才删镜像。
 *   - 单一 Date.now() 同一毫秒内两次保存无法定序；引入单调递增 rev。
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  function lstr(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function lset(key, v) {
    try { localStorage.setItem(key, v); } catch (e) {}
  }
  function ldel(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }
  function store() {
    if (window.CasinoCore && CasinoCore.IdbStore) {
      try { return CasinoCore.IdbStore.open(); } catch (e) {}
    }
    return null;
  }

  /* P1-4（R5）：单调递增版本号——同一页面实例内保证严格递增，
     跨标签页以 Date.now()*1000 为基（约 A.D. 后可忽略的千分之一毫秒刻度），
     取 max(last+1, base)，避免同毫秒两次保存无法定序。 */
  var _lastRev = 0;
  function nextRev() {
    var base = Date.now() * 1000;
    if (base <= _lastRev) base = _lastRev + 1;
    _lastRev = base;
    return base;
  }
  function obsRev(r) { if (r && r > _lastRev) _lastRev = r; }
  /* 取文档版本：优先 rev，退化到 t（旧档无 rev 时用 t*1000 对齐量级） */
  function verOf(doc) {
    if (!doc) return 0;
    if (typeof doc.rev === "number" && doc.rev > 0) return doc.rev;
    return (doc.t || 0) * 1000;
  }

  /* 保存牌局存档：doc 被打上 t 时间戳与单调 rev。IDB 写失败显式告警（不静默吞）。
     返回 Promise（镜像写是同步的，Promise 主要表示 IDB 备份完成）——调用方按需 await。 */
  function persist(game, key, doc) {
    var rev = nextRev();
    doc.t = Date.now();
    doc.rev = rev;
    lset(key, JSON.stringify(doc));
    var st = store();
    if (!st) return Promise.resolve(true);
    return st.then(function (s) { return s.saveRound(game, doc); })
      .catch(function (e) {
        if (console && console.warn) console.warn("[roundstore] IDB 存档写入失败:", e);
        return false;
      });
  }

  /* 清除牌局存档（手局结束/作废）——P1-4（R5）：严格先后提交。
     先写 IDB 墓碑并**等待事务 oncomplete**，成功后才删 localStorage 镜像。
     崩溃窗口只剩「IDB 有墓碑、镜像残留」→ merge 识别 closed 清镜像；
     绝不会出现「镜像先删、IDB 旧档复活」。返回 Promise 供调用方 await。 */
  function clear(game, key) {
    var tomb = { closed: true, t: Date.now(), rev: nextRev() };
    var st = store();
    if (!st) { ldel(key); return Promise.resolve(true); }
    return st.then(function (s) {
      return s.saveRound(game, tomb).then(function () {
        ldel(key);                       /* 墓碑已提交，删镜像才安全 */
        return true;
      });
    }).catch(function (e) {
      /* 墓碑写失败：保守起见仍清镜像（否则半截状态更糟），但显式告警 */
      if (console && console.warn) console.warn("[roundstore] 墓碑写入失败:", e);
      ldel(key);
      return false;
    });
  }

  /* 启动合并：IDB 与镜像按 rev（退化到 t）取更新者；closed 墓碑永远不复活旧牌局；
     镜像比 IDB 新时反向回写 IDB（备份不落后）。 */
  function merge(game, key) {
    var st = store();
    if (!st) return Promise.resolve(null);
    return st.then(function (s) {
      return s.loadRound(game).then(function (idb) {
        var m = null;
        try { m = JSON.parse(lstr(key)); } catch (e) {}
        var idbDoc = idb && idb.doc;
        obsRev(idbDoc && idbDoc.rev);
        obsRev(m && m.rev);
        var mv = verOf(m), iv = verOf(idbDoc);
        if (idbDoc && idbDoc.closed) {
          ldel(key);                                 /* 已关闭的牌局：清镜像，不复活 */
        } else if (idbDoc && iv > mv) {
          lset(key, JSON.stringify(idbDoc));         /* IDB 更新：镜像找回 */
        } else if (m && !idbDoc) {
          s.saveRound(game, m).catch(function () {}); /* 首次升级：镜像迁入 IDB */
        } else if (m && idbDoc && mv > iv && !idbDoc.closed) {
          s.saveRound(game, m).catch(function () {}); /* 镜像更新：反向回写 IDB */
        }
        return null;
      });
    }).catch(function () { return null; });
  }

  CasinoCore.RoundStore = { persist: persist, clear: clear, merge: merge };
})();
