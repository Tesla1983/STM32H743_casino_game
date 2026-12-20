# -*- coding: utf-8 -*-
"""批次D 修正：load() 纳入互斥锁；Windows replace 共享冲突重试。"""
import io
p = "slot/seedpool.py"
s = io.open(p, encoding="utf-8").read()

pairs = [
# replace 重试（Windows 目标被瞬时打开会 PermissionError）
("""        os.replace(tmp, self.state_path)
        self._fsync_dir()""",
 """        for _attempt in range(3):                # Windows：目标被瞬时读取打开会拒绝 rename，重试
            try:
                os.replace(tmp, self.state_path)
                break
            except PermissionError:
                if _attempt == 2:
                    raise
                time.sleep(0.05)
        self._fsync_dir()"""),
# load 全程持锁
("""    def load(self, name: str | None = None) -> dict:
        \"\"\"加载/切换随机表。同一张表（指纹一致）保留游标，否则游标归零。\"\"\"
        if name is None:
            name = self.state.get("table") or DEFAULT_TABLE
        info = self._table_info(name)
        same = (self.state.get("table") == info["name"]
                and self.state.get("sha256") == info["sha256"]
                and int(self.state.get("segments", -1)) == info["segments"])
        if same:
            self._check_monotonic()               # P1-4：同表续用前先验单调
            self.state.setdefault("next_segment", 0)
        else:
            self.state = {
                "table": info["name"], "sha256": info["sha256"],
                "size": info["size"], "segments": info["segments"],
                "next_segment": 0, "created": _now(),
            }
        self._save_state()
        return info""",
 """    def load(self, name: str | None = None) -> dict:
        \"\"\"加载/切换随机表。同一张表（指纹一致）保留游标，否则游标归零。
        P0-3：与 next_seed 同一把跨进程锁——状态读写全程互斥。\"\"\"
        with SeedPool._ProcessLock(self._lock_path()):
            self.state = self._load_state()       # 锁内重读最新状态
            if name is None:
                name = self.state.get("table") or DEFAULT_TABLE
            info = self._table_info(name)
            same = (self.state.get("table") == info["name"]
                    and self.state.get("sha256") == info["sha256"]
                    and int(self.state.get("segments", -1)) == info["segments"])
            if same:
                self._check_monotonic()           # P1-4：同表续用前先验单调
                self.state.setdefault("next_segment", 0)
            else:
                self.state = {
                    "table": info["name"], "sha256": info["sha256"],
                    "size": info["size"], "segments": info["segments"],
                    "next_segment": 0, "created": _now(),
                }
            self._save_state()
            return info"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("seedpool 修正 OK")

# 测试探针改多行
p = "tools/verify/seedpool_lock_test.py"
s = io.open(p, encoding="utf-8").read()
old = '''    probe = (
        "import sys; sys.path.insert(0, r'%s');"
        "from slot.seedpool import SeedPool;"
        "try:"
        "    SeedPool(r'%s').load(); print('NO_RAISE')"
        "except RuntimeError as e:"
        "    print('RAISE')" % (root, tmp)
    )'''
new = '''    probe = (
        "import sys\\n"
        "sys.path.insert(0, r'%s')\\n"
        "from slot.seedpool import SeedPool\\n"
        "try:\\n"
        "    SeedPool(r'%s').load()\\n"
        "    print('NO_RAISE')\\n"
        "except RuntimeError:\\n"
        "    print('RAISE')\\n" % (root, tmp)
    )'''
assert s.count(old) == 1
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("探针修正 OK")
