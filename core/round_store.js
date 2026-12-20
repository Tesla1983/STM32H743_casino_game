/* =====================================================================
 * casino core — RoundStore：牌局存档双写（IDB 权威备份 + localStorage 镜像）
 * ---------------------------------------------------------------------
 * 阶段4 架构收敛：此前 roundPersist/roundClear/roundMerge 在
 * baccarat / blackjack / texas_holdem 三页各复制一份（典型复制漂移），
 * 统一收敛到这里。语义：
 *   - persist：镜像同步写（恢复主源，同步、必达）+ IDB rounds 后台写
 *     （权威备份）；doc.t 时间戳供启动合并取新者。
 *   - clear：镜像 + IDB 双清。
 *   - merge：启动恢复前调用——IDB 与镜像按 doc.t 取更新者回写镜像；
 *     镜像有而 IDB 无（首次升级）自动迁入 IDB。
 * 纯函数、无页面依赖；IDB 不可用时静默降级为仅镜像（与旧行为一致）。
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

  /* 保存牌局存档：doc 会被打上 t 时间戳。IDB 写失败显式告警（不再静默吞掉）。 */
  function persist(game, key, doc) {
    doc.t = Date.now();
    lset(key, JSON.stringify(doc));
    var st = store();
    if (st) st.then(function (s) { return s.saveRound(game, doc); })
      .catch(function (e) { if (console && console.warn) console.warn("[roundstore] IDB 存档写入失败:", e); });
  }

  /* 清除牌局存档（手局结束/作废）——P1-4：先写 IDB 墓碑再清镜像。
     崩溃窗口只剩「IDB 有墓碑、镜像残留」→ merge 识别 closed 清镜像；
     反过来（镜像先删、IDB 旧档复活）被墓碑阻断。 */
  function clear(game, key) {
    var st = store();
    var tomb = { closed: true, t: Date.now() };
    if (st) st.then(function (s) { return s.saveRound(game, tomb); })
      .catch(function (e) { if (console && console.warn) console.warn("[roundstore] 墓碑写入失败:", e); });
    ldel(key);
  }

  /* 启动合并：IDB 与镜像按 doc.t 取更新者；closed 墓碑永远不复活旧牌局；
     镜像比 IDB 新时反向回写 IDB（备份不落后）。 */
  function merge(game, key) {
    var st = store();
    if (!st) return Promise.resolve(null);
    return st.then(function (s) {
      return s.loadRound(game).then(function (idb) {
        var m = null;
        try { m = JSON.parse(lstr(key)); } catch (e) {}
        var mt = (m && m.t) || 0, it = (idb && idb.doc && idb.doc.t) || 0;
        if (idb && idb.doc && idb.doc.closed) {
          ldel(key);                                 /* 已关闭的牌局：清镜像，不复活 */
        } else if (idb && idb.doc && it > mt) {
          lset(key, JSON.stringify(idb.doc));        /* IDB 更新：镜像找回 */
        } else if (m && !idb) {
          s.saveRound(game, m).catch(function () {}); /* 首次升级：镜像迁入 IDB */
        } else if (m && idb && idb.doc && mt > it && !idb.doc.closed) {
          s.saveRound(game, m).catch(function () {}); /* 镜像更新：反向回写 IDB */
        }
        return null;
      });
    }).catch(function () { return null; });
  }

  CasinoCore.RoundStore = { persist: persist, clear: clear, merge: merge };
})();
