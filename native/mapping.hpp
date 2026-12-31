#pragma once
#include "resident.hpp"
#include <cstring>
#include <setjmp.h>
#include <signal.h>
#include <sys/mman.h>
#include <thread>

namespace vif::local {
// The server processes one tool call at a time. Each worker takes a private
// snapshot of its newline-aligned shard. A concurrent copytruncate must not
// deliver SIGBUS to the parser or jump across C++ objects with destructors.
class MappedLog {
    int fd;
    size_t size;
    void* mapping = MAP_FAILED;
    struct sigaction previous{};
    inline static thread_local sigjmp_buf* volatile active = nullptr;

    static void fault(int sig) {
        if (active) siglongjmp(*active, 1);
        // An unrelated fault on a different thread retains the default action.
        signal(sig, SIG_DFL);
        raise(sig);
    }
    static bool copy(char* dst, const char* src, size_t length) {
        sigjmp_buf env;
        if (sigsetjmp(env, 1)) {
            active = nullptr;
            return false;
        }
        active = &env;
        std::memcpy(dst, src, length);
        active = nullptr;
        return true;
    }
    void read_at(char* dst, size_t pos, size_t count) const {
        while (count) {
            auto n = pread(fd, dst, count, off_t(pos));
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) throw std::runtime_error("Log changed during scan");
            count -= size_t(n);
            pos += size_t(n);
            dst += n;
        }
    }

  public:
    MappedLog(int file, size_t length) : fd(file), size(length) {
        // Small inputs and processes with their own signal handler use pread.
        if (size < 1024 * 1024 || sigaction(SIGBUS, nullptr, &previous) || previous.sa_handler != SIG_DFL)
            return;
        mapping = mmap(nullptr, size, PROT_READ, MAP_PRIVATE, fd, 0);
        if (mapping == MAP_FAILED) return;
        struct sigaction action{};
        action.sa_handler = fault;
        sigemptyset(&action.sa_mask);
        if (sigaction(SIGBUS, &action, nullptr)) {
            munmap(mapping, size);
            mapping = MAP_FAILED;
        }
    }
    MappedLog(const MappedLog&) = delete;
    ~MappedLog() {
        if (mapping != MAP_FAILED) {
            sigaction(SIGBUS, &previous, nullptr);
            munmap(mapping, size);
        }
    }
    // A line crossing a shard boundary belongs to the preceding worker.
    std::vector<size_t> boundaries() const {
        const auto cores = std::max(1u, std::thread::hardware_concurrency());
        const size_t n = std::min<size_t>({8, cores, 1 + size / (1024 * 1024)});
        std::vector<size_t> cuts{0};
        for (size_t i = 1; i < n; ++i) {
            size_t start = size * i / n;
            if (start <= cuts.back()) continue;
            while (start < size) {
                char buf[4096];
                const auto len = std::min(size - start, sizeof(buf));
                read_at(buf, start, len);
                auto* newline = static_cast<const char*>(std::memchr(buf, '\n', len));
                if (newline) {
                    start += size_t(newline - buf) + 1;
                    break;
                }
                start += len;
            }
            if (start == size) break;
            cuts.push_back(start);
        }
        cuts.push_back(size);
        return cuts;
    }
    std::unique_ptr<char[]> snapshot(size_t start, size_t count) const {
        std::unique_ptr<char[]> buffer(new char[count]);
        if (mapping == MAP_FAILED)
            read_at(buffer.get(), start, count);
        else if (!copy(buffer.get(), static_cast<const char*>(mapping) + start, count))
            throw std::runtime_error("Log truncated during scan");
        return buffer;
    }
    void verify() const {
        struct stat st{};
        if (fstat(fd, &st) || st.st_size < 0 || size_t(st.st_size) < size)
            throw std::runtime_error("Log truncated during scan");
    }
};
} // namespace vif::local
