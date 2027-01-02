#pragma once
#include "doctor.hpp"
#include "heartbeat.hpp"
#include "resident.hpp"
#include "telemetry_settings.hpp"
#include "telemetry_store.hpp"
#include <csignal>
#include <ctime>
#include <iostream>
#include <poll.h>
#include <sys/file.h>

namespace vif::debug {
// No free-form data crosses the pipe. Render even local input from a
// fixed vocabulary, never from the tool payload, environment or collector.
enum class Event : uint16_t {
    pre=1, post, empty, disabled, blocked, skipped, measured, queued,
    checkpoint, changed, sending, delivered, updating, updated, test, idle, flush, retained
};
namespace detail {
using local::Descriptor;
using std::string;
constexpr auto leaf="events";
constexpr uint64_t magic=UINT64_C(0x5646)<<48;
inline string directory() {
    auto state=request::env("XDG_STATE_HOME");
    bool xdg=state && *state;
    auto base=xdg ? state : request::env("HOME");
    if (!base || *base!='/' || !base[1]) throw std::invalid_argument("Missing state directory");
    return string(base)+(xdg?"/vif/debug":"/.local/state/vif/debug");
}
inline Descriptor open_dir(const string& path,bool create) {
    Descriptor dir(telemetry::open_store(path,create));
    struct stat st{};
    if (fstat(dir.get(),&st) || (st.st_mode&07777)!=0700)
        throw std::invalid_argument("Unsafe debug directory");
    return dir;
}
inline bool safe(const struct stat& st) {
    return S_ISFIFO(st.st_mode) && st.st_uid==geteuid() && st.st_nlink==1 && (st.st_mode&07777)==0600;
}
inline bool matches(int dir,int fd) {
    struct stat a{},b{};
    return !fstat(fd,&a) && safe(a) && !fstatat(dir,leaf,&b,AT_SYMLINK_NOFOLLOW) &&
           safe(b) && a.st_ino==b.st_ino && a.st_dev==b.st_dev;
}
inline volatile std::sig_atomic_t stopping=0;
inline void stop(int) { stopping=1; }
struct Listener {
    int dir,fd;
    ~Listener() {
        if (matches(dir,fd)) unlinkat(dir,leaf,0);
    }
};
inline void show(uint64_t frame) {
    if ((frame>>48)!=(magic>>48)) return;
    const auto kind=static_cast<Event>((frame>>32)&65535);
    const auto n=uint32_t(frame);
    const char* message=nullptr;
    switch(kind) {
        case Event::pre: message="Codex PreToolUse fired"; break;
        case Event::post: message="Codex PostToolUse fired"; break;
        case Event::empty: message="No offline Vif calls to forward"; break;
        case Event::disabled: message="Codex counters skipped (check saved heartbeat settings and overrides)"; break;
        case Event::blocked: message="Codex hook skipped (network or session isolation)"; break;
        case Event::skipped: message="Codex hook skipped (check input, settings and temporary storage)"; break;
        case Event::measured: message="Codex offline calls collected"; break;
        case Event::queued: message="heartbeat queued"; break;
        case Event::checkpoint: message="heartbeat skipped (checkpoint unavailable)"; break;
        case Event::changed: message="heartbeat skipped (telemetry disabled or settings changed)"; break;
        case Event::retained: message="no connection, queued activity retained"; break;
        case Event::idle: message="sending idle heartbeat"; break;
        case Event::flush: message="flushing queued heartbeat"; break;
        case Event::sending: message="sending heartbeat"; break;
        case Event::updating: message="sending update heartbeat"; break;
        case Event::delivered: message="heartbeat"; break;
        case Event::updated: message="update heartbeat"; break;
        case Event::test: message="telemetry test"; break;
        default: return;
    }
    bool result=kind==Event::delivered || kind==Event::updated || kind==Event::test;
    if (result && n && (n<100 || n>599)) return;
    if (!result && kind!=Event::queued && kind!=Event::measured && n) return;
    const auto now=std::time(nullptr);
    std::tm local{};
    char stamp[16]{};
    if (localtime_r(&now,&local)) std::strftime(stamp,sizeof stamp,"%H:%M:%S",&local);
    std::cout<<stamp<<"  "<<message;
    if (result) {
        if (!n) std::cout<<" failed (no HTTP response)";
        else std::cout<<(n>=200 && n<300?" accepted HTTP ":" failed HTTP ")<<n;
    } else if (kind==Event::queued) {
        std::cout<<" (next eligible activity in "<<n<<"s)";
    } else if (kind==Event::measured) std::cout<<" "<<n;
    std::cout<<std::endl;
}
} // namespace detail

// One atomic, nonblocking write, or drop. No reader means no writes and
// no state creation. The engine ignores SIGPIPE before processing any work.
inline void emit(Event kind,uint32_t value=0) noexcept try {
    using namespace detail;
    const auto path=directory();
    struct stat st{};
    if (lstat((path+"/events").c_str(),&st) || !safe(st)) return;
    auto dir=open_dir(path,false);
    Descriptor pipe(openat(dir.get(),leaf,O_WRONLY|O_NONBLOCK|O_CLOEXEC|O_NOFOLLOW));
    if (!matches(dir.get(),pipe.get())) return;
    struct sigaction action{};
    if (sigaction(SIGPIPE,nullptr,&action) || action.sa_handler!=SIG_IGN) return;
    uint64_t frame=magic|(uint64_t(kind)<<32)|value;
    (void)write(pipe.get(),&frame,sizeof frame);
} catch (...) {}

inline int command(int argc,char** argv) {
    using namespace detail;
    constexpr auto usage="vif debug --watch\nWatch local Codex telemetry hooks and heartbeat HTTP results. Ctrl-C stops.\n";
    auto flag=argc==3?std::string_view(argv[2]):std::string_view{};
    if (flag=="--help" || flag=="-h") { std::cout<<usage; return 0; }
    if (flag!="--watch") { std::cerr<<usage; return 2; }
    std::signal(SIGINT,stop);
    std::signal(SIGTERM,stop);
    std::signal(SIGHUP,stop);
    auto dir=open_dir(directory(),true);
    int d=dir.get();
    if (flock(d,LOCK_EX|LOCK_NB)) throw std::runtime_error("Debug watcher already running or lock unavailable");
    // Remove only a stale private pipe left after an abrupt exit. Never
    // replace a file, a link or an endpoint owned by another watcher.
    struct stat st{};
    if (!fstatat(d,leaf,&st,AT_SYMLINK_NOFOLLOW)) {
        if (!safe(st) || unlinkat(d,leaf,0)) throw std::runtime_error("Unsafe debug endpoint");
    } else if (errno!=ENOENT) throw std::runtime_error("Cannot inspect debug endpoint");
    if (mkfifoat(d,leaf,0600)) throw std::runtime_error("Cannot create private debug pipe");
    Descriptor pipe(openat(d,leaf,O_RDWR|O_NONBLOCK|O_CLOEXEC|O_NOFOLLOW));
    Listener listener{d,pipe.get()};
    if (!matches(d,pipe.get())) throw std::runtime_error("Unsafe debug endpoint");
    auto cfg=telemetry::config();
    std::cout<<"vif debug --watch  |  local time  |  Ctrl-C to stop\n";
    if (cfg.ready()) std::cout<<"Telemetry enabled ("<<cfg.mode<<", "<<telemetry::heartbeat_interval_seconds()<<"s)\n";
    else std::cout<<"Telemetry disabled ("<<cfg.reason<<")\n";
    std::cout<<"Global Codex telemetry hooks: "<<codex_telemetry_hooks()<<"\n"
                "HTTP acceptance is from the collector. Dashboard processing is separate.\n"
                "If hooks stay silent, run vif init --codex --global --with-hook --dry-run and check Codex trust.\n"
                "Waiting for Codex telemetry hooks and heartbeats..."<<std::endl;
    while (!stopping && std::cout) {
        pollfd descriptors[]={{pipe.get(),POLLIN,0},{STDOUT_FILENO,0,0}};
        if (poll(descriptors,2,250)<0) {
            if (errno==EINTR) continue;
            throw std::runtime_error("Cannot monitor debug pipe");
        }
        if (descriptors[1].revents || (descriptors[0].revents&(POLLERR|POLLNVAL|POLLHUP))) break;
        if (!(descriptors[0].revents&POLLIN)) continue;
        uint64_t frame=0;
        if (read(pipe.get(),&frame,sizeof frame)==ssize_t(sizeof frame)) show(frame);
    }
    return 0;
}
} // namespace vif::debug
