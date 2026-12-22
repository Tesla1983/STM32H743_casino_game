import sys, time, math
sys.path.insert(0, ".")
from slot.entropy import H743Link
from collections import Counter

link = H743Link(log=lambda *a: None)
assert link.open(), link.last_error
link.ser.timeout = 1.0
print("port:", link.port)

def read_frame(need):
    hdr = b""
    while not hdr.endswith(b"\r\n"):
        chunk = link.ser.read(1)
        if not chunk:
            return None
        hdr += chunk
        if len(hdr) > 6 and not hdr.startswith(b"$!RND,"):
            # 错位：滑动窗口重新找帧头
            hdr = hdr[-6:]
            while not hdr.startswith(b"$!RND,"):
                c = link.ser.read(1)
                if not c:
                    return None
                hdr += c
                hdr = hdr[-6:]
    star = hdr.rfind(b"*")
    try:
        n = int(hdr[hdr.index(b",") + 1:star])
        given = int(hdr[star + 1:star + 3], 16)
    except (ValueError, IndexError):
        return None
    calc = 0
    for ch in hdr[:star]:
        calc ^= ch
    if calc != given or n != need:
        return None
    payload = link.ser.read(n)
    if len(payload) != n:
        return None
    return payload

buf = bytearray()
errs = 0
t0 = time.time()
for i in range(64):
    link.ser.write(b"$?RND,256\r\n")
    link.ser.flush()
    p = read_frame(256)
    if p is None:
        errs += 1
        time.sleep(0.05)
        link.ser.reset_input_buffer()
        continue
    buf += p
dt = time.time() - t0

n = len(buf)
print(f"有效字节: {n}, 校验失败/错位帧: {errs}, 耗时: {dt:.2f}s, 吞吐: {n/dt/1024:.1f} KB/s")
if n < 4096:
    print("有效字节不足，中止")
    sys.exit(1)
c = Counter(buf)
ent = -sum(v / n * math.log2(v / n) for v in c.values())
chi = sum((c[v] - n / 256) ** 2 / (n / 256) for v in range(256))
z = (chi - 255) / math.sqrt(510)
print(f"熵: {ent:.4f} bits/byte (理想 8.0000；有限样本 N={n} 的 MLE 期望约 {(8 - 255 / (2 * n * math.log(2))):.4f})")
print(f"卡方: {chi:.1f} (期望 255±22.6), z={z:+.2f}")
# 有限样本 MLE 熵有负偏置 ≈(K-1)/(2N·ln2)（K=256）；拿 7.99 卡 16KB 样本会误报。
exp_ent = 8 - 255 / (2 * n * math.log(2))
ok = errs == 0 and abs(z) < 3 and ent > exp_ent - 0.005
print("结论:", "PASS" if ok else "需复查")
link.ser.close()
