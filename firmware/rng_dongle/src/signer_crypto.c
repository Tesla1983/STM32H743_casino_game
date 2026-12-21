/* ===========================================================================
 * signer_crypto.c — Ed25519(RFC 8032 §5.1) + SHA-512 纯 C，无外部依赖
 * 实现说明见 signer_crypto.h 头注释。所有 256-bit 数用 8×u32 小端肢体。
 * 消息长度上限 SIGN_MSG_MAX（认证消息固定格式，< 128B）。
 * =========================================================================== */
#include <string.h>
#include "signer_crypto.h"

#define SIGN_MSG_MAX 127u

typedef uint32_t fe[8];     /* mod p = 2^255-19 的域元素（小端肢体） */
typedef uint32_t sc[8];     /* mod L 的标量（小端肢体） */

#define MASK32 0xFFFFFFFFu
static const fe FE_P = { 0xFFFFFFEDu, MASK32, MASK32, MASK32, MASK32, MASK32, MASK32, 0x7FFFFFFFu };

/* ---------- SHA-512 ---------- */
/* K/H 常量与 FIPS 180-4 一致（由十进制开方脚本生成，避免手抄错位） */
static const uint64_t K512[80] = {
    0x428A2F98D728AE22ULL, 0x7137449123EF65CDULL,
    0xB5C0FBCFEC4D3B2FULL, 0xE9B5DBA58189DBBCULL,
    0x3956C25BF348B538ULL, 0x59F111F1B605D019ULL,
    0x923F82A4AF194F9BULL, 0xAB1C5ED5DA6D8118ULL,
    0xD807AA98A3030242ULL, 0x12835B0145706FBEULL,
    0x243185BE4EE4B28CULL, 0x550C7DC3D5FFB4E2ULL,
    0x72BE5D74F27B896FULL, 0x80DEB1FE3B1696B1ULL,
    0x9BDC06A725C71235ULL, 0xC19BF174CF692694ULL,
    0xE49B69C19EF14AD2ULL, 0xEFBE4786384F25E3ULL,
    0x0FC19DC68B8CD5B5ULL, 0x240CA1CC77AC9C65ULL,
    0x2DE92C6F592B0275ULL, 0x4A7484AA6EA6E483ULL,
    0x5CB0A9DCBD41FBD4ULL, 0x76F988DA831153B5ULL,
    0x983E5152EE66DFABULL, 0xA831C66D2DB43210ULL,
    0xB00327C898FB213FULL, 0xBF597FC7BEEF0EE4ULL,
    0xC6E00BF33DA88FC2ULL, 0xD5A79147930AA725ULL,
    0x06CA6351E003826FULL, 0x142929670A0E6E70ULL,
    0x27B70A8546D22FFCULL, 0x2E1B21385C26C926ULL,
    0x4D2C6DFC5AC42AEDULL, 0x53380D139D95B3DFULL,
    0x650A73548BAF63DEULL, 0x766A0ABB3C77B2A8ULL,
    0x81C2C92E47EDAEE6ULL, 0x92722C851482353BULL,
    0xA2BFE8A14CF10364ULL, 0xA81A664BBC423001ULL,
    0xC24B8B70D0F89791ULL, 0xC76C51A30654BE30ULL,
    0xD192E819D6EF5218ULL, 0xD69906245565A910ULL,
    0xF40E35855771202AULL, 0x106AA07032BBD1B8ULL,
    0x19A4C116B8D2D0C8ULL, 0x1E376C085141AB53ULL,
    0x2748774CDF8EEB99ULL, 0x34B0BCB5E19B48A8ULL,
    0x391C0CB3C5C95A63ULL, 0x4ED8AA4AE3418ACBULL,
    0x5B9CCA4F7763E373ULL, 0x682E6FF3D6B2B8A3ULL,
    0x748F82EE5DEFB2FCULL, 0x78A5636F43172F60ULL,
    0x84C87814A1F0AB72ULL, 0x8CC702081A6439ECULL,
    0x90BEFFFA23631E28ULL, 0xA4506CEBDE82BDE9ULL,
    0xBEF9A3F7B2C67915ULL, 0xC67178F2E372532BULL,
    0xCA273ECEEA26619CULL, 0xD186B8C721C0C207ULL,
    0xEADA7DD6CDE0EB1EULL, 0xF57D4F7FEE6ED178ULL,
    0x06F067AA72176FBAULL, 0x0A637DC5A2C898A6ULL,
    0x113F9804BEF90DAEULL, 0x1B710B35131C471BULL,
    0x28DB77F523047D84ULL, 0x32CAAB7B40C72493ULL,
    0x3C9EBE0A15C9BEBCULL, 0x431D67C49C100D4CULL,
    0x4CC5D4BECB3E42B6ULL, 0x597F299CFC657E2AULL,
    0x5FCB6FAB3AD6FAECULL, 0x6C44198C4A475817ULL
};
static const uint64_t H512_INIT[8] = {
    0x6A09E667F3BCC908ULL, 0xBB67AE8584CAA73BULL, 0x3C6EF372FE94F82BULL,
    0xA54FF53A5F1D36F1ULL, 0x510E527FADE682D1ULL, 0x9B05688C2B3E6C1FULL,
    0x1F83D9ABFB41BD6BULL, 0x5BE0CD19137E2179ULL
};

static uint64_t rotr64(uint64_t x, unsigned n)
{
    return (x >> n) | (x << (64u - n));
}

void sha512(const uint8_t *in, uint32_t len, uint8_t out[64])
{
    /* 单块缓冲实现：total = 消息 + 0x80 + 长度（64-bit），对齐 128B 块。
       上限：缓冲 256B → 消息 ≤ 238B（远大于 SIGN_MSG_MAX 的使用场景）。 */
    uint8_t buf[256];
    uint64_t h[8];
    uint32_t i;

    if (len > sizeof buf - 17u) len = sizeof buf - 17u;  /* fail-closed 截断（调用方不会触发） */
    uint32_t total = ((len + 17u) / 128u + 1u) * 128u;

    for (i = 0; i < 8; i++) h[i] = H512_INIT[i];
    memset(buf, 0, sizeof buf);
    memcpy(buf, in, len);
    buf[len] = 0x80u;
    {
        uint64_t bits = (uint64_t)len * 8u;
        for (i = 0; i < 8; i++) buf[total - 1u - i] = (uint8_t)(bits >> (8u * i));
    }

    for (uint32_t off = 0; off < total; off += 128u) {
        uint64_t w[80];
        for (uint32_t t = 0; t < 16; t++) {
            uint64_t v = 0;
            for (uint32_t j = 0; j < 8; j++) v = (v << 8) | buf[off + t * 8u + j];
            w[t] = v;
        }
        for (uint32_t t = 16; t < 80; t++) {
            uint64_t s0 = rotr64(w[t - 15], 1) ^ rotr64(w[t - 15], 8) ^ (w[t - 15] >> 7);
            uint64_t s1 = rotr64(w[t - 2], 19) ^ rotr64(w[t - 2], 61) ^ (w[t - 2] >> 6);
            w[t] = w[t - 16] + s0 + w[t - 7] + s1;
        }
        uint64_t a = h[0], b = h[1], c = h[2], d = h[3];
        uint64_t e = h[4], f = h[5], g = h[6], hh = h[7];
        for (uint32_t t = 0; t < 80; t++) {
            uint64_t S1 = rotr64(e, 14) ^ rotr64(e, 18) ^ rotr64(e, 41);
            uint64_t ch = (e & f) ^ ((~e) & g);
            uint64_t t1 = hh + S1 + ch + K512[t] + w[t];
            uint64_t S0 = rotr64(a, 28) ^ rotr64(a, 34) ^ rotr64(a, 39);
            uint64_t maj = (a & b) ^ (a & c) ^ (b & c);
            uint64_t t2 = S0 + maj;
            hh = g; g = f; f = e; e = d + t1;
            d = c; c = b; b = a; a = t1 + t2;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d;
        h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }
    for (i = 0; i < 8; i++)
        for (uint32_t j = 0; j < 8; j++) out[i * 8u + j] = (uint8_t)(h[i] >> (56u - 8u * j));
}

/* ---------- 标量运算（mod L） ---------- */
static const sc L_SC = { 0x5CF5D3EDu, 0x5812631Au, 0xA2F79CD6u, 0x14DEF9DEu,
                         0x00000000u, 0x00000000u, 0x00000000u, 0x10000000u };

static int sc_ge(const uint32_t a[8], const uint32_t b[8])
{
    for (int i = 7; i >= 0; i--) {
        if (a[i] != b[i]) return a[i] > b[i];
    }
    return 1;
}
static void sc_sub_inplace(uint32_t a[8], const uint32_t b[8])
{
    uint32_t borrow = 0;
    for (int i = 0; i < 8; i++) {
        uint64_t d = (uint64_t)a[i] - b[i] - borrow;
        a[i] = (uint32_t)d;
        borrow = (uint32_t)((d >> 32) & 1u);
    }
}
static void sc_reduce_small(uint32_t a[8])
{
    while (sc_ge(a, L_SC)) sc_sub_inplace(a, L_SC);
}
/* 宽数（16 肢体小端）逐位折叠 mod L：O(512) 次倍增+条件减，签名低频场景可接受 */
static void sc_modL_wide(const uint32_t x[16], sc out)
{
    uint32_t acc[8] = { 0, 0, 0, 0, 0, 0, 0, 0 };
    for (int bit = 511; bit >= 0; bit--) {
        uint32_t carry = (x[bit / 32] >> (bit % 32)) & 1u;
        for (int i = 0; i < 8; i++) {
            uint32_t nv = (acc[i] << 1) | carry;
            carry = acc[i] >> 31;
            acc[i] = nv;
        }
        sc_reduce_small(acc);   /* acc < L 翻倍后 < 2L，条件减收敛 */
    }
    for (int i = 0; i < 8; i++) out[i] = acc[i];
}
static void sc_modL_256(const uint8_t in_le[32], sc out)
{
    uint32_t wide[16];
    memset(wide, 0, sizeof wide);
    for (int i = 0; i < 32; i++) wide[i / 4] |= (uint32_t)in_le[i] << (8u * (i % 4));
    sc_modL_wide(wide, out);
}
static void sc_add(const sc a, const sc b, sc out)
{
    uint32_t wide[16];
    uint32_t carry = 0;
    for (int i = 0; i < 8; i++) {
        uint64_t s = (uint64_t)a[i] + b[i] + carry;
        wide[i] = (uint32_t)s;
        carry = (uint32_t)(s >> 32);
    }
    for (int i = 8; i < 16; i++) wide[i] = 0;
    wide[8] = carry;
    sc_modL_wide(wide, out);
}
static void sc_mul(const sc a, const sc b, sc out)
{
    uint32_t prod[16];
    memset(prod, 0, sizeof prod);
    for (int i = 0; i < 8; i++) {
        uint32_t carry = 0;
        for (int j = 0; j < 8; j++) {
            uint64_t cur = (uint64_t)a[i] * b[j] + prod[i + j] + carry;
            prod[i + j] = (uint32_t)cur;
            carry = (uint32_t)(cur >> 32);
        }
        prod[i + 8] = carry;
    }
    sc_modL_wide(prod, out);
}

/* ---------- 域运算（mod p） ---------- */
static void fe_cond_sub_p(fe a)
{
    int guard = 0;
    while (sc_ge(a, FE_P) && guard++ < 4) sc_sub_inplace(a, FE_P);
}
static void fe_add(const fe a, const fe b, fe out)
{
    uint32_t carry = 0;
    for (int i = 0; i < 8; i++) {
        uint64_t s = (uint64_t)a[i] + b[i] + carry;
        out[i] = (uint32_t)s;
        carry = (uint32_t)(s >> 32);
    }
    if (carry) {   /* 2^256 ≡ 38 (mod p)：p = 2^255-19 ⇒ 2^255 ≡ 19 ⇒ 2^256 ≡ 38 */
        uint64_t c = 38u;
        for (int i = 0; i < 8 && c; i++) {
            uint64_t s = (uint64_t)out[i] + (c & MASK32);
            out[i] = (uint32_t)s;
            c = (c >> 32) + (uint32_t)(s >> 32);
        }
    }
    fe_cond_sub_p(out);
}
static void fe_sub(const fe a, const fe b, fe out)
{
    uint32_t borrow = 0;
    for (int i = 0; i < 8; i++) {
        uint64_t d = (uint64_t)a[i] - b[i] - borrow;
        out[i] = (uint32_t)d;
        borrow = (uint32_t)((d >> 32) & 1u);
    }
    if (borrow) {  /* +p（p < 2^255，加回必收敛） */
        uint32_t carry = 0;
        for (int i = 0; i < 8; i++) {
            uint64_t s = (uint64_t)out[i] + FE_P[i] + carry;
            out[i] = (uint32_t)s;
            carry = (uint32_t)(s >> 32);
        }
    }
}
static void fe_mul(const fe a, const fe b, fe out)
{
    uint32_t prod[16];
    memset(prod, 0, sizeof prod);
    for (int i = 0; i < 8; i++) {
        uint32_t carry = 0;
        for (int j = 0; j < 8; j++) {
            uint64_t cur = (uint64_t)a[i] * b[j] + prod[i + j] + carry;
            prod[i + j] = (uint32_t)cur;
            carry = (uint32_t)(cur >> 32);
        }
        prod[i + 8] = carry;
    }
    uint64_t acc = 0;
    fe t;
    for (int i = 0; i < 8; i++) {           /* lo + 19*hi（2^256 ≡ 19） */
        acc += (uint64_t)prod[i] + (uint64_t)prod[i + 8] * 38u;
        t[i] = (uint32_t)acc;
        acc >>= 32;
    }
    uint64_t c = acc * 38u;                 /* 残余进位折叠 */
    for (int i = 0; i < 8 && c; i++) {
        uint64_t s = (uint64_t)t[i] + (c & MASK32);
        t[i] = (uint32_t)s;
        c = (c >> 32) + (uint32_t)(s >> 32);
    }
    while (c) {
        uint64_t s = (uint64_t)t[0] + (c & MASK32) * 38u;
        t[0] = (uint32_t)s;
        c = (c >> 32) + (uint32_t)(s >> 32);
    }
    for (int i = 0; i < 8; i++) out[i] = t[i];
    fe_cond_sub_p(out);
}
static void fe_sqr(const fe a, fe out) { fe_mul(a, a, out); }
static void fe_pow(const fe base, const uint8_t exp_be[32], fe out)
{
    fe r = { 1u, 0, 0, 0, 0, 0, 0, 0 };
    fe b;
    for (int i = 0; i < 8; i++) b[i] = base[i];
    for (int bit = 255; bit >= 0; bit--) {
        fe_sqr(r, r);
        /* 大端幂：字节 0 承载 bit255..248 */
        if ((exp_be[31 - bit / 8] >> (bit % 8)) & 1u) fe_mul(r, b, r);
    }
    for (int i = 0; i < 8; i++) out[i] = r[i];
}
static void fe_inv(const fe a, fe out)
{
    /* p-2（大端幂：高位字节在前） */
    static const uint8_t PM2_BE[32] = {
        0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xEB
    };
    fe_pow(a, PM2_BE, out);
}
static void fe_to_bytes(const fe a, uint8_t out[32])
{
    for (int i = 0; i < 8; i++) {
        out[i * 4] = (uint8_t)a[i];
        out[i * 4 + 1] = (uint8_t)(a[i] >> 8);
        out[i * 4 + 2] = (uint8_t)(a[i] >> 16);
        out[i * 4 + 3] = (uint8_t)(a[i] >> 24);
    }
}

/* ---------- Edwards 曲线（extended 坐标，RFC 8032 §5.1.4 统一加法） ---------- */
typedef struct { fe X, Y, Z, T; } pt;

static const fe FE_D = { 0x135978A3u, 0x75EB4DCAu, 0x4141D8ABu, 0x00700A4Du,
                         0x7779E898u, 0x8CC74079u, 0x2B6FFE73u, 0x52036CEEu };
static const fe FE_BY = { 0x66666658u, 0x66666666u, 0x66666666u, 0x66666666u,
                          0x66666666u, 0x66666666u, 0x66666666u, 0x66666666u };
static const fe FE_BX = { 0x8F25D51Au, 0xC9562D60u, 0x9525A7B2u, 0x692CC760u,
                          0xFDD6DC5Cu, 0xC0A4E231u, 0xCD6E53FEu, 0x216936D3u };

static void pt_add(const pt *A, const pt *B, pt *out)   /* 指针传参：避免大结构按值拷贝（且为别名安全实现） */
{
    fe a_, b_, c_, d_, e_, f_, g_, h_, t1, t2;
    fe_sub(A->Y, A->X, t1);
    fe_sub(B->Y, B->X, t2);
    fe_mul(t1, t2, a_);
    fe_add(A->Y, A->X, t1);
    fe_add(B->Y, B->X, t2);
    fe_mul(t1, t2, b_);
    fe_mul(A->T, B->T, t1);
    fe_mul(t1, FE_D, c_);
    fe_add(c_, c_, c_);               /* C = 2*d*T1*T2 */
    fe_mul(A->Z, B->Z, t1);
    fe_add(t1, t1, d_);               /* D = 2*Z1*Z2 */
    fe_sub(b_, a_, e_);
    fe_sub(d_, c_, f_);
    fe_add(d_, c_, g_);
    fe_add(b_, a_, h_);
    fe_mul(e_, f_, out->X);
    fe_mul(g_, h_, out->Y);
    fe_mul(e_, h_, out->T);
    fe_mul(f_, g_, out->Z);
}
/* 编码点：y = Y/Z、最高位 = x 奇偶（x = X/Z） */
static void pt_encode(const pt *A, uint8_t out[32])
{
    fe zinv, y, x;
    fe_inv(A->Z, zinv);
    fe_mul(A->Y, zinv, y);
    fe_mul(A->X, zinv, x);
    fe_to_bytes(y, out);
    fe_cond_sub_p(x);
    if (x[0] & 1u) out[31] |= 0x80u;
}
static void pt_scalarmult_base(const sc k, pt *out)
{
    pt r, base;
    for (int i = 0; i < 8; i++) { r.X[i] = 0; r.Y[i] = (i == 0); r.Z[i] = (i == 0); r.T[i] = 0; }
    for (int i = 0; i < 8; i++) {
        base.X[i] = FE_BX[i];
        base.Y[i] = FE_BY[i];
        base.Z[i] = (i == 0);
        base.T[i] = 0;
    }
    fe_mul(base.X, base.Y, base.T);
    for (int bit = 0; bit < 253; bit++) {
        if ((k[bit / 32] >> (bit % 32)) & 1u) pt_add(&r, &base, &r);
        pt_add(&base, &base, &base);
    }
    for (int i = 0; i < 8; i++) {
        out->X[i] = r.X[i]; out->Y[i] = r.Y[i];
        out->Z[i] = r.Z[i]; out->T[i] = r.T[i];
    }
}

/* ---------- Ed25519 公钥 / 签名 ---------- */
static void clamp_scalar(const uint8_t h32[32], sc out)
{
    uint8_t a[32];
    for (int i = 0; i < 32; i++) a[i] = h32[i];
    a[0] &= 248u;
    a[31] &= 127u;
    a[31] |= 64u;
    sc_modL_256(a, out);   /* [B]a = [B](a mod L)，数学等价 */
}
void ed25519_pub(const uint8_t seed[32], uint8_t pub[32])
{
    uint8_t h[64];
    sc a;
    pt A;
    sha512(seed, 32, h);
    clamp_scalar(h, a);
    pt_scalarmult_base(a, &A);
    pt_encode(&A, pub);
}
void ed25519_sign(const uint8_t seed[32], const uint8_t *msg, uint32_t msg_len, uint8_t sig[64])
{
    uint8_t h[64], rbuf[32u + SIGN_MSG_MAX], kbuf[64u + SIGN_MSG_MAX];
    sc a, r, k, S, ka;
    pt R, A;
    uint8_t renc[32], aenc[32];

    if (msg_len > SIGN_MSG_MAX) msg_len = SIGN_MSG_MAX;

    sha512(seed, 32, h);
    clamp_scalar(h, a);
    /* r = SHA512(prefix || M) mod L */
    for (int i = 0; i < 32; i++) rbuf[i] = h[32 + i];
    for (uint32_t i = 0; i < msg_len; i++) rbuf[32u + i] = msg[i];
    sha512(rbuf, 32u + msg_len, kbuf);
    {
        /* RFC 8032：r = SHA512(prefix||M) 按 64 字节小端整数 mod L（不能只取前 32 字节） */
        uint32_t wide[16];
        memset(wide, 0, sizeof wide);
        for (int i = 0; i < 64; i++) wide[i / 4] |= (uint32_t)kbuf[i] << (8u * (i % 4));
        sc_modL_wide(wide, r);
    }
    pt_scalarmult_base(r, &R);
    pt_scalarmult_base(a, &A);
    pt_encode(&R, renc);
    pt_encode(&A, aenc);
    /* k = SHA512(R || A || M) mod L */
    for (int i = 0; i < 32; i++) kbuf[i] = renc[i];
    for (int i = 0; i < 32; i++) kbuf[32 + i] = aenc[i];
    for (uint32_t i = 0; i < msg_len; i++) kbuf[64u + i] = msg[i];
    sha512(kbuf, 64u + msg_len, h);
    {
        uint32_t wide[16];
        memset(wide, 0, sizeof wide);
        for (int i = 0; i < 64; i++) wide[i / 4] |= (uint32_t)h[i] << (8u * (i % 4));
        sc_modL_wide(wide, k);
    }
    sc_mul(k, a, ka);
    sc_add(r, ka, S);
    for (int i = 0; i < 32; i++) sig[i] = renc[i];
    for (int i = 0; i < 8; i++) {
        sig[32 + i * 4] = (uint8_t)S[i];
        sig[33 + i * 4] = (uint8_t)(S[i] >> 8);
        sig[34 + i * 4] = (uint8_t)(S[i] >> 16);
        sig[35 + i * 4] = (uint8_t)(S[i] >> 24);
    }
}

/* ---------- 设备密钥记录（73B） ---------- */
uint32_t signer_crc32(const uint8_t *data, uint32_t len)
{
    uint32_t crc = 0xFFFFFFFFu;
    for (uint32_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int b = 0; b < 8; b++)
            crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
    return crc ^ 0xFFFFFFFFu;
}
void signer_record_build(const uint8_t seed[32], const uint8_t pub[32], uint8_t rec[73])
{
    rec[0] = 'S'; rec[1] = 'G'; rec[2] = 'K'; rec[3] = '1';
    rec[4] = 0x01u;
    for (int i = 0; i < 32; i++) rec[5 + i] = seed[i];
    for (int i = 0; i < 32; i++) rec[37 + i] = pub[i];
    {
        uint32_t crc = signer_crc32(rec, 69u);
        rec[69] = (uint8_t)crc;
        rec[70] = (uint8_t)(crc >> 8);
        rec[71] = (uint8_t)(crc >> 16);
        rec[72] = (uint8_t)(crc >> 24);
    }
}
int signer_record_parse(const uint8_t rec[73], uint8_t seed[32], uint8_t pub[32])
{
    if (rec == NULL) return 1;
    if (rec[0] != 'S' || rec[1] != 'G' || rec[2] != 'K' || rec[3] != '1') return 2;
    if (rec[4] != 0x01u) return 3;
    {
        uint32_t crc = (uint32_t)rec[69] | ((uint32_t)rec[70] << 8) |
                       ((uint32_t)rec[71] << 16) | ((uint32_t)rec[72] << 24);
        if (crc != signer_crc32(rec, 69u)) return 4;
    }
    for (int i = 0; i < 32; i++) seed[i] = rec[5 + i];
    for (int i = 0; i < 32; i++) pub[i] = rec[37 + i];
    /* 记录自洽：pub 必须由 seed 派生（损坏/伪造记录 fail-closed） */
    {
        uint8_t chk[32];
        ed25519_pub(seed, chk);
        for (int i = 0; i < 32; i++)
            if (chk[i] != pub[i]) return 5;
    }
    return 0;
}
