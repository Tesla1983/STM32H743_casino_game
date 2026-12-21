/* ===========================================================================
 * signer_crypto.h — Ed25519 + SHA-512 纯 C 实现（无 HAL 依赖，可在主机上验证）
 * ---------------------------------------------------------------------
 * R32：H743 真机签名器的加密内核。设计取舍（全部为「本地设备签名」场景）：
 *   · 变量时间实现：不抗侧信道——私钥只在设备内使用，串口链路本就非安全信道；
 *   · 标量运算用逐位折叠归约（signing 低频，性能可接受）；
 *   · 字段运算 8×32-bit 肢体 + 2^256 ≡ 19 折叠归约（M7 有 1 周期 UMULL）。
 * 接口：
 *   sha512(in, inlen, out64)
 *   ed25519_pub(seed32, pub32)
 *   ed25519_sign(seed32, msg, msglen, sig64)
 * 测试：tools/verify/signer_host_test.c（RFC 8032 §7.1 TEST 1/2/3 + 更长消息）
 * =========================================================================== */
#ifndef SIGNER_CRYPTO_H
#define SIGNER_CRYPTO_H

#include <stdint.h>
#include <stddef.h>

void sha512(const uint8_t *in, uint32_t len, uint8_t out[64]);
void ed25519_pub(const uint8_t seed[32], uint8_t pub[32]);
void ed25519_sign(const uint8_t seed[32], const uint8_t *msg, uint32_t msg_len, uint8_t sig[64]);

/* ---------- 设备密钥记录（73B，主机可测） ----------
 * 布局：magic[4]="SGK1" + ver[1]=0x01 + seed[32] + pub[32] + crc32[4]
 * crc32 覆盖前 69 字节（magic..pub）。烧写在固件专用 flash 扇区。
 * 绝不提供「读出 seed」的命令——seed 只在设备内被 ed25519_sign 消费。 */
#define SIGNER_REC_SIZE 73u
void signer_record_build(const uint8_t seed[32], const uint8_t pub[32], uint8_t rec[73]);
/* 返回 0 = 有效（输出 seed/pub）；非 0 = 损坏/非法（fail-closed，禁止改写） */
int signer_record_parse(const uint8_t rec[73], uint8_t seed[32], uint8_t pub[32]);
uint32_t signer_crc32(const uint8_t *data, uint32_t len);

#endif
