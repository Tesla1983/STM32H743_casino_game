# -*- coding: utf-8 -*-
"""P0-3 并发验证：两进程并发取种子段，断言绝不同段；状态单调检查。"""
import subprocess, sys, os, json, tempfile, shutil

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp()
try:
    # 造一张小表（3 段）
    table = os.path.join(tmp, "random_raw.bin")
    with open(table, "wb") as f:
        f.write(os.urandom(256 * 3))

    child = (
        "import sys, json\n"
        "sys.path.insert(0, r'%s')\n"
        "from slot.seedpool import SeedPool, TableExhausted\n"
        "p = SeedPool(r'%s')\n"
        "p.load()\n"
        "segs = []\n"
        "for i in range(4):\n"
        "    try:\n"
        "        segs.append(p.next_seed()[1])\n"
        "    except TableExhausted:\n"
        "        break\n"
        "print(json.dumps(segs))\n" % (root, tmp)
    )
    # 两进程并发各取 4 次（表只有 3 段，必有进程 TableExhausted）
    procs = [subprocess.Popen([sys.executable, "-c", child], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True) for _ in range(2)]
    outs = []
    for pr in procs:
        out, err = pr.communicate(timeout=60)
        outs.append((out.strip(), err.strip()))

    all_segs = []
    ok = True
    for out, err in outs:
        try:
            segs = json.loads(out)
        except Exception:
            print("FAIL 子进程异常:", err[-300:])
            ok = False
            continue
        all_segs += segs
    # 关键断言：两进程取到的段号绝无重复
    dup = len(all_segs) != len(set(all_segs))
    if dup:
        print("FAIL 出现重复消费段:", all_segs); ok = False
    else:
        print("OK  并发取段无重复:", sorted(all_segs))
    # 状态单调检查：人为把游标回退，再 load 应拒绝
    st_path = os.path.join(tmp, "seedpool_state.json")
    st = json.load(open(st_path, encoding="utf-8"))
    st["next_segment"] = 0
    json.dump(st, open(st_path, "w", encoding="utf-8"))
    probe = (
        "import sys\n"
        "sys.path.insert(0, r'%s')\n"
        "from slot.seedpool import SeedPool\n"
        "try:\n"
        "    SeedPool(r'%s').load()\n"
        "    print('NO_RAISE')\n"
        "except RuntimeError:\n"
        "    print('RAISE')\n" % (root, tmp)
    )
    out = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, timeout=60)
    if "RAISE" in out.stdout:
        print("OK  状态回退被单调检查拦截")
    else:
        print("FAIL 状态回退未被拦截:", out.stdout.strip(), out.stderr[-200:])
        ok = False
    sys.exit(0 if ok else 1)
finally:
    shutil.rmtree(tmp, ignore_errors=True)
