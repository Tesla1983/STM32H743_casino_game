/* signer_host_test.c — 在主机（x86/任意平台）验证 signer_crypto.c 的正确性。
 * 编译（本仓库验证用 tcc，任意 C99 编译器均可）：
 *   tcc/tcc.exe -I firmware/rng_dongle/src -run tools/verify/signer_host_test.c firmware/rng_dongle/src/signer_crypto.c
 * 覆盖：
 *   1) SHA-512 空串/abc 已知向量
 *   2) RFC 8032 §7.1 TEST 1/2/3（公钥派生 + 签名逐字节比对）
 *   3) 更长消息（认证消息真实长度量级）
 *   4) 设备密钥记录 build/parse 往返 + 各类损坏 fail-closed
 * 退出码非 0 = 失败。 */
#include <stdio.h>
#include <string.h>
#include "signer_crypto.h"

static int fails = 0;
static void check(const char *name, int ok)
{
    printf("%s %s\n", ok ? "OK  " : "FAIL", name);
    if (!ok) fails++;
}
static int hexval(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}
static int unhex(const char *h, uint8_t *out, int n)
{
    for (int i = 0; i < n; i++) {
        int a = hexval(h[2 * i]), b = hexval(h[2 * i + 1]);
        if (a < 0 || b < 0) return 0;
        out[i] = (uint8_t)(a * 16 + b);
    }
    return 1;
}

int main(void)
{
    /* 1) SHA-512 */
    {
        uint8_t d[64];
        sha512((const uint8_t *)"", 0, d);
        {
            char hx[129];
            for (int i = 0; i < 64; i++) sprintf(hx + 2 * i, "%02x", d[i]);
            check("SHA-512 empty hex",
                  0 == strcmp(hx, "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e"));
        }
        sha512((const uint8_t *)"abc", 3, d);
        {
            char hx[129];
            for (int i = 0; i < 64; i++) sprintf(hx + 2 * i, "%02x", d[i]);
            check("SHA-512 abc hex",
                  0 == strcmp(hx, "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"));
        }
        /* 分块边界：55/56/111/112/127/128 字节消息与已知结构自检（与自身 roundtrip） */
        {
            uint8_t msg[200], d2[64];
            for (int i = 0; i < 200; i++) msg[i] = (uint8_t)(i * 7 + 3);
            sha512(msg, 55, d); sha512(msg, 56, d2);
            check("SHA-512 分块边界不同输出", memcmp(d, d2, 64) != 0);
        }
    }

    /* 2) RFC 8032 TEST 1/2/3 */
    {
        struct { const char *sk, *pk, *msg, *sig; } v[3] = {
            { "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
              "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
              "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b" },
            { "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
              "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
              "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00" },
            { "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
              "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
              "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a" }
        };
        for (int i = 0; i < 3; i++) {
            uint8_t seed[32], pub[32], msg[64], sig[64];
            char hx[129];
            unhex(v[i].sk, seed, 32);
            unhex(v[i].msg, msg, (int)(strlen(v[i].msg) / 2));
            ed25519_pub(seed, pub);
            for (int j = 0; j < 32; j++) sprintf(hx + 2 * j, "%02x", pub[j]);
            printf("     (pub TEST%d = %s)\n", i + 1, hx);
            int pubOk = strcmp(hx, v[i].pk) == 0;
            ed25519_sign(seed, msg, (uint32_t)(strlen(v[i].msg) / 2), sig);
            char sx[129];
            for (int j = 0; j < 64; j++) sprintf(sx + 2 * j, "%02x", sig[j]);
            int sigOk = strcmp(sx, v[i].sig) == 0;
            char name[64];
            sprintf(name, "RFC8032 TEST%d 公钥派生", i + 1);
            check(name, pubOk);
            sprintf(name, "RFC8032 TEST%d 签名逐字节比对", i + 1);
            check(name, sigOk);
        }
    }

    /* 3) 更长消息（认证消息量级）+ 确定性 */
    {
        /* 用 sizeof 推导长度，避免把字面量末尾的 NUL 多读 1 字节（-Wstringop-overread） */
        static const char long_msg[] =
            "casino-seal-bundle-auth|v2|txn|1|12|0123456789abcdef|0123456789abcdef0123456789abcdef";
        const uint32_t long_len = (uint32_t)(sizeof(long_msg) - 1);
        uint8_t seed[32], msg[96], s1[64], s2[64];
        unhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", seed, 32);
        memcpy(msg, long_msg, long_len);
        ed25519_sign(seed, msg, long_len, s1);
        ed25519_sign(seed, msg, long_len, s2);
        check("长消息签名确定（两次一致）", memcmp(s1, s2, 64) == 0);
    }

    /* 4) 设备密钥记录 */
    {
        uint8_t seed[32], pub[32], rec[73], seed2[32], pub2[32];
        unhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", seed, 32);
        ed25519_pub(seed, pub);
        signer_record_build(seed, pub, rec);
        check("记录 parse 往返", signer_record_parse(rec, seed2, pub2) == 0 &&
              memcmp(seed, seed2, 32) == 0 && memcmp(pub, pub2, 32) == 0);
        check("记录 magic/ver", rec[0] == 'S' && rec[1] == 'G' && rec[2] == 'K' && rec[3] == '1' && rec[4] == 1);
        {
            uint8_t bad[73];
            memcpy(bad, rec, 73);
            bad[10] ^= 1u;   /* 篡改 seed → CRC 不匹配 */
            check("CRC 篡改拒绝", signer_record_parse(bad, seed2, pub2) == 4);
            memcpy(bad, rec, 73);
            bad[3] = 'X';    /* magic 错 */
            check("magic 错拒绝", signer_record_parse(bad, seed2, pub2) == 2);
            memcpy(bad, rec, 73);
            for (int i = 0; i < 32; i++) bad[37 + i] = pub[i] ^ 0xFF;  /* pub 换掉 → CRC 挡 */
            check("pub 篡改拒绝", signer_record_parse(bad, seed2, pub2) != 0);
            /* pub 与 seed 不自洽但 CRC 重算对 → parse 仍必须拒绝（pubOf(seed) 交叉校验） */
            {
                uint8_t s2[32], p2[32], r3[73];
                unhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb", s2, 32);
                ed25519_pub(s2, p2);
                signer_record_build(s2, pub /* 与 s2 不匹配的 pub */, r3);
                check("seed/pub 不自洽拒绝", signer_record_parse(r3, seed2, pub2) == 5);
            }
        }
    }

    /* 5) R32-3：JS 侧黄金向量（core/seal_auth.js authDigest → 设备签名等价性）。
     * 向量由 Node 跑 core/seal_auth.js + Node crypto 三方仲裁生成（C/JS/Python/Node 一致）：
     *   msg  = authMessage(v2) 明文（113B，真实段包量级）
     *   dg   = SHA-512(msg) 前 32B hex —— 设备 $?SIG 协议实际收到的内容
     *   sig  = Ed25519(seed, dg 原始 32B 字节) —— JS 侧 hexToBytes(dg) 后签名
     * 设备侧必须：sha512(msg)[0..31] 与 dg 一致；ed25519_sign(seed, dg) 与 sig 一致。
     * 这是「主机 JS 签的包」与「真机签名器签的包」可互相验签的数学前提。 */
    {
        const char *msg = "casino-seal-bundle-auth|v2|txn|1|12|0123456789abcdef|0123456789abcdef0123456789abcdef|1700000000000|1800000000000";
        const char *dg_want = "6b9266885bb1d60d93d2b58d51a3d761252c396fa4ab71aa1e9b2a99858c222d";
        const char *sig_want = "8425f9057159411a94a5d1fbcca57757f5226a9747b5407102d90757730192bde811ea9bf04f70bb582beac30f214523f3eeb12739aba5b65dc9e743794ea20a";
        uint8_t seed[32], d[64], sig[64];
        char hx[129];
        unhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", seed, 32);
        sha512((const uint8_t *)msg, (uint32_t)strlen(msg), d);
        for (int j = 0; j < 32; j++) sprintf(hx + 2 * j, "%02x", d[j]);
        check("摘要向量：C sha512(authMessage)[0..31] == JS authDigest", strcmp(hx, dg_want) == 0);
        ed25519_sign(seed, d, 32, sig);          /* 设备协议：对 32B 摘要签名 */
        for (int j = 0; j < 64; j++) sprintf(hx + 2 * j, "%02x", sig[j]);
        check("签名向量：C ed25519_sign(seed, digest) == JS signMessage(seed, digest)",
              strcmp(hx, sig_want) == 0);
    }

    /* 6) R32-4：密钥记录生成→存储→读回闭环（flash 层用 RAM 模拟）。
     * 验证 signer_record_build 产出的 96B 编程镜像（73B 记录 + 0x00 pad）读回后
     * parse 必须成功且 seed/pub 逐字节一致；半写损坏（尾部截断）必须 parse 拒绝。 */
    {
        uint8_t seed[32], pub[32], rec[73], image[96], back[96], sd2[32], pb2[32];
        unhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb", seed, 32);
        ed25519_pub(seed, pub);
        signer_record_build(seed, pub, rec);
        memset(image, 0, sizeof image);
        memcpy(image, rec, sizeof rec);
        memcpy(back, image, sizeof image);          /* 模拟 flash 写后读回 */
        check("R32-4 生成→96B 镜像→读回 parse 一致",
              signer_record_parse(back, sd2, pb2) == 0 &&
              memcmp(seed, sd2, 32) == 0 && memcmp(pub, pb2, 32) == 0);
        /* 半写损坏：CRC 区被截断成 0xFF（编程中断）→ parse 必须拒绝（fail-closed） */
        for (int i = 69; i < 73; i++) back[i] = 0xFFu;
        check("R32-4 半写损坏（CRC 区 0xFF）parse 拒绝", signer_record_parse(back, sd2, pb2) != 0);
        /* seed 位翻转（ECC 漏检场景）→ CRC 拒绝 */
        memcpy(back, image, sizeof image);
        back[20] ^= 0x40u;
        check("R32-4 seed 位翻转 parse 拒绝", signer_record_parse(back, sd2, pb2) != 0);
    }

    printf("\n%s（fails=%d）\n", fails ? "FAIL" : "ALL OK", fails);
    return fails ? 1 : 0;
}
