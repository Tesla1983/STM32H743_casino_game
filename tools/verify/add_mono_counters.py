# -*- coding: utf-8 -*-
import io

p = "trng_server.py"
s = io.open(p, encoding="utf-8").read()

def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处: {old[:60]!r}"
    s = s.replace(old, new)

rep(
    '''            "generated": 0, "reseeds": 0, "reseed_misses": 0, "reseed_bytes": 0,
            "entropy_mode": "off", "certified_only": False, "seeded_with_h743": False}''',
    '''            "generated": 0, "reseeds": 0, "reseed_misses": 0, "reseed_bytes": 0,
            # 单调累计计数器（永不清零，审计直接求差；generated/reseeds 是锯齿/分段值）
            "generated_total": 0, "reseeds_total": 0, "reseed_misses_total": 0,
            "reseed_generation": 0,
            "entropy_mode": "off", "certified_only": False, "seeded_with_h743": False}''')

old_upd = '''generated=0, reseeds=0, reseed_misses=0, reseed_bytes=reseed_bytes,
                        entropy_mode=mode, certified_only=True,'''
new_upd = '''generated=0, reseeds=0, reseed_misses=0, reseed_bytes=reseed_bytes,
                        generated_total=0, reseeds_total=0, reseed_misses_total=0,
                        reseed_generation=0,
                        entropy_mode=mode, certified_only=True,'''
n = s.count(old_upd)
print("update 分支数:", n)
rep(old_upd, new_upd, n)

rep('''            o["reseed_misses"] += 1
            return
        o["drbg"].reseed(extra)
        o["reseeds"] += 1
        o["generated"] = 0''',
    '''            o["reseed_misses"] += 1
            o["reseed_misses_total"] += 1
            return
        o["drbg"].reseed(extra)
        o["reseeds"] += 1
        o["reseeds_total"] += 1
        o["reseed_generation"] += 1
        o["generated"] = 0''')

rep('''                        out = _offline["drbg"].generate(n)
                        _offline["generated"] += n''',
    '''                        out = _offline["drbg"].generate(n)
                        _offline["generated"] += n
                        _offline["generated_total"] += n''')

rep('''                           "drbg": {"seeded_with_h743": _offline["seeded_with_h743"],
                                    "reseeds": _offline["reseeds"],
                                    "reseed_misses": _offline["reseed_misses"],
                                    "reseed_bytes": _offline["reseed_bytes"],''',
    '''                           "drbg": {"seeded_with_h743": _offline["seeded_with_h743"],
                                    "reseeds": _offline["reseeds"],
                                    "reseed_misses": _offline["reseed_misses"],
                                    "reseed_bytes": _offline["reseed_bytes"],
                                    "generated_total": _offline.get("generated_total", 0),
                                    "reseeds_total": _offline.get("reseeds_total", 0),
                                    "reseed_misses_total": _offline.get("reseed_misses_total", 0),
                                    "reseed_generation": _offline.get("reseed_generation", 0),''')

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("trng_server 单调计数器 OK")

p = "tools/verify/reseed_sampler.py"
s = io.open(p, encoding="utf-8").read()
old = '''                               "generated": int(j.get("generated", 0) or 0),
                               "seed_from": d.get("seed_from")}'''
new = '''                               "generated": int(j.get("generated", 0) or 0),
                               "generated_total": int(d.get("generated_total", 0) or 0),
                               "reseeds_total": int(d.get("reseeds_total", 0) or 0),
                               "reseed_misses_total": int(d.get("reseed_misses_total", 0) or 0),
                               "reseed_generation": int(d.get("reseed_generation", 0) or 0),
                               "seed_from": d.get("seed_from")}'''
assert old in s
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("sampler OK")
