# -*- coding: utf-8 -*-
"""legacy 跨实例一致性：balance 读镜像；公开 API legacy 分支操作前 _sync 重读。"""
import io
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# balance/cardBalance 还原读镜像（_commitLegacy 同步落盘，镜像即最新；跨实例/外部直改也能感知）
("""  /* 当前余额（同步读镜像；页面内存余额由调用方维护为视图） */
  Wallet.prototype.balance = function () {
    if (this.backend === "legacy" && this._st) return Math.max(0, Math.floor(this._st.credits));
    return Math.max(0, Math.floor(loadNum(this.creditsKey, 0)));
  };""",
 """  /* 当前余额（同步读镜像；页面内存余额由调用方维护为视图）。
     legacy 的内存态在 _commitLegacy 时同步落盘镜像，镜像即最新；别的实例
     落盘后这里读镜像也能感知（本实例自己的内存态在下次操作前 _sync 重吸收）。 */
  Wallet.prototype.balance = function () {
    return Math.max(0, Math.floor(loadNum(this.creditsKey, 0)));
  };"""),
("""  /* 银行卡余额（同步读镜像） */
  Wallet.prototype.cardBalance = function () {
    if (this.backend === "legacy" && this._st) return Math.max(0, Math.floor(this._st.card));
    return Math.max(0, Math.floor(loadNum(this.cardKey, 0)));
  };""",
 """  /* 银行卡余额（同步读镜像） */
  Wallet.prototype.cardBalance = function () {
    return Math.max(0, Math.floor(loadNum(this.cardKey, 0)));
  };"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:50]
    s = s.replace(old, new)

# 9 个 legacy 分支：操作前 _sync 重读存储
n = 0
for name, args in [
    ("_legacyBet", "amount"), ("_legacyStake", "amount"), ("_legacySettle", "tx, payout"),
    ("_legacyRefund", "tx"), ("_legacyCloseRound", "ids, totalReturn"), ("_legacyRecover", "opt"),
    ("_legacyAdjust", "delta"), ("_legacySetTo", "target"), ("_legacyTransferCard", "dir, amount"),
]:
    old = "var _r = self.%s(%s); self._notifyLegacy(); return Promise.resolve(_r);" % (name, args)
    new = "self._sync(); var _r = self.%s(%s); self._notifyLegacy(); return Promise.resolve(_r);" % (name, args)
    assert s.count(old) == 1, name
    s = s.replace(old, new)
    n += 1
print("legacy 分支前置 _sync:", n)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("OK")
