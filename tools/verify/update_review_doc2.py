# -*- coding: utf-8 -*-
import io
p = "docs/REVIEW_2026-12-20.md"
s = io.open(p, encoding="utf-8").read()
old = """仍属未实施：

| 项 | 评审建议 | 未实施理由 |
|---|---|---|
| 游戏映射审计层 | DRBG 状态泄露与重播种独立报告 | seedpool/重播种口径需单独设计数据采集，建议下个里程碑 |
| 固件故障注入测试矩阵 | RNG 故障注入/串口异常注入 | 需要硬件在环或仿真器，本地 CI 覆盖不到 |"""
new = """**2026-12-20 第三批：审计四层报告体系补齐**（game / reseed 两层）：

- **游戏映射层**（`--layer game`）：骰宝 FAIR-*（骰子均匀性/和分布/注位返还率）
  + 新增 MAP-BIT / MAP-TRI / MAP-DIE 映射完整性检验——按游戏同款 16bit 拒绝采样
  映射到 k=2/3/6 后核对均匀性，熵流完美而映射有偏会在这里现形。真机 20 万字节全 PASS。
- **重播种层**（`--layer reseed`）：模拟世代递增的重播种链（seed_i = SHA256(主熵材料‖世代号)，
  与离线快照模式同构），检验 RS-SEED（世代种子唯一）/ RS-UNIF（各段均匀）/ RS-DUP
  （跨段 32B 块零重复）/ RS-XCOR（相邻段 XOR 独立）/ RS-BOUND（世代边界自相关）。
  报告注明：本层检验的是 DRBG 状态转移机制；真机重播种计数从桥 /status 的
  reseeds / reseed_misses / reseed_bytes 读取。`--layer all` 现为四层全跑。

仍属未实施：

| 项 | 评审建议 | 未实施理由 |
|---|---|---|
| 固件故障注入测试矩阵 | RNG 故障注入/串口异常注入 | 需要硬件在环或仿真器，本地 CI 覆盖不到 |
| 真机重播种计数采集 | 桥运行期 /status 采样归档 | 属运行时观测，可挂在 start_casino 侧后续做 |"""
assert old in s, "目标段落未找到"
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("评审文档已更新")
