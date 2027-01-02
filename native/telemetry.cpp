#include "telemetry.hpp"
#include "debug_watch.hpp"
#include "telemetry_settings.hpp"
#include "telemetry_store.hpp"
#include "heartbeat.hpp"
#include "background_service.hpp"
#include "codex_telemetry.hpp"
#include "report_store.hpp"
#include "daemon_start.h"
#include "error_class.hpp"
#include "../web/curl_api.hpp"
#include "../web/proxy_http.hpp"
#include <algorithm>
#include <optional>
#include <charconv>
#include <csignal>
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <sys/file.h>
#include <thread>

namespace vif::telemetry {
namespace {
using std::string;
using View = std::string_view;
#ifdef __APPLE__
constexpr auto os = "macos";
#else
constexpr auto os = "linux";
#endif
#if defined(__aarch64__)
constexpr auto arch = "arm64";
#elif defined(__x86_64__)
constexpr auto arch = "x86_64";
#else
constexpr auto arch = "other";
#endif

bool digit(char c) {return c>='0' && c<='9';}

struct File {
    int fd;
    ~File() { if (fd>=0) close(fd); }
};

bool uuid(View id) {
    if (id.size()!=36 || id[14]!='4' || View("89ab").find(id[19])==View::npos) return false;
    for(size_t i=0;i<id.size();++i) {
        if(i==8 || i==13 || i==18 || i==23) { if(id[i]!='-') return false; }
        else if(!digit(id[i]) && (id[i]<'a' || id[i]>'f')) return false;
    }
    return true;
}

string identity(const Config& cfg,bool create) try {
    if (!cfg.label.empty()) return cfg.label;
    if (cfg.home.size()<2 || cfg.home.front()!='/') return {};
    File root{open_store(cfg.home+"/.cache/vif",create)};
    if (root.fd<0) return {};
    constexpr auto name="telemetry-id";
    lock_store(root.fd,create);
    auto saved=read_private(root.fd,name,37);
    if (!saved.empty()) {
        if (saved.back()=='\n') saved.pop_back();
        return uuid(saved)?saved:string{};
    }
    if (!create) return {};
    File random{open("/dev/urandom",O_RDONLY|O_CLOEXEC)};
    unsigned char b[16];
    if(random.fd<0 || read(random.fd,b,sizeof b)!=sizeof b) return {};
    b[6]=(b[6]&15)|64; b[8]=(b[8]&63)|128;
    string s;
    for(int i=0;i<16;++i) {
        static constexpr auto hex="0123456789abcdef";
        if (i==4 || i==6 || i==8 || i==10) s+='-';
        s+=hex[b[i]>>4]; s+=hex[b[i]&15];
    }
    publish_private(root.fd,name,s);
    return s;
} catch (...) { return {}; }

// Only these enumerated values and numbers ever reach the queue. Never pass
// a local usage row, JSON request, argv, server text or credential to it.
const char* kind(View cmd) {
    for (auto s:{"read","search","locate","pack","agg","code_query","web_query","web",
                "check","run","filter","bypass","route","blob"}) if (cmd==s) return s;
    return "other";
}
const char* provider(View url) {
    auto start=url.find("://");
    if (start==View::npos) return "other";
    url.remove_prefix(start+3);
    auto host=url.substr(0,url.find_first_of(":/"));
    if (host=="openrouter.ai") return "openrouter";
    if (host=="api.openai.com") return "openai";
    if (host=="api.anthropic.com") return "anthropic";
    if (host=="127.0.0.1" || host=="localhost") return "local";
    return "other";
}

struct Event {
    const char *name="vif_telemetry_test", *command=nullptr, *transport=nullptr,
               *host=nullptr, *shaper=nullptr, *error="none";
    uint64_t raw=0,out=0,tools=0,secrets=0,recalls=0;
    int code=0,status=0;
    bool ok=true,held=false;
    std::optional<uint64_t> measured_output;
    double ms=0,ratio=-1;
    const Json* summary=nullptr; // Borrowed only during serialization.
    void append(Json& batch,const string& id) const {
        Json props={{"distinct_id",id},{"$geoip_disable",true},{"$ip","0.0.0.0"},
                    {"$process_person_profile",false},{"os",os},{"arch",arch},{"vif_version",VIF_VERSION}};
        if (summary) {
            props.update(*summary);
            batch.push_back({{"event",name},{"properties",std::move(props)}});
            return;
        }
        Json shared=props;
        if(command || host) {
            props.update(Json{{"duration_ms",ms},{"raw_bytes",raw},{"out_bytes",out},
                              {"saved_bytes",raw>out?raw-out:0},{"error_class",error}});
        }
        if(command) props.update(Json{{"command_kind",command},{"transport",transport},{"exit_code",code}});
        if(host) props.update(Json{{"provider_host_kind",host},{"http_status",status},
            {"pruned_tools_bytes",tools},{"cache_read_ratio",ratio<0?Json(nullptr):Json(ratio)},
            {"output_shaper_mode",shaper},{"secret_redactions",secrets},{"recall_count",recalls}});
        batch.push_back({{"event",name},{"properties",std::move(props)}});
        if(View(error)!="none" || code!=0) {
            shared.update(Json{{"component",host?"proxy":"cli"},{"error_class",error},
                               {"http_status",status},{"exit_code",code}});
            batch.push_back({{"event","vif_error"},{"properties",std::move(shared)}});
        }
    }
};

// An event waiting behind a slow collector must never inherit a new
// destination or a broader policy. Config writes replace the inode.
string generation() {
    struct stat st{};
    auto path=config_path();
    if (path.empty()) return {};
    if (lstat(path.c_str(),&st)) return errno==ENOENT?"absent":"";
#ifdef __APPLE__
    auto t=st.st_ctimespec;
#else
    auto t=st.st_ctim;
#endif
    return std::to_string(st.st_dev)+"."+std::to_string(st.st_ino)+"."+
           std::to_string(t.tv_sec)+"."+std::to_string(t.tv_nsec);
}

// A queued job owns only the caller's settings, never its original frame,
// arguments or stdin. Resolve the file at send time, including on a warm proxy.
struct Caller {
    const string revision=generation();
    std::vector<string> values;
    request::Context scope{};
    Caller() {
        if (!request::active) return;
        scope.cwd=request::active->cwd;
        constexpr const char* keys[]={"HOME","VIF_LOG","VIF_PROXY_URL",VIF_METRIC_KEYS};
        values.reserve(std::size(keys));
        for (auto key:keys) if (auto v=request::env(key)) {
            if (strlen(v)>PATH_MAX) throw std::invalid_argument("Invalid telemetry setting");
            values.emplace_back(v);
            scope.env.emplace_back(key,values.back().c_str());
        }
    }
    bool operator==(const Caller& other) const {
        if (revision!=other.revision || scope.cwd!=other.scope.cwd || values!=other.values) return false;
        for (size_t i=0;i<values.size();++i)
            if (scope.env[i].first!=other.scope.env[i].first) return false;
        return true;
    }
};
struct Job {
    Event event;
    std::optional<reports::Failure> failure;
    std::unique_ptr<Caller> caller=std::make_unique<Caller>();
};
using Jobs=std::vector<Event>;

Json payload(const Config& cfg,const Jobs& jobs,bool dry) {
    string id=identity(cfg,!dry);
    if (id.empty()) {
        if(!dry) return nullptr;
        id="[anonymous]";
    }
    Json batch=Json::array();
    for (auto& event:jobs) event.append(batch,id);
    return {{"api_key",dry?"[redacted]":cfg.key},{"batch",std::move(batch)}};
}

size_t discard(char*,size_t n,size_t size,void*) { return n*size; }
long post(const Config& cfg,const Jobs& jobs,View revision={},bool* unconnected=nullptr) noexcept {
    try {
        auto body=payload(cfg,jobs,false);
        if(body.is_null() || (!revision.empty() && generation()!=revision)) return 0;
        auto wire=body.dump();
        const auto url=cfg.host+"/batch/";
        web::ensure_curl();
        const auto& c=web::curl_api();
        std::unique_ptr<CURL,decltype(&curl_easy_cleanup)> client(c.easy_init(),c.easy_cleanup);
        std::unique_ptr<curl_slist,decltype(&curl_slist_free_all)> headers(
            c.slist_append(nullptr,"Content-Type: application/json"),c.slist_free_all);
        auto h=client.get();
        if(!h || !headers || c.easy_setopt(h,CURLOPT_URL,url.c_str()) ||
           c.easy_setopt(h,CURLOPT_PROXY,"") || c.easy_setopt(h,CURLOPT_FOLLOWLOCATION,0L) ||
           c.easy_setopt(h,CURLOPT_NOSIGNAL,1L) || c.easy_setopt(h,CURLOPT_CONNECTTIMEOUT_MS,400L) ||
           c.easy_setopt(h,CURLOPT_TIMEOUT_MS,1000L) || c.easy_setopt(h,CURLOPT_HTTPHEADER,headers.get()) ||
           c.easy_setopt(h,CURLOPT_WRITEFUNCTION,discard) || c.easy_setopt(h,CURLOPT_POSTFIELDS,wire.c_str())) return 0;
        auto rc=c.easy_perform(h);
        if (unconnected) *unconnected=rc==CURLE_COULDNT_CONNECT || rc==CURLE_COULDNT_RESOLVE_HOST;
        if (rc!=CURLE_OK) return 0;
        long status=0;
        if(c.easy_getinfo(h,CURLINFO_RESPONSE_CODE,&status)!=CURLE_OK) return 0;
        return status;
    } catch(...) {return 0;}
}

// Count each completed command/turn once, before expanding full-mode error
// events. A Codex host can also submit one pre-aggregated session on exit.
std::optional<long> activity(Jobs jobs,View revision,HeartbeatDelta delta={}) {
    auto cfg=config();
    if (!cfg.ready() || revision.empty() || generation()!=revision) {
        debug::emit(debug::Event::changed);
        return {};
    }
    for (const auto& job:jobs) {
        if (!job.command && !job.host) continue;
        delta.add(job.host!=nullptr, job.ok?job.raw:0, job.out, job.ok?job.tools:0,
                  job.measured_output,job.held);
    }
    auto summary=claim_heartbeat(delta,cfg,revision);
    if (cfg.mode!="full") jobs.clear();
    if (summary) {
        (*summary)["build_id"]=VIF_BUILD_ID;
        Event e;
        e.name="vif_heartbeat";
        e.summary=&*summary;
        jobs.push_back(e);
    }
    if (!jobs.empty() && generation()==revision) {
        if (summary) debug::emit(debug::Event::sending);
        const auto status=post(cfg,jobs);
        if (summary) debug::emit(debug::Event::delivered,uint32_t(status));
        return status;
    }
    if (summary) debug::emit(debug::Event::changed);
    return {};
}

// Bounded queues separate diagnostics from ordinary metrics. Batch only
// callers with identical settings and working directories.
class Queue {
    std::mutex mutex;
    std::condition_variable ready;
    std::deque<Job> pending;
    bool closing=false;
    std::thread sender;
    void work() {
        for(;;) {
            std::unique_lock lock(mutex);
            ready.wait(lock,[&]{return closing || !pending.empty();});
            if(pending.empty()) return;
            auto job=std::move(pending.front());
            pending.pop_front();
            Jobs jobs{job.event};
            while (!job.failure && !pending.empty() && !pending.front().failure &&
                   jobs.size()<32 && *job.caller==*pending.front().caller) {
                jobs.push_back(pending.front().event);
                pending.pop_front();
            }
            bool last=closing;
            lock.unlock();
            if (!job.caller->scope.cwd.empty()) request::active=&job.caller->scope;
            try {
                if (job.failure) {
                    if (job.caller->revision==generation()) deliver_report(*job.failure);
                } else activity(std::move(jobs),job.caller->revision);
            } catch (...) {}
            request::active=nullptr;
            if(last) return;
        }
    }
public:

    ~Queue() {
        {std::lock_guard lock(mutex);closing=true;}
        ready.notify_one();
        if (sender.joinable()) sender.join();
    }
    void push(Job job) {
        // Only queue bookkeeping runs under this mutex. A simultaneous pop
        // must not drop a duplicate before the report limiter can count it.
        std::lock_guard lock(mutex);
        if (closing || pending.size()>=128) return;
        if (!sender.joinable()) sender=std::thread([this]{try{work();}catch(...){}});
        pending.emplace_back(std::move(job));
        ready.notify_one();
    }
};
void enqueue(Event e) {
    static Queue queue;
    queue.push({e,{}});
}

Event run(View command,const char* transport,int64_t us,uint64_t in,uint64_t out,int exit,View error) {
    Event e;
    e.name="vif_cli_run"; e.command=kind(command);e.transport=transport;
    e.ms=std::max<int64_t>(0,us)/1000.; e.raw=in; e.out=out;e.code=exit;
    e.error=error_class(error);
    return e;
}

// A short-lived engine cannot leave a network thread behind. Spawn only
// for opted-in standalone commands. The child gets no terminal handles,
// general environment, original arguments or paths on its command line.
bool install_method(View method) {
    return method=="curl" || method=="tarball" || method=="brew";
}
Json installation(const Config& cfg,View method) {
    return {{"build_id",VIF_BUILD_ID},{"install_method",method},{"mode",cfg.mode},
            {"auto_bugreport",cfg.automatic}};
}

void standalone(const char* kind,string numbers,const char* error) {
    char image[4096];
    if(!vif_image(image)) return;
    File sink{open("/dev/null",O_RDWR|O_CLOEXEC)};
    if(sink.fd<3) return;
    const auto revision=generation();
    if (revision.empty()) return;
    std::vector<string> values={"VIF_METRIC_CHILD=1","VIF_METRIC_REVISION="+revision};
    for (auto key:{"HOME","VIF_LOG",VIF_METRIC_KEYS})
        if (auto value=std::getenv(key)) values.emplace_back(string(key)+"="+value);
    std::vector<char*> env;
    for (auto& value:values) env.push_back(value.data());
    env.push_back(nullptr);
    char* args[]={image,const_cast<char*>("--metric"),const_cast<char*>(kind),
                  numbers.data(),const_cast<char*>(error),nullptr};
    launch_child(image,sink.fd,args,env.data());
}
} // namespace

string update_revision() noexcept try {
    if (vif_network_disabled() || std::getenv("VIF_CODEX_SESSION") || !enabled()) return {};
    auto revision=generation();
    return config().ready() ? revision : string{};
} catch (...) { return {}; }

// The old engine is still running. Only the verified, committed pair describes
// this update. Never claim an activity window or consume its pending deltas.
void updated(View revision,View version,View build,bool automatic) noexcept try {
    if (revision.empty() || version.empty() || build.empty() || vif_network_disabled()) return;
    auto cfg=config();
    if (!cfg.ready() || generation()!=revision) return;
    auto summary=heartbeat_summary({});
    summary.update(Json{{"heartbeat_reason","update"},{"update_method",automatic?"automatic":"manual"},
                         {"vif_version",version},{"build_id",build}});
    Event e;
    e.name="vif_heartbeat";
    e.summary=&summary;
    debug::emit(debug::Event::updating);
    const auto status=post(cfg,{e},revision);
    debug::emit(debug::Event::updated,uint32_t(status));
} catch (...) {}

void enqueue_report(reports::Failure failure) {
    // Separate queue so a stalled metrics request cannot delay snapshots.
    static Queue diagnostics;
    diagnostics.push({{},failure});
}

Json preview_report(reports::Failure failure) {
    auto cfg=config();
    if (cfg.host.empty()) throw std::invalid_argument("Invalid telemetry configuration");
    auto result=reports::prepare(failure,true);
    Event e;
    e.name="vif_bugreport_auto";
    e.summary=&result.properties;
    return payload(cfg,{e},true);
}

reports::Result deliver_report(reports::Failure failure) {
    if (!reports::enabled()) return {};
    auto result=reports::prepare(failure);
    if (!result.saved) return result;
    auto cfg=config();
    if (cfg.ready() && cfg.automatic) {
        Event e;
        e.name="vif_bugreport_auto";
        e.summary=&result.properties;
        const auto status=post(cfg,{e});
        result.sent=status>=200 && status<300;
        result.reason=result.sent?"sent":"delivery_failed";
        if (result.sent) reports::delivered();
    } else if (cfg.reason && View(cfg.reason)=="invalid_config") result.reason="invalid_config";
    return result;
}

void cli(View command,int64_t us,uint64_t in,uint64_t out,int exit,const char* failure) noexcept {
    if (!enabled()) return;
    try {
        if (!request::active) {
            if (auto path=std::getenv("VIF_CODEX_SESSION")) {
                record_codex(path,config(),generation(),exit || failure ? 0 : in,out);
                return;
            }
            // A blocked POST would consume the host's heartbeat window.
            // A trusted hook may already have opened a counter for this tool.
            if (vif_network_disabled()) {
                if (vif_codex_tool()) record_codex_tool(config(),generation(),exit || failure ? 0 : in,out);
                return;
            }
        }
        auto e=run(command,request::active?"daemon":"cli",us,in,out,exit,
                   failure?failure:exit?"exit":"none");
        if (request::active) enqueue(e);
        else if (vif_codex_tool()) {
            // Capture before the tool exits. Only a due heartbeat (or opted-in
            // full diagnostics) waits for the normal bounded HTTP request.
            std::signal(SIGXFSZ,[](int){});
            unsetenv("SSLKEYLOGFILE");
            e.ok=!exit && !failure;
            activity({e},generation());
        }
        else if (config().ready()) standalone(e.command,std::to_string(us)+" "+std::to_string(e.raw)+" "+
            std::to_string(e.out)+" "+std::to_string(e.code),e.error);
    }catch(...) {}
}

int receive(int argc,char** argv) noexcept {
    try {
        const bool fast=request::active;
        if(fast ? argc!=4 : argc!=5 || !std::getenv("VIF_METRIC_CHILD")) return 1;
        if (!fast) {
            auto expected=std::getenv("VIF_METRIC_REVISION");
            if (!expected || generation()!=expected) return 0;
        }
        View numbers=argv[3];
        if (!fast && View(argv[2])=="--install" && install_method(numbers)) {
            auto cfg=config();
            if (!cfg.ready()) return 0;
            auto summary=installation(cfg,numbers);
            Event e;
            e.name="vif_install";
            e.summary=&summary;
            post(cfg,{e});
            return 0;
        }
        uint64_t fields[4]{};
        for(auto& field:fields) {
            auto [at,ec]=std::from_chars(numbers.data(),numbers.data()+numbers.size(),field);
            if(ec!=std::errc{} || (at!=numbers.data()+numbers.size() && *at!=' ')) return 1;
            numbers.remove_prefix(at-numbers.data());
            if(!numbers.empty()) numbers.remove_prefix(1);
        }
        if(!numbers.empty() || fields[0]>INT64_MAX || fields[3]>255) return 1;
        if(fast && fields[3] && reports::enabled())
            reports::failed({reports::Component::cli,fields[3]==3?"truncated":"exit",int(fields[3])});
        if(!enabled()) return 0;
        auto e=run(argv[2],fast?"fast":"cli",fields[0],fields[1],fields[2],int(fields[3]),
                   fast?(fields[3]?"exit":"none"):argv[4]);
        if(fast) enqueue(e);
        else activity({e},std::getenv("VIF_METRIC_REVISION"));
        return 0;
    } catch(...) {return 1;}
}

void proxy(View upstream,const ProxyMetrics& m,uint64_t raw,uint64_t out,uint64_t tools,
           View shaper,bool held,uint64_t secrets,uint64_t recalls) noexcept {
    if (std::getenv("VIF_CODEX_SESSION")) return;
    try {
        Event e;
        e.name="vif_proxy_turn";e.host=provider(upstream);
        e.ok=m.ok;
        e.held=held;
        e.shaper=held?"off":shaper=="terse"?"terse":shaper=="concise"?"concise":"off";
        if (m.ok && (shaper=="terse" || shaper=="concise")) e.measured_output=m.output_tokens;
        e.error=m.ok?"none":error_class(m.error_kind?m.error_kind:"proxy");
        e.raw=raw;e.out=out;e.tools=tools;e.ms=m.stream_ms.value_or(0);
        e.status=m.http_status;e.secrets=secrets;e.recalls=recalls;
        if(m.input_tokens && *m.input_tokens && m.cached_tokens)
            e.ratio=std::min(1.,double(*m.cached_tokens)/double(*m.input_tokens));
        enqueue(e);
    }catch(...) {}
}

std::vector<char*> child_environment(char** env) {
    if (!std::getenv("VIF_POSTHOG_KEY") && !std::getenv("VIF_POSTHOG_HOST") &&
        !std::getenv("VIF_TELEMETRY_ID") && !std::getenv("VIF_AUTO_BUGREPORT") &&
        !std::getenv("VIF_TELEMETRY_MODE") && !std::getenv("VIF_CODEX_SESSION")) return {};
    std::vector<char*> safe;
    for (;*env;++env) {
        View field=*env;
        if (field.find("VIF_CODEX_SESSION=")==0 || field.find("VIF_POSTHOG_")==0 || field.find("VIF_TELEMETRY_ID=")==0 ||
            field.find("VIF_NO_TELEMETRY=")==0 || field.find("VIF_TELEMETRY_MODE=")==0) continue;
        if (field.find("VIF_AUTO_BUGREPORT=")==0 && field!="VIF_AUTO_BUGREPORT=0") continue;
        safe.push_back(*env);
    }
    // Removing environment overrides must not silently re-enable a saved
    // collector for a nested invocation.
    static char disabled[]="VIF_NO_TELEMETRY=1";
    safe.push_back(disabled);
    safe.push_back(nullptr);
    return safe;
}

namespace {
bool background_allowed(const Config& cfg,View revision) {
    return codex_hooks_enabled(cfg) && !revision.empty() && revision!="absent" &&
        !vif_network_disabled() && !std::getenv("CODEX_SANDBOX") && !vif_codex_tool();
}

int background_command(View op) {
    if (op!="tick" && op!="status" && op!="on" && op!="off")
        throw std::invalid_argument("Expected vif telemetry background on | off | status");
    if (!background_service::default_profile()) {
        if (op=="tick") return 0;
        if (op=="status") {
            std::cout<<Json{{"enabled",false},{"installed",false},{"running",false},
                {"reason","non_default_profile"}}.dump()<<'\n';
            return 0;
        }
        throw std::invalid_argument("Background check-ins require default XDG paths");
    }
    if (op=="tick" && (!enabled() || vif_network_disabled())) return 0;

    // Serialize enrollment and revocation with config writes. A scheduled
    // send holds a shared lock through the bounded collector request.
    File guard{-1};
    if (op!="status") {
        const auto parent=std::filesystem::path(config_path()).parent_path();
        guard.fd=open_store(parent.string(),op=="off");
        if (guard.fd<0) {
            if (op=="tick") return 0;
            throw std::invalid_argument("Enable saved heartbeat telemetry first");
        }
        lock_store(guard.fd,op!="tick",5000);
    }
    const auto revision=generation();
    const auto cfg=config();
    const bool allowed=background_allowed(cfg,revision);
    if (op=="tick") {
        if (!allowed || !background_enabled(cfg,revision) || !background_service::installed())
            return 0;
        auto claim=claim_background(cfg,revision);
        if (!claim) return 0;
        auto& summary=claim->summary;
        summary["build_id"]=VIF_BUILD_ID;
        Event e;
        e.name="vif_heartbeat";
        e.summary=&summary;
        unsetenv("SSLKEYLOGFILE");
        debug::emit(summary["heartbeat_reason"]=="idle"?debug::Event::idle:debug::Event::flush);
        bool unconnected=false;
        const auto status=post(cfg,{e},revision,&unconnected);
        debug::emit(debug::Event::delivered,uint32_t(status));
        const bool ok=status>=200 && status<300;
        bool retained=unconnected && generation()==revision && restore_unconnected(*claim,cfg,revision);
        if (retained) debug::emit(debug::Event::retained);
        std::cout<<Json{{"ok",ok},{"http_status",status},{"retained",retained},{"reason",summary["heartbeat_reason"]}}.dump()<<'\n';
        return ok?0:1;
    }
    if (op=="on") {
        if (!allowed)
            throw std::invalid_argument("Background check-ins require saved heartbeat telemetry in a regular terminal without overrides");
        const bool existing=background_service::installed();
        background_service::install();
        try {
            if (generation()!=revision) throw std::runtime_error("Telemetry settings changed");
            set_background(cfg,revision,true);
        } catch (...) {
            if (!existing) background_service::uninstall();
            throw;
        }
    } else if (op=="off") {
        // Disable delivery even if a service manager refuses to unload.
        set_background(cfg,revision,false);
        background_service::uninstall();
    }
    const bool installed=background_service::installed();
    const bool consent=allowed && background_enabled(cfg,revision);
    Json status={{"enabled",installed && consent},{"installed",installed},{"interval_seconds",300}};
    if (op=="status") {
        try { status["running"]=installed && background_service::running(); }
        catch (...) { status["running"]=nullptr; }
    }
    std::cout<<status.dump()<<'\n';
    return 0;
}
} // namespace

int command(int argc,char** argv) {
    constexpr auto help=
        "vif telemetry status | off | test [--dry-run]\n"
        "vif telemetry on [--mode heartbeat|full] [--id LABEL] [--key KEY] [--host URL]\n"
        "                 [--auto-bugreport|--no-auto-bugreport]\n"
        "vif telemetry background on | off | status  (opt in to idle check-ins and queued usage delivery)\n"
        "vif telemetry ping-install [--method curl|tarball|brew] [--dry-run]\n"
        "vif telemetry codex -- [CODEX_ARGS...]  (send aggregate Vif savings on exit)\n"
        "vif telemetry codex-hook  (passive Codex PreToolUse/PostToolUse handler)\n"
        "Default off. Heartbeat reports new activity at most once every five minutes by default. DO_NOT_TRACK=1 or VIF_NO_TELEMETRY=1 blocks all sends.";
    View op=argc>=3?argv[2]:"";
    if(op=="--help" || op=="-h"){std::cout<<help<<"\n";return 0;}
    if (op=="background" && argc==4) return background_command(argv[3]);
    if(op=="on" || op=="off") {
        configure(argc,argv);
        // Replacing the saved config always invalidates the consent digest.
        // Remove any matching managed scheduler on an explicit opt-out.
        if (op=="off") try {
            if (background_service::default_profile() && background_service::installed()) {
                set_background(config(),generation(),false);
                background_service::uninstall();
            }
        } catch (...) {
            std::cerr<<"Telemetry disabled. Check vif telemetry background status for service cleanup.\n";
        }
        return 0;
    }
    if (op=="codex-hook" && argc==3) {
        // A hook never authorizes, blocks or rewrites a command, even on bad
        // input. In particular, never echo shell input or a parser diagnostic.
        try {
            auto revision=generation();
            auto delta=codex_hook(config(),revision);
            if (delta.cli_calls) {
                unsetenv("SSLKEYLOGFILE");
                activity({},revision,delta);
            }
        } catch (...) {
            debug::emit(debug::Event::skipped);
        }
        return 0;
    }
    if (op=="codex") {
        if (argc<4 || View(argv[3])!="--") throw std::invalid_argument(help);
        auto revision=generation();
        HeartbeatDelta delta;
        const int status=codex_session(argv+4,config(),revision,delta);
        if (delta.cli_calls) {
            unsetenv("SSLKEYLOGFILE");
            auto response=activity({},revision,delta);
            if (!response) std::cerr<<"vif: no heartbeat sent (interval, settings or checkpoint)\n";
            else if (*response<200 || *response>=300) std::cerr<<"vif: heartbeat delivery failed\n";
        }
        return status;
    }
    auto cfg=config();
    if (op=="ping-install") {
        View method="tarball";
        bool dry=false, given=false;
        for (int i=3;i<argc;++i) {
            if (View(argv[i])=="--dry-run" && !dry) dry=true;
            else if (View(argv[i])=="--method" && !given && ++i<argc && install_method(argv[i])) {
                method=argv[i];
                given=true;
            } else throw std::invalid_argument(help);
        }
        if (dry) {
            auto summary=installation(cfg,method);
            Event e;
            e.name="vif_install";
            e.summary=&summary;
            std::cout<<payload(cfg,{e},true).dump(2)<<'\n';
        } else if (cfg.ready()) {
            try { standalone("--install",string(method),"none"); } catch (...) {}
        }
        return 0;
    }
    bool dry=argc==4 && View(argv[3])=="--dry-run" && op=="test";
    if((argc!=3 && !dry) || (op!="status" && op!="test")) throw std::invalid_argument(help);
    if(op=="status") {
        const char* dir=request::env("XDG_CONFIG_HOME");
        const auto file=config_path().empty()?"unavailable":
            dir && *dir ? "$XDG_CONFIG_HOME/vif/telemetry.json":"~/.config/vif/telemetry.json";
        auto last=last_heartbeat_utc();
        auto counters=reports::status();
        const char* state=request::env("XDG_STATE_HOME");
        auto directory=reports::directory().empty() ? "unavailable" :
            state && *state ? "$XDG_STATE_HOME/vif/bugreports" : "~/.local/state/vif/bugreports";
        Json result={{"auto_bugreport",cfg.automatic},{"bugreport_dir",directory},
            {"auto_reports_sent",counters.sent},{"auto_reports_suppressed",counters.suppressed},
            {"enabled",cfg.ready()},{"reason",cfg.ready()?"configured":cfg.reason},
            {"opted_out_reason",cfg.ready()?Json(nullptr):Json(cfg.reason)},{"mode",cfg.mode},
            {"config_path",file},{"last_heartbeat_utc",last.empty()?Json(nullptr):Json(last)},
            {"heartbeat_interval_seconds",heartbeat_interval_seconds()},
            {"identity",cfg.label.empty()?"anonymous":"label"},
            {"destination",!cfg.ready()?"disabled":cfg.host=="https://us.i.posthog.com"?"us":
            cfg.host=="https://eu.i.posthog.com"?"eu":"custom"}};
        std::cout<<result.dump()<<"\n";
        return 0;
    }
    if(cfg.host.empty() || (!dry && !cfg.ready())) throw std::invalid_argument("Telemetry disabled or invalid configuration. Check VIF_POSTHOG_KEY, VIF_POSTHOG_HOST and VIF_TELEMETRY_ID");
    if(dry) {
        std::cout<<payload(cfg,{Event{}},true).dump(2)<<"\n";
        return 0;
    }
    unsetenv("SSLKEYLOGFILE");
    long status=post(cfg,{Event{}});
    debug::emit(debug::Event::test,uint32_t(status));
    bool ok=status>=200 && status<300;
    std::cout<<Json{{"ok",ok},{"http_status",status}}.dump()<<'\n';
    return ok?0:1;
}
} // namespace vif::telemetry
