# -*- coding: utf-8 -*-
"""rng_audit: 单调累计计数器优先（评审二轮 4.2）。"""
import io

p = "rng_audit.py"
s = io.open(p, encoding="utf-8").read()

old = '''    def counters(e):
        od = e.get("offline_drbg")
        if od:
            return {"reseeds": int(od.get("reseeds", 0)),
                    "misses": int(od.get("reseed_misses", 0)),
                    "bytes": int(od.get("generated", 0)),
                    "threshold": int(od.get("reseed_bytes", 0) or RESEED_BYTES_DEFAULT),
                    "kind": "offline-drbg"}'''
new = '''    def counters(e):
        od = e.get("offline_drbg")
        if od:
            # 单调累计计数器优先（generated_total/reseeds_total/reseed_misses_total
            # 永不清零，审计直接求差；旧日志没有这些字段时回退锯齿/分段值）
            if "generated_total" in od:
                return {"reseeds": int(od.get("reseeds_total", 0)),
                        "misses": int(od.get("reseed_misses_total", 0)),
                        "bytes": int(od.get("generated_total", 0)),
                        "threshold": int(od.get("reseed_bytes", 0) or RESEED_BYTES_DEFAULT),
                        "kind": "offline-drbg", "mono": True}
            return {"reseeds": int(od.get("reseeds", 0)),
                    "misses": int(od.get("reseed_misses", 0)),
                    "bytes": int(od.get("generated", 0)),
                    "threshold": int(od.get("reseed_bytes", 0) or RESEED_BYTES_DEFAULT),
                    "kind": "offline-drbg", "mono": False}'''
assert old in s
s = s.replace(old, new)

old = '''        total_est = 0
        prev_bytes = None
        for e in ups:
            cc = counters(e)
            if cc is None:
                continue
            b = cc["bytes"]
            if prev_bytes is not None:
                d = b - prev_bytes
                if d >= 0:
                    total_est += d
                else:
                    total_est += (thr - prev_bytes) + b
            prev_bytes = b
        crossings = int(total_est // thr) if thr else 0'''
new = '''        if c0 is not None and c1 is not None and c0.get("mono") and c1.get("mono"):
            # 单调累计：直接求差，不再猜测两次采样间发生了几次清零
            total_est = max(0, c1["bytes"] - c0["bytes"])
            src_desc = "单调累计差"
        else:
            # 旧日志回退：锯齿序列重建（generated 每次重播种清零）
            total_est = 0
            prev_bytes = None
            for e in ups:
                cc = counters(e)
                if cc is None:
                    continue
                b = cc["bytes"]
                if prev_bytes is not None:
                    d = b - prev_bytes
                    if d >= 0:
                        total_est += d
                    else:
                        total_est += (thr - prev_bytes) + b
                prev_bytes = b
            src_desc = "锯齿重建"
        crossings = int(total_est // thr) if thr else 0'''
assert old in s
s = s.replace(old, new)

old = '''            f"估算产出 {total_est} 字节 / 阈值 {thr}"))'''
new = '''            f"{src_desc}产出 {total_est} 字节 / 阈值 {thr}"))'''
assert old in s
s = s.replace(old, new)

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("rng_audit 单调计数器优先 OK")
