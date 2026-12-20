import sys
sys.path.insert(0, ".")
from slot.entropy import H743Link

# 1) 真机：健康路径
link = H743Link(log=print)
ok = link.open()
print("open:", ok, "| port:", link.port)
assert ok
data = link.read(32)
print("read(32):", data.hex()[:32], "...")
link.ser.close()
print("=== 健康路径 PASS ===")

# 2) STAT 判定单元测试：echo 串口桩
class Echo:
    def __init__(self, stat):
        self.stat = stat
    def reset_input_buffer(self):
        pass
    def write(self, b):
        pass
    def read_until(self, term):
        return self.stat
    def close(self):
        pass

cases = [
    (b"$!STAT,512,0,1\r\n", True),    # 正常健康
    (b"$!STAT,512,3,0\r\n", False),   # 运行期故障
    (b"$!STAT,0,0,0\r\n", False),     # 自检失败
    (b"$!PONG\r\n", False),           # 无 STAT 应答（旧固件）
    (b"$!STAT,garbage\r\n", False),   # 格式异常
]
for stat, want in cases:
    link2 = H743Link.__new__(H743Link)
    ok, why = link2._stat_health(Echo(stat))
    print(f"{'OK ' if ok == want else 'FAIL'} {stat!r} -> {ok} ({why})")
    assert ok == want
print("=== STAT 判定 5 用例全过 ===")
