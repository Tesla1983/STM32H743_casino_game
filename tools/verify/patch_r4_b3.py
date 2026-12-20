# -*- coding: utf-8 -*-
"""第四轮批次3：P2-6 钱包快照性能（seq 注入 + recentLog 游标）+ RoundStore 墓碑/反向回写。"""
import io

# ================= idb_store.js =================
p = "core/idb_store.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# nextSeq 挂到 tx
("""  function nextSeq(acc) {
    acc.get("seq").onsuccess = function (e) {
      acc.put(Math.max(0, Math.floor(e.target.result || 0)) + 1, "seq");
    };
  }""",
 """  function nextSeq(acc, tx) {
    acc.get("seq").onsuccess = function (e) {
      var v = Math.max(0, Math.floor(e.target.result || 0)) + 1;
      acc.put(v, "seq");
      if (tx) tx._seq = v;           /* P2-6：写事务自带新序号，调用方免全量 snapshot */
    };
  }"""),
# 全部调用点传 tx（11 处；snapshot 里已无调用）
("nextSeq(acc);", "nextSeq(acc, tx);"),
# resolve 时统一注入 seq（一处覆盖所有写操作）
("tx.oncomplete = function () { resolve(result); };",
 'tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };'),
# recentLog 游标（P2-6：镜像重建不搬全量日志）
("""  /* 全量快照（重建 localStorage 镜像 / 测试用） */""",
 """  /* 最近 n 条流水（游标反向遍历——P2-6：镜像重建不再 getAll 全量日志） */
  Store.prototype.recentLog = function (n) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var out = [];
      var tx = self.db.transaction(["log"], "readonly");
      var req = tx.objectStore("log").openCursor(null, "prev");
      req.onsuccess = function (e) {
        var c = e.target.result;
        if (c && out.length < n) { out.push(c.value); c.continue(); }
      };
      tx.oncomplete = function () { resolve(out.reverse()); };
      tx.onerror = function () { reject(tx.error || new Error("recentLog error")); };
    });
  };

  /* 全量快照（测试用；钱包常规路径已不再调用） */"""),
]
for old, new in pairs:
    c = s.count(old)
    if old == "nextSeq(acc);" or old.startswith("tx.oncomplete"):
        assert c >= 1, (old, c)
        s = s.replace(old, new)
    else:
        assert c == 1, (old[:50], c)
        s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("idb_store OK（nextSeq×%d, oncomplete×%d）" % (s.count("nextSeq(acc, tx)"), s.count("result.seq = tx._seq")))

# ================= wallet.js =================
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# _afterIdb：轻量路径优先
("""  /* IDB 事务成功后刷新镜像并广播给别的标签页，再解析出操作结果 */
  Wallet.prototype._afterIdb = function (res) {
    var self = this;
    return this._store.snapshot().then(function (snap) {
      self._mirrorFrom(snap);
      notifyOthers(self.game, snap);
      return res;
    });
  };""",
 """  /* IDB 事务成功后刷新镜像并广播给别的标签页，再解析出操作结果。
     P2-6：写事务自带 balance/seq——轻量更新镜像，不再为改一个余额全量搬运账本；
     无 seq 的兜底路径才走 snapshot。 */
  Wallet.prototype._afterIdb = function (res) {
    var self = this;
    if (res && res.seq != null) {
      var m = { credits: (res.balance != null) ? res.balance : res.credits, seq: res.seq };
      if (res.card != null) m.card = res.card;
      self._mirrorFrom(m);
      notifyOthers(self.game, { credits: m.credits, card: (m.card != null) ? m.card : self.cardBalance(), seq: m.seq });
      return Promise.resolve(res);
    }
    return this._store.snapshot().then(function (snap) {
      self._mirrorFrom(snap);
      notifyOthers(self.game, snap);
      return res;
    });
  };"""),
# ready：balances + recentLog 代替 snapshot
("""          return store.bootstrap(isFinite(sc) ? sc : null, isFinite(sk) ? sk : null)
            .then(function () { return store.snapshot(); })
            .then(function (snap) {
              /* 以 IDB 为权威重建镜像（覆盖崩溃时镜像落后一拍的残留窗口） */
              self._mirrorFrom(snap);
              return "idb";
            });""",
 """          return store.bootstrap(isFinite(sc) ? sc : null, isFinite(sk) ? sk : null)
            .then(function () { return store.balances(); })
            .then(function (b) {
              return store.recentLog(200).then(function (logs) {
                /* P2-6：以 IDB 为权威重建镜像——只读余额 + 最近 200 条日志游标 */
                b.log = logs;
                self._mirrorFrom(b);
                return "idb";
              });
            });"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js OK")

# ================= round_store.js：墓碑 + 反向回写 + 失败告警 =================
p = "core/round_store.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
("""  /* 保存牌局存档：doc 会被打上 t 时间戳 */
  function persist(game, key, doc) {
    doc.t = Date.now();
    lset(key, JSON.stringify(doc));
    var st = store();
    if (st) st.then(function (s) { return s.saveRound(game, doc); }).catch(function () {});
  }

  /* 清除牌局存档（手局结束/作废） */
  function clear(game, key) {
    ldel(key);
    var st = store();
    if (st) st.then(function (s) { return s.clearRound(game); }).catch(function () {});
  }

  /* 启动合并：IDB 与镜像按 doc.t 取更新者回写镜像；镜像独有时迁入 IDB。
     返回 Promise<null>（纯副作用，解析值无意义）。 */
  function merge(game, key) {
    var st = store();
    if (!st) return Promise.resolve(null);
    return st.then(function (s) {
      return s.loadRound(game).then(function (idb) {
        var m = null;
        try { m = JSON.parse(lstr(key)); } catch (e) {}
        var mt = (m && m.t) || 0, it = (idb && idb.doc && idb.doc.t) || 0;
        if (idb && idb.doc && it > mt) {
          lset(key, JSON.stringify(idb.doc));        /* IDB 更新：镜像找回 */
        } else if (m && !idb) {
          s.saveRound(game, m).catch(function () {}); /* 首次升级：镜像迁入 IDB */
        }
        return null;
      });
    }).catch(function () { return null; });
  }""",
 """  /* 保存牌局存档：doc 会被打上 t 时间戳。IDB 写失败显式告警（不再静默吞掉）。 */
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
  }"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("round_store.js OK")
