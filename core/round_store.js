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
     返回 Promise（镜像写是同步的，Promise 主要表示 IDB 备份完成）——调用方按需 await。
     P2-5（R6）：优先取 IDB 全局原子 rev（跨标签页严格单调）；IDB 不可用时回退本地 rev。 */
  function persist(game, key, doc) {
    var st = store();
    function localWrite(rev) {
      doc.t = Date.now();
      doc.rev = rev;
      lset(key, JSON.stringify(doc));
    }
    if (!st) { localWrite(nextRev()); return Promise.resolve(true); }
    return st.then(function (s) {
      return s.nextRev().then(function (grev) {
        /* 全局 rev 到手再写镜像，保证镜像与 IDB 同版 */
        var rev = (typeof grev === "number" && grev > 0) ? grev : nextRev();
        obsRev(rev);
        localWrite(rev);
        return s.saveRoundCas(game, doc).then(function (r) {
          /* P2-D（R8）：CAS stale（IDB 已有更高版本）→ 镜像已被本页旧文档覆盖，
             立即回读 IDB 权威版修复镜像。
             P2（R9）：修复写回前重验镜像——若等待期间另一页已写入更高版本镜像，
             不得用本页回读的（可能已过期的）IDB 版本覆盖它。 */
          if (r && r.stale) {
            return s.loadRound(game).then(function (cur) {
              var curM = null;
              try { curM = JSON.parse(lstr(key)); } catch (e2) {}
              if (cur && cur.doc && (!curM || (curM.rev || 0) <= (doc.rev || 0))) {
                lset(key, JSON.stringify(cur.doc));
              }
              return false;
            });
          }
          return true;
        }).catch(function (e) {
            if (console && console.warn) console.warn("[roundstore] IDB 存档写入失败:", e);
            return false;
          });
      });
    }).catch(function (e) {
      if (console && console.warn) console.warn("[roundstore] IDB 存档写入失败:", e);
      localWrite(nextRev());
      return false;
    });
  }

  /* 清除牌局存档（手局结束/作废）——P1-4（R5）：严格先后提交。
     先写 IDB 墓碑并**等待事务 oncomplete**，成功后才删 localStorage 镜像。
     P1-2（R6）：IDB 墓碑提交失败时**不删最后一份恢复记录**——改为把 closed 墓碑
     同步写进 localStorage 保底；merge() 识别本地墓碑并在下次启动重试补齐 IDB。
     绝不会出现「镜像先删、IDB 旧档复活」。返回 Promise 供调用方 await。 */
  function clear(game, key) {
    var st = store();
    function localTomb(rev) {
      lset(key, JSON.stringify({ closed: true, t: Date.now(), rev: rev, local: true }));
    }
    if (!st) { localTomb(nextRev()); return Promise.resolve(true); }
    return st.then(function (s) {
      return s.nextRev().then(function (grev) {
        var rev = (typeof grev === "number" && grev > 0) ? grev : nextRev();
        obsRev(rev);
        return s.saveRoundCas(game, { closed: true, t: Date.now(), rev: rev }).then(function (r) {
          if (r && r.written === false) {
            /* P2（R10）：CAS stale（IDB 已有更高 rev 的新牌局）——重读 IDB 与镜像
               按 rev 比较：镜像已是新牌局则**绝不删除**；IDB 为权威新版本时用
               最新文档修复镜像，避免误删破坏双存储一致性。 */
            return s.loadRound(game).then(function (cur) {
              var curDoc = cur && cur.doc;
              var m = null;
              try { m = JSON.parse(lstr(key)); } catch (e2) {}
              var mr = verOf(m), ir = verOf(curDoc);
              if (m && !m.closed && mr >= ir) return true;   /* 镜像已是新牌局：保留 */
              if (curDoc && ir > mr) lset(key, JSON.stringify(curDoc));   /* IDB 更新：修复镜像 */
              else ldel(key);   /* 镜像是无用旧档/旧墓碑：清除 */
              return true;
            });
          }
          ldel(key);                       /* 墓碑已提交，删镜像才安全 */
          return true;
        }).catch(function (e) {
          /* 墓碑写失败：保留一份本地墓碑（不删），下次启动 merge 重试补齐 IDB */
          if (console && console.warn) console.warn("[roundstore] 墓碑写入失败，保留本地墓碑:", e);
          localTomb(rev);
          return false;
        });
      });
    }).catch(function (e) {
      if (console && console.warn) console.warn("[roundstore] 墓碑写入失败，保留本地墓碑:", e);
      localTomb(nextRev());
      return false;
    });
  }

  /* 启动合并：IDB 与镜像按 rev（退化到 t）取更新者；closed 墓碑永远不复活旧牌局；
     镜像比 IDB 新时反向回写 IDB（备份不落后）。
     P1-2（R6）：镜像中的本地墓碑（m.closed）视为权威关闭信号——清镜像并重试补齐 IDB 墓碑。 */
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
        var op = null;   /* P2（R9）：异步补齐操作纳入外层 Promise——merge 完成即合并完成 */
        if (idbDoc && idbDoc.closed) {
          ldel(key);                                 /* IDB 墓碑：清镜像，不复活 */
        } else if (m && m.closed) {
          /* 本地墓碑（IDB 墓碑曾写失败）：**等待** IDB 墓碑提交成功后才清镜像（P1-B/R7）。
             墓碑只用自身 rev 做 CAS——绝不能用 nextRev() 抬版本，否则会覆盖另一页
             刚开的更高版本新牌局。CAS stale（IDB 已有更新记录）→ 本地墓碑过期，直接丢弃；
             写失败则保留本地墓碑，下次启动继续重试。
             P2-D（R8）：删镜像前重读 localStorage——若等待期间另一页已把该 key 更新成
             新牌局（非本墓碑），不得误删新镜像。 */
          op = s.saveRoundCas(game, { closed: true, t: m.t || Date.now(), rev: mv })
            .then(function () {
              var cur = null;
              try { cur = JSON.parse(lstr(key)); } catch (e2) {}
              if (cur && cur.closed && cur.rev === mv) ldel(key);   /* 仍是本墓碑才删 */
            })
            .catch(function (e) {
              if (console && console.warn) console.warn("[roundstore] 墓碑补齐仍失败，保留本地墓碑:", e);
            });
        } else if (idbDoc && iv > mv) {
          lset(key, JSON.stringify(idbDoc));         /* IDB 更新：镜像找回 */
        } else if (m && !idbDoc) {
          op = s.saveRoundCas(game, m).catch(function () {}); /* 首次升级：镜像迁入 IDB（CAS 防旧盖新） */
        } else if (m && idbDoc && mv > iv) {
          op = s.saveRoundCas(game, m).catch(function () {}); /* 镜像更新：反向回写 IDB（CAS 防旧盖新） */
        }
        return Promise.resolve(op).then(function () { return null; });
      });
    }).catch(function () { return null; });
  }

  CasinoCore.RoundStore = { persist: persist, clear: clear, merge: merge };
})();
