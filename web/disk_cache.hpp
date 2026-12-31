#pragma once
#include "web.hpp"
#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <memory>
#include <sys/file.h>
#include <sys/stat.h>
#include <tuple>
#include <unistd.h>

namespace vif::web::detail {
// Optional storage for complete decoded representations. The HTTP session
// owns all freshness, Vary and validation decisions, including after a restart.
class DiskCache {
    struct File {
        int fd;
        explicit File(int n = -1) : fd(n) {}
        File(const File&) = delete;
        File& operator=(const File&) = delete;
        ~File() { reset(-1); }
        void reset(int n) { if (fd >= 0) close(fd); fd = n; }
        bool regular(struct stat& st) const {
            return fd >= 0 && !fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_uid == geteuid() &&
                   st.st_nlink == 1 && (st.st_mode & 0777) == 0600;
        }
    };
    static constexpr int safe = O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK;
    static constexpr size_t capacity = 32 * 1024 * 1024, max_meta = 32768;
    File dir;
    string prefix;

    // Walk from a pinned descriptor, including parent components. A symlink
    // or an existing directory with unsafe permissions disables disk access.
    void open_directory(View path) {
        if (path.empty() || path == "/" || path.size() > 4096) return;
        File current(open(path.front() == '/' ? "/" : ".", safe | O_DIRECTORY | O_RDONLY));
        bool named = false;
        while (!path.empty() && current.fd >= 0) {
            auto split = path.find('/');
            auto part = path.substr(0, split);
            path.remove_prefix(split == View::npos ? path.size() : split+1);
            if (part.empty() || part == ".") continue;
            if (part == "..") return;
            named = true;
            string name(part);
            int fd = openat(current.fd, name.c_str(), safe | O_DIRECTORY | O_RDONLY);
            if (fd < 0 && errno == ENOENT) {
                if (mkdirat(current.fd, name.c_str(), 0700) && errno != EEXIST) return;
                fd = openat(current.fd, name.c_str(), safe | O_DIRECTORY | O_RDONLY);
            }
            current.reset(fd);
        }
        struct stat st{};
        if (!named || current.fd < 0 || fstat(current.fd, &st) || st.st_uid != geteuid() ||
            (st.st_mode & 077)) return;
        dir.reset(current.fd);
        current.fd = -1;
    }

    bool lock(File& guard) const {
        if (dir.fd < 0) return false;
        guard.reset(openat(dir.fd, ".vif-web.lock", safe | O_RDWR | O_CREAT, 0600));
        struct stat st{};
        // Never hold a filesystem lock during a network transfer.
        return guard.regular(st) && !flock(guard.fd, LOCK_EX);
    }

    // The name is an index only. Compare the full key before using an entry.
    static uint64_t hash(View data) {
        uint64_t h = 14695981039346656037ULL;
        for (unsigned char c : data) h = (h ^ c) * 1099511628211ULL;
        return h;
    }

    static string filename(View key) {
        auto h = hash(key);
        string name = "vif-web-0000000000000000.cache";
        for (size_t i = 8; i < 24; ++i, h >>= 4) name[i] = "0123456789abcdef"[h & 15];
        return name;
    }

    static bool transfer(int fd, char* p, size_t size) {
        while (size) {
            auto n = ::read(fd, p, size);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return false;
            p += n;
            size -= size_t(n);
        }
        return true;
    }

    static bool append(int fd, View bytes) {
        while (!bytes.empty()) {
            auto n = ::write(fd, bytes.data(), bytes.size());
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return false;
            bytes.remove_prefix(size_t(n));
        }
        return true;
    }

    bool owned(const string& name, struct stat& st) const {
        if (fstatat(dir.fd, name.c_str(), &st, AT_SYMLINK_NOFOLLOW)) return false;
        errno = 0;
        return S_ISREG(st.st_mode) &&
               st.st_nlink == 1 && st.st_uid == geteuid() && (st.st_mode & 0777) == 0600;
    }

    bool reserve(size_t bytes, View destination) const {
        File scan(openat(dir.fd, ".", O_RDONLY | O_DIRECTORY | safe));
        if (scan.fd < 0) return false;
        auto close_dir = [](DIR* d) { closedir(d); };
        std::unique_ptr<DIR, decltype(close_dir)> entries(fdopendir(scan.fd), close_dir);
        if (!entries) return false;
        scan.fd = -1;
        struct Old { timespec time; string name; size_t size; };
        std::vector<Old> files;
        while (auto* item = readdir(entries.get())) {
            View name(item->d_name);
            if (name.size() != 30 || name.substr(0,8) != "vif-web-" || name.substr(24) != ".cache" ||
                name.substr(8,16).find_first_not_of("0123456789abcdef") != View::npos) continue;
            struct stat st{};
            if (!owned(item->d_name, st)) continue;
            if (files.size() >= 1024 || st.st_size < 0 || size_t(st.st_size) > capacity) return false;
#ifdef __APPLE__
            auto time = st.st_mtimespec;
#else
            auto time = st.st_mtim;
#endif
            files.push_back({time, string(name), size_t(st.st_size)});
            bytes += size_t(st.st_size);
        }
        if (bytes <= capacity && files.size() < 512) return true;
        std::sort(files.begin(), files.end(), [](const Old& a, const Old& b) {
            return std::tie(a.time.tv_sec, a.time.tv_nsec) < std::tie(b.time.tv_sec, b.time.tv_nsec);
        });
        size_t count = files.size();
        for (auto& entry : files) {
            if (bytes <= capacity && count < 512) break;
            if (entry.name == destination) continue;
            if (unlinkat(dir.fd, entry.name.c_str(), 0)) return false;
            bytes -= entry.size;
            --count;
        }
        return bytes <= capacity;
    }

public:
    void configure(string variant) {
        const char* path = request::env("VIF_WEB_CACHE");
        if (!path || !*path || View(path) == "0") return;
        prefix = std::move(variant) + "\n";
        if (View(path) != "1") open_directory(path);
        else if (auto* home = request::env("HOME"); home && *home == '/')
            open_directory(string(home) + "/.cache/vif/web");
    }
    bool enabled() const { return dir.fd >= 0; }

    // The generation is the file identity seen before revalidation. A slow
    // 304 must not replace another process's newer complete representation.
    bool get(const string& url, Json& meta, string& body, uint64_t& generation) const {
        File guard;
        if (!lock(guard)) return false;
        auto key = prefix + url;
        File file(openat(dir.fd, filename(key).c_str(), safe | O_RDONLY));
        struct stat st{};
        if (!file.regular(st) || st.st_size < 4 || st.st_size > off_t(4 + max_meta + 8*1024*1024)) return false;
        uint32_t n = 0;
        if (!transfer(file.fd, reinterpret_cast<char*>(&n), sizeof(n)) || !n || n > max_meta ||
            st.st_size < off_t(4+n) || st.st_size - (4+n) > 8*1024*1024) return false;
        string header(n, '\0');
        if (!transfer(file.fd, header.data(), n)) return false;
        meta = Json::parse(header, [](int depth, Json::parse_event_t, Json&) {
            if (depth > 2) throw runtime_error("invalid cache metadata");
            return true;
        });
        if (meta.at("key") != key) return false;
        body.resize(size_t(st.st_size) - 4 - n);
        if (!transfer(file.fd, body.data(), body.size()) || meta.at("body_hash") != hash(body)) return false;
        generation = st.st_ino;
        futimens(file.fd, nullptr);
        return true;
    }

    void put(const string& url, Json meta, View body, uint64_t& generation, bool validating) const {
        auto key = prefix + url;
        string name = filename(key), header;
        if (!meta.is_null()) {
            meta["key"] = key;
            meta["body_hash"] = hash(body);
            header = meta.dump();
            if (header.size() > max_meta) return;
        }
        File guard;
        if (!lock(guard)) return;
        struct stat st{};
        bool exists = owned(name, st);
        if (!exists && errno != ENOENT) return;
        if (validating && (!exists || uint64_t(st.st_ino) != generation)) return;
        if (header.empty()) {
            if (exists) unlinkat(dir.fd, name.c_str(), 0);
            return;
        }
        // One writer at a time. Recover a private temp file left by a crash.
        constexpr auto tmp = ".vif-web.tmp";
        if (owned(tmp, st)) unlinkat(dir.fd, tmp, 0);
        if (!reserve(4 + header.size() + body.size(), name)) return;
        File out(openat(dir.fd, tmp, safe | O_WRONLY | O_CREAT | O_EXCL, 0600));
        if (out.fd < 0) return;
        uint32_t n = uint32_t(header.size());
        if (out.regular(st) && append(out.fd, View(reinterpret_cast<const char*>(&n), sizeof(n))) &&
            append(out.fd, header) && append(out.fd, body) && !renameat(dir.fd, tmp, dir.fd, name.c_str())) {
            generation = st.st_ino;
        } else unlinkat(dir.fd, tmp, 0);
    }
};
} // namespace vif::web::detail
