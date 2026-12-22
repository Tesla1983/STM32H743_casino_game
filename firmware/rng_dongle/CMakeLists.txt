# ===========================================================================
# RNG 最小固件（rng_dongle）—— 本仓库可独立重建
#
# 目录内容：
#   src/main_dongle.c、include/SYSTEM/usart/usart.h、stm32h743_dongle.ld、本文件
#     = dongle 专属源码（从本仓库 2336f56^ 恢复的原件）
#   vendor/ = 构建所需的共享源码（rng_service.c/.h、startup_gcc.s、
#     stm32h7xx_hal_conf.h）与 CMSIS/HAL 头，按 Ninja 依赖清单从共享源码树
#     精确归档 99 个文件（约 6.5 MB），另含 cmake/arm-none-eabi.cmake。
#     克隆本仓库即可重建，不再依赖任何外部工程目录。
#
# 默认 YMGUI_ROOT 指向本目录 vendor/；若要改用外部的共享源码树，
# 显式传 -DYMGUI_ROOT=<该源码树根> 覆盖即可。
#
# 构建（在本仓库根目录，零额外参数）：
#   cmake -S firmware/rng_dongle -B build-dongle -G Ninja
#   cmake --build build-dongle
#   （工具链文件由本文件在 project() 前自动指定；CMake 会在 PATH 中找 ninja，
#    找不到时补 -DCMAKE_MAKE_PROGRAM=<ninja 路径>）
#
# 产物应与 firmware/prebuilt/rng_dongle-1.0.{bin,elf} 的 SHA256 一致
# （见 firmware/prebuilt/SHA256SUMS.txt）；不想构建可直接烧录预编译镜像。
# 注：预编译文件名中的 "1.0" 是历史产物名（沿用以免破坏 CI/烧录脚本引用），
# 固件实际协议版本由 $?VER 应答给出（当前 RNGDONGLE-1.1）。
# ===========================================================================

cmake_minimum_required(VERSION 3.20)

# 未显式指定时，自动使用本仓库 vendor/ 内的交叉编译工具链文件（必须在 project() 之前）。
# 显式传 -DCMAKE_TOOLCHAIN_FILE=... 仍可覆盖。
if(NOT DEFINED CMAKE_TOOLCHAIN_FILE)
    set(CMAKE_TOOLCHAIN_FILE "${CMAKE_CURRENT_SOURCE_DIR}/vendor/cmake/arm-none-eabi.cmake"
        CACHE FILEPATH "ARM 交叉编译工具链文件（默认本仓库 vendor/）")
endif()

project(rng_dongle C ASM)

# 共享源码根：默认本仓库 vendor/，可用 -DYMGUI_ROOT=<共享源码树根> 覆盖
set(YMGUI_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/vendor" CACHE PATH "共享源码根（默认本仓库 vendor/）")

foreach(need
        "${YMGUI_ROOT}/src/rng_service.c"
        "${YMGUI_ROOT}/src/rng_service.h"
        "${YMGUI_ROOT}/src/rng_parse.h"
        "${YMGUI_ROOT}/src/startup_gcc.s"
        "${YMGUI_ROOT}/third_party/CMSIS/Device/ST/STM32H7xx/Include/stm32h7xx.h")
    if(NOT EXISTS "${need}")
        message(FATAL_ERROR
            "找不到共享源码：${need}\n"
            "请确认 firmware/rng_dongle/vendor/ 已随本仓库完整检出；\n"
            "或用 -DYMGUI_ROOT=<路径> 指向外部的共享源码树根；\n"
            "或跳过构建，直接烧 firmware/prebuilt/rng_dongle-1.0.bin。")
    endif()
endforeach()

set(ROOT "${YMGUI_ROOT}")
set(TP "${ROOT}/third_party")

add_compile_options(-O2 -Wall -Werror -Wno-unused-parameter)   # P1-8：告警即失败
add_compile_definitions(USE_HAL_DRIVER STM32H743xx)

option(RNG_FAULT_INJECTION "编译进 $?FI 故障注入钩子（仅测试构建，生产保持 OFF）" OFF)
if(RNG_FAULT_INJECTION)
    add_compile_definitions(RNG_FAULT_INJECTION=1)
endif()

# R32-3：H743 段包签名器（Ed25519 密钥存储 + $?PUB/$?SIG 命令，私钥不出设备）。
# R33：业务导出目前仍是 JS 软签，签名器未接入业务链路——默认 OFF，避免未使用的
# 签名器在首次启动时额外执行密钥 Flash 擦写与生成；未来接入硬件身份认证时再启用
# （-DRNG_SIGNER=ON）。密钥烧写在 bank1 末扇区（SNB=7，0x080E0000），损坏 fail-closed。
option(RNG_SIGNER "编译进 H743 段包签名器（密钥存储 + $?PUB/$?SIG）" OFF)
if(RNG_SIGNER)
    add_compile_definitions(RNG_SIGNER=1)
    list(APPEND DONGLE_EXTRA_SOURCES
        ${CMAKE_CURRENT_SOURCE_DIR}/src/signer_service.c
        ${CMAKE_CURRENT_SOURCE_DIR}/src/signer_crypto.c)
endif()

include_directories(
	${CMAKE_CURRENT_SOURCE_DIR}/include      # 垫片优先：SYSTEM/usart/usart.h
	${ROOT}/src                              # rng_service.h / stm32h7xx_hal_conf.h
	${TP}/CMSIS/Device/ST/STM32H7xx/Include
	${TP}/CMSIS/Include
	${TP}/STM32H7xx_HAL_Driver/Inc
)

add_executable(rng_dongle.elf
	src/main_dongle.c
	${ROOT}/src/rng_service.c
	${ROOT}/src/syscalls.c         # P1-8：显式 newlib stub，消除链接告警；被意外调用即 abort
	${ROOT}/src/startup_gcc.s
	${TP}/CMSIS/Device/ST/STM32H7xx/Source/Templates/system_stm32h7xx.c
	${DONGLE_EXTRA_SOURCES}        # RNG_SIGNER=ON 时含 src/signer_service.c
)

set(DONGLE_LD "${CMAKE_CURRENT_SOURCE_DIR}/stm32h743_dongle.ld")

target_link_options(rng_dongle.elf PRIVATE
	-T${DONGLE_LD}
	-Wl,--gc-sections
	-Wl,-Map=${CMAKE_CURRENT_BINARY_DIR}/rng_dongle.map
	-Wl,--print-memory-usage
	--specs=nano.specs
	--specs=nosys.specs
)

# 链接脚本不参与依赖推导，改动后必须显式触发重链
set_target_properties(rng_dongle.elf PROPERTIES LINK_DEPENDS ${DONGLE_LD})

add_custom_command(TARGET rng_dongle.elf POST_BUILD
	COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:rng_dongle.elf>
	        ${CMAKE_CURRENT_BINARY_DIR}/rng_dongle.bin
	COMMAND ${CMAKE_SIZE} $<TARGET_FILE:rng_dongle.elf>
	COMMENT "生成 rng_dongle.bin"
)

# P1-8：固件尺寸预算门禁（当前 ~3.5KB；预算 16KB——异常膨胀即失败）
set(FW_SIZE_LIMIT 16384)
file(GENERATE
	OUTPUT ${CMAKE_CURRENT_BINARY_DIR}/size_check_$<CONFIG>.cmake
	CONTENT "file(SIZE \"$<TARGET_FILE_DIR:rng_dongle.elf>/rng_dongle.bin\" _sz)\nif(_sz GREATER ${FW_SIZE_LIMIT})\n  message(FATAL_ERROR \"固件尺寸超预算: ${_sz} > ${FW_SIZE_LIMIT}\")\nendif()\n")
add_custom_command(TARGET rng_dongle.elf POST_BUILD
	COMMAND ${CMAKE_COMMAND} -P ${CMAKE_CURRENT_BINARY_DIR}/size_check_$<CONFIG>.cmake
	COMMENT "检查 rng_dongle.bin 尺寸 <= ${FW_SIZE_LIMIT}"
)
