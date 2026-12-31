#include "check.hpp"
#include "grouped.hpp"
#include "cli.hpp"
#include "resident.hpp"
#include "text.hpp"
#include "usage.hpp"
#include "telemetry.hpp"
#include <charconv>
#include <csignal>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <map>
#include <optional>
#include <poll.h>
#include <spawn.h>
#include <sys/wait.h>
#if defined(__APPLE__)
#include <sys/event.h>
#elif defined(__linux__)
#include <sys/syscall.h>
#endif

extern char** environ;

namespace vif {
namespace {
using namespace local;
using Clock = std::chrono::steady_clock;
using Args = std::vector<string>;

// Do not parse shell strings or accept arbitrary flags, hooks, targets,
// environment assignments or path-based executables from model input.
Args command(const Json& value, bool check_file) {
    if (!value.is_array() || value.empty() || value.size() > 4)
        throw std::invalid_argument("Expected a test or build argv array");
    auto args = value.get<Args>();
    for (auto& arg : args)
        if (arg.empty() || arg.size() > 1024 || arg.find('\0') != string::npos)
            throw std::invalid_argument("Invalid check argument");
    static const std::set<Args> fixed{{"node", "--test"},
                                      {"npm", "test"},
                                      {"npm", "run", "test"},
                                      {"npm", "run", "build"},
                                      {"npm", "run", "check"},
                                      {"cargo", "test"},
                                      {"cargo", "build"},
                                      {"cargo", "check"},
                                      {"go", "test", "./..."},
                                      {"make"},
                                      {"make", "all"},
                                      {"make", "test"},
                                      {"make", "check"},
                                      {"pytest"},
                                      {"pytest", "-q"},
                                      {"python3", "-m", "pytest"},
                                      {"python3", "-m", "pytest", "-q"},
                                      {"ctest"},
                                      {"ctest", "--output-on-failure"},
                                      {"cmake", "--build", "build"},
                                      {"ctest", "--test-dir", "build", "--output-on-failure"}};
    if (fixed.count(args)) return args;
    if ((args.size() == 3 && args[0] == "node" && args[1] == "--test") ||
        (args.size() == 2 && args[0] == "pytest") ||
        (args.size() == 4 && args[0] == "python3" && args[1] == "-m" && args[2] == "pytest") ||
        (args.size() == 3 && args[1] == "-fsyntax-only" &&
         (args[0] == "cc" || args[0] == "c++" || args[0] == "clang" || args[0] == "clang++" ||
          args[0] == "gcc" || args[0] == "g++"))) {
        const auto& file = args.back();
        const auto path = Workspace::relative(file);
        if (path.empty() || path.front() == '-' || path.front() == '@' ||
            path.find_first_of("*?[]\r\n") != string::npos)
            throw std::invalid_argument("Expected a single project source file");
        if (check_file) {
            ScanBudget limit;
            Workspace fs(".", limit);
            if (!text_file(fs.load(path, fs.root.get())))
                throw std::invalid_argument("Expected a text source file");
        }
        return args;
    }
    throw std::invalid_argument(
        "Unsupported check. Use a supported build or test argv without shell syntax.");
}

struct Run {
    string output;
    int code = -1;
    bool timeout = false, overflow = false;
};

struct Child {
    pid_t pid;
    bool exited() const {
        siginfo_t info{};
        // Leave the leader waitable so finish() can safely target the group.
        return waitid(P_PID, pid, &info, WEXITED | WNOHANG | WNOWAIT) == 0 && info.si_pid;
    }
    int finish() {
        // The group leader remains unreaped until the group is terminated.
        // Also stop children that inherited a pipe after the test runner exited.
        kill(-pid, SIGKILL);
        kill(pid, SIGKILL);
        int status = 0;
        pid_t result;
        do {
            result = waitpid(pid, &status, 0);
        } while (result == -1 && errno == EINTR);
        pid = -1;
        if (result <= 0) return -1;
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    ~Child() {
        if (pid > 0) finish();
    }
};

enum class Caller { mcp, cli, verifier };

struct Launch {
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attrs;
    static void require(int status) {
        if (status) throw std::runtime_error("Could not prepare check process");
    }
    Launch() {
        require(posix_spawnattr_init(&attrs));
        if (posix_spawn_file_actions_init(&actions)) {
            posix_spawnattr_destroy(&attrs);
            throw std::runtime_error("Could not initialize check process");
        }
    }
    ~Launch() {
        posix_spawn_file_actions_destroy(&actions);
        posix_spawnattr_destroy(&attrs);
    }
    pid_t start(Args& cmd, int read_fd, int write_fd, Caller caller) {
        require(posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0));
        require(posix_spawn_file_actions_adddup2(&actions, write_fd, 1));
        require(posix_spawn_file_actions_adddup2(&actions, write_fd, 2));
        require(posix_spawn_file_actions_addclose(&actions, read_fd));
        require(posix_spawn_file_actions_addclose(&actions, write_fd));
        short flags = POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF;
#ifdef POSIX_SPAWN_CLOEXEC_DEFAULT
        flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#elif defined(__GLIBC__) && defined(__GLIBC_PREREQ)
#if __GLIBC_PREREQ(2, 34)
        require(posix_spawn_file_actions_addclosefrom_np(&actions, 3));
#endif
#endif
        sigset_t defaults;
        sigemptyset(&defaults);
        sigaddset(&defaults, SIGPIPE);
        require(posix_spawnattr_setsigdefault(&attrs, &defaults));
        require(posix_spawnattr_setpgroup(&attrs, 0));
        require(posix_spawnattr_setflags(&attrs, flags));

        std::vector<char*> argv;
        for (auto& part : cmd) argv.push_back(part.data());
        argv.push_back(nullptr);
        pid_t pid;
        if (caller == Caller::verifier) {
            // Absolute, pre-validated candidate or system codesign. Inherit no
            // credentials, dynamic loader overrides or telemetry settings.
            char path[]="PATH=/usr/bin:/bin", locale[]="LC_ALL=C", optout[]="VIF_NO_TELEMETRY=1";
            char* envp[]={path,locale,optout,nullptr};
            if (posix_spawn(&pid,argv[0],&actions,&attrs,argv.data(),envp))
                throw std::runtime_error("Cannot execute release verification");
            return pid;
        }
        if (caller == Caller::cli) {
            // Only the local CLI accepts an explicit program after --. Keep
            // virtualenvs, toolchains and build flags from the invoking shell.
            auto safe=telemetry::child_environment(environ);
            const int error = posix_spawnp(&pid, cmd[0].c_str(), &actions, &attrs, argv.data(), safe.empty()?environ:safe.data());
            if (error) throw std::system_error(error, std::generic_category(), "Cannot launch check");
            return pid;
        }
        // Resolve via absolute PATH directories outside the workspace. Do not
        // forward agent credentials, LD_PRELOAD, NODE_OPTIONS or shell init hooks.
        const auto root = std::filesystem::current_path().string();
        string program, path;
        const char* raw = std::getenv("PATH");
        View rest(raw ? raw : "/usr/bin:/bin");
        while (!rest.empty()) {
            auto colon = rest.find(':');
            string dir(rest.substr(0, colon));
            rest.remove_prefix(colon == View::npos ? rest.size() : colon + 1);
            if (dir.empty() || dir.front() != '/') continue;
            std::error_code ec;
            dir = std::filesystem::canonical(dir, ec).string();
            if (ec || dir == root || dir.compare(0, root.size() + 1, root + "/") == 0) continue;
            if (!path.empty()) path += ':';
            path += dir;
            if (!program.empty()) continue;
            auto candidate = std::filesystem::canonical(dir + "/" + cmd[0], ec).string();
            if (!ec && candidate.compare(0, root.size() + 1, root + "/") != 0 &&
                access(candidate.c_str(), X_OK) == 0)
                program = dir + "/" + cmd[0];
        }
        if (program.empty()) throw std::runtime_error("Check program not found on host PATH");
        Args env{"PATH=" + path, "LANG=C", "NO_COLOR=1", "TERM=dumb", "CI=true",
                 "VIF_NO_TELEMETRY=1","VIF_AUTO_BUGREPORT=0"};
        if (const char* home = std::getenv("HOME")) env.emplace_back(string("HOME=") + home);
        std::vector<char*> envp;
        for (auto& part : env)
            envp.push_back(part.data());
        envp.push_back(nullptr);
        if (posix_spawn(&pid, program.c_str(), &actions, &attrs, argv.data(), envp.data()))
            throw std::runtime_error("Cannot launch check");
        return pid;
    }
};

volatile std::sig_atomic_t interrupted = 0;

// A runner can close both output streams before it exits. Wait on the
// process itself in that case. Keep the deadline and cancellation checks
// even if the kernel denies registration or the process is already gone.
class ExitNotification {
    int fd = -1;
    int backoff = 1;
public:
    explicit ExitNotification(pid_t pid) {
#if defined(__APPLE__)
        fd = kqueue();
        if (fd < 0) return;
        struct kevent change;
        EV_SET(&change, pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, nullptr);
        if (kevent(fd, &change, 1, nullptr, 0, nullptr) < 0) {
            close(fd);
            fd = -1;
        }
#elif defined(__linux__) && defined(SYS_pidfd_open)
        fd = static_cast<int>(syscall(SYS_pidfd_open, pid, 0));
#else
        (void)pid;
#endif
    }
    ~ExitNotification() { if (fd >= 0) close(fd); }
    ExitNotification(const ExitNotification&) = delete;
    ExitNotification& operator=(const ExitNotification&) = delete;

    void wait(int ms) {
        if (fd >= 0) {
#if defined(__APPLE__)
            struct kevent event;
            const timespec timeout{0, ms * 1000000L};
            int ready = kevent(fd, nullptr, 0, &event, 1, &timeout);
#else
            pollfd event{fd, POLLIN, 0};
            int ready = poll(&event, 1, ms);
#endif
            if (!ready || (ready < 0 && errno == EINTR)) return;
            // A notification is one-shot. Always confirm with waitid.
            close(fd);
            fd = -1;
            return;
        }
        // Old kernels and restricted sandboxes. Bound wakeups for children
        // that keep working for a long time without any output.
        poll(nullptr, 0, std::min(ms, backoff));
        backoff = std::min(2 * backoff, 32);
    }
};

// MCP keeps its hard input limit. The local wrapper consumes lines while
// draining the pipe, so a verbose passing build can run to completion.
Run execute(Args& cmd, Clock::time_point deadline, Caller caller, const std::function<void(View)>& stream = {}) {
    constexpr size_t cap = 4 * 1024 * 1024;
    int pipes[2];
    if (pipe(pipes)) throw std::runtime_error("Cannot create output pipe");
    Descriptor reader(pipes[0]);
    Run run;
    const auto start = [&] {
        Descriptor writer(pipes[1]);
        return Launch().start(cmd, reader.get(), writer.get(), caller);
    };
    Child child{start()};
    pollfd event{reader.get(), POLLIN, 0};
    std::optional<ExitNotification> exit;
    for (;;) {
        if (stream && interrupted) break;
        auto left = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - Clock::now()).count();
        if (left <= 0) {
            run.timeout = true;
            break;
        }
        if (exit) {
            // Limit the race if SIGINT arrived just before entering the wait.
            exit->wait(int(std::min<int64_t>(left, 100)));
            if (child.exited()) break;
            continue;
        }
        // A descendant may still have the pipe open after the leader exits.
        const auto ready = poll(&event, 1, int(std::min<int64_t>(left, 20)));
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) throw std::runtime_error("Check output poll failed");
        if (ready > 0) {
            char buffer[32768];
            auto count = read(reader.get(), buffer, sizeof(buffer));
            if (count < 0 && errno == EINTR) continue;
            if (count < 0) throw std::runtime_error("Check output read failed");
            if (count) {
                if (stream) {
                    stream(View(buffer, size_t(count)));
                    continue;
                }
                auto take = std::min(size_t(count), cap - run.output.size());
                run.output.append(buffer, take);
                if (take < size_t(count)) {
                    run.overflow = true;
                    break;
                }
                continue;
            }
            exit.emplace(child.pid);
        }
        // The leader can write its final diagnostics and exit between a
        // poll timeout and waitid. Drain those bytes before stopping, even
        // when a descendant still holds the write end open.
        if (child.exited() && (exit || poll(&event, 1, 0) == 0)) break;
    }
    run.code = child.finish();
    return run;
}

string clean_line(View raw, bool multiline = false) {
    string line;
    for (size_t i = 0; i < raw.size(); ++i) {
        const unsigned char c = raw[i];
        if (c == 27 && i + 1 < raw.size() && raw[i + 1] == '[') {
            i += 2;
            while (i < raw.size() && (raw[i] < 64 || raw[i] > 126))
                ++i;
        } else if (c == '\t') line += "  ";
        else if ((c >= 32 && c != 127) || (multiline && c == '\n'))
            line += char(c);
    }
    if (!text_file(line)) return {};
    const size_t first = line.find_first_not_of(' ');
    return first == string::npos ? string() : line.substr(first);
}

using diagnostics::starts;
using diagnostics::has;

struct Evidence {
    ScanBudget limits;
    std::optional<Workspace> fs;
    string root;
    // A sparse line index lets repeated stack frames reuse the scan. A
    // pathological file of empty lines needs only one offset per 256 lines.
    struct Source {
        string data;
        std::vector<size_t> offsets{0};
        View line(unsigned n, Clock::time_point deadline) {
            auto target = (n - 1) / 256;
            size_t i = std::min<size_t>(target, offsets.size() - 1);
            size_t offset = offsets[i];
            for (unsigned row = unsigned(256 * i + 1); row < n; ++row) {
                auto newline = data.find('\n', offset);
                if (newline == string::npos) return {};
                offset = newline + 1;
                if ((row & 255) == 0) {
                    if (Clock::now() >= deadline) throw ScanLimit("Check deadline reached");
                    offsets.push_back(offset);
                }
            }
            auto rest = View(data).substr(offset);
            return rest.substr(0, rest.find_first_of("\r\n"));
        }
    };
    std::map<string, Source> files;
    bool clipped = false;
    Clock::time_point deadline;
    explicit Evidence(Clock::time_point end, bool local_sources = true) : deadline(end) {
        if (local_sources) {
            fs.emplace(".", limits);
            root = std::filesystem::current_path().string() + "/";
        }
        limits.deadline = std::min(limits.deadline, end);
    }
    std::set<std::pair<string, unsigned>> used;
    std::vector<Json> frames;
    std::vector<string> failures, diagnostics, summaries;
    string anchor;
    diagnostics::Groups groups;
    int64_t skipped = -1;
    void collect_groups() {
        auto go = groups.go_totals();
        if (!go.empty()) summaries.push_back(std::move(go));
        std::vector<string> reports;
        clipped |= groups.finish(
            [&](const string& text, const string& path, unsigned number) {
                reports.push_back(text);
                if (number)
                    source(path, number);
                else if (has(text, ":"))
                    references(text, true);
            },
            [&](const string& title, const string& details) {
                failures.push_back(title + details);
                references(title, true);
                View rest = details;
                while (!rest.empty()) {
                    const auto end = rest.find('\n');
                    references(rest.substr(0, end), true);
                    rest.remove_prefix(end == View::npos ? rest.size() : end + 1);
                }
            }, false);
        diagnostics.insert(diagnostics.begin(), reports.begin(), reports.end());
        if (failures.size() > 32) {
            failures.resize(32);
            clipped = true;
        }
    }

    void source(string path, unsigned number) {
        if (!fs || !number) return;
        if (frames.size() >= 24 || used.size() >= 64) {
            clipped = true;
            return;
        }
        if (starts(path, "file://")) {
            path.erase(0, 7);
            for (auto p = path.find("%20"); p != string::npos; p = path.find("%20", p + 1))
                path.replace(p, 3, " ");
        }
        if (starts(path, root)) path.erase(0, root.size());
        try {
            path = Workspace::relative(path);
            if (path.empty() || !used.emplace(path, number).second) return;
            auto it = files.find(path);
            if (it == files.end()) {
                if (files.size() >= 12 || limits.bytes >= Workspace::max_file) {
                    clipped = true;
                    return;
                }
                auto data = fs->load(path, fs->root.get());
                if (!text_file(data)) return;
                it = files.emplace(path, Source{std::move(data)}).first;
            }
            auto text = it->second.line(number, deadline);
            if (text.data() == nullptr) return;
            if (text.size() > 4096) {
                clipped = true;
                return;
            }
            frames.push_back({{"path", path}, {"line", number}, {"text", text}});
            if (text.size() >= 5 && text.size() <= 256 && !has(text, "\\E") &&
                (anchor.empty() || has(text, "assert") || has(text, "expect(")))
                anchor = string(text);
        } catch (const ScanLimit&) {
            clipped = true;
        } catch (const std::runtime_error&) {
            // Ignore references outside the root, stale frames and non-source files.
        }
    }

    void references(View line, bool all = false) {
        if (!fs) return;
        // Python, then file:line[:column] in compilers, TAP, JS and Rust.
        if (starts(line, "File \"")) {
            auto end = line.find("\", line ", 6);
            if (end != View::npos) {
                unsigned n = 0;
                std::from_chars(line.data() + end + 8, line.data() + line.size(), n);
                source(string(line.substr(6, end - 6)), n);
            }
            return;
        }
        for (auto colon = line.find(':'); colon != View::npos; colon = line.find(':', colon + 1)) {
            // .NET stack traces print "... in File.cs:line 42".
            auto pos = colon + (starts(line.substr(colon), ":line ") ? 6 : 1);
            if (pos >= line.size() || line[pos] < '0' || line[pos] > '9') continue;
            unsigned number = 0;
            auto result = std::from_chars(line.data() + pos, line.data() + line.size(), number);
            if (result.ec != std::errc{}) continue;
            auto prefix = line.substr(0, colon);
            size_t start = prefix.find_last_of(" \t(\"'") + 1;
            if (auto absolute = prefix.find(root); absolute != View::npos) start = absolute;
            auto path = prefix.substr(start);
            if (!has(path, ".") || starts(path, "node:")) continue;
            source(string(path), number);
            if (!all) return;
            // Resume after a possible column number in file:line:column.
            auto offset = size_t(result.ptr - line.data());
            if (offset < line.size() && line[offset] == ':') ++offset;
            line.remove_prefix(offset);
            colon = View::npos;
        }
    }

    // CLI builds can run a long time and change their files. Save just
    // candidate locations and open source files after the child exits.
    std::vector<string> locations;
    bool expect_python_source = false;
    void inspect(View output, bool compact = false) {
        size_t lines = 0;
        while (!output.empty()) {
            if ((++lines & 255) == 0 && Clock::now() >= deadline) {
                clipped = true;
                break;
            }
            const auto end = output.find('\n');
            const auto raw = output.substr(0, end);
            output.remove_prefix(end == View::npos ? output.size() : end + 1);
            const bool after_frame = expect_python_source;
            expect_python_source = false;
            if (raw.empty()) continue;
            if (raw.size() > 8192) {
                clipped = true;
                continue;
            }
            auto line = clean_line(raw);
            const bool python = diagnostics::python_frame(line);
            if (python && diagnostics::python_library(line)) continue;
            // Python emits a quoted filename and a separate source line, even
            // for remote traces whose source is unavailable in this workspace.
            // Keep the pair together without treating the statement as a path.
            if (after_frame && !python && !line.empty() && (starts(raw, "    ") || starts(raw, "\t"))) {
                diagnostics.back() += "\n    " + line;
                continue;
            }
            if (line.empty() || starts(line, "ok ") || starts(line, "PASS ") || starts(line, "✔") ||
                starts(line, "# Subtest:"))
                continue;
            // Totals often arrive after hundreds of diagnostics. Keep the
            // latest runner summaries separately from the bounded trace.
            if (diagnostics::test_summary(line)) {
                if (std::find(summaries.begin(), summaries.end(), line) == summaries.end()) {
                    diagnostics::count_skips(line, skipped);
                    if (summaries.size() == 8) {
                        summaries.erase(summaries.begin());
                        clipped = true;
                    }
                    summaries.push_back(std::move(line));
                }
                continue;
            }
            if (starts(line, "ℹ")) continue;
            // A make trailer reports the exit status, not the underlying
            // cause. Do not let it suppress an otherwise useful fallback tail.
            if (starts(line, "make") && has(line, ": *** [") && has(line, "Error ")) continue;
            if (auto at = fs ? line.find(root) : string::npos; at != string::npos) {
                line.erase(at, root.size());
                if (at >= 7 && line.compare(at - 7, 7, "file://") == 0) line.erase(at - 7, 7);
            } else if (fs && compact && has(line,"file://")) {
                string encoded = "file://";
                for (char c : root) {
                    if (c == ' ') encoded += "%20";
                    else encoded += c;
                }
                if (auto pos = line.find(encoded); pos != string::npos) line.erase(pos,encoded.size());
            }
            if (groups.consume(line)) continue;
            if (compact && (has(line, " PASSED") || has(line, " ... ok") ||
                            starts(line,"warning:") || has(line, ": warning:"))) continue;
            if (python || has(line, ":")) {
                if (!compact) references(line);
                else if (locations.size() < 128 &&
                         (python || (has(line,".") && line.find_first_of("0123456789") != string::npos)))
                    locations.push_back(line);
            }
            if (diagnostics::failure(line, compact)) {
                if (starts(line, "not ok ") && has(line, " - "))
                    line.erase(0, line.find(" - ") + 3);
                else if (starts(line, "✖ "))
                    line.erase(0, string("✖ ").size());
                if (has(line, "ms)") && line.rfind(" (") != string::npos) line.resize(line.rfind(" ("));
                if (line != "failing tests:" &&
                    std::find(failures.begin(), failures.end(), line) == failures.end()) {
                    if (failures.size() >= 32)
                        clipped = true;
                    else
                        failures.push_back(line);
                }
                continue;
            }
            if (python || starts(line, "Traceback (") || diagnostics::diagnostic(line, compact)) {
                if (has(line, "node:internal") || has(line, "node:async_hooks")) continue;
                if (compact && std::find(diagnostics.begin(),diagnostics.end(),line)!=diagnostics.end()) continue;
                if (diagnostics.size() >= 64)
                    clipped = true;
                else {
                    diagnostics.push_back(std::move(line));
                    expect_python_source = python;
                }
            }
        }
    }

    void reserve_summaries() {
        // Count late runner totals against the existing diagnostic cap.
        // Emit them together before large stack frames can split a pair.
        if (diagnostics.size() + summaries.size() > 64) {
            diagnostics.resize(64 - summaries.size());
            clipped = true;
        }
    }

    Json report(const Run& run, Budget budget) {
        limits.metrics = budget.metrics;
        if (budget.metrics) {
            budget.metrics->input_bytes += run.output.size();
            if (run.overflow) budget.metrics->error_kind = "output_limit";
        }
        if (run.code && !run.timeout && !run.overflow) {
            inspect(run.output);
            collect_groups();
            reserve_summaries();
        }
        Json out = {{"exit_code", run.code},
                    {"timed_out", run.timeout},
                    {"truncated", run.overflow || run.timeout || clipped},
                    {"failures", Json::array()},
                    {"diagnostics", Json::array()},
                    {"frames", Json::array()}};
        size_t left = budget.max_bytes - out.dump().size();
        auto add = [&](const char* key, const Json& value) {
            const size_t cost = value.dump().size() + !out[key].empty();
            if (cost > left) {
                out["truncated"] = true;
                return;
            }
            out[key].push_back(value);
            left -= cost;
        };
        for (const auto& line : summaries) add("diagnostics", line);
        // Interleave categories so many failures cannot crowd out every frame.
        for (size_t i = 0; i < std::max({frames.size(), failures.size(), diagnostics.size()}); ++i) {
            if (i < failures.size()) add("failures", failures[i]);
            if (i < diagnostics.size()) add("diagnostics", diagnostics[i]);
            if (i < frames.size()) add("frames", frames[i]);
        }
        if (run.code && !run.timeout && !run.overflow && !anchor.empty() && left >= 600) {
            // Assertions often point only to a test. Reuse bounded trace to
            // attach related implementation blocks, without executing output.
            Json args = {{"op", "trace"}, {"pattern", "^\\Q" + anchor + "\\E$"}, {"depth", 3}, {"limit", 16}};
            try {
                auto extra = code_query(args, ".", {std::min<size_t>(left - 32, 6144), budget.metrics}, deadline);
                auto& related = extra["results"];
                related.erase(std::remove_if(related.begin(), related.end(),
                                             [](const Json& item) {
                                                 return item.at("via") == "anchor" ||
                                                        item.at("via") == "test";
                                             }),
                              related.end());
                if (!related.empty()) out["related"] = std::move(related);
                if (extra["truncated"] == true) out["truncated"] = true;
            } catch (const std::exception&) {
                out["truncated"] = true; // Keep the primary diagnostics.
            }
        }
        if (run.code && failures.empty() && diagnostics.empty() && summaries.empty() && frames.empty()) {
            // No known diagnostic syntax. Keep a bounded tail from the runner.
            View tail(run.output);
            if (tail.size() > 2048) {
                tail.remove_prefix(tail.size() - 2048);
                out["truncated"] = true;
            }
            while (!tail.empty() && (static_cast<unsigned char>(tail.front()) & 0xc0) == 0x80)
                tail.remove_prefix(1);
            auto fallback = clean_line(tail, true);
            if (!fallback.empty()) add("diagnostics", fallback);
        }
        if (Clock::now() >= deadline) {
            out["timed_out"] = true;
            out["truncated"] = true;
        }
        if (budget.metrics && out["timed_out"] == true) budget.metrics->error_kind = "timeout";
        return out;
    }
};
// Streaming CLI collector. Keep only the current bounded line and a bounded
// set of diagnostics. Passing output is never accumulated or echoed.
struct CheckOutput {
    Evidence evidence;
    explicit CheckOutput(bool local_sources = true) : evidence(Clock::time_point::max(), local_sources) {}
    string partial;
    bool overlong = false, clipped = false;
    size_t bytes = 0;
    int64_t passed = -1;

    void feed(View block) {
        bytes += block.size();
        while (!block.empty()) {
            const auto end = block.find('\n');
            const auto piece = block.substr(0,end);
            if (!overlong && partial.size() + piece.size() <= 8192) partial.append(piece);
            else overlong = true;
            if (end == View::npos) return;
            block.remove_prefix(end + 1);
            flush();
        }
    }
    void flush() {
        if (overlong || partial.empty()) evidence.expect_python_source = false;
        if (overlong) evidence.clipped = true;
        else if (!partial.empty()) {
            if (has(partial,"pass")) diagnostics::count_passes(clean_line(partial),passed);
            evidence.inspect(partial,true);
        }
        partial.clear();
        overlong = false;
    }

    // Five-line windows are shared by nearby references, including duplicates
    // reported by both a test runner and its underlying compiler.
    void expand() {
        auto& e = evidence;
        e.limits.deadline = e.deadline = Clock::now() + std::chrono::seconds(2);
        e.collect_groups();
        e.reserve_summaries();
        for (const auto& line : e.locations) e.references(line,true);
        std::map<string, std::set<unsigned>> pending;
        for (const auto& frame : e.frames) {
            auto& lines = pending[frame.at("path").get<string>()];
            const auto line = frame.at("line").get<unsigned>();
            const unsigned first = line > 2 ? line - 2 : 1;
            for (auto n = first; n < first + 5; ++n) lines.insert(n);
        }
        std::vector<Json> blocks;
        for (const auto& frame : e.frames) {
            const auto path = frame.at("path").get<string>();
            const auto line = frame.at("line").get<unsigned>();
            auto& file = e.files.at(path);
            auto& lines = pending[path];
            if (!lines.count(line)) continue;
            auto first = line;
            while (lines.count(first - 1)) --first;
            unsigned start = 0, end = 0;
            string text;
            try {
                for (auto n = first; lines.erase(n); ++n) {
                    auto snippet = file.line(n,e.deadline);
                    if (!snippet.data() || snippet.data() == file.data.data() + file.data.size()) break;
                    if (snippet.size() > 4096) {
                        size_t k = 4096;
                        while (k && (snippet[k] & 0xc0) == 0x80) --k;
                        snippet = snippet.substr(0,k);
                        e.clipped = true;
                    }
                    if (!start) start = n;
                    if (end) text += '\n';
                    text += snippet;
                    end = n;
                }
            } catch (const ScanLimit&) { e.clipped = true; }
            if (start) blocks.push_back({{"path",path},{"line",line},{"start",start},{"end",end},{"text",text}});
        }
        e.frames = std::move(blocks);
    }

    string render(const Run& run, int64_t us, size_t limit, bool json) {
        flush();
        auto& e = evidence;
        for (const auto& line : e.summaries) {
            diagnostics::RunnerTotals totals;
            if (!diagnostics::runner_totals(line, totals)) continue;
            if (totals.passed >= 0) passed = totals.passed;
            if (totals.skipped >= 0) e.skipped = totals.skipped;
        }
        const bool details = run.code || e.groups.has_issues() || !e.groups.go_totals().empty();
        if (details) expand();
        clipped = run.timeout || interrupted || (details && e.clipped);
        string text;
        Json out;
        if (json) {
            out = {{"exit_code",run.code},{"duration_ms",us / 1000.0},{"timed_out",run.timeout},
                   {"truncated",false},{"failures",Json::array()},
                   {"diagnostics",Json::array()},{"frames",Json::array()}};
            if (passed >= 0) out["passed"] = passed;
            if (e.skipped >= 0) out["skipped"] = e.skipped;
        } else {
            std::ostringstream summary;
            summary << (run.timeout ? "TIMEOUT" : interrupted ? "INTERRUPTED" : run.code ? "FAIL" : "PASS")
                    << " (exit " << run.code << ", " << std::fixed << std::setprecision(3)
                    << us / 1000000.0 << "s)";
            if (passed >= 0 && !run.code) summary << " — " << passed << " passed";
            if (e.skipped > 0 && !run.code) summary << (passed >= 0 ? ", " : " — ") << e.skipped << " skipped";
            text = summary.str();
        }
        constexpr View suffix = "\n[truncated]";
        size_t left = limit - (json ? out.dump().size() : text.size() + suffix.size());
        auto add = [&](const char* key, const Json& row) {
            if (json) {
                const auto cost = row.dump().size() + !out[key].empty();
                if (cost > left) { clipped = true; return; }
                left -= cost;
                out[key].push_back(row);
            } else {
                const auto value = row.is_string() ? row.get<string>() :
                    row.at("path").get<string>() + ":" + row.at("start").dump() + "-" +
                    row.at("end").dump() + "\n" + row.at("text").get<string>();
                if (value.size() + 1 > left) { clipped = true; return; }
                left -= value.size() + 1;
                text += "\n" + value;
            }
        };
        if (!run.code && passed < 0 && !e.groups.build_summary().empty())
            add("diagnostics", e.groups.build_summary());
        if (details) {
            for (const auto& line : e.summaries)
                if (run.code || starts(line, "Go test events:")) add("diagnostics", line);
            for (size_t i=0; i<std::max({e.frames.size(),e.failures.size(),e.diagnostics.size()}); ++i) {
                if (i < e.failures.size()) add("failures", e.failures[i]);
                if (i < e.diagnostics.size()) add("diagnostics", e.diagnostics[i]);
                if (i < e.frames.size()) add("frames", e.frames[i]);
            }
        }
        if (json) {
            out["truncated"] = clipped;
            return out.dump();
        }
        if (clipped) text += suffix;
        cli::sanitize_terminal(text);
        return text;
    }
};
} // namespace

std::string diagnostics::summarize_capture(View output, int exit_code) {
    CheckOutput captured(false);
    captured.feed(output);
    return captured.render(Run{{}, exit_code}, 0, 32767, false) + '\n';
}

void verify_release_binary(const std::filesystem::path& image, const string& expected) {
    if (!image.is_absolute()) throw std::runtime_error("Expected absolute executable path");
    auto run=[](Args args) {
        return execute(args,Clock::now()+std::chrono::seconds(10),Caller::verifier);
    };
#ifdef __APPLE__
    auto signature=run({"/usr/bin/codesign","--verify","--strict",image.string()});
    if (signature.code || signature.overflow || signature.timeout)
        throw std::runtime_error("Release signature verification failed");
#endif
    auto version=run({image.string(),"--version","--build-id"});
    if (version.code || version.overflow || version.timeout || version.output!=expected)
        throw std::runtime_error("Release version or build ID mismatch for "+image.filename().string());
}

int check_cli(int argc, char** argv) {
    namespace fs = std::filesystem;
    usage::Log log(cli::log_path(argc,argv));
    fs::path root = fs::current_path();
    size_t max_bytes = 32768, max_tokens = 8192, timeout = 120000;
    bool json = false;
    int pos = 2;
    std::set<string> seen;
    for (; pos < argc && View(argv[pos]) != "--"; ++pos) {
        const string flag = argv[pos];
        if (!seen.insert(flag).second) throw std::invalid_argument("Duplicate check option");
        if (flag == "--json") { json = true; continue; }
        if (++pos >= argc || View(argv[pos]) == "--") throw std::invalid_argument("Expected check option value");
        if (flag == "--root") root = argv[pos];
        else if (flag == "--max-bytes") max_bytes = cli::integer(flag,argv[pos]);
        else if (flag == "--max-tokens") max_tokens = cli::integer(flag,argv[pos]);
        else if (flag == "--timeout-ms") timeout = cli::integer(flag,argv[pos]);
        else throw std::invalid_argument("Unknown check option. Use vif check -- COMMAND [ARG ...]");
    }
    if (++pos >= argc || !*argv[pos]) throw std::invalid_argument("Expected vif check -- COMMAND [ARG ...]");
    if (max_bytes < 256 || max_bytes > 131072 || max_tokens < 64 || max_tokens > 131072)
        throw std::invalid_argument("Expected --max-bytes 256..131072 and --max-tokens 64..131072");
    if (timeout < 1 || timeout > 3600000) throw std::invalid_argument("Expected --timeout-ms 1..3600000");
    if (fs::is_symlink(root) || !fs::is_directory(root) || fs::canonical(root) == "/")
        throw std::invalid_argument("Choose a project directory below the filesystem root");
    fs::current_path(root);
    Args cmd(argv + pos,argv + argc);
    CheckOutput output;
    // Our child has its own process group. Reap it on terminal interrupts.
    for (auto sig : {SIGINT,SIGTERM}) std::signal(sig,[](int s){ interrupted = s; });
    const auto start = Clock::now();
    auto run = execute(cmd,start + std::chrono::milliseconds(timeout),Caller::cli,[&](View block){ output.feed(block); });
    const auto us = std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - start).count();
    if (run.timeout) run.code = 124;
    if (interrupted) run.code = 128 + interrupted;
    const auto text = output.render(run,us,std::min(max_bytes,4 * max_tokens) - 1,json);
    if (log.fd >= 0) {
        Metrics m;
        m.input_bytes = output.bytes;
        m.truncated = output.clipped;
        if (run.code) m.error_kind = run.timeout ? "timeout" : "query";
        log.append(start,"run_check",Json::object(),m,text.size(),run.code);
    }
    telemetry::cli("check",us,output.bytes,text.size()+1,run.code,run.timeout?"timeout":nullptr);
    std::cout << text << '\n';
    return run.code;
}

void Checks::validate() const {
    if (!pin.is_null()) {
        if (!enabled) throw std::invalid_argument("--check-argv requires --allow-exec");
        command(pin, false);
    }
}

Json Checks::run(const Json& args, Budget budget) const {
    if (!enabled || (!pin.is_null() && args.at("argv") != pin))
        throw std::invalid_argument("Check is not authorized");
    for (auto it = args.begin(); it != args.end(); ++it)
        if (it.key() != "argv" && it.key() != "timeout_ms" && it.key() != "max_bytes" &&
            it.key() != "max_tokens")
            throw std::invalid_argument("Unknown run_check argument");
    const auto ms = args.value("timeout_ms", Json(30000));
    if (!ms.is_number_integer() || ms < 1 || ms > 120000)
        throw std::invalid_argument("Expected timeout_ms from 1 to 120000");
    const auto deadline = Clock::now() + std::chrono::milliseconds(ms.get<int>());
    auto argv = command(args.at("argv"), true);
    if (Clock::now() >= deadline) throw std::runtime_error("Check timeout before launch");
    auto result = execute(argv, deadline, Caller::mcp);
    return Evidence(deadline).report(result, budget);
}
} // namespace vif
