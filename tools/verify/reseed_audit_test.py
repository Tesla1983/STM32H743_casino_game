# -*- coding: utf-8 -*-
"""重播种运行时审计自测：合成健康/异常 JSONL，验证判定与退出码。

用法: py -3.12 tools/verify/reseed_audit_test.py
"""
import json
import subprocess
import sys
import tempfile
import os
import time

RA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "rng_audit.py")


def write_jsonl(path, samples):
    with open(path, "w", encoding="utf-8") as f:
        for s in samples:
            f.write(json.dumps(s) + "\n")


def mk(up=True, ts=0.0, **kw):
    rec = {"ts": 1797000000.0 + ts, "up": up, "mode": "online", "source": "h743",
           "reconnects": 0, "buffered": 4096, "last_data_age": 0.1,
           "whiten": {"active": True, "reseeds": 0, "reseed_misses": 0, "mixed_bytes": 0},
           "entropy": {"port": "H743:COM9", "bytes_total": 1000,
                       "pulls": 10, "derivations": 1, "reservoir": 200}}
    if not up:
        rec = {"ts": 1797000000.0 + ts, "up": False, "err": "no bridge on 8765..8784"}
        return rec
    rec["whiten"].update(kw.pop("whiten", {}))
    rec["entropy"].update(kw.pop("entropy", {}))
    rec.update(kw)
    return rec


pass_n = fail_n = 0


def t(name, ok, detail=""):
    global pass_n, fail_n
    print(f"{'OK  ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))
    pass_n, fail_n = pass_n + (1 if ok else 0), fail_n + (0 if ok else 1)


def audit(path):
    r = subprocess.run([sys.executable, RA, path, "--source", "reseedlog",
                        "--json", path + ".rep.json", "--quiet"],
                       capture_output=True, text=True)
    if not os.path.exists(path + ".rep.json"):
        raise RuntimeError(f"审计未产出报告 rc={r.returncode} stderr={r.stderr[:500]} stdout={r.stdout[:300]}")
    rep = json.load(open(path + ".rep.json"))
    return r.returncode, rep


# ---------- 1) 健康窗口：1 次重播种、无 miss、无掉线 ----------
with tempfile.TemporaryDirectory() as td:
    p = os.path.join(td, "healthy.jsonl")
    write_jsonl(p, [
        mk(ts=0, whiten={"reseeds": 0, "misses": 0, "mixed_bytes": 0} | {},
           entropy={"bytes_total": 1000}),
        mk(ts=50, whiten={"reseeds": 0, "reseed_misses": 0, "mixed_bytes": 7000},
           entropy={"bytes_total": 1044}),
        mk(ts=100, whiten={"reseeds": 1, "reseed_misses": 0, "mixed_bytes": 16000},
           entropy={"bytes_total": 1088}),
    ])
    code, rep = audit(p)
    t("健康窗口退出码=0", code == 0, f"风险={rep['overall_risk']}")
    ids = {f["id"]: f["verdict"] for f in rep["findings"]}
    t("RT-WIN PASS（混流已激活）", ids.get("RT-WIN") == "PASS", str(ids.get("RT-WIN")))
    t("RT-MISS PASS（零错过）", ids.get("RT-MISS") == "PASS")
    t("RT-CONS PASS（增量一致）", ids.get("RT-CONS") == "PASS")
    t("RT-LINK PASS（无掉线）", ids.get("RT-LINK") == "PASS")
    t("RT-ENT PASS（熵源供字够）", ids.get("RT-ENT") == "PASS")

# ---------- 2) 异常窗口：3 次 miss + 2 次串口重连 + 桥离线 ----------
with tempfile.TemporaryDirectory() as td:
    p = os.path.join(td, "faulty.jsonl")
    write_jsonl(p, [
        mk(ts=0, whiten={"reseeds": 1, "reseed_misses": 0, "mixed_bytes": 8192},
           entropy={"bytes_total": 1088}),
        mk(ts=30, up=False),
        mk(ts=60, up=False),
        mk(ts=90, whiten={"reseeds": 1, "reseed_misses": 3, "mixed_bytes": 20000},
           reconnects=2, entropy={"bytes_total": 1088}),
    ])
    code, rep = audit(p)
    t("异常窗口退出码=1", code == 1, f"风险={rep['overall_risk']}")
    ids = {f["id"]: (f["verdict"], f["severity"]) for f in rep["findings"]}
    t("RT-MISS FAIL(HIGH)", ids.get("RT-MISS") == ("FAIL", "HIGH"), str(ids.get("RT-MISS")))
    t("RT-LINK FAIL(LOW)", ids.get("RT-LINK") == ("FAIL", "LOW"), str(ids.get("RT-LINK")))
    t("RT-DOWN WARN/FAIL（桥离线）", ids.get("RT-DOWN")[0] == "FAIL", str(ids.get("RT-DOWN")))

# ---------- 3) autodetect：jsonl 里带 whiten 键的自动识别为 reseedlog ----------
with tempfile.TemporaryDirectory() as td:
    p = os.path.join(td, "auto.jsonl")
    write_jsonl(p, [mk(ts=0), mk(ts=10)])
    r = subprocess.run([sys.executable, RA, p, "--quiet"], capture_output=True, text=True)
    t("autodetect 自动路由到 reseedlog", r.returncode == 0, r.stderr[:120])

# ---------- 4) 全离线窗口：应给 HIGH 提示 ----------
with tempfile.TemporaryDirectory() as td:
    p = os.path.join(td, "alldown.jsonl")
    write_jsonl(p, [mk(ts=0, up=False), mk(ts=10, up=False)])
    code, rep = audit(p)
    ids = {f["id"] for f in rep["findings"]}
    t("全离线窗口出 RT-NOUP", "RT-NOUP" in ids and code == 1, f"code={code}")

print(f"\n{pass_n} 通过, {fail_n} 失败")
sys.exit(1 if fail_n else 0)
