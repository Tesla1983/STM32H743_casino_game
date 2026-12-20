#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""reseed_sampler.py —— 真机重播种计数采集器（评审遗留项落地）。

周期性轮询在线桥 /status，抽取重播种相关运行时计数，追加写 JSONL：
    {"ts": 1797..., "up": true, "mode": "online", "source": "h743",
     "reconnects": 0, "buffered": 4096, "last_data_age": 0.1,
     "whiten": {"active": true, "reseeds": 3, "reseed_misses": 0,
                "mixed_bytes": 24576},
     "entropy": {"port": "H743:COM9", "bytes_total": 123456,
                 "pulls": 789, "derivations": 100, "reservoir": 200}}
桥不在线时写 {"ts":..., "up": false, "err": "..."}。

之后用 rng_audit.py --source reseedlog reseed_runtime.jsonl 做审计。

用法:
  py -3.12 tools/verify/reseed_sampler.py --interval 5 --duration 300
  py -3.12 tools/verify/reseed_sampler.py            # 一直采到 Ctrl-C
"""
import argparse
import json
import sys
import time
import urllib.request

BRIDGE_PORTS = range(8765, 8785)


def find_bridge(timeout=0.4):
    """在约定端口段找在线桥，返回 base URL 或 None。"""
    for port in BRIDGE_PORTS:
        base = f"http://127.0.0.1:{port}"
        try:
            with urllib.request.urlopen(base + "/status", timeout=timeout) as r:
                j = json.loads(r.read().decode("utf-8", "replace") or "{}")
            if isinstance(j, dict) and "buffered" in j and "reconnects" in j:
                return base, j
        except Exception:
            continue
    return None, None


def sample():
    base, j = find_bridge()
    if not base:
        return {"ts": time.time(), "up": False, "err": "no bridge on 8765..8784"}
    rec = {
        "ts": time.time(),
        "up": True,
        "mode": j.get("mode") or j.get("source", ""),
        "source": j.get("source", ""),
        "reconnects": j.get("reconnects", 0),
        "buffered": j.get("buffered", 0),
        "last_data_age": j.get("last_data_age"),
    }
    w = j.get("whiten") or {}
    rec["whiten"] = {"active": bool(w.get("active")),
                     "reseeds": int(w.get("reseeds", 0)),
                     "reseed_misses": int(w.get("reseed_misses", 0)),
                     "mixed_bytes": int(w.get("mixed_bytes", 0))}
    e = j.get("entropy") or {}
    rec["entropy"] = {"port": e.get("port"),
                      "bytes_total": int(e.get("bytes_total", 0) or 0),
                      "pulls": int(e.get("pulls", 0) or 0),
                      "derivations": int(e.get("derivations", 0) or 0),
                      "reservoir": int(e.get("reservoir", 0) or 0)}
    if j.get("mode") == "offline":
        d = j.get("drbg") or {}
        rec["offline_drbg"] = {"seeded_with_h743": bool(d.get("seeded_with_h743")),
                               "reseeds": int(d.get("reseeds", 0)),
                               "reseed_misses": int(d.get("reseed_misses", 0)),
                               "reseed_bytes": int(d.get("reseed_bytes", 0) or 0),
                               "generated": int(j.get("generated", 0) or 0),
                               "generated_total": int(d.get("generated_total", 0) or 0),
                               "reseeds_total": int(d.get("reseeds_total", 0) or 0),
                               "reseed_misses_total": int(d.get("reseed_misses_total", 0) or 0),
                               "reseed_generation": int(d.get("reseed_generation", 0) or 0),
                               "seed_from": d.get("seed_from")}
    return rec


def main():
    ap = argparse.ArgumentParser(description="真机重播种计数采集器")
    ap.add_argument("--interval", type=float, default=5.0, help="采样间隔秒（默认 5）")
    ap.add_argument("--duration", type=float, default=0, help="采集时长秒（0=直到 Ctrl-C）")
    ap.add_argument("--out", default="reseed_runtime.jsonl", help="输出 JSONL 路径")
    a = ap.parse_args()

    print(f"[reseed-sampler] 每 {a.interval:g}s 采样一次 → {a.out}"
          + (f"，时长 {a.duration:g}s" if a.duration > 0 else "，直到 Ctrl-C"))
    n = 0
    t0 = time.time()
    try:
        while True:
            rec = sample()
            with open(a.out, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            n += 1
            if rec.get("up"):
                w = rec["whiten"]
                print(f"\r[{n:5d}] reseeds={w['reseeds']:<6} misses={w['reseed_misses']:<4} "
                      f"mixed={w['mixed_bytes']:<10} reconnects={rec['reconnects']:<4} "
                      f"buffered={rec['buffered']:<6}", end="")
            else:
                print(f"\r[{n:5d}] 桥不在线: {rec.get('err','')[:40]}", end="")
            if a.duration > 0 and time.time() - t0 >= a.duration:
                break
            time.sleep(a.interval)
    except KeyboardInterrupt:
        print(f"\n[reseed-sampler] 手动停止，共 {n} 条样本写入 {a.out}")
        return 0
    print(f"\n[reseed-sampler] 完成，共 {n} 条样本写入 {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
