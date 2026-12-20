# -*- coding: utf-8 -*-
"""三页牌局存档迁入 IDB rounds（幂等版）：双写（镜像主源 + IDB 权威备份）+ 启动按 t 合并。"""
import io

def patch(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    changed = 0
    for item in pairs:
        old, new = item[0], item[1]
        expect_all = len(item) > 2 and item[2] == "all"
        c = s.count(old)
        if c == 0:
            if s.count(new) >= 1 or expect_all:
                pass  # 已应用过（幂等）
            else:
                raise AssertionError((path, old[:70], 0))
        elif expect_all:
            s = s.replace(old, new); changed += c
        elif c == 1:
            s = s.replace(old, new); changed += 1
        else:
            raise AssertionError((path, old[:70], c))
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    print(path, "changed:", changed)

HELPERS = """  /* ================= 牌局存档双写（IDB 权威备份） =================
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
"""

# ---------------- baccarat ----------------
patch("baccarat.html", [
("""  function saveHand(h){
    try{ localStorage.setItem(LS.hand, JSON.stringify({ v:1, h:h })); }catch(e){}
  }
  function clearHand(){ try{ localStorage.removeItem(LS.hand); }catch(e){} }""",
 HELPERS + """  function saveHand(h){ roundPersist("baccarat:hand", LS.hand, { v:1, h:h }); }
  function clearHand(){ roundClear("baccarat:hand", LS.hand); }"""),
("""  function saveShoe(){
    try{ localStorage.setItem(LS.shoe, JSON.stringify({ v:1, cards:shoe })); }catch(e){}
  }""",
 """  function saveShoe(){ roundPersist("baccarat:shoe", LS.shoe, { v:1, cards:shoe }); }"""),
("""  // 刷新前若有一手没结算完（牌已发、注已扣），在这里把它补完 —— 先恢复再判破产
  resumeHand().then(function () {
    if (credits < 1 && cardBalance < 1) showBankruptDialog();
  });""",
 """  // 刷新前先做存档合并（IDB vs 镜像按 t 取新者），再把没结算完的一手补完 —— 先恢复再判破产
  Promise.all([roundMerge("baccarat:hand", LS.hand), roundMerge("baccarat:shoe", LS.shoe)])
    .then(function () {
      shoe = loadShoe() || shoe; shoeLeft = shoe.length;   /* 合并可能换回更新的牌靴 */
      return resumeHand();
    })
    .then(function () {
      if (credits < 1 && cardBalance < 1) showBankruptDialog();
    });"""),
])

# ---------------- blackjack ----------------
patch("blackjack.html", [
("""  function saveHand(){
    try{
      localStorage.setItem(LS.hand, JSON.stringify({
        v:2, phase:phase, bet:bet.main, insBet:insBet,
        playerHands:playerHands, activeHand:activeHand,
        dealerCards:dealerCards, holeHidden:holeHidden,
        txs:roundTxs, settled:roundSettled
      }));
    }catch(e){}
  }""",
 HELPERS + """  function saveHand(){
    roundPersist("blackjack:hand", LS.hand, {
      v:2, phase:phase, bet:bet.main, insBet:insBet,
      playerHands:playerHands, activeHand:activeHand,
      dealerCards:dealerCards, holeHidden:holeHidden,
      txs:roundTxs, settled:roundSettled
    });
  }"""),
("try{ localStorage.removeItem(LS.hand); }catch(e2){}",
 'roundClear("blackjack:hand", LS.hand);', "all"),
("try{ localStorage.removeItem(LS.hand); }catch(e){}",
 'roundClear("blackjack:hand", LS.hand);', "all"),
("""  // 刷新前若有一手没结算完，接回
  resumeHand().then(function () {
    if (credits < 1 && cardBalance < 1) checkBroke();
  });""",
 """  // 刷新前先做存档合并（IDB vs 镜像按 t 取新者），再把没结算完的一手接回
  roundMerge("blackjack:hand", LS.hand)
    .then(function () { return resumeHand(); })
    .then(function () {
      if (credits < 1 && cardBalance < 1) checkBroke();
    });"""),
])

# ---------------- texas_holdem ----------------
patch("texas_holdem.html", [
("""  function saveGame(){
    var snap = snapshotGame(); if (!snap) return;
    try{ localStorage.setItem(LS.state, JSON.stringify(snap)); }catch(e){}
  }""",
 HELPERS.replace('lsLoadStr(key, "")', 'lsRaw(key)') + """  function saveGame(){
    var snap = snapshotGame(); if (!snap) return;
    roundPersist("holdem:state", LS.state, snap);
  }"""),
("""    try{ localStorage.removeItem(LS.state); }catch(e){}     // 本手作废，不落存档""",
 """    roundClear("holdem:state", LS.state);     // 本手作废，不落存档"""),
("""  function bootGame(){
    if (restoreGame()) return;             // 有存档 → 接回，绝不重新发牌
    startHand();                           // 首次进入 → 发第一手
  }""",
 """  async function bootGame(){
    await roundMerge("holdem:state", LS.state);   // 存档合并先行（IDB vs 镜像按 t 取新者）
    if (restoreGame()) return;             // 有存档 → 接回，绝不重新发牌
    startHand();                           // 首次进入 → 发第一手
  }"""),
])
