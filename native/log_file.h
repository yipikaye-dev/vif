#pragma once
// The parent directory is stable through both renames. Each CLI or MCP
// writer opens it independently, and the proxy serializes its callbacks.
// No sidecar lock, stale file descriptors or unbounded telemetry waits.
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

static inline uint64_t vif_log_limit(const char *raw) {
    const uint64_t fallback = 50u * 1024 * 1024;
    uint64_t n = 0;
    if (!raw) return fallback;
    for (; *raw; ++raw) {
        unsigned digit = (unsigned)(*raw - '0');
        if (digit > 9 || n > ((uint64_t)INT64_MAX - digit) / 10) return fallback;
        n = n * 10 + digit;
    }
    return n ? n : fallback;
}

static inline int vif_log_private(const struct stat *s) {
    return S_ISREG(s->st_mode) && s->st_nlink == 1 && s->st_uid == geteuid();
}

static inline int vif_open_log(int dir, const char *name, struct stat *st) {
    // Retry transient lookup errors without weakening ownership or link checks.
    int fd;
    for (unsigned attempt = 0;; ++attempt) {
        fd = openat(dir, name, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC | O_NOFOLLOW |
                                O_NONBLOCK | O_NOCTTY, 0600);
        if (fd >= 0) break;
        if (attempt >= 7 || (errno != ENOENT && errno != EINTR && errno != EAGAIN)) return -1;
        if (attempt >= 2) usleep(100);
    }
    if (!fstat(fd, st) && vif_log_private(st) &&
        ((st->st_mode & 07777) == 0600 || !fchmod(fd, 0600))) return fd;
    close(fd);
    return -1;
}

static inline int vif_rotate_log(int dir, const char *path) {
    char prev[PATH_MAX], last[PATH_MAX];
    size_t len = strlen(path);
    if (len + 3 > sizeof prev) return 0;
    memcpy(prev, path, len);
    memcpy(prev + len, ".1", 3);
    memcpy(last, prev, len + 3);
    last[len + 1] = '2';
    struct stat st;
    int first = !fstatat(dir, prev, &st, AT_SYMLINK_NOFOLLOW);
    if (first ? (!vif_log_private(&st) || (st.st_mode & 07777) != 0600) : errno != ENOENT) return 0;
    if (first) {
        if (!fstatat(dir, last, &st, AT_SYMLINK_NOFOLLOW)) {
            if (!vif_log_private(&st) || (st.st_mode & 07777) != 0600) return 0;
        } else if (errno != ENOENT) return 0;
        if (renameat(dir, prev, dir, last)) return 0;
    }
    return !renameat(dir, path, dir, prev);
}

// The lock covers the first create as well as rotation. On Darwin, even
// racing O_CREAT operations on a missing pathname can return ENOENT.
static inline void vif_log_row(int dir, const char *name, uint64_t cap,
                               const char *line, size_t len) {
    for (unsigned retry = 0; flock(dir, LOCK_EX | LOCK_NB); ++retry) {
        if (retry >= 128 || (errno != EWOULDBLOCK && errno != EINTR)) return;
        // Slow rotations can hold the lock while other writers are scheduled.
        // Back off after 8 ms, with a bounded total sleep of 232 ms.
        usleep(retry < 16 ? 500 : 2000);
    }
    struct stat st;
    int fd = vif_open_log(dir, name, &st);
    if (fd >= 0 && len && st.st_size && (uint64_t)st.st_size + len > cap) {
        close(fd);
        fd = vif_rotate_log(dir, name) ? vif_open_log(dir, name, &st) : -1;
    }
    if (fd >= 0) {
        while (len) {
            ssize_t n = write(fd, line, len);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            line += n;
            len -= (size_t)n;
        }
        close(fd);
    }
    while (flock(dir, LOCK_UN) && errno == EINTR) {}
}
