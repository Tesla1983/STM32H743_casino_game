# -*- coding: utf-8 -*-
import io
p = "docs/REVIEW_2026-12-20.md"
s = io.open(p, encoding="utf-8").read()
old = """以下仍属未实施：

| 项 | 评审建议 | 未实施理由 |
|---|---|---|
| 审计三类报告体系 | 原始输出/DRBG/游戏映射/重播种分报告 | 属流程建设，需定义数据来源、参数、版本字段并回归跑批，工作量大；建议单独排期 |
| 其余三游戏钱包迁移 | baccarat/blackjack/holdem 接入 wallet 闭环 | wallet.js 已就绪并有骰宝范本；牌类页资金点更多（保险/加倍/分牌），按同一模式逐页迁移更稳 |
| 其余游戏引擎拆分 | 各游戏规则引擎与 HTML 拆开 | sicbo 引擎已抽出；21 点已有 `tools/verify/bj_engine.js`；其余按需迁移 |
| 五游戏统一测试矩阵 + CI | GitHub Actions 全覆盖 | 属质量体系扩建，建议作为独立里程碑 |"""
new = """以下项已于同日第二批全部落地（commit 82c81d6 / 0a37fae / 4461812 / 398d357 / 713dd07）：

- **其余三游戏钱包迁移**：百家乐（h.tx 进手局存档，resumeHand 仍为恢复权威防双重退款）、
  21点（roundTxs 一轮一册 + 快照 v2 + roundSettled 幂等标志）、德州（G.heroTxs + cancelHand
  整手退款 + 摊牌三路收口）。core.test.js 增至 9 项。
- **引擎拆分**：engines/baccarat_engine.js（补牌表/结算/有佣免佣台），11 项单测。
- **审计分层**：rng_audit.py --layer raw|drgb|all + 工具版本/SHA256/参数元数据。
- **CI**：GitHub Actions 三 job（JS 单测+页面语法 / Python 编译+审计自证 / 固件交叉编译），
  首轮运行即绿。

仍属未实施：

| 项 | 评审建议 | 未实施理由 |
|---|---|---|
| 游戏映射审计层 | DRBG 状态泄露与重播种独立报告 | seedpool/重播种口径需单独设计数据采集，建议下个里程碑 |
| 固件故障注入测试矩阵 | RNG 故障注入/串口异常注入 | 需要硬件在环或仿真器，本地 CI 覆盖不到 |"""
assert old in s, "目标段落未找到"
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("评审文档已更新")
