import re, sys, subprocess, tempfile, os

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
files = ["slot_machine.html", "baccarat.html", "blackjack.html", "dice.html", "texas_holdem.html"]
# 纯 JS 引擎/核心模块：直接 node --check（R5：新增 slot_round_engine.js）
js_modules = [
    "core/seal_auth.js", "core/seal_segments.js", "core/idb_store.js", "core/wallet.js", "core/round_store.js", "core/byte_queue.js", "core/random.js", "core/rng_audit.js",
    "engines/slot_engine.js", "engines/slot_round_engine.js", "engines/holdem_engine.js",
    "engines/baccarat_engine.js", "engines/sicbo_engine.js",
]
rc = 0
for name in files:
    path = os.path.join(ROOT, name)
    s = open(path, encoding="utf-8").read()
    blocks = re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", s, re.S)
    js = "\n".join(blocks)
    fd, tmp = tempfile.mkstemp(suffix=".js")
    os.write(fd, js.encode("utf-8"))
    os.close(fd)
    r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
    print(f"{name}: {'OK' if r.returncode == 0 else 'FAIL'} ({len(blocks)} inline blocks)")
    if r.returncode:
        rc = 1
        print(r.stderr[:800])
    os.unlink(tmp)

for mod in js_modules:
    path = os.path.join(ROOT, mod)
    if not os.path.exists(path):
        print(f"{mod}: SKIP (缺失)")
        continue
    r = subprocess.run(["node", "--check", path], capture_output=True, text=True)
    print(f"{mod}: {'OK' if r.returncode == 0 else 'FAIL'}")
    if r.returncode:
        rc = 1
        print(r.stderr[:800])
sys.exit(rc)
