# -*- coding: utf-8 -*-
"""fw_protocol_sim LineRX 修正：按索引覆盖写入等价真固件，行完成/溢出复位状态。"""
import io
p = "tools/verify/fw_protocol_sim.py"
s = io.open(p, encoding="utf-8").read()

old = '''class LineRX:
    """复刻 main_dongle.c ISR 行接收（含 P1-3 overflow 语义）"""

    def __init__(self):
        self.sta = 0

    def feed(self, b: int):
        """输入一个字节；返回完整行（bytes）或 None。溢出行返回 (None, dropped)。"""
        if not (self.sta & DONE_BIT):
            if b in (0x0D, 0x0A):
                if self.sta & OVERFLOW_BIT:
                    self.sta = 0                     # 整行丢弃 + 计数
                    return ("overflow", None)
                if (self.sta & LEN_MASK) != 0:
                    self.sta |= DONE_BIT
                    return ("line", bytes(self._buf()))
                return (None, None)                  # 空行忽略
            ln = self.sta & LEN_MASK
            if ln < REC_LEN - 1:
                self._push(b)
                self.sta = ln + 1
            else:
                self.sta |= OVERFLOW_BIT             # P1-3：行内超 199B
        return (None, None)

    def _push(self, b):
        if not hasattr(self, "buf"):
            self.buf = bytearray()
        if len(self.buf) < REC_LEN - 1:
            self.buf.append(b)

    def _buf(self):
        return getattr(self, "buf", bytearray())

    def reset(self):
        self.sta = 0
        self.buf = bytearray()'''

new = '''class LineRX:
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
        self.buf = bytearray()'''

assert s.count(old) == 1
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("LineRX 已修正")
