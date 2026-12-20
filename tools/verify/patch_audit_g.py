# -*- coding: utf-8 -*-
"""审计批次G（P0-4 strict 模式：真实开奖 fail-closed，不静默降级）。"""
import io
p = "trng_server.py"
s = io.open(p, encoding="utf-8").read()

pairs = [
# 全局 strict 状态
("""_state = {"ok": False, "port": "", "err": "", "reconnects": 0, "last_data_age": None}""",
 """_state = {"ok": False, "port": "", "err": "", "reconnects": 0, "last_data_age": None}
_strict = {"on": False}      # P0-4：strict（真实开奖）模式——只接受在线 H743 健康直供，绝不静默降级"""),
# /rnd 在线分支加 strict 判定
("""            with _board_lock:
                board_ok = _state["ok"]
            with _lock:
                have = len(_buf)
            if not board_ok and have < n:
                self._send(503, json.dumps({"err": "board not connected"}).encode(),
                           "application/json")
                return""",
 """            with _board_lock:
                board_ok = _state["ok"]
            with _lock:
                have = len(_buf)
            if _strict["on"]:
                # P0-4：strict 只允许「板子在线且健康」的直供；缓冲兜底也拒绝——
                # 缓冲里的字节可能是断链前拉的，无法证明来自当前健康熵源
                if not board_ok:
                    self._send(503, json.dumps({"err": "strict: H743 board not connected/healthy"}).encode(),
                               "application/json")
                    return
                with _lock:
                    if have < n:
                        self._send(503, json.dumps({"err": "strict: entropy buffer below request"}).encode(),
                                   "application/json")
                        return
            if not board_ok and have < n:
                self._send(503, json.dumps({"err": "board not connected"}).encode(),
                           "application/json")
                return"""),
# /rnd 离线分支：strict 直接拒绝
("""            if _offline["on"]:
                with _drbg_lock:""",
 """            if _offline["on"]:
                if _strict["on"]:
                    # P0-4：离线快照/DRBG 可复现即可预测，strict 下拒绝供数
                    self._send(503, json.dumps({"err": "strict: offline snapshot mode not allowed"}).encode(),
                               "application/json")
                    return
                with _drbg_lock:"""),
# /status 加 strict 字段（离线载荷 + 在线载荷两处）
("""                           "drbg": {"seeded_with_h743": _offline["seeded_with_h743"],""",
 """                           "strict": bool(_strict["on"]),
                           "drbg": {"seeded_with_h743": _offline["seeded_with_h743"],"""),
("""            payload["mode"] = "online"
            payload["source"] = _source""",
 """            payload["mode"] = "online"
            payload["strict"] = bool(_strict["on"])
            payload["source"] = _source"""),
]
import re
# CLI 参数
old = """    ap.add_argument("--offline", action="store_true","""
new = """    ap.add_argument("--strict", action="store_true",
                    help="P0-4 strict（真实开奖）模式：只接受在线 H743 健康直供；"
                         "离线快照/缓冲兜底一律 503，绝不静默降级")
    ap.add_argument("--offline", action="store_true","""
assert s.count(old) == 1
s = s.replace(old, new)

# main 里启用 strict（放在 argparse 解析后、线程启动前——找 a.offline 赋值处附近）
m3 = re.search(r'(\n\s+_offline\["on"\] = a\.offline)', s)
if m3:
    s = s.replace(m3.group(1), m3.group(1) + '\n    _strict["on"] = bool(a.strict)\n    if a.strict and a.offline:\n        print("[strict] 警告：--strict 与 --offline 同时给出；strict 下离线 /rnd 会被拒绝")', 1)
else:
    # 兜底：找 parse_args 赋值块
    m4 = re.search(r'(a = ap\.parse_args\(\)\n)', s)
    assert m4, "parse_args 未找到"
    s = s.replace(m4.group(1), m4.group(1) + '    _strict["on"] = bool(a.strict)\n', 1)

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("trng_server strict OK")
