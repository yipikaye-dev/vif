#include "service.hpp"
#include "service_discovery.hpp"
#include "ipc.h"
#include "resident.hpp"
#include "wrap.hpp"

#include <charconv>
#include <chrono>
#include <cstdlib>
#include <iostream>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sstream>
#include <sys/wait.h>

extern char** environ;

namespace vif {
namespace {
using local::Descriptor;
using std::invalid_argument;
using std::runtime_error;
using std::string;
using std::to_string;
using std::vector;
namespace fs = std::filesystem;
#ifdef __APPLE__
constexpr bool launchd = true;
#else
constexpr bool launchd = false;
#endif

unsigned number(const string& text, unsigned low, unsigned high, const string& option) {
    unsigned n = 0;
    auto result = std::from_chars(text.data(), text.data() + text.size(), n);
    if (result.ec != std::errc() || result.ptr != text.data() + text.size() || n < low || n > high)
        throw invalid_argument("Expected " + option + " in " + to_string(low) + ".." + to_string(high));
    return n;
}

void validate_url(const string& url, unsigned port) {
    const bool secure = url.rfind("https://", 0) == 0;
    if ((!secure && url.rfind("http://", 0) != 0) || url.size() > 2048 ||
        url.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-.~_/:[]%&+") !=
            string::npos)
        throw invalid_argument("Expected HTTPS or loopback HTTP upstream without credentials or query");
    size_t start = secure ? 8 : 7;
    auto authority = url.substr(start, url.find('/', start) - start);
    auto colon = authority.find(':', authority.rfind("[::1]", 0) == 0 ? 5 : 0);
    auto host = authority.substr(0, colon);
    unsigned target =
        colon == string::npos ? (secure ? 443 : 80) : number(authority.substr(colon + 1), 1, 65535, "upstream port");
    bool local = host == "127.0.0.1" || host == "localhost" || host == "[::1]";
    if (host.empty() || (!local && (!secure || host.find_first_of("[]%&+~") != string::npos)) ||
        host.front() == '.' || host.back() == '.' || host.find("..") != string::npos || (local && target == port))
        throw invalid_argument("Invalid upstream host or loopback to the service itself");
}

bool safe_label(const string& label) {
    return !label.empty() && label.size() <= 100 &&
           label.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.") == string::npos &&
           label.find_first_of("-_.") != 0 && label.find("..") == string::npos && label.find("--") == string::npos;
}

struct Config {
    string action, label, upstream = "https://api.openai.com";
    vector<string> extra;
    unsigned port = 8787;
    bool mac = launchd, dry = false;
    string marker() const { return (mac ? "<!-- " : "# ") + string("Managed by vif service ") + label + " port "; }

    Config(int argc, char** argv) : action(argv[2]) {
        if (!std::set<string>{"install", "start", "stop", "restart", "status", "uninstall"}.count(action))
            throw invalid_argument("Unknown service action. See vif service --help");
        std::set<string> seen;
        for (int i = 3; i < argc; ++i) {
            string option = argv[i];
            if (!seen.insert(option).second) throw invalid_argument("Duplicate service option");
            if (option == "--dry-run") {
                dry = true;
                continue;
            }
            if (option == "--mask-secrets" || option == "--no-blobs" ||
                option == "--stabilize-tools" || option == "--compact-tools") {
                extra.push_back(option);
                continue;
            }
            if (++i >= argc || !*argv[i]) throw invalid_argument("Expected service option value");
            string value = argv[i];
            if (option == "--label")
                label = value;
            else if (option == "--port")
                port = number(value, 1, 65535, option);
            else if (option == "--upstream")
                upstream = value;
            else if (option == "--platform" && (value == "macos" || value == "linux"))
                mac = value == "macos";
            else {
                if (option == "--output-shaper") {
                    if (value != "off" && value != "terse" && value != "concise")
                        throw invalid_argument("Expected off, terse or concise");
                } else if (option == "--output-holdout") {
                    char* end = nullptr;
                    double f = std::strtod(value.c_str(), &end);
                    if (value.find_first_not_of("0123456789.") != string::npos || *end || f < 0 || f > 1)
                        throw invalid_argument("Expected holdout fraction from 0 to 1");
                } else if (option == "--blob-ttl-hours")
                    number(value, 0, 1000000, option);
                else
                    throw invalid_argument("Unknown service option. See vif service --help");
                extra.insert(extra.end(), {option, value});
            }
        }
        if (seen.count("--platform") && !dry) throw invalid_argument("--platform requires --dry-run");
        if (action != "install" && (!extra.empty() || seen.count("--upstream")))
            throw invalid_argument("Set proxy options with service install");
        if (label.empty()) label = mac ? "local.vif.proxy" : "vif-proxy";
        if (!safe_label(label))
            throw invalid_argument("Unsafe service label");
        validate_url(upstream, port);
    }
};

// launchd receives individual XML strings. systemd's ':' prefix disables
// variable expansion, but percent specifiers still need literal escaping.
string quote(const string& word, bool mac) {
    string out;
    for (unsigned char c : word) {
        if (c < 32 || c == 127) throw invalid_argument("Unsafe service argument");
        if (mac && c == '&')
            out += "&amp;";
        else if (mac && c == '<')
            out += "&lt;";
        else if (mac && c == '>')
            out += "&gt;";
        else {
            if (!mac && (c == '\\' || c == '"')) out += '\\';
            if (!mac && c == '%') out += '%';
            out += c;
        }
    }
    return out;
}

string render(const Config& config) {
    char engine[4096];
    if (!vif_image(engine)) throw runtime_error("Cannot locate vifd");
    vector<string> args = {engine,       "proxy",        "--listen", "127.0.0.1:" + to_string(config.port),
                           "--upstream", config.upstream};
    args.insert(args.end(), config.extra.begin(), config.extra.end());
    string marker = config.marker() + to_string(config.port);
    if (config.mac) {
        string s = marker + " -->\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key><string>" + config.label +
                   "</string>\n  <key>ProgramArguments</key>\n  <array>\n";
        for (const auto& arg : args)
            s += "    <string>" + quote(arg, true) + "</string>\n";
        return s + "  </array>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n"
                   "  <key>EnvironmentVariables</key><dict><key>VIF_MANAGED_PROXY</key><string>1</string></dict>\n"
                   "  <key>Umask</key><integer>63</integer>\n  "
                   "<key>ExitTimeOut</key><integer>15</integer>\n</dict>\n</plist>\n";
    }
    string s = marker + "\n[Unit]\nDescription=Vif loopback proxy\n\n[Service]\nType=exec\nUMask=0077\n"
                        "Environment=VIF_MANAGED_PROXY=1\nExecStart=:";
    for (size_t i = 0; i < args.size(); ++i) {
        if (i) s += ' ';
        s += '"' + quote(args[i], false) + '"';
    }
    return s + "\nRestart=always\nRestartSec=25ms\nTimeoutStopSec=15\n\n[Install]\nWantedBy=default.target\n";
}

// Never follow a symlink beneath HOME or manage an unrelated definition.
int open_parent(const fs::path& home, const fs::path& subdir, bool create) {
    int fd = open(home.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) throw runtime_error("Cannot open HOME");
    for (const auto& part : subdir) {
        int child = openat(fd, part.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (child < 0 && errno == ENOENT) {
            if (!create) {
                close(fd);
                return -1;
            }
            if (mkdirat(fd, part.c_str(), 0700) == 0 || errno == EEXIST)
                child = openat(fd, part.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        }
        close(fd);
        struct stat st{};
        if (child < 0 || fstat(child, &st) || st.st_uid != geteuid() || (st.st_mode & 0022)) {
            if (child >= 0) close(child);
            throw runtime_error("Cannot safely access service directory");
        }
        fd = child;
    }
    return fd;
}

string existing(int dir, const string& name, Config& config) {
    int fd = openat(dir, name.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0 && errno == ENOENT) return {};
    Descriptor file(fd);
    struct stat st{};
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_uid != geteuid() || st.st_nlink != 1 || (st.st_mode & 0077) ||
        st.st_size <= 0 || st.st_size > 65536)
        throw runtime_error("Refusing unsafe service definition");
    string data(st.st_size, '\0');
    if (read(fd, data.data(), data.size()) != ssize_t(data.size()) || data.rfind(config.marker(), 0) != 0)
        throw runtime_error("Refusing unmanaged service definition");
    size_t start = config.marker().size();
    auto actual = number(data.substr(start, data.find_first_of(" \n", start) - start), 1, 65535, "stored port");
    if (config.action != "install") config.port = actual;
    return data;
}

void install(int dir, const string& name, const string& data) {
    // Publish only the completed file. linkat fails if a definition appeared.
    string temp = ".vif-service-" + to_string(getpid());
    Descriptor out(openat(dir, temp.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
    bool ok = !fchmod(out.get(), 0600) && write(out.get(), data.data(), data.size()) == ssize_t(data.size()) &&
              !close(out.release()) && !linkat(dir, temp.c_str(), dir, name.c_str(), 0);
    unlinkat(dir, temp.c_str(), 0);
    if (!ok) throw runtime_error("Could not install service definition");
}

bool manager(vector<string> args, bool probe = false) {
    vector<char*> argv;
    for (auto& arg : args)
        argv.push_back(arg.data());
    argv.push_back(nullptr);
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions)) throw runtime_error("Cannot prepare service manager");
    pid_t pid;
    int err = 0;
    // launchctl print includes its environment. Never print that to stdout.
    if (probe) {
        err = posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0);
        if (!err) err = posix_spawn_file_actions_adddup2(&actions, 1, 2);
    }
    if (!err) err = posix_spawnp(&pid, argv[0], &actions, nullptr, argv.data(), environ);
    posix_spawn_file_actions_destroy(&actions);
    if (err) throw runtime_error("Cannot start " + args.front());
    int status = 0;
    while (waitpid(pid, &status, 0) < 0)
        if (errno != EINTR) throw runtime_error("Cannot wait for service manager");
    bool ok = WIFEXITED(status) && WEXITSTATUS(status) == 0;
    if (!ok && !probe) throw runtime_error(args.front() + " failed. Check your user service manager");
    return ok;
}

string domain() { return "gui/" + to_string(getuid()); }

bool active(const Config& config, const string& name) {
    return config.mac ? manager({"launchctl", "print", domain() + "/" + config.label}, true)
                      : manager({"systemctl", "--user", "is-active", "--quiet", name}, true);
}

int manage(const Config& config, const string& name, const string& path, bool changed) {
    const auto& action = config.action;
    if (action == "status") {
        bool running = active(config, name);
        Json health = running ? proxy_health(config.port) : Json{};
        bool ok = !health.empty();
        std::cout << config.label << " 127.0.0.1:" << config.port << " "
                  << (ok        ? "healthy"
                      : running ? "unreachable"
                                : "stopped")
                  << "\n";
        if (ok) std::cout << health.dump() << '\n';
        return ok ? 0 : 1;
    }
    if (config.mac) {
        bool loaded = active(config, name);
        if (loaded && (action == "stop" || action == "restart" || action == "uninstall")) {
            manager({"launchctl", "bootout", domain() + "/" + config.label});
            // bootout can return during launchd's SIGTERM grace period.
            // Never race bootstrap against a job still draining SSE streams.
            using namespace std::chrono;
            const auto deadline = steady_clock::now() + seconds(16);
            while (active(config, name)) {
                if (steady_clock::now() >= deadline) throw runtime_error("Timed out waiting for the proxy to stop");
                usleep(50000);
            }
            loaded = false;
        }
        if (!loaded && action != "stop" && action != "uninstall") manager({"launchctl", "bootstrap", domain(), path});
    } else if (action == "install") {
        if (changed) manager({"systemctl", "--user", "daemon-reload"});
        manager({"systemctl", "--user", "enable", "--now", name});
    } else if (action == "uninstall")
        manager({"systemctl", "--user", "disable", "--now", name});
    else
        manager({"systemctl", "--user", action, name});
    return 0;
}

// Service discovery runs after a verified installation. Use only system
// binaries, a minimal environment and bounded, private output. Never let the
// updater execute text from a service file or shell out through the user's PATH.
bool inspect(vector<string> args, string& output, int input = -1) {
    using namespace std::chrono;
    int pipefd[2];
    if (pipe(pipefd)) return false;
    Descriptor reader(pipefd[0]), writer(pipefd[1]);
    if (pipefd[0] < 3 || fcntl(pipefd[0], F_SETFD, FD_CLOEXEC) || fcntl(pipefd[1], F_SETFD, FD_CLOEXEC)) return false;
    vector<char*> argv;
    for (auto& s : args) argv.push_back(s.data());
    argv.push_back(nullptr);
    string runtime = "XDG_RUNTIME_DIR=/run/user/" + to_string(getuid());
    char path[] = "PATH=/usr/bin:/bin", locale[] = "LC_ALL=C";
    char* env[] = {path, locale, runtime.data(), nullptr};
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions)) return false;
    pid_t pid;
    int err = (input >= 0 ? posix_spawn_file_actions_adddup2(&actions, input, 0)
                          : posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)) ||
              posix_spawn_file_actions_adddup2(&actions, pipefd[1], 1) ||
              posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0) ||
              posix_spawn(&pid, argv[0], &actions, nullptr, argv.data(), env);
    posix_spawn_file_actions_destroy(&actions);
    if (err) return false;
    close(writer.release());
    output.clear();
    auto until = steady_clock::now() + seconds(2);
    pollfd ready{reader.get(), POLLIN, 0};
    while (output.size() <= 131072) {
        auto ms = duration_cast<milliseconds>(until - steady_clock::now()).count();
        if (ms <= 0) break;
        int events = poll(&ready, 1, static_cast<int>(ms));
        if (events <= 0) {
            if (events < 0 && errno == EINTR) continue;
            break;
        }
        char buf[4096];
        ssize_t n = read(reader.get(), buf, sizeof(buf));
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        output.append(buf, static_cast<size_t>(n));
    }
    int status = 0;
    while (steady_clock::now() < until) {
        auto done = waitpid(pid, &status, WNOHANG);
        if (done == pid) return output.size() <= 131072 && WIFEXITED(status) && WEXITSTATUS(status) == 0;
        if (done < 0 && errno != EINTR) return false;
        usleep(1000);
    }
    // Only the child we spawned to run the manager can time out here.
    kill(pid, SIGKILL);
    while (waitpid(pid, nullptr, 0) < 0 && errno == EINTR) {}
    return false;
}

#ifdef __APPLE__
vector<string> service_argv(int fd, const string& data, const string& label) {
    // Let macOS decode XML entities and binary plists. Give plutil the
    // owner-checked descriptor, never a path which might have changed.
    if (data.find("proxy") == string::npos && data.rfind("bplist", 0) != 0) return {};
    string text;
    if (!inspect({"/usr/bin/plutil", "-convert", "json", "-o", "-", "--", "-"}, text, fd)) return {};
    auto doc = Json::parse(text, nullptr, false);
    if (!doc.is_object() || doc["Label"] != label || doc["KeepAlive"] != true || !doc["ProgramArguments"].is_array())
        return {};
    auto args = doc["ProgramArguments"].get<vector<string>>();
    if (args.empty() || (doc.contains("Program") && doc["Program"] != args.front())) return {};
    return args;
}
#else
// Accept the quoted form emitted by render() and simple literal custom
// units. Decline wrappers, variable substitution, continuations and resets.
vector<string> service_argv(int, const string& data, const string&) {
    std::istringstream lines(data);
    bool service = false;
    string exec, policy;
    for (string line; std::getline(lines, line);) {
        line.erase(0, line.find_first_not_of(" \t"));
        line.erase(line.find_last_not_of(" \t\r") + 1);
        if (line.empty() || line[0] == '#' || line[0] == ';') continue;
        if (line.back() == '\\') return {};
        if (line[0] == '[') service = line == "[Service]";
        if (!service) continue;
        const auto pos = line.find('=');
        if (pos == string::npos) continue;
        auto key = line.substr(0, line.find_first_of(" \t="));
        if (key != "ExecStart" && key != "Restart") continue;
        auto& value = key == "ExecStart" ? exec : policy;
        auto first = line.find_first_not_of(" \t", pos + 1);
        if (!value.empty() || first == string::npos) return {};
        value = line.substr(first);
    }
    if (exec.empty() || (policy != "always" && policy != "on-failure")) return {};
    vector<string> args;
    const bool literal = exec[0] == ':';
    for (size_t i = literal ? 1 : 0; (i = exec.find_first_not_of(" \t", i)) != string::npos;) {
        const char quote = exec[i] == '"' || exec[i] == '\'' ? exec[i++] : 0;
        string word;
        while (i < exec.size() && (quote ? exec[i] != quote : exec[i] != ' ' && exec[i] != '\t')) {
            char c = exec[i++];
            if (c == '%' || c == '\\') {
                if (i == exec.size() || (c == '%' ? exec[i] != '%' : exec[i] != '\\' && exec[i] != '"')) return {};
                c = exec[i++];
            } else if ((!literal && c == '$') || (!quote && (c == '\'' || c == '"'))) return {};
            word += c;
        }
        if (quote && (i == exec.size() || (++i < exec.size() && exec[i] != ' ' && exec[i] != '\t'))) return {};
        if (word == ";" || word.empty()) return {};
        args.push_back(std::move(word));
    }
    return args;
}
#endif

struct Service {
    string label, name, path, executable;
    unsigned port = 0;
    struct stat original{};

    bool identify(int dir, const fs::path& install_dir) {
        int fd = openat(dir, name.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        if (fd < 0) return false;
        Descriptor file(fd);
        auto& st = original;
        if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_uid != geteuid() || st.st_nlink != 1 ||
            (st.st_mode & 0022) || st.st_size <= 0 || st.st_size > 65536) return false;
        string data(st.st_size, '\0');
        if (pread(fd, data.data(), data.size(), 0) != ssize_t(data.size())) return false;
        auto args = service_argv(fd, data, label);
        if (args.size() < 4 || args[1] != "proxy" ||
            (args[0] != (install_dir / "vifd").string() && args[0] != (install_dir / "vif").string())) return false;
        executable = args[0];
        for (size_t i = 2; i < args.size(); ++i) {
            if (args[i] != "--listen") continue;
            if (port || ++i >= args.size() || args[i].rfind("127.0.0.1:", 0) != 0) return false;
            port = number(args[i].substr(10), 1, 65535, "proxy port");
        }
        return port != 0;
    }

    bool loaded(pid_t pid = 0) const {
        string text;
        const auto endpoint = "127.0.0.1:" + to_string(port);
#ifdef __APPLE__
        if (!inspect({"/bin/launchctl", "print", domain() + "/" + label}, text)) return false;
        bool running = false, file = false, identity = !pid, in_args = false;
        vector<string> args;
        std::istringstream lines(text);
        for (string line; std::getline(lines, line);) {
            line.erase(0, line.find_first_not_of(" \t"));
            if (in_args) {
                if (line == "}") in_args = false;
                else args.push_back(line);
                continue;
            }
            if (line == "arguments = {") in_args = true;
            running |= line == "state = running" || (pid && line == "state = spawning");
            file |= line == "path = " + path;
            if (line.rfind("program = ", 0) == 0 && line != "program = " + executable) return false;
            identity |= line == "pid = " + to_string(pid);
        }
        if (!running || !file || !identity || args.size() < 4 || args[0] != executable || args[1] != "proxy")
            return false;
        auto flag = std::find(args.begin(), args.end(), "--listen");
        return flag != args.end() && ++flag != args.end() && *flag == endpoint;
#else
        if (!inspect({"/usr/bin/systemctl", "--user", "show", "--all", "--property=ActiveState,FragmentPath,DropInPaths,ExecStart,MainPID",
                      name}, text)) return false;
        text = "\n" + text + "\n";
        const auto command = "\nExecStart={ path=" + executable + " ; argv[]=" + executable + " proxy ";
        auto at = text.find(command);
        if (at == string::npos) return false;
        auto end = text.find(" ;", at + command.size());
        return text.find(" --listen " + endpoint + " ", at + command.size() - 1) < end &&
               end != string::npos && text.find("\nActiveState=active\n") != string::npos &&
               (!pid || text.find("\nMainPID=" + to_string(pid) + "\n") != string::npos) &&
               text.find("\nFragmentPath=" + path + "\n") != string::npos &&
               text.find("\nDropInPaths=\n") != string::npos;
#endif
    }

    bool restart() const {
        struct stat now{};
        if (lstat(path.c_str(), &now) || now.st_dev != original.st_dev || now.st_ino != original.st_ino ||
            now.st_mtime != original.st_mtime || now.st_size != original.st_size || now.st_mode != original.st_mode)
            return false;
        string ignored;
#ifdef __APPLE__
        // Graceful TERM lets KeepAlive relaunch this specific job. kickstart
        // -k can terminate an already running process without a drain window.
        return inspect({"/bin/launchctl", "kill", "SIGTERM", domain() + "/" + label}, ignored);
#else
        return inspect({"/usr/bin/systemctl", "--user", "try-restart", "--no-block", name}, ignored);
#endif
    }
};

vector<Service> discover(const fs::path& install_dir, const string& home) {
    if (home.size() < 2 || home[0] != '/' || home.find_first_of("\r\n") != string::npos) return {};
    const fs::path subdir = launchd ? "Library/LaunchAgents" : ".config/systemd/user";
    const string suffix = launchd ? ".plist" : ".service";
    const auto root = fs::path(home) / subdir;
    int fd = open_parent(home, subdir, false);
    if (fd < 0) return {};
    Descriptor parent(fd);
    auto stream = fdopendir(fd);
    if (!stream) throw runtime_error("Cannot scan service definitions");
    parent.release();
    std::unique_ptr<DIR, decltype(&closedir)> closer(stream, closedir);
    vector<Service> jobs;
    while (auto entry = readdir(stream)) {
        Service job;
        job.name = entry->d_name;
        if (job.name.size() <= suffix.size() || job.name.compare(job.name.size() - suffix.size(), suffix.size(), suffix))
            continue;
        job.label = job.name.substr(0, job.name.size() - suffix.size());
        if (!safe_label(job.label)) continue;
        job.path = (root / job.name).string();
        try {
            if (!job.identify(fd, install_dir)) continue;
        } catch (const std::exception&) { continue; } // malformed or unrelated definition
        jobs.push_back(std::move(job));
    }
    return jobs;
}
} // namespace

bool managed_proxy_service(const fs::path& install_dir, unsigned port) noexcept try {
    // Only old definitions lack the marker. Never infer management from
    // a matching port or a parent process alone.
    if (launchd ? getppid() != 1 : !getenv("INVOCATION_ID")) return false;
    const char* home = getenv("HOME");
    if (home && port)
        for (const auto& job : discover(install_dir, home))
            if (job.port == port && job.loaded(getpid())) return true;
    return false;
} catch (...) { return false; }

ProxyRestart restart_updated_proxies(const fs::path& install_dir, const string& target_build,
                                     const string& home) noexcept try {
    using service::Decision;
    ProxyRestart report;
    auto jobs = discover(install_dir, home);
    std::set<unsigned> ports, ambiguous;
    for (const auto& job : jobs)
        if (!ports.insert(job.port).second) ambiguous.insert(job.port);
    Decision result = Decision::none;
    for (const auto& job : jobs) {
        ++report.matched;
        auto decision = ambiguous.count(job.port) ? Decision::unverified : service::notify(job, target_build, proxy_health);
        if (decision == Decision::deferred_active) ++report.deferred;
        result = std::max(result, decision);
    }
    constexpr const char* labels[] = {"none", "current", "handover", "restarted", "unverified", "failed",
                                      "deferred_active"};
    report.result = labels[static_cast<unsigned>(result)];
    return report;
} catch (...) {
    // A failed service query must never turn a verified upgrade into a failed installation.
    return {"unverified"};
}

int service_cli(int argc, char** argv) {
    if (argc < 3 || string(argv[2]) == "--help" || string(argv[2]) == "-h") {
        std::cout << "vif service install|start|stop|restart|status|uninstall [--label NAME] [--dry-run]\n"
                     "  install [--port N] [--upstream URL] [--mask-secrets] [--no-blobs]\n"
                     "          [--stabilize-tools] [--compact-tools]\n"
                     "          [--output-shaper off|terse|concise] [--output-holdout F] [--blob-ttl-hours N]\n"
                     "Install starts a per-user proxy on 127.0.0.1:8787 targeting https://api.openai.com.\n"
                     "Preview without changes using --dry-run [--platform macos|linux].\n";
        return 0;
    }
    Config config(argc, argv);
    const char* home = getenv("HOME");
    if (!home || *home != '/' || !home[1] || strpbrk(home, "\r\n")) throw invalid_argument("Expected absolute HOME");
    fs::path subdir = config.mac ? "Library/LaunchAgents" : ".config/systemd/user";
    string name = config.label + (config.mac ? ".plist" : ".service");
    string path = (fs::path(home) / subdir / name).string();
    bool adding = config.action == "install";
    if (config.dry && adding) {
        std::cout << path << '\n' << render(config);
        return 0;
    }
    int fd = open_parent(home, subdir, adding);
    string contents;
    if (fd >= 0) {
        Descriptor dir(fd);
        contents = existing(fd, name, config);
        if (!config.dry && adding) {
            auto data = render(config);
            if (contents.empty()) {
                if (active(config, name)) throw runtime_error("Another service is using this label");
                install(fd, name, data);
            } else if (contents != data)
                throw runtime_error("Configuration differs. Uninstall first or use another label");
        } else if (!config.dry && config.action == "uninstall" && !contents.empty()) {
            manage(config, name, path, false);
            if (existing(fd, name, config) != contents || unlinkat(fd, name.c_str(), 0))
                throw runtime_error("Cannot remove changed service definition");
            if (!config.mac) manager({"systemctl", "--user", "daemon-reload"});
            std::cout << "Removed " << path << '\n';
            return 0;
        }
    }
    if (config.dry) {
        std::cout << path << '\n' << (contents.empty() ? render(config) : contents);
        return 0;
    }
    if (!adding && contents.empty()) {
        std::cout << config.label << " is not installed\n";
        return config.action == "uninstall" ? 0 : 1;
    }
    if (adding) std::cout << (contents.empty() ? "Installed " : "Already installed ") << path << '\n';
    return manage(config, name, path, contents.empty());
}
} // namespace vif
