# -*- coding: utf-8 -*-
"""固件协议模拟桩（审计阶段3 + R32-3）：复刻 rng_dongle 行接收状态机与严格解析，
fuzz 断言安全属性。真板行为已由 tools/verify/fw_fault_injection.py（硬件 runner）
验证——本桩保证解析逻辑在 CI 中不回归。

复刻口径（与 main_dongle.c ISR / rng_service.c poll 一致）：
  - 行缓冲上限 USART_REC_LEN-1 = 199 字节；行内超限置 overflow，行尾整行丢弃 + 计数
  - 行尾 = \r 或 \n；空行忽略
  - $?RND,<digits>：数字必须完整到行尾、n∈[1,4096]；否则 $!ERR（无随机数据）
  - $?PING → $!PONG；未知命令 → 计数无应答
  - R32-3 签名器（signer_service_poll）：$?PUB 精确 5B；$?SIG 精确 70B（6+64 hex）；
    未就绪/坏 hex → $!ERR,SIGNER；其余一律不消费（无读私钥命令，fail-closed）
"""
import random
import string
import sys

REC_LEN = 200          # USART_REC_LEN
OVERFLOW_BIT = 0x4000
DONE_BIT = 0x8000
LEN_MASK = 0x3FFF
MAX_REQ = 4096

HEXDIG = set(b"0123456789abcdef")


class SignerStub:
    """复刻 signer_service_poll 的命令解析（R32-3）。
    ready=False 模拟密钥记录损坏/生成失败（fail-closed：两命令都 $!ERR,SIGNER）。
    安全不变量：绝无任何命令返回私钥/seed 相关字节；非精确匹配的行不消费。"""

    def __init__(self, ready=True):
        self.ready = ready
        self.consumed_lines = 0
        self.errs = 0
        self.pubs = 0
        self.sigs = 0

    def poll(self, line: bytes):
        """返回 True = 行被消费（主循环不交给 rng_service_poll）。"""
        if line == b"$?PUB":
            self.consumed_lines += 1
            if not self.ready:
                self.errs += 1
            else:
                self.pubs += 1        # 真固件回 $!PUB,<64hex>,<16hex>
            return True
        if len(line) == 70 and line.startswith(b"$?SIG,"):
            self.consumed_lines += 1
            body = line[6:]
            if not self.ready or not all(c in HEXDIG for c in body):
                self.errs += 1
            else:
                self.sigs += 1        # 真固件回 $!SIG,<128hex>
            return True
        return False                  # 非签名器命令 → 不消费


class LineRX:
    """复刻 main_dongle.c ISR 行接收（含 P1-3 overflow 语义）。
    真固件按 g_usart_rx_buf[sta&LEN_MASK] 索引写入，无残留问题；模拟器用
    buf[ln] 覆盖写入等价实现，行完成/溢出时复位状态与缓冲。"""

    def __init__(self):
        self.sta = 0
        self.buf = bytearray()

    def feed(self, b: int):
        """输入一个字节；返回 ("line", bytes) / ("overflow", None) / (None, None)。"""
        if not (self.sta & DONE_BIT):
            if b in (0x0D, 0x0A):
                if self.sta & OVERFLOW_BIT:
                    self.sta = 0                     # P1-3：整行丢弃 + 计数
                    self.buf = bytearray()
                    return ("overflow", None)
                if (self.sta & LEN_MASK) != 0:
                    line = bytes(self.buf)
                    self.sta = 0
                    self.buf = bytearray()
                    return ("line", line)
                return (None, None)                  # 空行忽略
            ln = self.sta & LEN_MASK
            if ln < REC_LEN - 1:
                if ln == len(self.buf):
                    self.buf.append(b)
                else:
                    self.buf[ln] = b                 # 覆盖残留（等价真固件按索引写）
                self.sta = ln + 1
            else:
                self.sta |= OVERFLOW_BIT             # P1-3：行内超 199B
        return (None, None)

    def reset(self):
        self.sta = 0
        self.buf = bytearray()


def parse_rnd(line: bytes):
    """复刻 rng_service.c 严格解析。返回 ("RND", n[, seq]) / ("ERR", None) / (None, None)。

    RNG 可靠性 1.0：新增 $?RND1,<n>,<seq>（v1.1 带序号 + 负载 CRC32）。
    与固件一致：合法命令不增加 bad（计数由调用方按返回值模拟）。
    """
    if line.startswith(b"$?RND1,"):
        body = line[7:]
        parts = body.split(b",")
        if len(parts) != 2 or any(not p or not all(0x30 <= c <= 0x39 for c in p) for p in parts):
            return ("ERR", None)
        n, seq = int(parts[0]), int(parts[1])
        if n < 1 or n > MAX_REQ or seq > 0xFFFFFFFF:
            return ("ERR", None)
        return ("RND", n, seq)
    if line.startswith(b"$?RND,"):
        body = line[6:]
        if not body or not all(0x30 <= c <= 0x39 for c in body):
            return ("ERR", None)                     # 空数字 / 非数字 / 尾随字符
        n = int(body)
        if n < 1 or n > MAX_REQ:
            return ("ERR", None)                     # 溢出/越界
        return ("RND", n)
    if line == b"$?PING":
        return ("PING", None)
    return (None, None)                              # 未知命令：计数无应答


def run_fuzz(rounds=4000):
    rng = random.Random(20261220)
    bad = 0
    for i in range(rounds):
        rx = LineRX()
        # 随机拼一条"字节流"：合法命令片段 + 垃圾 + 超长段，按字节喂入
        chunks = []
        kind = rng.choice(["malformed", "overflow", "legal", "split", "garbage"])
        if kind == "malformed":
            chunks.append(rng.choice([b"$?RND,abc", b"$?RND,", b"$?RND,0", b"$?RND,4097",
                                      b"$?RND,99999", b"$?RND,12x", b"$?RND,1 "]))
        elif kind == "overflow":
            chunks.append(b"A" * rng.randint(200, 500))
        elif kind == "legal":
            chunks.append(b"$?RND,%d" % rng.randint(1, 4096))
        elif kind == "split":
            line = b"$?RND,%d" % rng.randint(1, 4096)
            cut = rng.randint(1, len(line) - 1)
            chunks.append(line[:cut] + b"\r\n" + line[cut:] + b"\r\n")
        else:
            chunks.append(bytes(rng.randrange(256) for _ in range(rng.randint(1, 120))))
        stream = b"".join(chunks) + b"\r\n"

        got_frame = False
        for byte in stream:
            r = rx.feed(byte)
            if r and r[0] == "line":
                kind_r, val = parse_rnd(r[1])
                if kind_r == "RND":
                    got_frame = True
                elif kind_r == "ERR":
                    pass
                else:
                    got_frame = got_frame  # 未知命令无应答
            elif r and r[0] == "overflow":
                pass
        # 不变量：malformed/overflow 流绝不能产出 RND 帧
        if kind in ("malformed", "overflow", "garbage") and got_frame:
            print(f"FAIL [{i}] {kind} 流产出了 RND 帧: {stream[:60]!r}")
            bad += 1

    # 定向回归：与真板已验证行为逐条对齐
    rx = LineRX()
    cases = [
        (b"$?RND,abc", "ERR"), (b"$?RND,", "ERR"), (b"$?RND,0", "ERR"),
        (b"$?RND,99999", "ERR"), (b"$?RND,4097", "ERR"), (b"$?RND,1 ", "ERR"),
        (b"$?RND,32", "RND"), (b"$?RND,4096", "RND"), (b"$?PING", "PING"),
    ]
    for line, want in cases:
        kind_r, _ = parse_rnd(line)
        if kind_r != want:
            print(f"FAIL 定向 {line!r}: 期望 {want} 得到 {kind_r}")
            bad += 1
    # 超长帧：行尾整行丢弃，且后续合法命令不受影响
    rx = LineRX()
    acts = []
    for byte in b"B" * 250 + b"\r\n" + b"$?PING\r\n":
        r = rx.feed(byte)
        if r and r[0] in ("line", "overflow"):
            acts.append(r[0])
    if acts != ["overflow", "line"]:
        print(f"FAIL 超长帧恢复序列: {acts}")
        bad += 1

    # ---- R32-3 签名器定向回归（signer_service_poll 复刻） ----
    sig_ok = b"$?SIG," + b"ab" * 32
    sig_upper = b"$?SIG," + b"AB" * 32          # 大写 hex：真固件只收小写 → ERR
    sig_short = b"$?SIG," + b"ab" * 31          # 62 hex：长度错 → 不消费
    sig_long = b"$?SIG," + b"ab" * 33           # 66 hex：长度错 → 不消费
    for ready in (True, False):
        sg = SignerStub(ready=ready)
        # 合法命令
        if sg.poll(b"$?PUB") is not True:
            print("FAIL 签名器 $?PUB 未消费"); bad += 1
        if sg.poll(sig_ok) is not True:
            print("FAIL 签名器 $?SIG 合法行未消费"); bad += 1
        # ready=False 一律 ERR（fail-closed）
        if ready:
            if sg.pubs != 1 or sg.sigs != 1 or sg.errs != 0:
                print(f"FAIL 签名器 ready 计数: pub={sg.pubs} sig={sg.sigs} err={sg.errs}"); bad += 1
        else:
            if sg.pubs != 0 or sg.sigs != 0 or sg.errs != 2:
                print(f"FAIL 签名器 fail-closed 计数: pub={sg.pubs} sig={sg.sigs} err={sg.errs}"); bad += 1
        # 坏 hex → 消费且 ERR
        if sg.poll(sig_upper) is not True or sg.errs < 1:
            print("FAIL 签名器大写 hex 应消费且 ERR"); bad += 1
        # 长度不精确 → 不消费（落回 rng_service）
        for bogus in (sig_short, sig_long, b"$?PUBX", b"$?pub", b"$?SIG,"):
            if sg.poll(bogus) is not False:
                print(f"FAIL 签名器不应消费: {bogus!r}"); bad += 1
        # 安全不变量：无论输入如何，签名器从不导出私钥相关内容
        # （桩层断言：命令白名单只有 PUB/SIG 两条，私钥/seed 无对应命令——
        #   真固件由 signer_service.c 编译期保证，这里防解析层意外扩权）
        for probe in (b"$?SEED", b"$?KEY", b"$?PRIV", b"$?SIG," + b"cd" * 32):
            sg2 = SignerStub(ready=ready)
            consumed = sg2.poll(probe)
            if probe == sig_ok.replace(b"ab", b"cd"):
                if consumed is not True:
                    print("FAIL 签名器 $?SIG(cd) 应消费"); bad += 1
            elif consumed:
                print(f"FAIL 签名器扩权消费: {probe!r}"); bad += 1

    # 签名器 + 行状态机联合：合法行字节流喂入，行还原后必须可被签名器消费
    for ready in (True, False):
        sg = SignerStub(ready=ready)
        rx = LineRX()
        stream = sig_ok + b"\r\n" + b"$?PUB\r\n" + b"$?SIG,zz\r\n"
        n_lines = 0
        for byte in stream:
            r = rx.feed(byte)
            if r and r[0] == "line":
                n_lines += 1
                # $?SIG,zz（长度不足）按设计不消费 → 落回 rng_service（未知命令计数）
                if sg.poll(r[1]) is not True and r[1] != b"$?SIG,zz":
                    print(f"FAIL 联合流未消费: {r[1]!r}"); bad += 1
        if n_lines != 3 or sg.consumed_lines != 2:
            print(f"FAIL 联合流行数: line={n_lines} consumed={sg.consumed_lines}"); bad += 1

    return bad


if __name__ == "__main__":
    bad = run_fuzz()
    print(f"fw_protocol_sim: {'PASS' if bad == 0 else 'FAIL'}（4000 轮 fuzz + 定向回归）")
    sys.exit(0 if bad == 0 else 1)
