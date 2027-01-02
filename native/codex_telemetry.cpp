#include "codex_telemetry.hpp"
#include "debug_watch.hpp"
#include "ipc.h"
#include "proxy_store.hpp"
#include "resident.hpp"
#include "telemetry_settings.hpp"
#include "telemetry_store.hpp"
#include "wrap.hpp"
#include <csignal>
#include <ctime>
#include <iostream>

namespace vif::telemetry {
namespace {
using local::Descriptor;
using std::string;
using View=std::string_view;
constexpr auto file="counts";
constexpr uint64_t max_calls=65536, max_bytes=64ULL<<30;

// Only a fresh host-created store is eligible. Bind it to this directory
// and consent generation so a different client cannot contribute by mistake.
string scope(int dir,const Config& cfg,View revision,View name) {
    struct stat st{};
    if (!cfg.ready() || cfg.mode!="heartbeat" || revision.empty() || revision=="absent" ||
        fstat(dir,&st) || (st.st_mode&07777)!=0700)
        throw std::invalid_argument("Invalid Codex telemetry session");
    return proxy::digest(Json::array({"codex",st.st_dev,st.st_ino,name,revision,cfg.home,
                                      cfg.key,cfg.host,cfg.label}).dump());
}

// The sandbox is not a trusted source of telemetry. Never interpret its
// data as a path, an event or a destination, even when the scope matches.
HeartbeatDelta read_counts(int dir,const string& id,const char* name=file) {
    // Each successful tool contribution replaces the counter under this
    // directory lock. Preserve its time through a delayed post-hook or exit.
    struct stat st{};
    const auto now=std::time(nullptr);
    if (fstatat(dir,name,&st,AT_SYMLINK_NOFOLLOW) || !S_ISREG(st.st_mode) ||
        st.st_mtime<=0 || now<st.st_mtime || (View(name)!=file && now-st.st_mtime>3600))
        throw std::invalid_argument("Expired Codex counters");
    const auto data=Json::parse(read_private(dir,name,192));
    if (!data.is_array() || data.size()!=3 || data[0]!=id ||
        !data[1].is_number_unsigned() || !data[2].is_number_unsigned() ||
        data[1].get<uint64_t>()>max_calls || data[2].get<uint64_t>()>max_bytes)
        throw std::invalid_argument("Invalid Codex counters");
    HeartbeatDelta delta{data[1].get<uint64_t>(),0,data[2].get<uint64_t>()};
#ifdef __APPLE__
    const auto modified=st.st_mtimespec;
#else
    const auto modified=st.st_mtim;
#endif
    if (delta.cli_calls)
        delta.measured_at_ms=uint64_t(modified.tv_sec)*1000+modified.tv_nsec/1000000;
    return delta;
}

void save(int dir,const string& id,const HeartbeatDelta& delta,const char* name=file) {
    // A shell's file size limit must not turn a successful query into a
    // signal exit. As with usage logging, exec resets the caught signal.
    std::signal(SIGXFSZ,[](int){});
    // The host never reopens an earlier session. Atomic replacement is
    // sufficient: disk flushes under the lock can drop concurrent calls.
    publish_private(dir,name,Json::array({id,delta.cli_calls,delta.saved_bytes}).dump(),Durability::temporary);
}

void contribute(int dir,const char* name,const Config& cfg,View revision,uint64_t input,uint64_t output) {
    const auto id=scope(dir,cfg,revision,name);
    // Writers retain their completed result under heavy concurrent starts.
    // Use the same bounded retry window as background heartbeat writers.
    lock_store(dir,true,5000);
    auto delta=read_counts(dir,id,name);
    delta.add(false,input,output,0,std::nullopt,false);
    if (delta.cli_calls<=max_calls && delta.saved_bytes<=max_bytes) save(dir,id,delta,name);
}

// A hook and its tool agree on a fixed-size local filename. Only the host
// creates it. No directory scans, no fallback to a different session.
string tool_name(View session,View call) {
    auto valid=[](View s) {
        return !s.empty() && s.size()<=256 &&
            s.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")==View::npos;
    };
    if (!valid(session) || !valid(call)) throw std::invalid_argument("Invalid Codex tool ID");
    return proxy::digest(Json::array({"tool",session,call}).dump());
}

Descriptor tool_store(bool create) {
    const auto tmp=std::getenv("TMPDIR");
    string path=tmp && *tmp ? tmp : "/tmp";
    if (path.back()!='/') path+='/';
    Descriptor dir(open_store(path+"vif-codex-"+std::to_string(geteuid()),create));
    struct stat st{};
    if (fstat(dir.get(),&st) || (st.st_mode&07777)!=0700)
        throw std::invalid_argument("Unsafe Codex directory");
    return dir;
}

struct Scratch {
    string path;
    int fd=-1;
    ~Scratch() {
        if (fd>=0) {
            unlinkat(fd,file,0);
            close(fd);
        }
        rmdir(path.c_str());
    }
};
} // namespace

void record_codex(const char* path,const Config& cfg,View revision,uint64_t input,uint64_t output) {
    if (!cfg.ready() || cfg.mode!="heartbeat" || !*path) return;
    Descriptor dir(open_store(path,false));
    contribute(dir.get(),file,cfg,revision,input,output);
}

bool codex_hooks_enabled(const Config& cfg) {
    return cfg.ready() && cfg.mode=="heartbeat" && !std::getenv("VIF_POSTHOG_KEY") &&
        !std::getenv("VIF_POSTHOG_HOST") && !std::getenv("VIF_TELEMETRY_ID") &&
        !std::getenv("VIF_TELEMETRY_MODE") && !std::getenv("VIF_CODEX_SESSION");
}

void record_codex_tool(const Config& cfg,View revision,uint64_t input,uint64_t output) {
    if (!codex_hooks_enabled(cfg) || !vif_codex_tool()) return;
    const auto session=std::getenv("CODEX_SESSION_ID");
    const auto name=tool_name(session && *session ? session : std::getenv("CODEX_THREAD_ID"),
                              std::getenv("CODEX_TOOL_CALL_ID"));
    auto dir=tool_store(false);
    contribute(dir.get(),name.c_str(),cfg,revision,input,output);
}

HeartbeatDelta codex_hook(const Config& cfg,View revision) {
    const auto input=request::input(1024*1024);
    if (std::getenv("CODEX_SANDBOX") || vif_network_disabled() || std::getenv("VIF_CODEX_SESSION")) {
        debug::emit(debug::Event::blocked);
        return {};
    }
    const auto event=Json::parse(input,[](int depth,Json::parse_event_t,Json&) {
        if (depth>32) throw std::invalid_argument("Invalid Codex hook");
        return true;
    });
    if (event.at("tool_name")!="Bash") return {};
    const bool before=event.at("hook_event_name")=="PreToolUse";
    if (!before && event.at("hook_event_name")!="PostToolUse") return {};
    debug::emit(before ? debug::Event::pre : debug::Event::post);
    const auto name=tool_name(event.at("session_id").get_ref<const string&>(),
                              event.at("tool_use_id").get_ref<const string&>());
    const bool enabled=codex_hooks_enabled(cfg);
    if (enabled) observe_codex_hook(cfg,revision);
    if (!enabled) {
        debug::emit(debug::Event::disabled);
        if (before) return {};
    }
    auto dir=tool_store(before);
    lock_store(dir.get(),true);
    if (before) {
        save(dir.get(),scope(dir.get(),cfg,revision,name),{},name.c_str());
        return {};
    }
    // Take once, even on opt-out or a stale consent generation. Never
    // claim a heartbeat if removing the counter failed.
    HeartbeatDelta delta;
    bool collected=false;
    if (enabled) try {
        delta=read_counts(dir.get(),scope(dir.get(),cfg,revision,name),name.c_str());
        collected=true;
    } catch (...) {}
    if (unlinkat(dir.get(),name.c_str(),0)) {
        debug::emit(debug::Event::skipped);
        return {};
    }
    if (collected) debug::emit(delta.cli_calls ? debug::Event::measured : debug::Event::empty,
                               uint32_t(delta.cli_calls));
    else if (enabled) debug::emit(debug::Event::skipped);
    return delta;
}

int codex_session(char** args,const Config& cfg,View revision,HeartbeatDelta& delta) {
    if (std::getenv("CODEX_SANDBOX") || std::getenv("VIF_CODEX_SESSION") ||
        std::getenv("CODEX_SANDBOX_NETWORK_DISABLED"))
        throw std::invalid_argument("Start the Codex session from your regular terminal");
    if (!cfg.ready() || cfg.mode!="heartbeat" || revision.empty() || revision=="absent" ||
        std::getenv("VIF_POSTHOG_KEY"))
        throw std::invalid_argument("Requires saved heartbeat settings and no key override. Check vif telemetry status");
    auto base=std::getenv("TMPDIR");
    string path=base && *base ? base : "/tmp";
    if (path.back()!='/') path+='/';
    path+="vif-codex.XXXXXX";
    if (path.front()!='/' || !mkdtemp(path.data()))
        throw std::runtime_error("Cannot create private Codex counters in TMPDIR");
    Scratch scratch{std::move(path)};
    scratch.fd=open_store(scratch.path,false);
    const auto id=scope(scratch.fd,cfg,revision,file);
    save(scratch.fd,id,{});
    // Existing shell integrations consult VIF_NO_DAEMON before using a
    // persistent socket, which has no session context.
    const int status=launch_agent("codex",args,{{"VIF_CODEX_SESSION",scratch.path},{"VIF_AUTO_BUGREPORT","0"},
                                               {"VIF_NO_DAEMON","1"},{"VIF_NO_AUTO_UPDATE","1"}});
    try {
        lock_store(scratch.fd,true);
        delta=read_counts(scratch.fd,id);
        if (!delta.cli_calls)
            std::cerr<<"vif: no Vif calls recorded. Check the session's Vif version, settings and temporary directory access.\n";
    } catch (...) {
        std::cerr<<"vif: could not verify Codex counters. No heartbeat sent.\n";
    }
    return status;
}
} // namespace vif::telemetry
