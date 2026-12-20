# -*- coding: utf-8 -*-
import io
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处：{old[:70]!r}"
    s = s.replace(old, new)

# 1) 构造函数：seed + bootstrap + card
rep('''  function Wallet(game, opts) {
    opts = opts || {};
    this.game = game || "unknown";
    this.creditsKey = opts.creditsKey || "slot_credits";
    this.cardKey = opts.cardKey || "slot_card";
    this.journal = loadJournal();          /* legacy 后端的内存副本 */
    this.backend = "pending";              /* "idb" | "legacy" */
    this._store = null;
    var self = this;
    this.ready = (CasinoCore.IdbStore
      ? CasinoCore.IdbStore.open().then(function (store) {
          self._store = store;
          self.backend = "idb";
          /* 以 IDB 为权威重建镜像（覆盖崩溃时镜像落后一拍的残留窗口） */
          return store.snapshot().then(function (snap) {
            self._mirrorFrom(snap);
            return "idb";
          });
        })
      : Promise.reject(new Error("no IdbStore")))
      .catch(function () {
        self.backend = "legacy";
        return "legacy";
      });
  }''',
'''  function Wallet(game, opts) {
    opts = opts || {};
    this.game = game || "unknown";
    this.creditsKey = opts.creditsKey || "slot_credits";
    this.cardKey = opts.cardKey || "slot_card";
    this._seed = opts.seed;                /* 首次运行（IDB 无记录）时的播种值 */
    this._seedCard = opts.cardSeed;
    this.journal = loadJournal();          /* legacy 后端的内存副本 */
    this.backend = "pending";              /* "idb" | "legacy" */
    this._store = null;
    var self = this;
    this.ready = (CasinoCore.IdbStore
      ? CasinoCore.IdbStore.open().then(function (store) {
          self._store = store;
          self.backend = "idb";
          /* 首次运行引导：IDB 还没有账户记录时，用页面初值 / 镜像播种 */
          var sc = (self._seed != null) ? self._seed : loadNum(self.creditsKey, NaN);
          var sk = (self._seedCard != null) ? self._seedCard : loadNum(self.cardKey, NaN);
          return store.bootstrap(isFinite(sc) ? sc : null, isFinite(sk) ? sk : null)
            .then(function () { return store.snapshot(); })
            .then(function (snap) {
              /* 以 IDB 为权威重建镜像（覆盖崩溃时镜像落后一拍的残留窗口） */
              self._mirrorFrom(snap);
              return "idb";
            });
        })
      : Promise.reject(new Error("no IdbStore")))
      .catch(function () {
        self.backend = "legacy";
        return "legacy";
      });
  }''')

# 2) 镜像写入 card
rep('''  Wallet.prototype._mirrorFrom = function (snap) {
    save(this.creditsKey, snap.credits);
    try { localStorage.setItem(JKEY, JSON.stringify((snap.log || []).slice(-JCAP))); } catch (e) {}
  };''',
'''  Wallet.prototype._mirrorFrom = function (snap) {
    save(this.creditsKey, snap.credits);
    if (snap.card !== undefined) save(this.cardKey, snap.card);
    try { localStorage.setItem(JKEY, JSON.stringify((snap.log || []).slice(-JCAP))); } catch (e) {}
  };

  /* 银行卡余额（同步读镜像） */
  Wallet.prototype.cardBalance = function () {
    return Math.max(0, Math.floor(loadNum(this.cardKey, 0)));
  };''')

# 3) 新 API：adjust / setTo / transferCard
marker = "  /* ================= legacy 回退后端（原 localStorage 同步实现） ================= */"
assert marker in s
new_api = '''  /* 直接调整积分（存取款/补给/奖池派发等旁路统一的原子入口）→ Promise<balance>。
     delta<0 且余额不足时拒绝（余额不变）。 */
  Wallet.prototype.adjust = function (delta, type) {
    var self = this;
    delta = Math.floor(delta);
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.adjust(delta, type || "ADJUST", self.game).then(function (r) {
          return self._afterIdb(r).then(function () { return self.balance(); });
        });
      }
      return Promise.resolve(self._legacyAdjust(delta));
    });
  };

  /* 直接设定积分（重新开始 / 补给到起始资金）→ Promise<balance> */
  Wallet.prototype.setTo = function (target, type) {
    var self = this;
    target = Math.max(0, Math.floor(target));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.setTo(target, type || "TOPUP", self.game).then(function (r) {
          return self._afterIdb(r).then(function () { return self.balance(); });
        });
      }
      return Promise.resolve(self._legacySetTo(target));
    });
  };

  /* 卡↔积分原子互转：dir="in" 积分→卡；dir="out" 卡→积分（amount 省略=全部取出）
     → Promise<{ok, credits, card, amount?}> */
  Wallet.prototype.transferCard = function (dir, amount) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.transferCard(dir, amount).then(function (r) {
          return self._afterIdb(r).then(function () {
            return { ok: r.ok, credits: self.balance(), card: self.cardBalance(), amount: r.amount };
          });
        });
      }
      return Promise.resolve(self._legacyTransferCard(dir, amount));
    });
  };

'''
s = s.replace(marker, new_api + marker)

# 4) legacy 实现
marker2 = "  CasinoCore.Wallet = Wallet;"
assert marker2 in s
legacy = '''  Wallet.prototype._legacyAdjust = function (delta) {
    var cur = this.balance();
    var after = cur + delta;
    if (after < 0) return cur;
    save(this.creditsKey, after);
    return after;
  };
  Wallet.prototype._legacySetTo = function (target) {
    save(this.creditsKey, target);
    return target;
  };
  Wallet.prototype._legacyTransferCard = function (dir, amount) {
    var cr = this.balance(), cd = this.cardBalance();
    var amt = (amount == null || !isFinite(amount)) ? (dir === "out" ? cd : cr) : Math.max(0, Math.floor(amount));
    if (dir === "in") { if (cr < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cr -= amt; cd += amt; }
    else { if (cd < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cd -= amt; cr += amt; }
    save(this.creditsKey, cr);
    save(this.cardKey, cd);
    return { ok: true, credits: cr, card: cd, amount: amt };
  };

'''
s = s.replace(marker2, legacy + marker2)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js 扩展完成")
