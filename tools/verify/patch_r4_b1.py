# -*- coding: utf-8 -*-
"""第四轮批次1：strict 重复代码清理（P2-7）+ blackjack placeBet 扣款前熵门（P1-3）。"""
import io
import re

def dedup(path):
    """删除重复的 entropyStrictDenied helper 定义、重复入口检查、重复 i18n 键。"""
    s = io.open(path, encoding="utf-8").read()
    n0 = s.count("function entropyStrictDenied")
    # 1) helper 定义：只保留第一份（含前置注释块）
    pat = re.compile(r"(/\* P0-4 strict 熵门[^\n]*\n(?:[^\n]*\n)*?)?  function entropyStrictDenied\(\)\{(?:[^}]|\}(?!\s*$))*?\n  \}\n", re.M)
    blocks = list(pat.finditer(s))
    if len(blocks) > 1:
        first = blocks[0]
        for m in reversed(blocks[1:]):
            s = s[:m.start()] + s[m.end():]
    # 2) 入口检查行去重
    lines = s.split("\n")
    out, seen = [], set()
    for ln in lines:
        key = ln.strip()
        if key.startswith("if (entropyStrictDenied())") and key in seen:
            continue
        if key.startswith("if (entropyStrictDenied())"):
            seen.add(key)
        out.append(ln)
    s = "\n".join(out)
    # 3) i18n 重复键去重（同名键只留第一份）
    seen_keys, out2 = set(), []
    for ln in s.split("\n"):
        m = re.match(r'\s*"msg\.srcDenied":"', ln)
        if m and ln.strip() in seen_keys:
            continue
        if m:
            seen_keys.add(ln.strip())
        out2.append(ln)
    s = "\n".join(out2)
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    after = s.count("function entropyStrictDenied")
    print(f"{path}: helper {n0}->{after}")

for f in ["dice.html", "baccarat.html", "blackjack.html", "texas_holdem.html", "slot_machine.html"]:
    dedup(f)

# blackjack placeBet 扣款前熵门（P1-3）
p = "blackjack.html"
s = io.open(p, encoding="utf-8").read()
old = """  async function placeBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }"""
new = """  async function placeBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }
    /* P1-3：strict 熵门必须在扣款之前——先押注后拦截会留 PENDING 等恢复机制兜底 */
    if (entropyStrictDenied()){ setHintKey("msg.srcDenied"); return; }"""
assert s.count(old) == 1
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("blackjack placeBet 熵门 OK")
