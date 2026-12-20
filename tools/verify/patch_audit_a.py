# -*- coding: utf-8 -*-
"""审计批次A：P2-1 js_syntax_check cwd 依赖修复 + P1-6 trng_server 注释修正。"""
import io

# P2-1：以脚本自身目录推导项目根，任意 cwd 可调用
p = "tools/verify/js_syntax_check.py"
s = io.open(p, encoding="utf-8").read()
old = """import re, sys, subprocess, tempfile, os
files = ["slot_machine.html", "baccarat.html", "blackjack.html", "dice.html", "texas_holdem.html"]
rc = 0
for p in files:
    s = open(p, encoding="utf-8").read()"""
new = """import re, sys, subprocess, tempfile, os

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
files = ["slot_machine.html", "baccarat.html", "blackjack.html", "dice.html", "texas_holdem.html"]
rc = 0
for name in files:
    path = os.path.join(ROOT, name)
    s = open(path, encoding="utf-8").read()"""
assert s.count(old) == 1
s = s.replace(old, new)
old = """    r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
    print(f"{p}: {'OK' if r.returncode == 0 else 'FAIL'} ({len(blocks)} inline blocks)")"""
new = """    r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
    print(f"{name}: {'OK' if r.returncode == 0 else 'FAIL'} ({len(blocks)} inline blocks)")"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("js_syntax_check cwd 修复 OK")

# P1-6：trng_server 顶部注释与实际 CORS 白名单一致
p = "trng_server.py"
s = io.open(p, encoding="utf-8").read()
old = """    所有响应带 Access-Control-Allow-Origin: *（页面与桥不同端口，需 CORS）"""
new = """    CORS: 仅允许本机来源（127.0.0.1/localhost 端口 8788~8807）、file://（Origin=null）
          与无 Origin 的本机脚本；其余来源 403。见 _origin_ok() 实现。"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("trng_server 注释修正 OK")
