# 审计基线（AUDIT_BASELINE）

- 基线日期：2026-12-20（对应审计文档 `AUDIT_PHASED_IMPLEMENTATION_PLAN.md` 阶段 0）
- 最近提交：见 `git log -1`；固件预编译镜像与校验和：`firmware/prebuilt/SHA256SUMS.txt`
- 工具链：`arm-none-eabi-gcc 14.3.Rel1` + CMake/Ninja；Python 3.12；Node ≥22（CDP 冒烟用内置 WebSocket）

## 可重复基线命令（干净检出目录全部可复现）

| 测试 | 命令 |
|---|---|
| JS 单测（core/钱包/引擎） | `node tools/verify/core.test.js`、`node tools/verify/bj_engine.test.js`、`node tools/verify/baccarat_engine.test.js` |
| 五页面内嵌 JS 语法 | `python tools/verify/js_syntax_check.py`（任意 cwd 可用） |
| Python 编译 | `python -m py_compile trng_server.py rng_audit.py start_casino.py slot/entropy.py slot/drbg_py.py` |
| 审计工具自证（偏置流必须被拦） | `python rng_audit.py --demo`（退出码必须为 1） |
| 浏览器冒烟（需本机 Chrome/Edge） | `node tools/verify/wallet_idb_smoke.mjs`（需 `python -m http.server 8790`）、`node tools/verify/pages_load_smoke.mjs`、`node tools/verify/dice_browser_smoke.mjs` |
| 固件构建 | `cmake -S firmware/rng_dongle -B build-dongle -G Ninja && cmake --build build-dongle` |

## 已知降级行为与不适用场景

| 场景 | 行为 | 风险口径 |
|---|---|---|
| IndexedDB 不可用（隐私模式/策略） | Wallet 回退 legacy localStorage 单键状态；单键一次 `setItem` 消除半截状态，但**不承诺跨标签页原子**（并发写靠操作前 `_sync` + 短租约锁缓解） | 演示可接受；真实开奖场景应避免 |
| H743 在线但熵断供 | `/rnd` 缓冲耗尽即 503；页面取数失败走退款路径，不回退 `Math.random()` | fail-closed ✓ |
| 离线快照/种子池模式 | 固定表 = 可复现但**可预测**；仅限离线演示/审计复算 | 不可用于真实开奖 |
| `--demo` 偏置流 | `rng_audit.py` 必须拦截（退出码 1），CI 断言 | 门禁 ✓ |

## 敏感文件红线（CI 会检查）

以下**永不入库**（`.gitignore` 已覆盖，CI 步骤 `audit: sensitive-files` 复核）：
`h743_entropy.json*`、`*.state`、`seedpool_state.json*`、`seedpool_audit.jsonl`、`seedpool_*.bin`、`snapshots/`、
`audit_*`、`reseed_runtime.jsonl`。离线快照 `entropy_hex` 是完整原始熵——泄露即可复现整条随机流。
