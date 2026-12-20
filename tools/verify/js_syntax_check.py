import re, sys, subprocess, tempfile, os

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
files = ["slot_machine.html", "baccarat.html", "blackjack.html", "dice.html", "texas_holdem.html"]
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
sys.exit(rc)
