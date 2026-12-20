# -*- coding: utf-8 -*-
"""审计批次F：固件 -Werror + syscalls stub + 尺寸预算门禁（P1-8）。"""
import io
p = "firmware/rng_dongle/CMakeLists.txt"
s = io.open(p, encoding="utf-8").read()

pairs = [
# -Werror 门禁
("""add_compile_options(-O2 -Wall -Wno-unused-parameter)""",
 """add_compile_options(-O2 -Wall -Werror -Wno-unused-parameter)   # P1-8：告警即失败"""),
# syscalls stub 进源列表
("""add_executable(rng_dongle.elf
\tsrc/main_dongle.c
\t${ROOT}/src/rng_service.c
\t${ROOT}/src/startup_gcc.s""",
 """add_executable(rng_dongle.elf
\tsrc/main_dongle.c
\t${ROOT}/src/rng_service.c
\t${ROOT}/src/syscalls.c         # P1-8：显式 newlib stub，消除链接告警；被意外调用即 abort
\t${ROOT}/src/startup_gcc.s"""),
# 尺寸预算门禁
("""add_custom_command(TARGET rng_dongle.elf POST_BUILD
\tCOMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:rng_dongle.elf>
\t        ${CMAKE_CURRENT_BINARY_DIR}/rng_dongle.bin
\tCOMMAND ${CMAKE_SIZE} $<TARGET_FILE:rng_dongle.elf>
\tCOMMENT "生成 rng_dongle.bin"
)""",
 """add_custom_command(TARGET rng_dongle.elf POST_BUILD
\tCOMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:rng_dongle.elf>
\t        ${CMAKE_CURRENT_BINARY_DIR}/rng_dongle.bin
\tCOMMAND ${CMAKE_SIZE} $<TARGET_FILE:rng_dongle.elf>
\tCOMMENT "生成 rng_dongle.bin"
)

# P1-8：固件尺寸预算门禁（当前 ~3.5KB；预算 16KB——异常膨胀即失败）
set(FW_SIZE_LIMIT 16384)
file(GENERATE
\tOUTPUT ${CMAKE_CURRENT_BINARY_DIR}/size_check_$<CONFIG>.cmake
\tCONTENT "file(SIZE \\"$<TARGET_FILE_DIR:rng_dongle.elf>/rng_dongle.bin\\" _sz)\\nif(_sz GREATER ${FW_SIZE_LIMIT})\\n  message(FATAL_ERROR \\"固件尺寸超预算: ${_sz} > ${FW_SIZE_LIMIT}\\")\\nendif()\\n")
add_custom_command(TARGET rng_dongle.elf POST_BUILD
\tCOMMAND ${CMAKE_COMMAND} -P ${CMAKE_CURRENT_BINARY_DIR}/size_check_$<CONFIG>.cmake
\tCOMMENT "检查 rng_dongle.bin 尺寸 <= ${FW_SIZE_LIMIT}"
)"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("CMakeLists OK")
