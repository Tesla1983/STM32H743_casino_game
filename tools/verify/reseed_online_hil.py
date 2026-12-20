# -*- coding: utf-8 -*-
"""在线模式 HIL：打取数负载触发真实重播种，采样 + 审计闭环验证。"""
import json
import subprocess
import sys
import time
import urllib.request

def get(path, timeout=5):
    with urllib.request.urlopen("http://127.0.0.1:8765" + path, timeout=timeout) as r:
        return r.read()

# 等桥就绪
for _ in range(30):
    try:
        j = json.loads(get("/status"))
        if j.get("ok"):
            break
    except Exception:
        time.sleep(0.5)
else:
    print("桥未就绪"); sys.exit(1)
print("桥就绪: mode=", j.get("mode"), "source=", j.get("source"))

# 采样窗口跨负载：先起采样器（8s），2s 后打负载 → 窗口内捕获 Δreseeds>0
open("reseed_runtime.jsonl", "w").close()
sampler = subprocess.Popen([sys.executable, "tools/verify/reseed_sampler.py",
                            "--interval", "1", "--duration", "8"],
                           stdout=subprocess.DEVNULL)
time.sleep(2)

# 打负载：>16KB 触发至少 2 次重播种（阈值 8192）
total = 0
for i in range(40):
    total += len(get(f"/rnd?n=512"))
print(f"负载完成: 取 {total} 字节")
sampler.wait()

# 审计
r = subprocess.run([sys.executable, "rng_audit.py", "reseed_runtime.jsonl",
                    "--source", "reseedlog", "--quiet"], capture_output=True, text=True)
print("审计退出码:", r.returncode)

# 解析最终样本展示 reseeds（离线桥看 offline_drbg，在线混流看 whiten）
last = json.loads(open("reseed_runtime.jsonl").read().strip().splitlines()[-1])
od = last.get("offline_drbg") or {}
w = last.get("whiten") or {}
reseeds = max(od.get("reseeds", 0), w.get("reseeds", 0))
print(f"最终计数: reseeds={reseeds} misses={od.get('reseed_misses', w.get('reseed_misses', 0))} "
      f"generated={od.get('generated')} mixed={w.get('mixed_bytes')} (mode={last.get('mode')})")
sys.exit(0 if (r.returncode == 0 and reseeds >= 2) else 1)
