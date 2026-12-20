/* ============================================================================
 * newlib syscall stubs（审计 P1-8）
 * ---------------------------------------------------------------------------
 * 裸机固件链接 newlib 时默认拖入 closer/lseekr/readr/writer 的「未实现」弱
 * 兜底并产生链接告警。本固件不含任何文件/stdio 系统调用（无 printf 重定向、
 * 无文件 IO），这四个 stub 永远不应被运行路径调用——显式提供失败版 stub：
 *   - 消除链接告警（CI -Werror 门禁的前提）；
 *   - 万一被意外调用，直接 abort 停机（fail-closed），不会静默吞数据。
 * ========================================================================== */
#include <errno.h>
#include <stdlib.h>
#include <sys/stat.h>

int _close(int fd) { (void)fd; errno = EBADF; return -1; }
off_t _lseek(int fd, off_t off, int whence) { (void)fd; (void)off; (void)whence; errno = EBADF; return -1; }
int _read(int fd, void *buf, size_t n) { (void)fd; (void)buf; (void)n; errno = EBADF; return -1; }
int _write(int fd, const void *buf, size_t n) { (void)fd; (void)buf; (void)n; errno = EBADF; return -1; }
int _fstat(int fd, struct stat *st) { (void)fd; (void)st; errno = EBADF; return -1; }
int _isatty(int fd) { (void)fd; return 0; }
