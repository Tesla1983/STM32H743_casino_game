# -*- coding: utf-8 -*-
"""固件故障注入矩阵（硬件在环）。

A 矩阵：串口异常注入（任何构建可跑，生产固件也适用）
B 矩阵：RNG 故障注入（需 RNG_FAULT_INJECTION=1 的测试固件 + $?FI 命令）
C 矩阵：SWD 复位恢复验证

用法: py -3.12 tools/verify/fw_fault_injection.py [--port COM9] [--skip-flash-builds]
"""
import argparse
import subprocess
import sys
import time

sys.path.insert(0, ".")
from slot.entropy import H743Link, candidate_ports

PROBE = "0416:5021:0123456789AB"
CHIP = "STM32H743VITx"

results = []


def record(name, ok, detail=""):
    results.append((name, ok))
    print(f"{'OK  ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))


def open_link(preferred=None):
    link = H743Link(port=preferred, log=lambda *a: None)
    assert link.open(), link.last_error
    link.ser.timeout = 3.0
    return link


def cmd(link, payload, wait=0.35):
    link.ser.reset_input_buffer()
    link.ser.write(payload.encode() + b"\r\n")
    link.ser.flush()
    time.sleep(wait)
    return link.ser.read(4096)


def ping_ok(link):
    return b"$!PONG" in cmd(link, "$?PING")


def stat_fields(link):
    r = cmd(link, "$?STAT")
    if b"$!STAT," not in r:
        return None
    try:
        parts = r.strip().split(b",")
        return int(parts[1]), int(parts[2]), int(parts[3].strip())
    except (ValueError, IndexError):
        return None


def rnd_bytes(link, n, timeout=3.0):
    """发 $?RND,n 并按协议取回 payload；ERR/格式坏返回 None。"""
    link.ser.reset_input_buffer()
    link.ser.timeout = timeout
    link.ser.write(f"$?RND,{n}\r\n".encode())
    link.ser.flush()
    hdr = link.ser.read_until(b"\r\n")
    if b"$!ERR" in hdr:
        return None
    star = hdr.rfind(b"*")
    if not hdr.startswith(b"$!RND,") or star < 0:
        return None
    try:
        m = int(hdr[hdr.index(b",") + 1:star])
        given = int(hdr[star + 1:star + 3], 16)
    except (ValueError, IndexError):
        return None
    calc = 0
    for ch in hdr[:star]:
        calc ^= ch
    if calc != given or m != n:
        return None
    payload = link.ser.read(n)
    return payload if len(payload) == n else None


def probe_rs_reset():
    """执行 SWD 复位，返回 (ok, detail)。probe 打不开时如实失败，不静默当成复位成功。"""
    try:
        r = subprocess.run(["probe-rs", "reset", "--chip", CHIP, "--probe", PROBE],
                           capture_output=True, timeout=60)
    except Exception as e:
        return False, f"probe-rs 异常: {e}"
    if r.returncode != 0:
        tail = (r.stderr or b"").decode(errors="replace").strip().splitlines()
        return False, (tail[-1] if tail else f"exit={r.returncode}")
    return True, ""


# ---------------- A 矩阵：串口异常注入 ----------------
def matrix_a(link):
    print("\n===== A 矩阵：串口异常注入 =====")
    # A1 未知命令
    cmd(link, "$?XYZ")
    record("A1 未知命令后链路存活", ping_ok(link))

    # A2 半截命令
    for half in ["$?RN", "$?PI", "$?"]:
        cmd(link, half)
    record("A2 半截命令被忽略且链路存活", ping_ok(link))

    # A3 垃圾字节流（内嵌行尾）：协议是行定界的，灌入后需一次行尾冲刷恢复同步
    link.ser.write(bytes(range(256)) * 4)
    link.ser.flush()
    time.sleep(0.8)
    link.ser.reset_input_buffer()
    link.ser.write(b"\r\n")           # 把挂在缓冲里的残行补一个行尾
    link.ser.flush()
    time.sleep(0.3)
    link.ser.reset_input_buffer()
    record("A3 垃圾流灌入后行冲刷恢复同步", ping_ok(link))

    # A3b 超长无行尾垃圾（4KB，> USART_REC_LEN）：验证不溢出、不死锁
    link.ser.write(b"\x00" * 4096)
    link.ser.flush()
    time.sleep(0.8)
    link.ser.reset_input_buffer()
    link.ser.write(b"\r\n")
    link.ser.flush()
    time.sleep(0.3)
    link.ser.reset_input_buffer()
    record("A3b 超长无行尾垃圾不溢出不死锁", ping_ok(link))

    # A4 超长请求：固件按上限截断（回显的 n = 截断值），绝不越界吐数据
    link.ser.reset_input_buffer()
    link.ser.timeout = 3.0
    link.ser.write(b"$?RND,99999\r\n")
    link.ser.flush()
    hdr = link.ser.read_until(b"\r\n")
    ok, detail = False, ""
    if b"$!ERR" in hdr:
        ok, detail = True, "拒绝($!ERR)"
    elif hdr.startswith(b"$!RND,") and b"*" in hdr:
        try:
            n = int(hdr[hdr.index(b",") + 1:hdr.rfind(b"*")])
            ok = n <= 4096
            detail = f"截断到 n={n}"
        except ValueError:
            detail = f"头格式坏 {hdr[:30]!r}"
    else:
        detail = f"异常应答 {hdr[:30]!r}"
    link.ser.reset_input_buffer()          # 丢弃截断后的裸负载
    record("A4 超长 n 请求被截断/拒绝", ok, detail)

    # A5 连发多条请求不读响应 → 重同步
    for _ in range(5):
        link.ser.write(b"$?RND,64\r\n")
    link.ser.flush()
    time.sleep(1.0)
    link.ser.reset_input_buffer()
    p = rnd_bytes(link, 64)
    record("A5 错位后按帧恢复同步", p is not None and len(p) == 64)

    # A6 高频轰炸 3 秒
    t0 = time.time()
    n_req = 0
    while time.time() - t0 < 3.0:
        link.ser.write(b"$?RND,256\r\n")
        link.ser.flush()
        n_req += 1
    time.sleep(1.0)
    link.ser.reset_input_buffer()
    record("A6 高频轰炸后链路存活", ping_ok(link), f"轰炸 {n_req} 发")
    # 轰炸后取数仍正常
    p = rnd_bytes(link, 256)
    record("A6b 轰炸后取数仍正常", p is not None and len(p) == 256)


# ---------------- B 矩阵：RNG 故障注入（FI 测试构建） ----------------
def matrix_b(link):
    print("\n===== B 矩阵：RNG 故障注入（$?FI 测试构建） =====")
    # B0 确认 FI 命令存在（用合法注入码 2；P2-2 严格解析后 $?FI,0 属负例无应答）
    r = cmd(link, "$?FI,2", wait=0.5)
    if b"$!FI," not in r:
        print("固件不含 FI 钩子（生产构建），B 矩阵跳过")
        return False
    record("B0 FI 钩子在位", True)
    # P2-2 负例：非法注入码不得执行（无应答）
    r = cmd(link, "$?FI,0", wait=0.4)
    record("B0c 非法注入码 $?FI,0 被拒绝（无应答）", b"$!FI," not in r)
    r = cmd(link, "$?FI,9", wait=0.4)
    record("B0d 非法注入码 $?FI,9 被拒绝（无应答）", b"$!FI," not in r)
    r = cmd(link, "$?FI,22", wait=0.4)
    record("B0e 多字符注入码被拒绝（无应答）", b"$!FI," not in r)

    # 基线
    st = stat_fields(link)
    record("B0b 基线健康", st is not None and st[2] == 1, f"STAT={st}")

    # B1 注入下一请求失败 → fail-safe：ERR + 门闩关，绝不吐坏数据
    cmd(link, "$?FI,1", wait=0.3)
    r = cmd(link, "$?RND,64", wait=0.8)
    got_err = b"$!ERR" in r
    st = stat_fields(link)
    record("B1 注入失败回 $!ERR", got_err, r[:40].decode(errors="replace"))
    record("B1b 门闩随即关闭（fail-safe）", st is not None and st[2] == 0, f"STAT={st}")
    # 门闩关闭期间多次请求仍 ERR，且不是坏数据
    ok_all = all(b"$!ERR" in cmd(link, "$?RND,32", wait=0.6) for _ in range(3))
    record("B1c FAULT 期间持续拒绝供数", ok_all)

    # B2 重跑自检 → 恢复供数
    cmd(link, "$?FI,2", wait=0.8)
    st = stat_fields(link)
    record("B2 重自检后门闩重开", st is not None and st[2] == 1, f"STAT={st}")
    p = rnd_bytes(link, 128)
    record("B2b 恢复后取数正常", p is not None and len(p) == 128)

    # B3 关 RNGEN（真实硬件停摆）→ 取数路径 fail-safe
    cmd(link, "$?FI,3", wait=0.3)
    r = cmd(link, "$?RND,64", wait=3.0)
    st = stat_fields(link)
    record("B3 RNGEN 停摆回 $!ERR", b"$!ERR" in r)
    record("B3b 门闩关闭", st is not None and st[2] == 0, f"STAT={st}")
    record("B3c 停摆期间 PING 仍通（板子在线≠熵源健康）", ping_ok(link))

    # B4 重新使能 + 重自检
    cmd(link, "$?FI,4", wait=1.0)
    st = stat_fields(link)
    record("B4 重新使能后自检通过", st is not None and st[2] == 1, f"STAT={st}")
    p = rnd_bytes(link, 128)
    record("B4b 恢复后取数正常", p is not None and len(p) == 128)
    return True


# ---------------- C 矩阵：SWD 复位恢复 ----------------
def matrix_c(link):
    print("\n===== C 矩阵：SWD 复位恢复 =====")
    link.ser.close()
    time.sleep(0.5)
    rst_ok, rst_detail = probe_rs_reset()
    record("C0 SWD 复位已执行（probe-rs reset）", rst_ok, rst_detail)
    time.sleep(0.6)
    link2 = open_link()
    st = stat_fields(link2)
    record("C1 复位后自检重跑健康=1", rst_ok and st is not None and st[2] == 1, f"STAT={st}")
    p = rnd_bytes(link2, 128)
    record("C2 复位后取数正常", rst_ok and p is not None and len(p) == 128)
    link2.ser.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", default=None)
    a = ap.parse_args()

    link = open_link(a.port)
    print(f"已连接: {link.port}")
    st = stat_fields(link)
    assert st and st[2] == 1, f"基线不健康: {st}"

    matrix_a(link)
    has_fi = matrix_b(link)
    matrix_c(link)

    fails = [n for n, ok in results if not ok]
    print(f"\n{len(results) - len(fails)} 通过, {len(fails)} 失败")
    if fails:
        print("失败项:", ", ".join(fails))
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
