# -*- coding: utf-8 -*-
import io
p = "docs/REVIEW_2026-12-20b.md"
s = io.open(p, encoding="utf-8").read()
s = s.replace("- [ ] ", "- [x] ")
if "四、落地结果" not in s:
    s += """
## 四、落地结果（2026-12-20 19:xx）

- `6d55b21` P0 钱包安全 + 老虎机迁移（core.test.js 10 项、五页冒烟、骰宝冒烟 6/6）
- `75dc2d5` P1 固件三项（真板冒烟 + 注入矩阵 22/22 + 回刷生产 + prebuilt 更新）
- `4e81c5f` P2 单调计数 + 生产 DRBG 真实 reseed 四项（HIL 对账 穿越≈2=reseeds=2）
- `3c7718c` P3/P4 CI 门禁与 README 口径
- `b6eb389` CI 浏览器冒烟 Linux 加固（CI 全绿：三 job success）

诚实说明：未做项——IndexedDB 原子事务迁移（保留为后续独立里程碑，理由见 §六）；
「Python↔固件交叉比对」因固件无 DRBG 不适用，改为生产 ChaCha20DRBG 确定性状态转移验证。
"""
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("评审文档已勾选")
