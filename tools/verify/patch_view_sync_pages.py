# -*- coding: utf-8 -*-
"""五游戏视图收口：storage/visibilitychange 改为从权威账本 refresh()，并挂 BroadcastChannel 订阅；dice 补跨页同步。"""
import io

def patch(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    for old, new in pairs:
        assert s.count(old) == 1, (path, old[:60], s.count(old))
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    print(path, "OK")

# ---------------- slot_machine ----------------
patch("slot_machine.html", [(
"""  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key) return;
    if (ev.key !== LS_CREDITS && ev.key !== LS_CARD && ev.key !== LS_PROFIT && ev.key !== LS_BROKE) return;
    if (syncWalletFromStore()) updateHUD();
  });
  // 切回本标签页时补一次（storage 事件偶尔会丢，比如标签页被冻结期间）
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible") return;
    if (syncWalletFromStore()) updateHUD();
  });""",
"""  /* 视图收口：无论走 storage 兜底还是跨页广播，都先从权威账本 refresh() 再刷视图 */
  function refreshWalletView(){
    return wallet.refresh().then(function () {
      if (syncWalletFromStore()) updateHUD();
    }).catch(function () {
      if (syncWalletFromStore()) updateHUD();
    });
  }
  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key) return;
    if (ev.key !== LS_CREDITS && ev.key !== LS_CARD && ev.key !== LS_PROFIT && ev.key !== LS_BROKE) return;
    refreshWalletView();
  });
  // 切回本标签页时补一次（storage 事件偶尔会丢，比如标签页被冻结期间）
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible") return;
    refreshWalletView();
  });
  if (wallet.subscribe) wallet.subscribe(function () { refreshWalletView(); });"""
)])

# ---------------- baccarat ----------------
patch("baccarat.html", [(
"""  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key) return;
    if (ev.key !== LS.credits && ev.key !== LS.card && ev.key !== LS.peak && ev.key !== LS.broke) return;
    if (syncWalletFromStore()){
      updateHUD();
      if (!dealing) checkBroke();
    }
  });
  // 切回本标签页时补一次（storage 事件偶尔会丢，比如标签页被冻结期间）
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible" || dealing) return;
    if (syncWalletFromStore()) updateHUD();
  });""",
"""  /* 视图收口：无论走 storage 兜底还是跨页广播，都先从权威账本 refresh() 再刷视图 */
  function refreshWalletView(){
    return wallet.refresh().then(function () {
      if (syncWalletFromStore()){
        updateHUD();
        if (!dealing) checkBroke();
      }
    }).catch(function () {
      if (syncWalletFromStore()){
        updateHUD();
        if (!dealing) checkBroke();
      }
    });
  }
  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key) return;
    if (ev.key !== LS.credits && ev.key !== LS.card && ev.key !== LS.peak && ev.key !== LS.broke) return;
    refreshWalletView();
  });
  // 切回本标签页时补一次（storage 事件偶尔会丢，比如标签页被冻结期间）
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible" || dealing) return;
    refreshWalletView();
  });
  if (wallet.subscribe) wallet.subscribe(function () { refreshWalletView(); });"""
)])

# ---------------- blackjack ----------------
patch("blackjack.html", [(
"""  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key) return;
    if (ev.key !== LS.credits && ev.key !== LS.card && ev.key !== LS.peak && ev.key !== LS.broke) return;
    if (syncWalletFromStore()){
      updateHUD();
      if (!dealing) checkBroke();
    }
  });
  // 切回本标签页时补一次（storage 事件偶尔会丢，比如标签页被冻结期间）
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible" || dealing) return;
    if (syncWalletFromStore()) updateHUD();
  });""",
"""  /* 视图收口：无论走 storage 兜底还是跨页广播，都先从权威账本 refresh() 再刷视图 */
  function refreshWalletView(){
    return wallet.refresh().then(function () {
      if (syncWalletFromStore()){
        updateHUD();
        if (!dealing) checkBroke();
      }
    }).catch(function () {
      if (syncWalletFromStore()){
        updateHUD();
        if (!dealing) checkBroke();
      }
    });
  }
  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key) return;
    if (ev.key !== LS.credits && ev.key !== LS.card && ev.key !== LS.peak && ev.key !== LS.broke) return;
    refreshWalletView();
  });
  // 切回本标签页时补一次（storage 事件偶尔会丢，比如标签页被冻结期间）
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible" || dealing) return;
    refreshWalletView();
  });
  if (wallet.subscribe) wallet.subscribe(function () { refreshWalletView(); });"""
)])

# ---------------- texas_holdem ----------------
patch("texas_holdem.html", [(
"""  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key || WALLET_KEYS.indexOf(ev.key) < 0) return;
    var r = syncWalletFromStore();
    renderAll();
    if (r.changed){ setHint("msg.walletSync", null, { kind:"conflict" }); logEvent("wallet", "msg.walletSync", { key:ev.key, busy:G.busy }); }
  });
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible" || G.busy) return;
    if (syncWalletFromStore().changed) renderAll();
  });""",
"""  /* 视图收口：无论走 storage 兜底还是跨页广播，都先从权威账本 refresh() 再刷视图 */
  function refreshWalletView(evKey){
    return wallet.refresh().then(function () {
      var r = syncWalletFromStore();
      renderAll();
      if (r.changed){ setHint("msg.walletSync", null, { kind:"conflict" }); logEvent("wallet", "msg.walletSync", { key: evKey || "ledger", busy:G.busy }); }
    }).catch(function () {
      if (syncWalletFromStore().changed) renderAll();
    });
  }
  window.addEventListener("storage", function(ev){
    if (!ev || !ev.key || WALLET_KEYS.indexOf(ev.key) < 0) return;
    refreshWalletView(ev.key);
  });
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState !== "visible" || G.busy) return;
    refreshWalletView();
  });
  if (wallet.subscribe) wallet.subscribe(function () { refreshWalletView(); });"""
)])

# ---------------- dice ----------------
patch("dice.html", [(
"""  }).then(function (rec) {
    if (rec){ credits = wallet.balance(); if (typeof updateHUD === "function") updateHUD(); }
  });
  var bet = {};""",
"""  }).then(function (rec) {
    if (rec){ credits = wallet.balance(); if (typeof updateHUD === "function") updateHUD(); }
  });
  /* 视图收口：别的标签页改了账本 → 先从权威账本 refresh() 再刷视图。
     storage 事件是镜像回写兜底；BroadcastChannel 广播即时到达（丢事件也能补上）。 */
  function refreshWalletView(){
    return wallet.refresh().then(function () {
      var c = wallet.balance();
      if (c !== credits){ credits = c; if (typeof updateHUD === "function" && !rolling) updateHUD(); }
    }).catch(function () {});
  }
  window.addEventListener("storage", function (ev) {
    if (!ev || !ev.key) return;
    if (ev.key !== LS.credits && ev.key !== LS.card) return;
    refreshWalletView();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    refreshWalletView();
  });
  if (wallet.subscribe) wallet.subscribe(function () { refreshWalletView(); });
  var bet = {};"""
)])
