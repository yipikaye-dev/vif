#include "auto_update.hpp"
#include "daemon_start.h"
#include "request.hpp"
#include "resident.hpp"
#include "telemetry_store.hpp"
#include "telemetry.hpp"
#include <atomic>
#include <charconv>
#include <ctime>
#include <mutex>
#include <sys/file.h>
#include <thread>

namespace vif::update::automatic {
namespace {
using std::string;
using View=std::string_view;
using local::Descriptor;
using std::invalid_argument;
namespace fs=std::filesystem;
constexpr auto config_file="update.json", state_file="update-state.json";
constexpr int day=24*60*60;

string env(const char* key) {
    const char* value=request::env(key);
    return value ? value : "";
}

// Only capture update-specific settings. Shared daemon workers must not use
// another caller's HOME, opt-in, opt-outs or feed override.
struct Options {
    string config,state,url,reason,home=env("HOME");
    bool force=false;
    int interval=day;

    Options() {
        auto mode=env("VIF_AUTO_UPDATE");
        if (env("DO_NOT_TRACK")=="1") reason="do_not_track";
        else if (env("VIF_NO_AUTO_UPDATE")=="1" || mode=="0") reason="env_disabled";
        else force=mode=="1";
        auto path=telemetry::config_path();
        if (!path.empty()) config=fs::path(path).parent_path().string();
        auto xdg=env("XDG_STATE_HOME"),base=xdg.empty()?home:xdg;
        if (base.size()>1 && base.front()=='/' && base.size()<PATH_MAX &&
            base.find_first_of("\n\r\t")==string::npos && local::text_file(base))
            state=base+(xdg.empty()?"/.local/state/vif":"/vif");
        url=env("VIF_UPDATE_URL");
        auto seconds=env("VIF_UPDATE_INTERVAL_SECONDS");
        if (!seconds.empty()) {
            int n=0;
            auto end=seconds.data()+seconds.size();
            auto result=std::from_chars(seconds.data(),end,n);
            if (result.ec==std::errc{} && result.ptr==end && n>0) interval=n;
        }
    }
};

struct Policy {
    bool saved=false,enabled=false;
    string url=default_url,reason;
};

// Use the same no-symlink, owner-checked, bounded storage primitives as local
// telemetry. Settings and check results always have independent files.
Json read(int dir,const char* name) {
    auto bytes=telemetry::read_private(dir,name,16384);
    if (bytes.empty()) return Json::object();
    std::set<string> keys;
    auto flat=[&](int depth,Json::parse_event_t event,Json& value) {
        if (depth>1 || (event==Json::parse_event_t::key && !keys.insert(value.get<string>()).second))
            throw invalid_argument("Invalid update settings or state");
        return true;
    };
    auto doc=Json::parse(bytes,flat,false);
    if (!doc.is_object()) throw invalid_argument("Invalid update settings or state");
    return doc;
}

Policy settings(const Json& doc) {
    Policy p;
    if (doc.contains("auto")) p.saved=doc.at("auto").get<bool>();
    if (doc.contains("manifest_url")) p.url=doc.at("manifest_url").get<string>();
    validate_url(p.url);
    return p;
}

Policy policy(const Options& o,bool opportunistic=false) {
    Policy p;
    if (!o.config.empty()) {
        int fd=telemetry::open_store(o.config,false);
        if (fd>=0) {
            Descriptor dir(fd);
            if (opportunistic) {
                if (flock(fd,LOCK_SH|LOCK_NB)) return p;
            } else telemetry::lock_store(fd,false);
            p=settings(read(fd,config_file));
        }
    }
    if (!o.url.empty()) { validate_url(o.url); p.url=o.url; }
    p.enabled=o.reason.empty() && (o.force || p.saved);
    p.reason=!o.reason.empty()?o.reason:o.force?"env_enabled":p.saved?"config_enabled":"config_disabled";
    return p;
}

using Millis=int64_t;
Millis now_ms() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}
string utc(Millis ms) {
    std::time_t seconds=ms/1000;
    std::tm time{};
    char stamp[24];
    if (!gmtime_r(&seconds,&time) || !std::strftime(stamp,sizeof(stamp),"%Y-%m-%dT%H:%M:%SZ",&time))
        throw invalid_argument("Invalid update timestamp");
    return stamp;
}

Json state(int fd) {
    telemetry::lock_store(fd,false);
    auto doc=read(fd,state_file);
    // Directory locks serialize only a single read or rename, never a download.
    flock(fd,LOCK_UN);
    return doc;
}

bool due(const Json& doc,int interval) {
    if (!doc.contains("last_check_utc")) return true; // a manual handover alone does not claim the interval
    auto stamp=doc.at("last_check_utc").get<string>();
    std::tm time{};
    auto end=strptime(stamp.c_str(),"%Y-%m-%dT%H:%M:%SZ",&time);
    if (!end || *end) return false;
    Millis last=Millis(timegm(&time))*1000;
    if (utc(last)!=stamp) return false;
    auto ms=doc.value("last_check_ms",last);
    if (ms>=last && ms<last+1000) last=ms;
    return now_ms()-last>=Millis(interval)*1000;
}

// Preserve the last installation's handover across later checks. Manual
// updates must not move the timestamp reserved by an automatic worker.
void record(int fd,Millis when,const Outcome& outcome) {
    telemetry::lock_store(fd,true);
    Json doc=read(fd,state_file);
    if (when) {
        doc["last_check_utc"]=utc(when);
        doc["last_check_ms"]=when;
        doc["last_result"]=outcome.result;
        doc["latest_version"]=outcome.latest.empty()?Json(nullptr):Json(outcome.latest);
    }
    if (!outcome.proxy_build.empty()) {
        doc["proxy_restart"]=outcome.proxy.result;
        doc["proxy_restart_build_id"]=outcome.proxy_build;
        doc["proxy_services"]=outcome.proxy.matched;
        doc["proxy_deferred"]=outcome.proxy.deferred;
    }
    telemetry::publish_private(fd,state_file,doc.dump()+"\n");
    flock(fd,LOCK_UN);
}

void check(const Options& o,Outcome& outcome) noexcept try {
    auto p=policy(o);
    if (!p.enabled || o.state.empty()) return;
    Descriptor dir(telemetry::open_store(o.state,true));
    // Lock a stable inode: publishing update-state.json replaces its inode.
    // Hold this separate lock through the installation, including on slow links.
    Descriptor lock(openat(dir.get(),".update.lock",O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK,0600));
    struct stat st{};
    if (fstat(lock.get(),&st) || !S_ISREG(st.st_mode) || st.st_uid!=geteuid() ||
        st.st_nlink!=1 || (st.st_mode&077) || flock(lock.get(),LOCK_EX|LOCK_NB)) return;
    auto previous=state(dir.get());
    if (!due(previous,o.interval)) return;
    const bool retry=needs_proxy_check(previous);
    auto authorized=[&] {
        auto current=policy(o);
        return current.enabled && current.url==p.url;
    };
    if (!authorized()) return;
    auto started=now_ms();
    // Claim before I/O. Offline or interrupted attempts also consume the interval.
    Outcome claim;
    claim.result="checking";
    record(dir.get(),started,claim);
    try { apply_background(p.url,outcome,authorized,o.home,retry); } catch (...) {}
    record(dir.get(),started,outcome);
} catch (...) {}

// A slow collector must never hold the installer or scheduler locks.
void run(const Options& o,View revision) noexcept {
    Outcome outcome;
    check(o,outcome);
    if (View(outcome.result)=="updated")
        telemetry::updated(revision,outcome.latest,outcome.proxy_build,true);
}

// Retain only the request settings needed to recheck consent in a worker.
// Never borrow a daemon frame or consult the daemon parent's configuration.
constexpr const char* metric_keys[]={"VIF_NO_TELEMETRY","VIF_POSTHOG_KEY","VIF_POSTHOG_HOST",
                                    "VIF_TELEMETRY_ID","VIF_TELEMETRY_MODE"};

// Keep one joinable worker for the resident daemon. Its lifetime ends before
// libcurl cleanup, even if the daemon retires during the install.
class Background {
    std::mutex mutex;
    std::atomic<bool> running{false};
    std::thread thread;
public:
    ~Background() { if (thread.joinable()) thread.join(); }
    void start(Options options) {
        std::unique_lock lock(mutex,std::try_to_lock);
        if (!lock || running) return;
        if (thread.joinable()) thread.join();
        running=true;
        try {
            const auto revision=telemetry::update_revision();
            std::vector<std::pair<const char*,string>> settings;
            auto capture=[&](const char* key) {
                if (auto value=request::env(key)) settings.emplace_back(key,value);
            };
            if (!revision.empty()) {
                for (auto key:{"HOME","XDG_CONFIG_HOME","XDG_STATE_HOME","DO_NOT_TRACK"}) capture(key);
                for (auto key:metric_keys) capture(key);
            }
            request::Context scope{};
            scope.cwd=request::active->cwd;
            for (auto& [key,value]:settings) scope.env.emplace_back(key,value.c_str());
            thread=std::thread([this,o=std::move(options),revision,settings=std::move(settings),
                                scope=std::move(scope)]() mutable {
                request::active=&scope;
                run(o,revision);
                request::active=nullptr;
                running=false;
            });
        } catch (...) { running=false; }
    }
};

// Short-lived vifd invocations cannot leave a thread behind on exit. Start
// an isolated one-shot copy without user arguments, stdio or open descriptors.
void detached() {
    char image[4096];
    if (!vif_image(image)) return;
    Descriptor sink(open("/dev/null",O_RDWR|O_CLOEXEC));
    if (sink.get()<3) return;
    std::vector<string> values={"VIF_UPDATE_WORKER=1"};
    for (auto key:{"HOME","XDG_CONFIG_HOME","XDG_STATE_HOME","DO_NOT_TRACK",VIF_UPDATE_KEYS})
        if (auto value=request::env(key)) values.emplace_back(string(key)+"="+value);
    const auto revision=telemetry::update_revision();
    if (!revision.empty()) {
        values.emplace_back("VIF_UPDATE_REVISION="+revision);
        for (auto key:metric_keys)
            if (auto value=request::env(key)) values.emplace_back(string(key)+"="+value);
    }
    std::vector<char*> vars;
    for (auto& value:values) vars.push_back(value.data());
    vars.push_back(nullptr);
    char mode[]="--update-worker";
    char* argv[]={image,mode,nullptr};
    launch_child(image,sink.get(),argv,vars.data());
}
} // namespace

// An older updater or an archive install has no handover record yet.
// Reconcile once per build, retrying only unresolved jobs after that.
bool needs_proxy_check(const Json& last) {
    if (!last.contains("proxy_restart_build_id") || last.at("proxy_restart_build_id")!=VIF_BUILD_ID ||
        !last.contains("proxy_restart")) return true;
    const auto& result=last.at("proxy_restart");
    return result=="deferred_active" || result=="unverified" || result=="failed";
}

void remember_proxy(const Outcome& outcome) noexcept try {
    Options o;
    if (!o.state.empty() && !outcome.proxy_build.empty()) {
        Descriptor dir(telemetry::open_store(o.state,true));
        record(dir.get(),0,outcome);
    }
} catch (...) {} // The binary transaction has already succeeded.

void configure(bool enabled,const string& url) {
    if (!url.empty()) validate_url(url);
    Options o;
    if (o.config.empty()) throw invalid_argument("Missing update config directory");
    try {
        Descriptor dir(telemetry::open_store(o.config,true));
        telemetry::lock_store(dir.get(),true);
        auto p=settings(read(dir.get(),config_file));
        Json config={{"auto",enabled},{"manifest_url",url.empty()?p.url:url}};
        telemetry::publish_private(dir.get(),config_file,config.dump(2)+"\n");
    } catch (...) { throw invalid_argument("Cannot safely save private update settings"); }
}

Json status() {
    Options o;
    Policy p;
    Json last=Json::object();
    try {
        p=policy(o);
        int fd=o.state.empty()?-1:telemetry::open_store(o.state,false);
        if (fd>=0) {Descriptor dir(fd); last=state(fd);}
    } catch (...) {throw invalid_argument("Invalid or unsafe update settings or state");}
    const auto& restart=last["proxy_restart"];
    if (!restart.is_null() && (!restart.is_string() || !std::set<string>{
            "current","none","handover","restarted","unverified","failed","deferred_active"}.count(restart.get<string>())))
        throw invalid_argument("Invalid proxy update status");
    return {{"auto",p.saved},{"effective_auto",p.enabled},{"reason",p.reason},
            {"config_path",o.config.empty()?"":o.config+"/"+config_file},{"manifest_url",p.url},
            {"current_version",VIF_VERSION},{"current_build_id",VIF_BUILD_ID},
            {"last_check_utc",last["last_check_utc"]},{"last_result",last["last_result"]},
            {"latest_version",last["latest_version"]},{"proxy_restart",last["proxy_restart"]},
            {"proxy_restart_build_id",last["proxy_restart_build_id"]},
            {"proxy_services",last["proxy_services"]},{"proxy_deferred",last["proxy_deferred"]}};
}

void worker() noexcept try { run(Options{},env("VIF_UPDATE_REVISION")); } catch (...) {}

void schedule() noexcept try {
    if (geteuid()!=getuid() || getegid()!=getgid() || std::getenv("CODEX_SANDBOX") || vif_network_disabled()) return;
    Options o;
    if (!o.reason.empty() || o.state.empty() || (!o.force &&
        (o.config.empty() || access((o.config+"/"+config_file).c_str(),F_OK)))) return;
    // These are hints only. Never make a command wait on another worker's
    // storage lock. The worker repeats all checks before claiming the day.
    int fd=telemetry::open_store(o.state,false);
    if (fd>=0) {
        Descriptor dir(fd);
        if (flock(fd,LOCK_SH|LOCK_NB) || !due(read(fd,state_file),o.interval)) return;
    }
    if (!policy(o,true).enabled) return;
    if (!request::active) detached();
    else {
        static Background background;
        background.start(std::move(o));
    }
} catch (...) {}
} // namespace vif::update::automatic
