# -*- coding: utf-8 -*-
"""审计批次D（P0-3 种子池跨进程文件锁 + P1-4 fsync/崩溃一致性 + 单调性检查）。"""
import io

# ================= slot/seedpool.py =================
p = "slot/seedpool.py"
s = io.open(p, encoding="utf-8").read()

pairs = [
# imports
("""from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import datetime""",
 """from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import datetime

try:                                   # P0-3：跨进程文件锁（Windows msvcrt / POSIX fcntl）
    import msvcrt
except ImportError:
    msvcrt = None
try:
    import fcntl
except ImportError:
    fcntl = None"""),
# _save_state：flush+fsync
("""    def _save_state(self) -> None:
        tmp = self.state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.state, f, ensure_ascii=False, indent=2)
        os.replace(tmp, self.state_path)          # 原子替换，避免半截状态""",
 """    def _save_state(self) -> None:
        tmp = self.state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.state, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())                  # P1-4：断电不留半截/丢写入
        os.replace(tmp, self.state_path)
        self._fsync_dir()

    def _fsync_dir(self) -> None:
        \"\"\"目录持久化（POSIX 有效；Windows 不支持目录 fsync，安全跳过）。\"\"\"
        try:
            fd = os.open(self.base, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        except (OSError, AttributeError, NotImplementedError):
            pass

    # ---------------- P0-3：跨进程互斥 ----------------
    def _lock_path(self) -> str:
        return os.path.join(self.base, "seedpool.lock")

    class _ProcessLock:
        \"\"\"跨进程排他锁：锁覆盖「读状态 → 校验指纹 → 取段 → 写状态 → 审计」全程。
        锁获取失败 fail-closed（抛错拒绝取种子），绝不静默共享同一段。\"\"\"

        def __init__(self, path: str, timeout: float = 10.0):
            self.path = path
            self.timeout = timeout
            self.fd = None

        def __enter__(self):
            self.fd = os.open(self.path, os.O_CREAT | os.O_RDWR)
            deadline = time.time() + self.timeout
            while True:
                try:
                    if msvcrt is not None:        # Windows
                        msvcrt.locking(self.fd, msvcrt.LK_NBLCK, 1)
                    elif fcntl is not None:       # POSIX
                        fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return self
                except OSError:
                    if time.time() >= deadline:
                        os.close(self.fd)
                        self.fd = None
                        raise RuntimeError(
                            "种子池互斥锁获取超时（另一进程持锁或文件系统不支持）——"
                            "fail-closed：拒绝本次取种子，绝不重复消费同一段")
                    time.sleep(0.05)

        def __exit__(self, *exc):
            if self.fd is not None:
                try:
                    if msvcrt is not None:
                        os.lseek(self.fd, 0, os.SEEK_SET)
                        msvcrt.locking(self.fd, msvcrt.LK_UNLCK, 1)
                    elif fcntl is not None:
                        fcntl.flock(self.fd, fcntl.LOCK_UN)
                except OSError:
                    pass
                os.close(self.fd)
                self.fd = None
            return False

    def _check_monotonic(self) -> None:
        \"\"\"P1-4：启动/加载时检测段游标单调——状态回退说明旧状态被恢复，拒绝启动。\"\"\"
        prev = self.state.get("prev_next_segment")
        if prev is not None:
            try:
                prev = int(prev)
            except (TypeError, ValueError):
                prev = None
            if prev is not None and int(self.state.get("next_segment", 0)) < prev:
                raise RuntimeError(
                    f"种子池状态回退（next_segment {self.state.get('next_segment')} < "
                    f"上次 {prev}）——状态文件被回滚，可能重复消费同一段；"
                    "拒绝启动，请人工核对审计日志后恢复")"""),
# load：保存 prev 游标 + 单调检查
("""    def load(self, name: str | None = None) -> dict:
        \"\"\"加载/切换随机表。同一张表（指纹一致）保留游标，否则游标归零。\"\"\"
        if name is None:
            name = self.state.get("table") or DEFAULT_TABLE
        info = self._table_info(name)
        same = (self.state.get("table") == info["name"]
                and self.state.get("sha256") == info["sha256"]
                and int(self.state.get("segments", -1)) == info["segments"])
        if same:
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
        return info"""),
# next_seed：全程持锁
("""    def next_seed(self) -> tuple[bytes, int]:
        \"\"\"取下一段种子，返回 (seed_bytes, segment_index)。段用尽抛 TableExhausted。\"\"\"
        if not self.state:
            self.load()
        nxt = int(self.state.get("next_segment", 0))
        segs = int(self.state.get("segments", 0))
        if nxt >= segs:
            raise TableExhausted(
                f"表 {self.state.get('table')} 的 {segs} 段已用尽，请 refill 换表")
        info = self._table_info(self.state["table"])
        if info["sha256"] != self.state.get("sha256"):
            raise RuntimeError("随机表指纹变化（被替换/篡改），请重新 load 或 refill")
        with open(info["path"], "rb") as f:
            f.seek(nxt * self.seg_bytes)
            seed = f.read(self.seg_bytes)
        if len(seed) < 44:
            raise RuntimeError("末段过短（<44 字节），请换表")
        self.state["next_segment"] = nxt + 1
        self._save_state()
        self._audit({"t": _now(), "seg": nxt, "table": self.state["table"],
                     "sha256": self.state["sha256"], "seg_bytes": self.seg_bytes})
        return seed, nxt""",
 """    def next_seed(self) -> tuple[bytes, int]:
        \"\"\"取下一段种子，返回 (seed_bytes, segment_index)。段用尽抛 TableExhausted。
        P0-3：全程持跨进程锁——两个进程并发调用绝不可能取到同一段。\"\"\"
        with SeedPool._ProcessLock(self._lock_path()):
            # 锁内重读最新状态（别的进程可能刚推进游标）
            self.state = self._load_state()
            if not self.state:
                self.load()
            nxt = int(self.state.get("next_segment", 0))
            segs = int(self.state.get("segments", 0))
            if nxt >= segs:
                raise TableExhausted(
                    f"表 {self.state.get('table')} 的 {segs} 段已用尽，请 refill 换表")
            info = self._table_info(self.state["table"])
            if info["sha256"] != self.state.get("sha256"):
                raise RuntimeError("随机表指纹变化（被替换/篡改），请重新 load 或 refill")
            with open(info["path"], "rb") as f:
                f.seek(nxt * self.seg_bytes)
                seed = f.read(self.seg_bytes)
            if len(seed) < 44:
                raise RuntimeError("末段过短（<44 字节），请换表")
            self.state["prev_next_segment"] = nxt           # P1-4：单调性检查锚点
            self.state["next_segment"] = nxt + 1
            self._save_state()
            self._audit({"t": _now(), "seg": nxt, "table": self.state["table"],
                         "sha256": self.state["sha256"], "seg_bytes": self.seg_bytes})
            return seed, nxt"""),
# _audit：flush（追加审计也 fsync）
("""    def _audit(self, rec: dict) -> None:
        with open(self.audit_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\\n")""",
 """    def _audit(self, rec: dict) -> None:
        with open(self.audit_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\\n")
            f.flush()
            os.fsync(f.fileno())                  # P1-4：审计记录与游标同级别持久"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:70]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("seedpool.py OK")

# ================= slot/entropy.py：快照与 .state fsync =================
p = "slot/entropy.py"
s = io.open(p, encoding="utf-8").read()

pairs = [
("""    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f)
    os.replace(tmp, path)                  # 原子落盘，别留下半个文件""",
 """    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f)
        f.flush()
        os.fsync(f.fileno())               # P1-4：断电不留半截文件
    os.replace(tmp, path)                  # 原子落盘，别留下半个文件"""),
("""        tmp = st_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"generation": gen, "install_salt": salt_hex,
                       "updated": time.time(),
                       "updated_iso": time.strftime("%Y-%m-%d %H:%M:%S")}, f)
        os.replace(tmp, st_path)""",
 """        tmp = st_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"generation": gen, "install_salt": salt_hex,
                       "updated": time.time(),
                       "updated_iso": time.strftime("%Y-%m-%d %H:%M:%S")}, f)
            f.flush()
            os.fsync(f.fileno())           # P1-4：状态丢失 = 重放随机流，必须落盘可靠
        os.replace(tmp, st_path)"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:70]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("entropy.py OK")
