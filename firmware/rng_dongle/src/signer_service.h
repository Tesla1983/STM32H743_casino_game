/**
 * @file        signer_service.h
 * @brief       H743 段包签名器（R32）：设备内 Ed25519 密钥 + 签名命令
 *
 * 密钥存储（非导出）：
 *   - 密钥记录（73B，见 signer_crypto.h）烧写在 bank1 末扇区（SNB=7，0x080E0000 起），
 *     与代码区（<64KB）隔离；记录含 CRC32 与 seed/pub 自洽校验，损坏一律 fail-closed。
 *   - 生成：仅当 RNG 健康时由 rng_service_bytes 播种（32B 真随机）；RNG 不健康则签名器
 *     保持 UNAVAILABLE（绝不用 Math.random 类弱熵——固件侧根本没有这种退路）。
 *   - 绝不提供读出 seed 的命令：$?PUB 只回公钥与 keyId（keyId = sha512(pub)[0..8]，
 *     与 JS 侧 SealAuth.keyIdOf 一致）；$?SIG 只对 64 hex 消息返回签名。
 *
 * 命令（仅 RNG_SIGNER=ON 构建启用）：
 *   $?PUB            -> $!PUB,<64hex pub>,<16hex keyId>\r\n | $!ERR,SIGNER
 *   $?SIG,<64hex>    -> $!SIG,<128hex sig>\r\n               | $!ERR,SIGNER
 *
 * 摘要签名协议：authMessage（v2，约 138B 文本）超出行缓冲（199B）无法整行上行，
 * 宿主侧规范化后取 SHA-512(authMessage) 前 32 字节 hex 上行，设备对摘要直接签名；
 * Ed25519 对消息长度不敏感，签 32B 摘要与签原文验证结果一致（JS 侧已单测覆盖）。
 *
 * 边界（如实）：变量时间实现；串口链路非安全信道；真机行为待真机联调验证。
 */
#ifndef __SIGNER_SERVICE_H
#define __SIGNER_SERVICE_H

#include <stdint.h>

/* 状态：0=UNAVAILABLE（无密钥且无法生成 / 密钥记录损坏），1=READY */
uint8_t signer_service_ready(void);

/* 上电初始化：校验/按需生成密钥记录（写 flash sector7）。 */
void signer_service_boot(void);

/* 命令处理：line 由 main 循环 peek 到的完整行（不含 \r\n）。
 * 返回 1 = 已消费（g_usart_rx_sta 已清零）；0 = 不是签名器命令。 */
int signer_service_poll(const char *line, uint16_t len);

/* 输出回调由宿主注入（main_dongle.c 的 uart1_send_str）。 */
void signer_service_set_send(void (*send_fn)(const char *s));

#endif /* __SIGNER_SERVICE_H */
