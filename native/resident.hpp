#pragma once
#include "../vif.hpp"
#include "file_checks.h"

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstring>
#include <dirent.h>
#include <filesystem>
#include <fcntl.h>
#include <fnmatch.h>
#include <memory>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <sys/stat.h>
#include <type_traits>
#include <unistd.h>
#include <vector>

namespace vif::local {
using std::string;
using View = std::string_view;

// Reject NUL, overlong encodings, lone continuation bytes, surrogates and
// values above U+10FFFF before invoking the regex engine or serializing JSON.
inline bool text_file(View data) {
    return vif_valid_text(data.data(),data.size(),0);
}

class Descriptor {
    int fd;
public:
    explicit Descriptor(int file) : fd(file) {
        if (fd < 0) throw std::runtime_error("Cannot open file or directory under the configured root");
    }
    Descriptor(const Descriptor&) = delete;
    Descriptor(Descriptor&& other) noexcept : fd(other.fd) { other.fd = -1; }
    ~Descriptor() { if (fd >= 0) close(fd); }
    int get() const { return fd; }
    int release() { int result = fd; fd = -1; return result; }
};

// A slash in a rule anchors it to the directory containing that .gitignore.
// Match ordinary components with fnmatch, and expand ** over directories
// with a bounded dynamic program rather than recursive backtracking.
struct Glob {
    string base, pattern;
    bool negate = false, directory = false, anchored = false;
    std::vector<string> components;
    enum class Match { glob, exact, suffix } kind = Match::glob;

    explicit Glob(string spec, string prefix = {}) : base(std::move(prefix)) {
        if (spec.size() > 1024 || spec.find('\0') != string::npos)
            throw std::runtime_error("Invalid or oversized glob");
        if (!spec.empty() && spec.front() == '!') { negate = true; spec.erase(0, 1); }
        if (!spec.empty() && spec.back() == '/') { directory = true; spec.pop_back(); }
        anchored = spec.find('/') != string::npos;
        if (!spec.empty() && spec.front() == '/') spec.erase(0, 1);
        pattern = std::move(spec);
        // The common .gitignore forms "name" and "*.ext" need no glob
        // interpreter. Keep escaped characters and path wildcards on fnmatch.
        constexpr View magic = "*?[\\";
        if (pattern.find_first_of(magic) == string::npos) kind = Match::exact;
        else if (!anchored && pattern.front()=='*' && pattern.find_first_of(magic,1)==string::npos)
            kind = Match::suffix;
        if (anchored && pattern.find("**") != string::npos) {
            size_t start = 0;
            for (;;) {
                auto slash = pattern.find('/', start);
                components.push_back(pattern.substr(start, slash - start));
                if (slash == string::npos) break;
                start = slash + 1;
            }
        }
    }

    bool matches(const string& path, bool dir) const {
        if (pattern.empty() || (directory && !dir)) return false;
        size_t pos = anchored ? base.size() : path.rfind('/') + 1;
        if (kind == Match::exact) return View(path).substr(pos) == pattern;
        if (kind == Match::suffix) {
            const auto n = pattern.size()-1;
            return path.size()-pos>=n && View(path).substr(path.size()-n)==View(pattern).substr(1);
        }
        if (components.empty())
            return fnmatch(pattern.c_str(), path.c_str() + pos, FNM_PATHNAME) == 0;
        std::vector<unsigned char> states(components.size() + 1);
        states[0] = 1;
        while (pos < path.size()) {
            auto slash = path.find('/', pos);
            string name = path.substr(pos, slash - pos);
            unsigned char next = 0;
            for (size_t i = 0; i < components.size(); ++i) {
                auto before = states[i];
                if (components[i] == "**") {
                    if (before) states[i + 1] = 1;
                    states[i] = next || before;
                    next = before;
                } else {
                    states[i] = next;
                    next = before && fnmatch(components[i].c_str(), name.c_str(), 0) == 0;
                }
            }
            states.back() = next;
            if (slash == string::npos) break;
            pos = slash + 1;
        }
        return states.back();
    }
};

struct ScanLimit : std::runtime_error { using std::runtime_error::runtime_error; };

// Keep traversal state local to each operation, but share hard input and time
// limits across every operation in a batch.
struct ScanBudget {
    Metrics* metrics = nullptr;
    std::chrono::steady_clock::time_point deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
    size_t bytes = 0, entries = 0;
};

// Both rename-over saves and in-place writes must invalidate resident data.
// Include ctime so restoring mtime after a same-size edit cannot mask it.
inline bool same_revision(const struct stat& a, const struct stat& b) {
    return vif_same_revision(&a,&b);
}

// Borrowed only during a read. A cache may skip the read, but never
// the open, access check, identity check or path and ignore filters.
struct OpenInput {
    int fd;
    const struct stat& revision;
    Metrics* metrics = nullptr;

    void read_exact(char* dst, size_t size) const {
        for (size_t done = 0; done < size;) {
            auto n = read(fd, dst + done, size - done);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) throw std::runtime_error("Input changed while reading");
            done += size_t(n);
        }
    }

    string read_all(size_t text_prefix = 0) const {
        const size_t size = size_t(revision.st_size);
        constexpr size_t block = 128 * 1024;
        string out;
        bool valid_tail = true;
        if (!text_prefix || size <= 2 * block) {
            out.resize(size);
            read_exact(out.data(), size);
        } else {
            // A prefix read can discard later blocks, but must still reject
            // binary or malformed text anywhere in the file. The caller
            // validates the returned prefix as usual.
            std::unique_ptr<char[]> buf(new char[block]);
            for (size_t left = size, carry = 0; left;) {
                const auto take = std::min(left, block - carry);
                read_exact(buf.get() + carry, take);
                left -= take;
                const auto n = carry + take;
                const auto end = left ? vif_text_prefix(buf.get(),n) : n;
                if (out.size() < text_prefix) out.append(buf.get(), end);
                else if (!text_file({buf.get(), end})) valid_tail = false;
                carry = n - end;
                if (carry) std::memmove(buf.get(), buf.get() + end, carry);
            }
        }
        struct stat after{};
        if (fstat(fd, &after) || !same_revision(revision, after) || after.st_nlink != 1)
            throw std::runtime_error("Input changed while reading");
        if (metrics) metrics->input_bytes += size;
        if (!valid_tail) throw std::invalid_argument("Expected a UTF-8 text file");
        return out;
    }
};

struct Workspace {
    static constexpr size_t max_file = 16 * 1024 * 1024, max_input = 128 * 1024 * 1024;
    static constexpr int directory_flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    Descriptor root;
    ScanBudget& budget;
    size_t skipped = 0;
    std::set<string> scanned;
    std::vector<Glob> globs, ignores;
    bool respect_ignore = true;
    bool (*exclude)(const string&) = nullptr;
    Workspace(const std::filesystem::path& path, ScanBudget& limits)
        : root(open(path.c_str(), directory_flags)), budget(limits) {
        if (path.native() == ".") {
            // The CLI can pin its cwd without resolving a path. Enforce
            // the same filesystem-root exclusion on that descriptor.
            struct stat cwd{}, top{};
            if (fstat(root.get(), &cwd) || stat("/", &top) ||
                (cwd.st_dev == top.st_dev && cwd.st_ino == top.st_ino))
                throw std::invalid_argument("Choose a project directory below the filesystem root");
        }
    }

    void check_time() const {
        if (std::chrono::steady_clock::now() > budget.deadline)
            throw ScanLimit("Code scan exceeded time limit. Narrow paths or pattern.");
    }

    static string relative(const string& input) {
        if (input.empty() || input.size() > 4096 || input.front() == '/' || input.find('\0') != string::npos)
            throw std::runtime_error("Expected a relative path under the configured root");
        if (input.front() != '.' && input.find('/') == string::npos) return input;
        string path;
        unsigned depth = 0;
        for (const auto& component : std::filesystem::path(input)) {
            const auto& part = component.native();
            if (part.empty() || part == ".") continue;
            if (part.front() == '.' || ++depth > 64)
                throw std::runtime_error("Parent, hidden and deeply nested paths are disabled");
            if (!path.empty()) path += '/';
            path += part;
        }
        return path;
    }

    // As in vif's original resident reader, resolve every component relative to
    // an already-open directory. Check identity again on the actual descriptor.
    static Descriptor open_entry(int dir, const string& name, const struct stat& before,
                                 bool allow_growth = false) {
        bool folder = S_ISDIR(before.st_mode);
        if (!folder && (!S_ISREG(before.st_mode) || before.st_nlink != 1))
            throw std::runtime_error("Links and special files are disabled");
        Descriptor fd(openat(dir, name.c_str(), folder ? directory_flags :
                            O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | O_NOCTTY));
        struct stat after{};
        if (fstat(fd.get(), &after) || before.st_dev != after.st_dev || before.st_ino != after.st_ino ||
            (folder ? !S_ISDIR(after.st_mode) : (!S_ISREG(after.st_mode) || after.st_nlink != 1)))
            throw std::runtime_error("Input changed while opening");
        // Aggregate only the original byte range when a live log grew during open.
        if (!folder && !(allow_growth && after.st_size > before.st_size) && !same_revision(before, after))
            throw std::runtime_error("Input changed while opening");
        return fd;
    }

    string contents(int parent, const string& name, const struct stat& st, size_t text_prefix = 0) {
        auto file = open_entry(parent, name, st);
        if (!S_ISREG(st.st_mode) || st.st_size < 0 || uint64_t(st.st_size) > max_file)
            throw std::runtime_error("Expected a regular text file of at most 16 MiB");
        if (size_t(st.st_size) > max_input - budget.bytes)
            throw ScanLimit("Code scan exceeds 128 MiB. Narrow paths or globs.");
        budget.bytes += size_t(st.st_size);
        return OpenInput{file.get(), st, name == ".gitignore" ? nullptr : budget.metrics}.read_all(text_prefix);
    }

    static struct stat metadata(int dir, const string& name) {
        struct stat st{};
        if (fstatat(dir, name.c_str(), &st, AT_SYMLINK_NOFOLLOW))
            throw std::runtime_error("Cannot find input under the configured root");
        return st;
    }

    // Resolve from the root again for deferred reads. Never pass a slash to
    // openat: O_NOFOLLOW alone would not protect intermediate components.
    template<class F>
    auto at_file(const string& path, int parent, const F& consume, size_t pos = 0) {
        const auto slash = path.find('/', pos);
        const auto name = path.substr(pos, slash - pos);
        if (slash == string::npos) return consume(parent, name);
        auto st = metadata(parent, name);
        if (!S_ISDIR(st.st_mode)) throw std::runtime_error("Expected directory without links");
        auto fd = open_entry(parent, name, st);
        return at_file(path, fd.get(), consume, slash + 1);
    }

    string load(const string& path, int parent, size_t text_prefix = 0) {
        return at_file(path, parent, [&](int dir, const string& name) {
            return contents(dir, name, metadata(dir, name), text_prefix);
        });
    }

    void read_rules(int dir, const string& base) {
        if (!respect_ignore) return;
        struct stat st{};
        if (fstatat(dir, ".gitignore", &st, AT_SYMLINK_NOFOLLOW)) {
            if (errno == ENOENT) return;
            throw std::runtime_error("Cannot inspect .gitignore");
        }
        if (!S_ISREG(st.st_mode) || st.st_nlink != 1) return;
        if (st.st_size > 256 * 1024) throw std::runtime_error(".gitignore is too large");
        auto rules = contents(dir, ".gitignore", st);
        View rest(rules);
        while (!rest.empty()) {
            auto end = rest.find('\n');
            auto line = rest.substr(0, end);
            rest.remove_prefix(end == View::npos ? rest.size() : end + 1);
            if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
            while (!line.empty() && line.back() == ' ' && (line.size() == 1 || line[line.size()-2] != '\\'))
                line.remove_suffix(1);
            if (line.empty() || line.front() == '#') continue;
            if (ignores.size() >= 4096) throw std::runtime_error("Too many .gitignore rules");
            ignores.emplace_back(string(line), base);
        }
    }

    bool included(const string& path, bool dir) const {
        for (auto it = ignores.rbegin(); it != ignores.rend(); ++it)
            if (it->matches(path, dir)) { if (!it->negate) return false; break; }
        bool positive = false, match = false;
        for (const auto& glob : globs) {
            if (glob.negate && glob.matches(path, dir)) return false;
            if (!glob.negate) {
                positive = true;
                if (!dir && glob.matches(path, false)) match = true;
            }
        }
        return dir || !positive || match;
    }

    std::vector<string> list(int dir) {
        Descriptor copy(openat(dir, ".", directory_flags));
        std::unique_ptr<DIR, int(*)(DIR*)> stream(fdopendir(copy.get()), closedir);
        if (!stream) throw std::runtime_error("Cannot list directory");
        copy.release();
        std::vector<string> names;
        for (;;) {
            errno = 0;
            const auto* item = readdir(stream.get());
            if (!item) {
                if (errno) throw std::runtime_error("Directory scan failed");
                break;
            }
            if (++budget.entries > 200000) throw ScanLimit("Too many directory entries. Narrow paths.");
            if (item->d_name[0] != '.' && text_file(item->d_name)) names.emplace_back(item->d_name);
        }
        std::sort(names.begin(), names.end());
        return names;
    }

    template<bool log_input = false, class Consume>
    bool walk(int dir, const string& prefix, View requested, Consume& consume, int depth = 0) {
        if (depth > 64 || prefix.size() > 4096) throw std::runtime_error("Directory too deep");
        check_time();
        const auto inherited = ignores.size();
        read_rules(dir, prefix);
        const auto slash = requested.find('/');
        const auto names = requested.empty() ? list(dir) : std::vector<string>{string(requested.substr(0, slash))};
        for (const auto& name : names) {
            check_time();
            const auto path = prefix + name;
            auto st = metadata(dir, name);
            bool folder = S_ISDIR(st.st_mode);
            if (!folder && (!S_ISREG(st.st_mode) || st.st_nlink != 1)) {
                if (!requested.empty()) throw std::runtime_error("Links and special files are disabled");
                continue;
            }
            if (slash != View::npos && !folder) throw std::runtime_error("Expected directory");
            if (exclude && exclude(folder ? path + "/" : path)) continue;
            if (!included(path, folder)) continue;
            if (folder) {
                auto next = open_entry(dir, name, st);
                auto tail = slash == View::npos ? View{} : requested.substr(slash + 1);
                if (!walk<log_input>(next.get(), path + "/", tail, consume, depth + 1)) return false;
            } else if constexpr (std::is_invocable_r_v<bool, Consume&, const string&, int,
                                                       const string&, const struct stat&, bool>) {
                // Search batches pin their own parent descriptors. They account
                // for bytes and duplicate operands before dispatching reads.
                if (!consume(path, dir, name, st, !requested.empty())) return false;
            } else {
                if (!scanned.insert(path).second) continue;
                if (scanned.size() > 8192) throw ScanLimit("Too many files. Narrow paths or globs.");
                if (st.st_size < 0 || uint64_t(st.st_size) > (log_input ? max_input : max_file)) {
                    if (!requested.empty()) throw std::runtime_error("File exceeds input limit");
                    ++skipped;
                    continue;
                }
                if constexpr (log_input) {
                    auto file = open_entry(dir, name, st, true);
                    if (size_t(st.st_size) > max_input - budget.bytes)
                        throw ScanLimit("Code scan exceeds 128 MiB. Narrow paths or globs.");
                    budget.bytes += size_t(st.st_size);
                    if (budget.metrics) budget.metrics->input_bytes += size_t(st.st_size);
                    if (!consume(file.get(), size_t(st.st_size), !requested.empty())) return false;
                } else if constexpr (std::is_invocable_r_v<bool, Consume&, const string&, const struct stat&>) {
                    // locate selects and orders candidates before charging input bytes.
                    if (!consume(path, st)) return false;
                } else {
                    auto data = contents(dir, name, st);
                    if (!text_file(data)) {
                        if (!requested.empty()) throw std::runtime_error("Expected a text file");
                        ++skipped;
                        continue;
                    }
                    if (!consume(path, data)) return false;
                }
            }
        }
        ignores.erase(ignores.begin() + inherited, ignores.end());
        return true;
    }
};
} // namespace vif::local
