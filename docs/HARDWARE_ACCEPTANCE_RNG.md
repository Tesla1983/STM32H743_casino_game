# 真机验收记录：TRNG & 串口供数（RNG & Serial Supply Reliability 1.0）

> 独立记录（与软件里程碑 Release 1.0 分开归档，不阻塞也不替代 CI）。
> 记录日期：2026-12-22（GMT+8）· 验收人：本机（Windows）自动化脚本实跑结果。
>
> **后续变更（RNG 1.0 收尾，P2-1/P2-2）**：预编译镜像已更新为协议 1.1 固件
> （`$!VER,RNGDONGLE-1.1`，`rng_parse.h` 严格溢出解析，prebuilt SHA-256 见
> `firmware/prebuilt/SHA256SUMS.txt`）。首轮真机数据来自板上旧构建
> `RNGDONGLE-1.0`；**第二轮（探针恢复后）已烧录新固件并完成 v1.1 真机验证**，
> 结果见文末「第二轮真机验收」。

## 环境

| 项 | 值 |
| --- | --- |
| 主板 | STM32H743VIT6（H743 RNG dongle，USART1 → CH340） |
| 串口 | COM9（USB\VID_1A86&PID_7523），本机另有 COM7/COM11 CH340 未应答 |
| 板上固件 | `$!VER,RNGDONGLE-1.0`（**旧构建**：不含协议 1.1，`$!STAT` 已带第 5 字段 g_rng_bad） |
| 调试探针 | FireDAP CMSIS-DAP `0416:5021:0123456789AB`（`probe-rs list` 可见，**USB 设备打不开**） |
| 主机 | Python 3.12 + pyserial 3.5；bridge `trng_server.py`（新代码） |

## 本轮真机结果（实跑）

| 项 | 结果 | 细节 |
| --- | --- | --- |
| 识别 `$?PING` | PASS | `$!PONG` |
| 版本 `$?VER` | PASS | `$!VER,RNGDONGLE-1.0`（旧固件） |
| 健康 `$?STAT` | PASS | `$!STAT,852000,0,1,1681`：RNG 错误 0、门闩 1；g_rng_bad=1681 含历史合法命令（旧固件 P2-1 计数行为的现场证据） |
| `fw_flash_smoke.py` 串口取数 | PASS | 16384 B / 4 次，0 错帧，吞吐 9.6 KB/s；熵 7.9888~7.9898（16KB 有限样本理论期望 7.9888）、卡方 z∈[-0.99,+1.58] |
| `fw_fault_injection.py` A 矩阵（串口异常） | PASS 8/8 | A1 未知命令存活；A2 半截命令；A3 垃圾流后行冲刷恢复；A3b 4KB 超长无行尾不溢出；A4 超长 n 拒绝($!ERR)；A5 错位恢复同步；A6 高频轰炸 3189 发后存活；A6b 轰炸后取数正常 |
| `fw_fault_injection.py` B 矩阵（RNG 故障注入） | SKIP | 板上是生产固件（无 `$?FI` 钩子）。需烧 `-DRNG_FAULT_INJECTION=ON` 测试固件后重跑 |
| `fw_fault_injection.py` C 矩阵（SWD 复位） | FAIL（环境） | `probe-rs reset` → `Error: Probe not found` / `The selected USB device could not be opened`；C1/C2 随 C0 失败（脚本已改为如实失败，不再静默通过） |
| 新主机代码 `H743Link.read()` 兼容旧固件 | PASS（修后） | 见下「真机发现并修复」；改后 1/7/64/256/1024/4096 B 取数全精确、20×256 全过、`proto` 降级 `1.0` |
| 新桥 `/rnd`（8765） | PASS | `/status` ok（H743:COM9 online）；`/rnd?n=256` 200 且恰 256 B ×3 |
| 新桥 HTTP 并发取数 | PASS | 10 并发 ×4096 B：全部 200 且长度 4096（无短数据 200），总耗时 0.8 s |
| 新固件协议 1.1 真机路径 | **未验证** | 探针 USB 打不开 → 新固件（含 `$?RND1` + g_rng_bad 修正）无法烧录；仅模拟测试覆盖 |

## 真机发现并修复的问题（本轮实际改动）

1. **旧固件对 `$?RND1,...` 静默无应答**（不是回 `$!ERR`）：主机 v1.1→v1.0 降级条件原先只认 `$!ERR`/`$!RND,`，导致真机旧固件下 `read()` 失败。
   修复：空帧/超时同样判定旧固件并降级 v1.0 重试；`$!ERR` 保持视为真实 RNG 错误（不降级、不丢 v1.1 保护）。
   测试：`rng_reliability_test.py` 新增 RNG-09。复测：真机 1~4096 B 全精确取数，`proto=1.0`。
2. **`fw_flash_smoke.py` 熵阈值对 16KB 样本偏严**：MLE 熵有限样本负偏置 ≈(K-1)/(2N·ln2) ≈ 0.0112，16KB 期望约 7.9888，原阈值 7.99 必然误报「需复查」。改为按有限样本期望判定后 PASS。
3. **`fw_fault_injection.py` C 矩阵静默忽略 `probe-rs` 失败**：复位未执行也记通过。改为返回 `(ok, detail)` 并记录 C0；本轮如实记录 C 矩阵失败。

## 第二轮真机验收（探针恢复后，协议 1.1 固件）

> 时间：2026-12-22 22:2x（GMT+8）。用户重新拔插 FireDAP 后探针恢复可访问，
> 烧录 `98d0bfc` 的预编译镜像（bin SHA-256 `b2c9746c...`，含 P2-1/P2-2 修复），
> 板上固件 `$!VER,RNGDONGLE-1.1`。

| 项 | 结果 | 细节 |
| --- | --- | --- |
| FireDAP 探针 | PASS | `probe-rs info --probe 0416:5021:0123456789AB --chip STM32H743VITx` 可读 DPv2/STM32H743 |
| 烧录预编译镜像 | PASS | `flash_dongle.sh --prebuilt`：download 2.45 s + reset 成功 |
| `$?VER` 能力协商 | PASS | `$!VER,RNGDONGLE-1.1`；主机 `H743Link.open()` 日志「协议 v1.1」 |
| `$?STAT` | PASS | 自检后门闩 1、RNG 错误 0；`$!STAT` 第 5 字段 g_rng_bad 起始 0 |
| v1.1 取数（`$?RND1`） | PASS | `$!RND1,<seq>,<n>*HH` + 负载 + CRC32 LE 校验通过；seq 回显正确，含 `seq=4294967295` 最大序号 |
| P2-1 溢出拒绝 | PASS | `$?RND,4294967297`、`$?RND1,4294967297,0`、`$?RND1,1,4294967296` 均回 `$!ERR`；g_rng_bad 恰好 +3（合法请求不计数） |
| `fw_flash_smoke.py` | PASS | 16384 B、0 错帧、9.6 KB/s；熵 7.9885（期望 7.9888）、卡方 z=+0.29 |
| `fw_fault_injection.py` A 矩阵 | PASS 8/8 | 同首轮全部通过 |
| `fw_fault_injection.py` B 矩阵 | PASS（第三轮） | 生产构建无 `$?FI` 跳过；改用 `-DRNG_FAULT_INJECTION=ON` 测试固件后 15/15 全过，见「第三轮」 |
| `fw_fault_injection.py` C 矩阵（SWD 复位） | PASS 3/3 | C0 reset 成功；C1 复位后自检健康=1；C2 复位后取数正常 |
| 主机 `H743Link.read()` | PASS | 1/7/64/256/1024/4096 B 全精确、20×256 全过，`proto=1.1` |
| 在线桥 `/rnd`（v1.1 路径） | PASS | `/status` ok（H743:COM9）；单发 1/256/4096 精确；10 并发×4096 全部 200 且长度 4096 |

## 第三轮真机验收（B 矩阵：RNG 故障注入测试固件）

> 时间：2026-12-22 22:28（GMT+8）。本地构建 `-DRNG_FAULT_INJECTION=ON`
> 测试固件（FLASH 4568 B，源码与 `98d0bfc` 相同仅多 `$?FI` 钩子），
> 烧录后跑完整 `fw_fault_injection.py`：**A 8/8 + B 15/15 + C 3/3 = 26/26 通过**。
> 跑完已回刷生产预编译镜像（`RNGDONGLE-1.1`，`$?FI` 无应答确认钩子已移除）。

| 项 | 结果 | 细节 |
| --- | --- | --- |
| 测试固件烧录 | PASS | `$!VER,RNGDONGLE-1.1`；`$?FI,2` 回 `$!FI,2` |
| B0 FI 钩子在位 | PASS | `$?FI,2` 有应答 |
| B0c/B0d/B0e 非法注入码 | PASS | `$?FI,0` / `$?FI,9` / `$?FI,22` 均无应答（严格单数字 1-4） |
| B0b 基线健康 | PASS | STAT=(34752,0,1)：门闩 1、RNG 错误 0 |
| B1 注入下一次取数失败 | PASS | 回 `$!ERR`，不吐可疑字节 |
| B1b/B1c fail-safe 门闩 | PASS | STAT 门闩变 0；FAULT 期间连续 3 次请求均 `$!ERR` |
| B2/B2b 重自检恢复 | PASS | `$?FI,2` 后门闩回 1，128 B 取数正常 |
| B3/B3b/B3c RNGEN 停摆 | PASS | 回 `$!ERR`、门闩 0；期间 `$?PING` 仍通（板子在线≠熵源健康） |
| B4/B4b 重新使能恢复 | PASS | `$?FI,4` 后自检通过、门闩 1、128 B 取数正常 |
| A 矩阵 | PASS 8/8 | 与第二轮一致 |
| C 矩阵（SWD 复位） | PASS 3/3 | C0 复位成功；C1 复位后自检健康=1；C2 取数正常 |
| 回刷生产固件 | PASS | `flash_dongle.sh --prebuilt` 后 `proto=1.1`、256 B 取数正常、`$?FI,2` 无应答 |

## 边界与待办（不阻塞软件里程碑）

- ~~真机协议 1.1（序号回显 + 负载 CRC32）与新 g_rng_bad 计数尚未真机验证~~：
  **第二轮已实测通过**（见上表）。首轮遗留的探针问题由重新拔插 FireDAP 解决。
- ~~B 矩阵 RNG 故障注入（`$?FI`）需 `-DRNG_FAULT_INJECTION=ON` 测试构建~~：
  **第三轮已用测试固件实测 15/15 通过**，跑完已回刷生产固件。
- CI 覆盖模拟侧（`fw_protocol_sim 4000 轮` + `rng_reliability_test 31 项` +
  `rng_parse_host_test 32 项` + `rng_audit`）；本记录覆盖真实 H743/CH340 串口链路。
- 串口吞吐约 9.6 KB/s、门闩开启、无错帧；连续性（长稳/断电）未做，按用户范围另立。
- **版本命名**：预编译产物文件名仍为 `rng_dongle-1.0.bin/.elf`（历史产物名，保留以
  兼容 CI 哈希校验与烧录脚本）；固件实际协议版本以 `$?VER` 为准，当前为
  `RNGDONGLE-1.1`。
- **测试范围**：HTTP `/rnd` 缓冲不足 503 路径目前由模型测试覆盖（`rng_reliability_test`
  RNG-06/08），尚未直接对真实 Handler 做完整失败路径注入；属可继续增强项，不阻塞冻结。
- **认证范围**：16 KB 采样熵/卡方统计只说明供数链路输出与健康门闩工作正常，
  **不等于最小熵评估，也不构成 SP 800-90B 随机源安全认证**；不应将统计结果宣传为
  随机源安全认证。
