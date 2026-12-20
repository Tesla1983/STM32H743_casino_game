# -*- coding: utf-8 -*-
import io
p = "core/idb_store.js"
s = io.open(p, encoding="utf-8").read()

old = '''      acc.get("credits").onsuccess = function (e) {
        out.credits = Math.max(0, Math.floor(e.target.result || 0));
      };'''
new = '''      acc.get("credits").onsuccess = function (e) {
        out.credits = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("card").onsuccess = function (e) {
        out.card = Math.max(0, Math.floor(e.target.result || 0));
      };'''
assert old in s
s = s.replace(old, new)
s = s.replace("var out = { credits: 0, txns: [], log: [] };", "var out = { credits: 0, card: 0, txns: [], log: [] };")

marker = "  /* \u6e05\u7a7a\u8d26\u672c\uff08\u6d4b\u8bd5/\u91cd\u7f6e\u7528\uff09 */"
assert marker in s

new_methods = r'''  /* 首次运行引导：IDB 还没有余额记录时，用镜像/页面初值播种（各账户独立判断） */
  Store.prototype.bootstrap = function (seedCredits, seedCard) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readwrite");
      var acc = tx.objectStore("accounts");
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("bootstrap failed")); };
      acc.get("credits").onsuccess = function (e) {
        if (e.target.result === undefined && seedCredits != null && isFinite(seedCredits)) {
          acc.put(Math.max(0, Math.floor(seedCredits)), "credits");
        }
      };
      acc.get("card").onsuccess = function (e) {
        if (e.target.result === undefined && seedCard != null && isFinite(seedCard)) {
          acc.put(Math.max(0, Math.floor(seedCard)), "card");
        }
      };
    });
  };

  /* 直接调整余额（存取款/补给/奖池派发等旁路统一的原子入口）：
     事务内重读余额 → 加 delta（不足则拒绝）→ 写回 + 记一条已结算流水。 */
  Store.prototype.adjust = function (delta, type, game) {
    delta = Math.floor(delta);
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("adjust failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        var after = bal + delta;
        if (after < 0) { result = { ok: false, balance: bal }; return; }
        var now = Date.now();
        acc.put(after, "credits");
        log.add({ id: uid(), game: game, type: type || "ADJUST", amount: delta, before: bal, after: after, status: "SETTLED", t: now });
        result = { ok: true, balance: after };
      };
    });
  };

  /* 直接设定余额（重新开始 / 补给到起始资金）：事务内写目标值 + 流水 */
  Store.prototype.setTo = function (target, type, game) {
    target = Math.max(0, Math.floor(target));
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("setTo failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        var now = Date.now();
        acc.put(target, "credits");
        log.add({ id: uid(), game: game, type: type || "TOPUP", amount: target - bal, before: bal, after: target, status: "SETTLED", t: now });
        result = { ok: true, balance: target };
      };
    });
  };

  /* 卡↔积分 原子互转：dir="in" 积分→银行卡；dir="out" 银行卡→积分（amount 省略/Infinity = 全部取出） */
  Store.prototype.transferCard = function (dir, amount) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("transfer failed")); };
      acc.get("credits").onsuccess = function (e) {
        var cr = Math.max(0, Math.floor(e.target.result || 0));
        acc.get("card").onsuccess = function (e2) {
          var cd = Math.max(0, Math.floor(e2.target.result || 0));
          var amt = (amount == null || !isFinite(amount)) ? (dir === "out" ? cd : cr) : Math.max(0, Math.floor(amount));
          if (dir === "in") {
            if (cr < amt || amt <= 0) { result = { ok: false, credits: cr, card: cd }; return; }
            cr -= amt; cd += amt;
          } else {
            if (cd < amt || amt <= 0) { result = { ok: false, credits: cr, card: cd }; return; }
            cd -= amt; cr += amt;
          }
          var now = Date.now();
          acc.put(cr, "credits");
          acc.put(cd, "card");
          log.add({ id: uid(), game: "bank", type: dir === "in" ? "DEPOSIT" : "WITHDRAW", amount: amt,
                    before: 0, after: 0, status: "SETTLED", t: now });
          result = { ok: true, credits: cr, card: cd, amount: amt };
        };
      };
    });
  };

'''
s = s.replace(marker, new_methods + marker)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("idb_store 扩展完成")
