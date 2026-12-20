# -*- coding: utf-8 -*-
"""P0-4 strict 模式端到端验证（不占 COM9 的组合）。"""
import json, subprocess, sys, time, urllib.request, urllib.error

BASE = ["py", "-3.12", "trng_server.py"]

def get(port, path):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()

# 1) strict 离线桥（os 熵，不占串口）：/rnd 必须 503
p1 = subprocess.Popen(BASE + ["--port", "8796", "--offline", "--entropy", "os", "--strict"],
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(6)
st, body = get(8796, "/rnd?n=8")
stt, sb = get(8796, "/status")
ok1 = st == 503 and b"offline" in body
ok2 = json.loads(sb).get("strict") is True
print(("OK " if ok1 else "FAIL") + f" strict+offline /rnd → {st} {body[:60]}")
print(("OK " if ok2 else "FAIL") + " /status 带 strict=true")
p1.terminate()

# 2) strict 在线桥（真板 H743）：健康直供应放行
p2 = subprocess.Popen(BASE + ["--port", "8797", "--strict"],
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(12)   # 等板连接 + 缓冲
st, body = get(8797, "/rnd?n=8")
stt, sb = get(8797, "/status")
j = json.loads(sb)
ok3 = st == 200 and len(body) == 8 and j.get("strict") is True and j.get("ok") is True
print(("OK " if ok3 else "FAIL") + f" strict+online(healthy) /rnd → {st} len={len(body)} strict={j.get('strict')} ok={j.get('ok')}")
p2.terminate()
sys.exit(0 if (ok1 and ok2 and ok3) else 1)
