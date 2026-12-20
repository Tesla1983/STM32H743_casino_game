# -*- coding: utf-8 -*-
"""把四个游戏的内联 ByteQueue/rndInt 替换为 CasinoCore 委托，并接入 wallet/sicbo 引擎（dice）。"""
import re, io, sys

BQ_BLOCK = re.compile(
    r"\n(?:[^\n]*字节流[^\n]*\n)?"
    r"\s*function ByteQueue\(\)\{ this\.buf = new Uint8Array\(0\); this\.p = 0; \}\n"
    r"\s*ByteQueue\.prototype\.ensure = async function\(n\)\{\n"
    r".*?"
    r"\s*throw new Error\(\"DATA:entropy bias\"\);\n"
    r"\s*\}\n",
    re.S,
)

REPL = {
    "baccarat.html": (
        "baccarat", 1024,
        "  /* 字节队列与拒绝采样收敛到 core/byte_queue.js + core/random.js（CasinoCore）。\n"
        "     本页注入字节来源（fetchBytesSafe）与批大小口径（1024，与原实现一致）。 */\n"
        "  var rndInt = CasinoCore.rndInt;\n"
        "  function newQueue(){ return new CasinoCore.ByteQueue(fetchBytesSafe, { minFetch: 1024 }); }\n",
    ),
    "blackjack.html": (
        "blackjack", 1024,
        "  /* 字节队列与拒绝采样收敛到 core/byte_queue.js + core/random.js（CasinoCore）。\n"
        "     本页注入字节来源（fetchBytesSafe）与批大小口径（1024，与原实现一致）。 */\n"
        "  var rndInt = CasinoCore.rndInt;\n"
        "  function newQueue(){ return new CasinoCore.ByteQueue(fetchBytesSafe, { minFetch: 1024 }); }\n",
    ),
    "dice.html": (
        "dice", 64,
        "  /* 字节队列与拒绝采样收敛到 core/byte_queue.js + core/random.js（CasinoCore）。\n"
        "     本页注入字节来源（fetchBytesSafe）与批大小口径（64，与原实现一致）。 */\n"
        "  var rndInt = CasinoCore.rndInt;\n"
        "  function newQueue(){ return new CasinoCore.ByteQueue(fetchBytesSafe, { minFetch: 64 }); }\n",
    ),
    "texas_holdem.html": (
        "holdem", 64,
        "  /* 字节队列与拒绝采样收敛到 core/byte_queue.js + core/random.js（CasinoCore）。\n"
        "     本页注入字节来源（fetchBytesSafe）与批大小口径（64，与原实现一致）。 */\n"
        "  var rndInt = CasinoCore.rndInt;\n"
        "  function newQueue(){ return new CasinoCore.ByteQueue(fetchBytesSafe, { minFetch: 64 }); }\n",
    ),
}

for fname, (game, minf, repl) in REPL.items():
    s0 = io.open(fname, encoding="utf-8").read()
    if "newQueue()" in s0:
        print(f"{fname}: 已处理过，跳过")
        continue
    s = s0
    m = BQ_BLOCK.search(s)
    assert m, f"{fname}: ByteQueue/rndInt block not found"
    s = s[: m.start()] + "\n" + repl + s[m.end():]

    # q 的创建点改为注入 fetchBytesSafe 的新构造
    n_before = s.count("new ByteQueue()")
    assert n_before >= 1, fname
    s = s.replace("new ByteQueue()", "newQueue()")

    io.open(fname, "w", encoding="utf-8", newline="").write(s)
    print(f"{fname}: 内联块已替换，{n_before} 处 newQueue()")

# ---- dice.html：settleOf 迁到引擎 + wallet 接入 ----
s = io.open("dice.html", encoding="utf-8").read()

# 1) 删除内联 settleOf，委托引擎
m = re.search(
    r"\n  function settleOf\(dice, bets\)\{\n.*?\n  \}\n",
    s, re.S,
)
assert m, "dice: settleOf not found"
s = s[: m.start()] + (
    "\n  /* 结算引擎收敛到 engines/sicbo_engine.js（纯函数，可 Node 单测） */\n"
    "  var settleOf = CasinoCore.sicbo.settleOf;\n"
) + s[m.end():]

# 2) wallet 接入 doRoll 的三个资金点 + 初始化恢复
s = s.replace(
    "    credits -= total;                     // 先扣注，结算后按赔付返还\n    lsSave(LS.credits, credits);\n",
    "    /* 统一钱包：扣注入流水（PENDING），结算/退款闭环，防重复结算与悬空注金 */\n"
    "    var tx = wallet.bet(total);\n"
    "    if (!tx){ setHintKey(\"msg.noCredit\", null, true); rolling = false; rollBtn.disabled = false;\n"
    "      clearBtn.disabled = false; Array.prototype.forEach.call(document.querySelectorAll(\".spot\"), function(el){ el.disabled = false; }); return; }\n"
    "    credits = wallet.balance();          // 以存储为准同步视图\n",
)

s = s.replace(
    "      var r = settleOf(d, bet);\n      credits += r.payout;\n      lsSave(LS.credits, credits);\n",
    "      var r = settleOf(d, bet);\n"
    "      credits = wallet.settle(tx, r.payout);   // 幂等结算（含本金返还）\n",
)

s = s.replace(
    "      // 随机源不可用：整手退回，不扣分\n      credits += total;\n      lsSave(LS.credits, credits);\n",
    "      // 随机源不可用：整手退回，不扣分（wallet.refund 幂等）\n"
    "      credits = wallet.refund(tx);\n",
)

# 3) 初始化处创建 wallet 并恢复遗留 PENDING（放在 q 创建之后）
m = re.search(r"(\n  var q = newQueue\(\);\n)", s)
assert m, "dice: q creation not found"
s = s[: m.end()] + (
    "\n"
    "  /* 统一钱包：交易流水 + 幂等结算；启动时把上次会话遗留的 PENDING 注金退回 */\n"
    "  var wallet = new CasinoCore.Wallet(\"dice\");\n"
    "  var _recovered = wallet.recover();\n"
    "  if (_recovered) lsSave(LS.credits, wallet.balance());\n"
) + s[m.end():]

io.open("dice.html", "w", encoding="utf-8", newline="").write(s)
print("dice.html: settleOf 迁引擎 + wallet 闭环接入完成")

# 校验：不应再有内联定义残留
for fname in REPL:
    s = io.open(fname, encoding="utf-8").read()
    assert "function ByteQueue()" not in s, fname
    assert "async function rndInt(" not in s, fname
print("校验：四游戏均无内联 ByteQueue/rndInt 残留")
