#pragma once
#include "ipc.h"
#include "resident.hpp"
#include "telemetry_store.hpp"

#include <csignal>
#include <cstdlib>
#include <spawn.h>
#include <sys/wait.h>

namespace vif::telemetry::background_service {
namespace detail {
using std::string;
using std::runtime_error;
using std::vector;
using local::Descriptor;
#ifdef __APPLE__
constexpr bool mac = true;
#else
constexpr bool mac = false;
#endif
constexpr auto label = "local.vif.heartbeat";
constexpr auto timer = "vif-heartbeat.timer";
constexpr auto service = "vif-heartbeat.service";

inline string home() {
    auto value = std::getenv("HOME");
    if (!value || *value != '/' || !value[1] || !local::text_file(value))
        throw runtime_error("Background telemetry requires an absolute HOME");
    return value;
}

inline string directory() {
    return home() + (mac ? "/Library/LaunchAgents" : "/.config/systemd/user");
}

inline string launcher() {
    char image[4096];
    if (!vif_image(image) || image[0] != '/' || !local::text_file(image))
        throw runtime_error("Cannot locate Vif for scheduled telemetry");
    auto path = std::filesystem::path(image).parent_path() / "vif";
    string result;
    for (unsigned char c : path.native()) {
        if (c < 32 || c == 127) throw runtime_error("Unsafe Vif path");
        // systemd rejects these in the executable itself even if escaped.
        if (!mac && (c == '\\' || c == '"' || c == '\''))
            throw runtime_error("systemd does not support a Vif executable path with quotes or backslashes");
        if (mac && c == '&') result += "&amp;";
        else if (mac && c == '<') result += "&lt;";
        else if (mac && c == '>') result += "&gt;";
        else {
            if (!mac && c == '%') result += '%';
            result += c;
        }
    }
    return result;
}

struct File { string name, data; };

// Install just a periodic task. No permanently running worker, credentials,
// shell expansion, catch-up bursts on wake, or elevated service domain.
inline vector<File> definitions() {
    if (mac) return {{"local.vif.heartbeat.plist",
        "<!-- Managed by vif telemetry background -->\n<plist version=\"1.0\"><dict>\n"
        "<key>Label</key><string>local.vif.heartbeat</string>\n"
        "<key>ProgramArguments</key><array><string>" + launcher() + "</string>"
        "<string>telemetry</string><string>background</string><string>tick</string></array>\n"
        "<key>StartInterval</key><integer>300</integer>\n"
        "<key>ProcessType</key><string>Background</string>\n"
        "<key>Umask</key><integer>63</integer>\n</dict></plist>\n"}};
    // ':' disables variable expansion. Percent specifiers are escaped above.
    return {{service, "# Managed by vif telemetry background\n[Unit]\nDescription=Vif telemetry check-in\n\n"
                     "[Service]\nType=oneshot\nUMask=0077\nExecStart=:\"" + launcher() +
                     "\" telemetry background tick\n"},
            {timer, "# Managed by vif telemetry background\n[Unit]\nDescription=Vif telemetry timer\n\n"
                    "[Timer]\nOnActiveSec=300s\nOnUnitActiveSec=300s\nAccuracySec=1s\n\n"
                    "[Install]\nWantedBy=timers.target\n"}};
}

// Match the entire definition before touching any job or file. Existing
// service files edited by the user are never rewritten on re-enablement.
inline bool owned(int dir, const File& file) {
    auto bytes = read_private(dir, file.name.c_str(), 65536);
    if (bytes.empty()) return false;
    if (bytes != file.data) throw runtime_error("Refusing to change an unrelated or modified heartbeat job");
    return true;
}

inline bool present(int dir, const vector<File>& files) {
    size_t found = 0;
    for (const auto& file : files) found += owned(dir,file);
    if (found && found != files.size()) throw runtime_error("Incomplete heartbeat service definitions");
    return found != 0;
}

inline void publish(int dir, const File& file) {
    auto tmp = ".vif-heartbeat-" + std::to_string(getpid());
    Descriptor fd(openat(dir,tmp.c_str(),O_CREAT|O_EXCL|O_WRONLY|O_CLOEXEC|O_NOFOLLOW,0600));
    bool ok = !fchmod(fd.get(),0600) &&
              write(fd.get(),file.data.data(),file.data.size()) == ssize_t(file.data.size()) &&
              !fsync(fd.get()) && !close(fd.release()) &&
              !linkat(dir,tmp.c_str(),dir,file.name.c_str(),0);
    unlinkat(dir,tmp.c_str(),0);
    if (!ok) throw runtime_error("Could not install heartbeat service definition");
}

inline void remove(int dir, const File& file) {
    if (owned(dir,file) && unlinkat(dir,file.name.c_str(),0))
        throw runtime_error("Could not remove heartbeat service definition");
}

// Never expose manager diagnostics (launchctl print can include the entire
// user environment). Pass only the inputs needed to find the user's manager.
inline bool manager(vector<string> args, bool probe = false) {
    vector<string> env;
    for (auto key : {"HOME","PATH","XDG_RUNTIME_DIR","DBUS_SESSION_BUS_ADDRESS"})
        if (auto value = std::getenv(key)) env.emplace_back(string(key)+"="+value);
    vector<char*> argv, envp;
    for (auto& arg : args) argv.push_back(arg.data());
    for (auto& entry : env) envp.push_back(entry.data());
    argv.push_back(nullptr);
    envp.push_back(nullptr);
    posix_spawn_file_actions_t io;
    if (posix_spawn_file_actions_init(&io)) throw runtime_error("Cannot prepare user service manager");
    pid_t pid;
    int err = posix_spawn_file_actions_addopen(&io,0,"/dev/null",O_RDONLY,0) ||
              posix_spawn_file_actions_addopen(&io,1,"/dev/null",O_WRONLY,0) ||
              posix_spawn_file_actions_adddup2(&io,1,2) ||
              posix_spawnp(&pid,argv[0],&io,nullptr,argv.data(),envp.data());
    posix_spawn_file_actions_destroy(&io);
    if (err) throw runtime_error("Cannot start " + args.front() + " for background telemetry");
    using namespace std::chrono;
    auto until = steady_clock::now()+seconds(6);
    int status = 0;
    for (;;) {
        auto child = waitpid(pid,&status,WNOHANG);
        if (child == pid) break;
        if (child < 0 && errno != EINTR) throw runtime_error("Cannot wait for user service manager");
        if (steady_clock::now() >= until) {
            kill(pid,SIGKILL);
            while (waitpid(pid,nullptr,0)<0 && errno == EINTR) {}
            throw runtime_error("User service manager timed out");
        }
        usleep(5000);
    }
    bool ok = WIFEXITED(status) && WEXITSTATUS(status) == 0;
    if (!ok && !probe) throw runtime_error(args.front() + " failed. Check your user service manager");
    return ok;
}

inline string domain() { return "gui/" + std::to_string(getuid()); }

inline bool active() {
    return mac ? manager({"launchctl","print",domain()+"/"+label},true)
               : manager({"systemctl","--user","is-active","--quiet",timer},true);
}
} // namespace detail

inline bool installed() {
    int fd = open_store(detail::directory(),false);
    if (fd < 0) return false;
    local::Descriptor dir(fd);
    lock_store(fd,false);
    return detail::present(fd,detail::definitions());
}

inline bool running() {
    return installed() && detail::active();
}

inline bool default_profile() {
    // Launch agents and user timers run in a login session, which may not
    // have the invoking shell's XDG overrides. Never select a different profile.
    auto config = std::getenv("XDG_CONFIG_HOME"), state = std::getenv("XDG_STATE_HOME");
    return (!config || !*config || config == detail::home()+"/.config") &&
           (!state || !*state || state == detail::home()+"/.local/state");
}

inline void install() {
    using namespace detail;
    if (!default_profile())
        throw runtime_error("Background telemetry requires the default XDG configuration and state paths");
    auto base = directory();
    auto files = definitions();
    Descriptor dir(open_store(base,true));
    lock_store(dir.get(),true);
    bool exists = present(dir.get(),files);
    bool loaded = active();
    if (!exists && (loaded || (!mac && (manager({"systemctl","--user","cat",timer},true) ||
                                       manager({"systemctl","--user","cat",service},true)))))
        throw runtime_error("Another job already uses the heartbeat service name");
    size_t added = 0;
    bool bootstrapped = false;
    try {
        if (!exists) for (const auto& file : files) {
            publish(dir.get(),file);
            ++added;
        }
        if (mac) {
            if (!loaded) {
                manager({"launchctl","bootstrap",domain(),base+"/"+files.front().name});
                bootstrapped = true;
            }
        } else {
            manager({"systemctl","--user","daemon-reload"});
            manager({"systemctl","--user","enable","--now",timer});
        }
        if (!active()) throw runtime_error("The heartbeat timer did not start");
    } catch (...) {
        if (bootstrapped) {
            try { manager({"launchctl","bootout",domain(),base+"/"+files.front().name},true); } catch (...) {}
        }
        if (!mac && added == files.size()) {
            try { manager({"systemctl","--user","disable","--now",timer},true); } catch (...) {}
        }
        while (added) remove(dir.get(),files[--added]);
        throw;
    }
}

inline void uninstall() {
    using namespace detail;
    int fd = open_store(directory(),false);
    if (fd < 0) return;
    Descriptor dir(fd);
    lock_store(fd,true);
    auto files = definitions();
    if (!present(fd,files)) return;
    if (mac) {
        if (active()) manager({"launchctl","bootout",domain()+"/"+label});
    } else {
        manager({"systemctl","--user","disable","--now",timer});
        if (manager({"systemctl","--user","is-active","--quiet",service},true))
            manager({"systemctl","--user","stop",service});
    }
    for (const auto& file : files) remove(fd,file);
    if (!mac) manager({"systemctl","--user","daemon-reload"});
}
} // namespace vif::telemetry::background_service
