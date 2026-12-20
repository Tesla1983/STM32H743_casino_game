/**
 * @file        rng_service.h
 * @brief       STM32H743 硬件 RNG 经 USART1 对外提供真随机源
 *
 * 设计要点：
 *   - H743 自带真随机源 RNG 外设（模拟噪声 + 健康检测），非 PRNG。
 *   - 时钟选 HSI48(48MHz) 作 RNGxCLK（H7 RNG 官方推荐时钟，远高于 CECS 阈值）。
 *   - 命令轮询放在 main 循环（拉取式，无中断竞争），命令分发只认 USART1 行式缓冲。
 *   - 协议见 rng_service.c 顶部注释；主机侧由随机源桥服务实现。
 *
 * 注意：本模块不改动标准 usart.c / printf 调试通道，
 *       只在 g_usart_rx_sta 标记"收到一行"时处理，处理完立即清零。
 */
#ifndef __RNG_SERVICE_H
#define __RNG_SERVICE_H

#include <stdint.h>
#include <stddef.h>

/* 单次请求可拉取的最大字节数（保护静态缓冲与串口吞吐）。 */
#define RNG_MAX_REQ  4096u

/* 初始化 RNG 外设与时钟（选源 + 复核时钟选择位 + 使能 + 丢弃初值）。
 * 必须在 HAL/clocks 起来之后调用（main 里 usart_init 之后即可）。
 * 返回 0=成功；-1=失败（HSI48 未就绪 / 时钟选择位异常 / 丢弃初值超时）——
 * 失败时绝不读取未确认就绪的 RNG_DR，门闩保持关闭。 */
int rng_service_init(void);

/* 填充 out[0..n) 为硬件真随机字节。返回 0=成功，-1=出现 RNG 错误（已尝试恢复）。
 * 健康门闩：自检未通过/运行期不可恢复故障时直接返回 -1，绝不吐出可疑字节。 */
int  rng_service_bytes(uint8_t *out, uint32_t n);

/* 开机自检：512 字节 + 全同检测 + 单比特频数 + 最长游程。
 * 只有全部通过才打开健康门闩；失败时门闩保持关闭。 */
void rng_service_selfcheck(void);

/* 健康状态：0=FAULT（未自检 / 自检失败 / 恢复失败），1=健康可供数。
 * 供 $?STAT 上报，也供主机连接时判定设备是否真的可用。 */
uint8_t rng_service_healthy(void);

/* 主动进入 FAULT（保留给上层扩展：如未来加入的周期性健康检测）。 */
void rng_service_fault(void);

#ifdef RNG_FAULT_INJECTION
/* 故障注入钩子（仅测试构建启用，CMake -DRNG_FAULT_INJECTION=1）：
 *   1 = 下一次取数注入失败（门闩关闭，验证 fail-safe）
 *   2 = 重跑开机自检并重开门闩
 *   3 = 关 RNGEN（真实硬件停摆：取数路径应自己撞死并关门闩）
 *   4 = 开 RNGEN + 重跑自检（模拟故障排除后恢复）
 * 串口入口：$?FI,<n> → $!FI,<n>。生产构建不含此命令。 */
void rng_service_fi(uint8_t code);
#endif

/* 在 main 循环里轮询 USART1 命令（$?RND,<n> / $?PING），并回送响应。 */
void rng_service_poll(void);

/* 诊断量：SWD 可直接读取（验收用）。 */
extern uint64_t g_rng_bytes;   /* 累计产出字节数 */
extern uint32_t g_rng_err;     /* 累计 RNG 错误（SECS/CECS）次数 */
extern uint32_t g_rng_bad;     /* 累计协议错误（malformed 请求 / RX 超长帧），STAT 第 4 字段 */

#endif /* __RNG_SERVICE_H */
