# 真机验收记录：TRNG & 串口供数（RNG & Serial Supply Reliability 1.0）

> 独立记录（与软件里程碑 Release 1.0 分开归档，不阻塞也不替代 CI）。
> 记录日期：2026-12-22（GMT+8）· 验收人：本机（Windows）自动化脚本实跑结果。
>
> **后续变更（RNG 1.0 收尾，P2-1/P2-2）**：预编译镜像已更新为协议 1.1 固件
> （`$!VER,RNGDONGLE-1.1`，`rng_parse.h` 严格溢出解析，prebuilt SHA-256 见
> `firmware/prebuilt/SHA256SUMS.txt`）。本记录中的真机数据仍来自板上旧构建
> `RNGDONGLE-1.0`；新固件因 FireDAP 探针 USB 打不开**尚未烧录**，烧录后需按
> 本记录第 3~6 项补测（`$?VER` 应返回 `RNGDONGLE-1.1`，主机 `proto=1.1`）。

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

## 边界与待办（不阻塞软件里程碑）

- 真机协议 1.1（序号回显 + 负载 CRC32）与新 g_rng_bad 计数**尚未真机验证**：需解决 FireDAP 探针 USB 打开问题（装 WinUSB 驱动/换主机）后 `bash firmware/rng_dongle/flash_dongle.sh --prebuilt` 烧录新固件再跑一遍本记录第 3~6 项。
- B 矩阵 RNG 故障注入（`$?FI`）需 `-DRNG_FAULT_INJECTION=ON` 测试构建。
- CI 覆盖模拟侧（`fw_protocol_sim 4000 轮` + `rng_reliability_test 12 项` + `rng_audit`）；本记录覆盖真实 H743/CH340 串口链路。
- 串口吞吐约 9.6 KB/s、门闩开启、无错帧；连续性（长稳/断电）未做，按用户范围另立。
