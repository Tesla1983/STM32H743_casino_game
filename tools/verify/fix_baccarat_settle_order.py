# -*- coding: utf-8 -*-
"""baccarat applySettle：先原子收口（IDB 幂等保证重放安全），再落 h.settled 标志。"""
import io
p = "baccarat.html"
s = io.open(p, encoding="utf-8").read()

old = '''  async function applySettle(h, opts){
    opts = opts || {};
    var st = settleOf(h, h.bet);
    // 双保险：先把「已结算」写进存档，再动余额。三件事在同一个同步块里做完，
    // 浏览器不可能在中间插进一次刷新，所以不存在"半结算"状态。
    h.settled = true; saveHand(h);'''
new = '''  async function applySettle(h, opts){
    opts = opts || {};
    var st = settleOf(h, h.bet);
    /* 幂等顺序（IDB 原子账本版）：先做结算事务（settleById 在账本内幂等），
       再落 h.settled 标志。若在两者之间崩溃/刷新：resume 会再跑一次
       applySettle → settleById 命中已 SETTLED 成 no-op → 再落标志，既不漏派彩
       也不重复派彩（旧同步版"先落标志再动钱"的窗口在异步事务下会漏派彩）。 */'''
assert s.count(old) == 1
s = s.replace(old, new)

old2 = '''    credits = (h.tx ? await wallet.settleById(h.tx, st.credit) : credits + st.credit);
    if (st.credit > 0){'''
new2 = '''    credits = (h.tx ? await wallet.settleById(h.tx, st.credit) : credits + st.credit);
    if (h.settled !== true){ h.settled = true; saveHand(h); }   /* 结算事务已提交后再落标志 */
    if (st.credit > 0){'''
assert s.count(old2) == 1
s = s.replace(old2, new2)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("baccarat applySettle 顺序已修正")
