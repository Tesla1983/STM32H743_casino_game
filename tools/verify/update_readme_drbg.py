# -*- coding: utf-8 -*-
import io

p = "README.md"
s = io.open(p, encoding="utf-8").read()
old = "- **密码学安全扩展**：物理熵经 **ChaCha20 DRBG**（RFC 8439）放大成可用字节流，"
new = ("- **密码学安全扩展**：物理熵经**基于 RFC 8439 ChaCha20 算法构建的项目自定义 DRBG**"
       "（RFC 8439 定义的是 ChaCha20 / ChaCha20-Poly1305 算法本身，项目自行规定了状态管理与重播种方案）放大成可用字节流，")
assert old in s
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("README.md OK")

p = "README_EN.md"
s = io.open(p, encoding="utf-8").read()
old = "- **Cryptographically secure expansion**: The physical entropy is expanded into a usable byte stream by **ChaCha20 DRBG** (RFC 8439);"
new = ("- **Cryptographically secure expansion**: The physical entropy is expanded into a usable byte stream by a "
       "**project-defined DRBG built on the RFC 8439 ChaCha20 algorithm** (RFC 8439 defines the ChaCha20 / ChaCha20-Poly1305 algorithms "
       "themselves; the state management and reseeding scheme are specified by this project);")
assert old in s
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("README_EN.md OK")
