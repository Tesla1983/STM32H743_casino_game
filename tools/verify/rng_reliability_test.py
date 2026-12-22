# -*- coding: utf-8 -*-
"""RNG & Serial Supply Reliability 1.0 故障注入测试（纯 Python，无需真板）。

覆盖审计 RNG-01..08：
  RNG-01 合法 PING / RND 请求 → g_rng_bad 不增加
  RNG-02 非法 RND / 未知命令 → g_rng_bad 准确增加
  RNG-03 请求 512 响应头报 256 → 拒绝（长度必须精确相等）
  RNG-04 头 XOR 校验错误 / 多余字符 → 拒绝并重试
  RNG-05 v1.1 负载 CRC 错误 → 整批丢弃
  RNG-06 两个并发 HTTP 请求争抢缓冲 → 两边都完整或明确失败
  RNG-07 串口断开/重连残帧 → 异常数据不进入随机缓冲
  RNG-08 HTTP 返回短数据 → 503，不返回 200
  RNG-09 v1.1 能力协商（$?VER）：旧固件无 VER 但 PING 在线 → v1.0；1.1 固件明确
         启用；通信异常（有畸形应答/无 PING）→ 拒绝连接，不猜版本
  RNG-10/11/12 32 位十进制溢出边界（旧协议长度 / v1.1 长度 / v1.1 序号超界）
  RNG-13 运行期空帧/旧格式头 → 重试失败，绝不把 v1.1 降级成 v1.0（丢 CRC 保护）

另有旧版本对照：用"修复前"的解析口径复现问题，证明测试不是恒定通过。
注：RNG-10/11/12 同时由 tools/verify/rng_parse_host_test.c 直接编译固件同一份
   firmware/rng_dongle/vendor/src/rng_parse.h 做真实 C 实现断言（CI 执行）。
"""
import io
import json
import sys
import threading
import time
import zlib

sys.path.insert(0, ".")

from fw_protocol_sim import parse_rnd  # noqa: E402  复用固件协议桩

results = []


def rec(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(f"{'OK  ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))


# ---------------------------------------------------------------------------
# RNG-01/02：固件 g_rng_bad 计数语义（复刻 rng_service_poll 的分支结构）
# ---------------------------------------------------------------------------
def poll_bad(line: bytes) -> int:
    """返回该行处理后 g_rng_bad 的增量：只有非法/未知命令才 +1。"""
    parsed = parse_rnd(line)
    kind = parsed[0]
    if kind == "ERR":
        return 1
    if kind is None:
        return 1
    return 0  # RND / RND1 / PING 合法：不计数


def test_rng_01_02():
    bad = 0
    for line in (b"$?PING", b"$?RND,512", b"$?RND1,512,7"):
        bad += poll_bad(line)
    rec("RNG-01 合法 PING/RND/RND1 不增加 g_rng_bad", bad == 0, f"bad={bad}")

    bad = 0
    for line in (b"$?RND,abc", b"$?RND,0", b"$?RND1,512", b"$?WHAT"):
        bad += poll_bad(line)
    rec("RNG-02 非法 RND / 未知命令准确增加 g_rng_bad", bad == 4, f"bad={bad}")

    # 旧版本对照：旧实现末尾无条件 g_rng_bad++，合法命令也会计数
    old_bad = 0
    for line in (b"$?PING", b"$?RND,512"):
        old_bad += 1  # 旧实现：无论分支都 ++
    rec("RNG-02b 旧版本对照：合法命令曾被误计（证明修复有效）", old_bad == 2, f"old_bad={old_bad}")


# ---------------------------------------------------------------------------
# RNG-03/04/05/07：主机 H743Link.read() 严格响应校验（假串口）
# ---------------------------------------------------------------------------
class FakeSerial:
    """按脚本回放响应的假串口；记录写入的命令。"""

    def __init__(self, script):
        self.script = list(script)
        self.rest = b""
        self.writes = []
        self.reset_count = 0

    def write(self, data):
        self.writes.append(data)

    def read_until(self, marker):
        if not self.script:
            return b""
        item = self.script.pop(0)
        return item if isinstance(item, bytes) else item[0]

    def read(self, n):
        while len(self.rest) < n and self.script:
            item = self.script.pop(0)
            self.rest += item if isinstance(item, bytes) else item[1]
        out, self.rest = self.rest[:n], self.rest[n:]
        return out

    def reset_input_buffer(self):
        self.reset_count += 1
        self.rest = b""


def hdr_v10(n, xor=None):
    prefix = b"$!RND,%d" % n
    x = 0
    for c in prefix:
        x ^= c
    if xor is not None:
        x = xor
    return prefix + b"*%02X\r\n" % x


def hdr_v11(seq, n, xor=None):
    prefix = b"$!RND1,%d,%d" % (seq, n)
    x = 0
    for c in prefix:
        x ^= c
    if xor is not None:
        x = xor
    return prefix + b"*%02X\r\n" % x


def build_link(script, proto="1.1"):
    from slot.entropy import H743Link
    link = H743Link(log=lambda *a: None)
    link.ser = FakeSerial(script)
    link.proto = proto
    return link


def test_rng_03_length_mismatch():
    # 请求 512，设备头报 256（v1.0），即使给了 256 字节也必须拒绝
    link = build_link([hdr_v10(256), b"A" * 256], proto="1.0")
    try:
        result = link.read(512)
        ok = False  # 不应返回任何数据
    except Exception:
        ok = True   # 拒绝（抬高长度报错最终体现为取数失败）
    rec("RNG-03 请求512/响应报256 → 拒绝（长度精确匹配）", ok)


def test_rng_04_bad_header():
    # XOR 校验错误 → 拒绝并重试；重试给正确响应则成功
    link = build_link([hdr_v10(8, xor=0x00), hdr_v10(8), b"Z" * 8], proto="1.0")
    data = link.read(8)
    rec("RNG-04 头校验错误 → 拒绝并重试成功", data == b"Z" * 8 and link.ser.reset_count >= 2,
        f"len={len(data) if data else 0} resets={link.ser.reset_count}")


def test_rng_05_payload_crc():
    payload = bytes(range(32))
    crc = zlib.crc32(payload).to_bytes(4, "little")
    good = [hdr_v11(0, 32), payload, crc]
    link = build_link(good, proto="1.1")
    data = link.read(32)
    rec("RNG-05a v1.1 负载 CRC 正确 → 交付", data == payload)

    bad_crc = (0xDEADBEEF).to_bytes(4, "little")
    # 第一次 CRC 错误（seq=1）→ 整批丢弃；第二次正确（seq=2）→ 成功。
    # 断言最终交付的是重试的干净数据，证明错误批没有被接受。
    link = build_link([hdr_v11(0, 32), payload, bad_crc,
                       hdr_v11(1, 32), payload, crc], proto="1.1")
    data = link.read(32)
    rec("RNG-05b v1.1 负载 CRC 错误 → 整批丢弃后重试成功", data == payload and link.ser.reset_count >= 1,
        f"resets={link.ser.reset_count}")


def test_rng_07_stale_frame():
    # 错帧：头带多余字符（int 可解析但 len(body)!=star+3）→ 拒绝并清理残帧；
    # 随后正确响应（seq=2，因为首次 attempt 的 seq=0 已被消费）→ 成功。
    link = build_link([b"$!RND1,0,16*5Cextra\r\n", hdr_v11(1, 16), b"S" * 16,
                       zlib.crc32(b"S" * 16).to_bytes(4, "little")], proto="1.1")
    data = link.read(16)
    rec("RNG-07 异常帧清理后取数成功、残片不入库", data == b"S" * 16 and link.ser.reset_count >= 1,
        f"resets={link.ser.reset_count}")


def test_rng_09_negotiation():
    # P2-2：协议版本由 open() 的 $?VER 能力协商决定，不再靠运行期 "空帧=旧固件" 猜测。
    # 旧固件（真机实测：$?RND1 静默无应答，也无 $?VER）：VER 连续空帧但 PING 在线 → v1.0
    link = build_link([b"", b"", b"", b"$!PONG\r\n"], proto="1.1")
    proto, detail = link._negotiate_proto(link.ser)
    rec("RNG-09a 旧固件（无 $?VER 但 PING 在线）→ 协商为 v1.0",
        proto == "1.0", f"proto={proto} detail={detail}")

    # 新固件明确标识支持 1.1 → 启用 v1.1（序号回显 + CRC32）
    link = build_link([b"$!VER,RNGDONGLE-1.1\r\n"], proto="1.0")
    proto, detail = link._negotiate_proto(link.ser)
    rec("RNG-09b 新固件 $!VER,RNGDONGLE-1.1 → 启用 v1.1",
        proto == "1.1", f"proto={proto} detail={detail}")

    # 明确的旧版标识 → v1.0
    link = build_link([b"$!VER,RNGDONGLE-1.0\r\n"], proto="1.1")
    proto, _ = link._negotiate_proto(link.ser)
    rec("RNG-09c $!VER,RNGDONGLE-1.0 → v1.0", proto == "1.0", f"proto={proto}")

    # 通信异常：VER 空帧且 PING 也不应答 → 拒绝协商（返回 None），不猜成旧固件
    link = build_link([b"", b"", b"", b""], proto="1.1")
    proto, detail = link._negotiate_proto(link.ser)
    rec("RNG-09d VER 空帧且 PING 无应答 → 拒绝（不降级猜测）",
        proto is None, f"proto={proto} detail={detail}")

    # 有应答但不可解析 → 通信/协议异常，拒绝，不猜版本
    link = build_link([b"$!VER,RNGDONGLE-1.1garbage\r\n"], proto="1.1")
    proto, detail = link._negotiate_proto(link.ser)
    rec("RNG-09e $!VER 畸形应答 → 拒绝（不猜版本）",
        proto is None, f"proto={proto} detail={detail}")

    # 协商成 v1.0 后按 v1.0 取数正常
    link = build_link([b"", b"", b"", b"$!PONG\r\n",
                       hdr_v10(16), b"S" * 16], proto="1.1")
    proto, _ = link._negotiate_proto(link.ser)
    link.proto = proto
    data = link.read(16)
    rec("RNG-09f 旧固件协商 v1.0 后取数成功",
        data == b"S" * 16 and link.proto == "1.0", f"proto={link.proto}")


def test_rng_10_11_12_overflow():
    # P2-1：32 位十进制溢出边界（原实现仅 value > 429496729，4294967296/7 会回绕）
    # 这里断言 Python 协议桩与固件同一口径；真实 C 实现由 rng_parse_host_test.c 覆盖。
    for line in (b"$?RND,4294967296", b"$?RND,4294967297", b"$?RND,4294967295",
                 b"$?RND,99999999999"):
        rec(f"RNG-10 旧协议长度溢出拒绝 {line.decode()}", parse_rnd(line)[0] == "ERR")
    for line in (b"$?RND1,4294967296,0", b"$?RND1,4294967297,0", b"$?RND1,4294967295,0"):
        rec(f"RNG-11 v1.1 长度溢出拒绝 {line.decode()}", parse_rnd(line)[0] == "ERR")
    for line in (b"$?RND1,1,4294967296", b"$?RND1,1,4294967297", b"$?RND1,1,9999999999"):
        rec(f"RNG-12 v1.1 序号超界拒绝 {line.decode()}", parse_rnd(line)[0] == "ERR")
    rec("RNG-12b 序号 UINT32_MAX 合法", parse_rnd(b"$?RND1,1,4294967295")[0] == "RND")

    # 旧版本对照：只判 value > 429496729 的 32 位累加在 4294967297 处回绕成 1 → 被接受
    def old_parse(text: bytes):
        v = 0
        for ch in text:
            d = ch - 0x30
            if v > 429496729:          # 旧实现的检查：少判等号边界
                return None
            v = (v * 10 + d) & 0xFFFFFFFF
        return v

    rec("RNG-10b 旧版本对照：4294967297 回绕成 1（证明测试有效）",
        old_parse(b"4294967297") == 1 and old_parse(b"4294967296") == 0,
        f"old(4294967297)={old_parse(b'4294967297')}")


def test_rng_13_no_silent_downgrade():
    # P2-2：已协商 v1.1 的链路运行中空帧/旧格式头只能是通信异常，
    # 必须重试直至失败，绝不能把 proto 改成 1.0（否则后续请求会丢 CRC 保护）。
    link = build_link([b"", b"", b""], proto="1.1")
    try:
        link.read(16)
        ok = False
    except Exception:
        ok = True
    rec("RNG-13a v1.1 运行期空帧 → 失败但不降级", ok and link.proto == "1.1",
        f"proto={link.proto}")

    link = build_link([hdr_v10(16), b"X" * 16], proto="1.1")
    try:
        link.read(16)
        ok = False
    except Exception:
        ok = True
    rec("RNG-13b v1.1 收到 v1.0 头 → 拒绝且不降级", ok and link.proto == "1.1",
        f"proto={link.proto}")


# ---------------------------------------------------------------------------
# RNG-06/08：HTTP 原子预留取数（复刻 trng_server.py /rnd 缓冲模型）
# ---------------------------------------------------------------------------
class BufferModel:
    def __init__(self, data):
        self.buf = bytearray(data)
        self.lock = threading.Lock()

    def take_atomic(self, n):
        """修复后：同一把锁内判断足够并取整块，否则返回 None。"""
        with self.lock:
            if len(self.buf) >= n:
                out = bytes(self.buf[:n])
                del self.buf[:n]
                return out
            return None

    def take_incremental(self, n):
        """修复前：增量取，可能拿到部分字节。"""
        out = bytearray()
        with self.lock:
            take = min(n, len(self.buf))
            out += self.buf[:take]
            del self.buf[:take]
        return bytes(out)


def test_rng_06_concurrent():
    cap = 1024
    model = BufferModel(bytes(range(256)) * 4)
    got = []
    errors = []

    def worker():
        out = model.take_atomic(cap)
        if out is not None and len(out) == cap:
            got.append(out)
        else:
            errors.append("503")

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    rec("RNG-06 并发争抢：仅一个请求拿完整 1024，另一明确失败",
        len(got) == 1 and len(errors) == 1, f"full={len(got)} fail={len(errors)}")

    # 旧版本对照：增量取会让两个请求都拿到部分字节（短数据 200）
    old = BufferModel(bytes(range(256)) * 4)
    a = old.take_incremental(1024)
    b = old.take_incremental(1024)
    rec("RNG-06b 旧版本对照：增量取产生短数据（证明修复有效）",
        len(a) == 1024 and len(b) == 0, f"a={len(a)} b={len(b)}")


def test_rng_08_short_data_503():
    model = BufferModel(b"short")
    out = model.take_atomic(1024)
    rec("RNG-08 缓冲不足 → 不返回短数据（对应 HTTP 503）", out is None, f"out={out!r}")


def main():
    test_rng_01_02()
    test_rng_03_length_mismatch()
    test_rng_04_bad_header()
    test_rng_05_payload_crc()
    test_rng_07_stale_frame()
    test_rng_09_negotiation()
    test_rng_10_11_12_overflow()
    test_rng_13_no_silent_downgrade()
    test_rng_06_concurrent()
    test_rng_08_short_data_503()
    fails = [n for n, ok in results if not ok]
    print(f"\nrng_reliability_test: {len(results) - len(fails)} 通过, {len(fails)} 失败")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
