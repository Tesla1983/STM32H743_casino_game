# -*- coding: utf-8 -*-
"""阶段4：三页 round persistence 收敛为 CasinoCore.RoundStore（幂等）。"""
import io

def patch(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    changed = 0
    for old, new in pairs:
        c = s.count(old)
        if c == 1:
            s = s.replace(old, new); changed += 1
        elif c == 0 and new in s:
            pass
        else:
            raise AssertionError((path, old[:70], c))
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    print(path, "changed:", changed)

SCRIPT_TAG = '<script src="core/round_store.js"></script>'

# 三页共通：删本地 helpers，script 引入 round_store
HELPERS_B = '''  /* ================= 牌局存档双写（IDB 权威备份） =================
   * 已收敛到 core/round_store.js（CasinoCore.RoundStore）：
   * 镜像同步写仍是恢复主源（同步、必达）；IDB rounds 后台写是权威备份；
   * doc.t 时间戳供启动合并取更新者——镜像丢失/损坏可从 IDB 找回。 */
'''

# ---------------- baccarat ----------------
patch("baccarat.html", [
# script 引入（挂在 wallet.js 之后）
('<script src="core/wallet.js"></script>',
 '<script src="core/wallet.js"></script>\n' + SCRIPT_TAG),
# saveHand/clearHand 委托
('''  /* ================= 牌局存档双写（IDB 权威备份） =================
   * 镜像同步写仍是恢复主源（同步、必达）；IDB rounds 后台写是权威备份。
   * doc.t 时间戳供启动合并：IDB 与镜像取更新者，镜像丢失/损坏可从 IDB 找回。 */
  function roundPersist(game, key, doc){
    doc.t = Date.now();
    try{ localStorage.setItem(key, JSON.stringify(doc)); }catch(e){}
    if (window.CasinoCore && CasinoCore.IdbStore)
      CasinoCore.IdbStore.open().then(function(st){ return st.saveRound(game, doc); }).catch(function(){});
  }
  function roundClear(game, key){
    try{ localStorage.removeItem(key); }catch(e){}
    if (window.CasinoCore && CasinoCore.IdbStore)
      CasinoCore.IdbStore.open().then(function(st){ return st.clearRound(game); }).catch(function(){});
  }
  function roundMerge(game, key){
    if (!(window.CasinoCore && CasinoCore.IdbStore)) return Promise.resolve();
    return CasinoCore.IdbStore.open().then(function(st){
      return st.loadRound(game).then(function(idb){
        var m = null;
        try{ m = JSON.parse(lsLoadStr(key, "")); }catch(e){}
        var mt = (m && m.t) || 0, it = (idb && idb.doc && idb.doc.t) || 0;
        if (idb && idb.doc && it > mt){ try{ localStorage.setItem(key, JSON.stringify(idb.doc)); }catch(e){} }
        else if (m && !idb){ st.saveRound(game, m).catch(function(){}); }   /* 首次升级：镜像迁入 IDB */
      });
    }).catch(function(){});
  }
''',
 HELPERS_B + '''  function roundPersist(game, key, doc){ CasinoCore.RoundStore.persist(game, key, doc); }
  function roundClear(game, key){ CasinoCore.RoundStore.clear(game, key); }
  function roundMerge(game, key){ return CasinoCore.RoundStore.merge(game, key); }
'''),
])

# ---------------- blackjack ----------------
patch("blackjack.html", [
('<script src="core/wallet.js"></script>',
 '<script src="core/wallet.js"></script>\n' + SCRIPT_TAG),
('''  /* ================= 牌局存档双写（IDB 权威备份） =================
   * 镜像同步写仍是恢复主源（同步、必达）；IDB rounds 后台写是权威备份。
   * doc.t 时间戳供启动合并：IDB 与镜像取更新者，镜像丢失/损坏可从 IDB 找回。 */
  function roundPersist(game, key, doc){
    doc.t = Date.now();
    try{ localStorage.setItem(key, JSON.stringify(doc)); }catch(e){}
    if (window.CasinoCore && CasinoCore.IdbStore)
      CasinoCore.IdbStore.open().then(function(st){ return st.saveRound(game, doc); }).catch(function(){});
  }
  function roundClear(game, key){
    try{ localStorage.removeItem(key); }catch(e){}
    if (window.CasinoCore && CasinoCore.IdbStore)
      CasinoCore.IdbStore.open().then(function(st){ return st.clearRound(game); }).catch(function(){});
  }
  function roundMerge(game, key){
    if (!(window.CasinoCore && CasinoCore.IdbStore)) return Promise.resolve();
    return CasinoCore.IdbStore.open().then(function(st){
      return st.loadRound(game).then(function(idb){
        var m = null;
        try{ m = JSON.parse(lsLoadStr(key, "")); }catch(e){}
        var mt = (m && m.t) || 0, it = (idb && idb.doc && idb.doc.t) || 0;
        if (idb && idb.doc && it > mt){ try{ localStorage.setItem(key, JSON.stringify(idb.doc)); }catch(e){} }
        else if (m && !idb){ st.saveRound(game, m).catch(function(){}); }   /* 首次升级：镜像迁入 IDB */
      });
    }).catch(function(){});
  }
''',
 HELPERS_B + '''  function roundPersist(game, key, doc){ CasinoCore.RoundStore.persist(game, key, doc); }
  function roundClear(game, key){ CasinoCore.RoundStore.clear(game, key); }
  function roundMerge(game, key){ return CasinoCore.RoundStore.merge(game, key); }
'''),
])

# ---------------- texas_holdem（lsRaw 变体） ----------------
patch("texas_holdem.html", [
('<script src="core/wallet.js"></script>',
 '<script src="core/wallet.js"></script>\n' + SCRIPT_TAG),
('''  /* ================= 牌局存档双写（IDB 权威备份） =================
   * 镜像同步写仍是恢复主源（同步、必达）；IDB rounds 后台写是权威备份。
   * doc.t 时间戳供启动合并：IDB 与镜像取更新者，镜像丢失/损坏可从 IDB 找回。 */
  function roundPersist(game, key, doc){
    doc.t = Date.now();
    try{ localStorage.setItem(key, JSON.stringify(doc)); }catch(e){}
    if (window.CasinoCore && CasinoCore.IdbStore)
      CasinoCore.IdbStore.open().then(function(st){ return st.saveRound(game, doc); }).catch(function(){});
  }
  function roundClear(game, key){
    try{ localStorage.removeItem(key); }catch(e){}
    if (window.CasinoCore && CasinoCore.IdbStore)
      CasinoCore.IdbStore.open().then(function(st){ return st.clearRound(game); }).catch(function(){});
  }
  function roundMerge(game, key){
    if (!(window.CasinoCore && CasinoCore.IdbStore)) return Promise.resolve();
    return CasinoCore.IdbStore.open().then(function(st){
      return st.loadRound(game).then(function(idb){
        var m = null;
        try{ m = JSON.parse(lsRaw(key)); }catch(e){}
        var mt = (m && m.t) || 0, it = (idb && idb.doc && idb.doc.t) || 0;
        if (idb && idb.doc && it > mt){ try{ localStorage.setItem(key, JSON.stringify(idb.doc)); }catch(e){} }
        else if (m && !idb){ st.saveRound(game, m).catch(function(){}); }   /* 首次升级：镜像迁入 IDB */
      });
    }).catch(function(){});
  }
''',
 HELPERS_B + '''  function roundPersist(game, key, doc){ CasinoCore.RoundStore.persist(game, key, doc); }
  function roundClear(game, key){ CasinoCore.RoundStore.clear(game, key); }
  function roundMerge(game, key){ return CasinoCore.RoundStore.merge(game, key); }
'''),
])
