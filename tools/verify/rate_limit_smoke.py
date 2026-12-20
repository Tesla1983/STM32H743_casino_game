# -*- coding: utf-8 -*-
"""trng_server 限流冒烟：正常取数 + 高频轰炸触发 429。"""
import urllib.request, time, json, sys

BASE = "http://127.0.0.1:8795"

def get(path):
    try:
        with urllib.request.urlopen(BASE + path, timeout=5) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()

# 等服务起来
for _ in range(30):
    try:
        code, body = get("/status")
        if code == 200:
            break
    except Exception:
        time.sleep(0.3)
else:
    print("服务未就绪"); sys.exit(1)

j = json.loads(body)
print("status ok:", j.get("ok"), "mode:", j.get("mode") or j.get("source", "os"))

# 正常取数
code, data = get("/rnd?n=64")
print("正常取数:", code, "字节数:", len(data))
assert code == 200 and len(data) == 64, "正常取数失败"
print("OK 正常 /rnd 可用")

# 高频轰炸：一秒内打 100 发，应出现 429
codes = {}
t0 = time.time()
for i in range(100):
    try:
        c, _ = get("/rnd?n=1")
    except urllib.error.HTTPError as e:
        c = e.code
    codes[c] = codes.get(c, 0) + 1
dt = time.time() - t0
print(f"轰炸 {dt:.2f}s 状态分布: {codes}")
assert codes.get(429, 0) > 0, "限流未生效"
assert codes.get(200, 0) > 0, "限流把正常请求也全杀了（不应发生）"
print("OK 高频请求被 429 限流，且部分请求正常放行")

# 冷却后恢复
time.sleep(1.2)
code, data = get("/rnd?n=32")
print("冷却后取数:", code, "字节数:", len(data))
assert code == 200 and len(data) == 32, "限流冷却后未恢复"
print("OK 冷却后恢复正常")

print("\n限流冒烟 PASS")
