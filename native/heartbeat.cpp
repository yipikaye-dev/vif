#include "heartbeat.hpp"
#include "debug_watch.hpp"
#include "doctor.hpp"
#include "proxy_store.hpp"
#include "resident.hpp"
#include "telemetry_settings.hpp"
#include "telemetry_store.hpp"
#include <charconv>
#include <chrono>
#include <cstdio>
#include <ctime>
#include <cstring>

namespace vif::telemetry {
namespace {
using std::string;
using local::Descriptor;
constexpr auto marker = "heartbeat-state.json";

Descriptor state_directory(bool create) {
    const auto* state = request::env("XDG_STATE_HOME");
    const bool xdg = state && *state;
    const auto* base = xdg ? state : request::env("HOME");
    if (!base || base[0] != '/' || !base[1]) throw std::invalid_argument("Missing state directory");
    return Descriptor(open_store(string(base) + (xdg ? "/vif" : "/.local/state/vif"), create));
}

// The marker is atomically replaced. A stable sibling lock also keeps fsync
// out of the directory lock used by latency-sensitive usage log writers.
Descriptor checkpoint_lock(int dir,bool writing) {
    const int flags=(writing?O_RDWR:O_RDONLY)|O_CLOEXEC|O_NONBLOCK|O_NOFOLLOW;
    constexpr auto name=".heartbeat.lock";
    int fd=openat(dir,name,flags);
    if (writing && fd<0 && errno==ENOENT) {
        // On Darwin even racing O_CREAT opens can return ENOENT. Serialize
        // first creation only, releasing the directory before taking this lock.
        Descriptor guard(openat(dir,".",O_RDONLY|O_CLOEXEC|O_DIRECTORY));
        lock_store(guard.get(),true);
        fd=openat(dir,name,flags|O_CREAT,0600);
    }
    Descriptor lock(fd);
    struct stat st{};
    if (fstat(lock.get(),&st) || !S_ISREG(st.st_mode) || st.st_uid!=geteuid() ||
        st.st_nlink!=1 || (st.st_mode&07777)!=0600)
        throw std::invalid_argument("Unsafe heartbeat lock");
    // Bursts can queue behind dozens of durable renames on a slow disk.
    // Only background writers get a longer wait. Status stays bounded.
    if (writing) lock_store(lock.get(),true,5000);
    else lock_store(lock.get(),false);
    return lock;
}

void add_to(uint64_t& dest,uint64_t amount) {
    dest+=std::min(amount,UINT64_MAX-dest);
}

void combine(HeartbeatDelta& delta,const HeartbeatDelta& p) {
    add_to(delta.cli_calls,p.cli_calls);
    add_to(delta.proxy_calls,p.proxy_calls);
    add_to(delta.saved_bytes,p.saved_bytes);
    add_to(delta.shaped,p.shaped);
    add_to(delta.shaped_tokens,p.shaped_tokens);
    add_to(delta.held,p.held);
    add_to(delta.held_tokens,p.held_tokens);
}

// No log offsets to reset on rotation or migration. The first eligible
// event starts a fresh window, irrespective of old logs and daily markers.
struct Checkpoint {
    uint64_t last=0, pending_at=0;
    string scope;
    HeartbeatDelta pending;

    explicit Checkpoint(int dir) {
        const auto text=read_private(dir,marker,2048);
        if (text.empty()) return;
        const auto j=Json::parse(text);
        auto number=[&](const char* key) {
            const auto& v=j.at(key);
            if (!v.is_number_unsigned()) throw std::invalid_argument("Invalid heartbeat counter");
            return v.get<uint64_t>();
        };
        last=number("last_ts_ms");
        if (j.contains("pending_at_ms")) pending_at=number("pending_at_ms");
        scope=j.at("scope").get<string>();
        if (!last || last>253402300799999ULL || scope.size()!=64)
            throw std::invalid_argument("Invalid heartbeat checkpoint");
        pending={number("cli_calls"),number("proxy_calls"),number("saved_bytes"),
                 number("shaped"),number("shaped_tokens"),number("held"),number("held_tokens")};
    }

    void save(int dir) const {
        const auto& p=pending;
        Json j={{"last_ts_ms",last},{"scope",scope},{"cli_calls",p.cli_calls},
                {"proxy_calls",p.proxy_calls},{"saved_bytes",p.saved_bytes},{"shaped",p.shaped},
                {"shaped_tokens",p.shaped_tokens},{"held",p.held},{"held_tokens",p.held_tokens}};
        if (pending_at) j["pending_at_ms"]=pending_at;
        publish_private(dir,marker,j.dump()+"\n");
    }
};

uint64_t millis() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

string destination(const Config& cfg,std::string_view revision) {
    return proxy::digest(Json::array({revision,cfg.host,cfg.key,cfg.label}).dump());
}

// Keep the extra consent separate from telemetry.json. Writing the latter
// would change its generation and orphan activity queued before enrollment.
constexpr auto background_file="heartbeat-background.json";
struct Background {
    string scope;
    uint64_t idle=0, hook=0;

    explicit Background(int dir) {
        const auto text=read_private(dir,background_file,512);
        if (text.empty()) return;
        const auto j=Json::parse(text);
        if (!j.is_object() || j.size()!=3 || !j.at("scope").is_string() ||
            !j.at("idle").is_number_unsigned() || !j.at("hook").is_number_unsigned())
            throw std::invalid_argument("Invalid background telemetry state");
        scope=j.at("scope").get<string>();
        idle=j.at("idle").get<uint64_t>();
        hook=j.at("hook").get<uint64_t>();
        if (scope.size()!=64 || idle>253402300799999ULL || hook>253402300799999ULL)
            throw std::invalid_argument("Invalid background telemetry state");
    }

    void save(int dir) const {
        Json j={{"scope",scope},{"idle",idle},{"hook",hook}};
        publish_private(dir,background_file,j.dump()+"\n");
    }
};

uint64_t tokens(const HeartbeatDelta& p) {
    uint64_t total=p.saved_bytes/4;
    // Compare only successful, measured cohorts within this window. Integer
    // arithmetic floors the positive difference without floating-point drift.
    if (p.shaped && p.held) {
        const auto baseline=static_cast<__uint128_t>(p.held_tokens)*p.shaped/p.held;
        if (baseline>p.shaped_tokens)
            add_to(total,std::min<__uint128_t>(baseline-p.shaped_tokens,UINT64_MAX));
    }
    return total;
}
} // namespace

void HeartbeatDelta::add(bool proxy,uint64_t input,uint64_t output,uint64_t schema_savings,
                         std::optional<uint64_t> output_tokens,bool holdout) {
    ++(proxy ? proxy_calls : cli_calls);
    if (input>output) add_to(saved_bytes,input-output);
    add_to(saved_bytes,schema_savings);
    if (output_tokens) {
        ++(holdout ? held : shaped);
        add_to(holdout ? held_tokens : shaped_tokens,*output_tokens);
    }
}

uint32_t heartbeat_interval_seconds() noexcept {
    if (auto value=request::env("VIF_HEARTBEAT_INTERVAL_SECONDS")) {
        const auto end=value+std::strlen(value);
        uint32_t seconds=0;
        const auto [ptr,ec]=std::from_chars(value,end,seconds);
        if (ec==std::errc{} && ptr==end && seconds) return seconds;
    }
    return 300;
}

string last_heartbeat_utc() noexcept try {
    auto dir=state_directory(false);
    auto lock=checkpoint_lock(dir.get(),false);
    const auto ms=Checkpoint(dir.get()).last;
    if (!ms) return {};
    std::time_t seconds=ms/1000;
    std::tm t{};
    char text[32];
    if (!gmtime_r(&seconds,&t) || !std::strftime(text,sizeof text,"%Y-%m-%dT%H:%M:%S",&t)) return {};
    std::snprintf(text+19,sizeof text-19,".%03uZ",unsigned(ms%1000));
    return text;
} catch (...) { return {}; }

void set_background(const Config& cfg,std::string_view revision,bool enabled) {
    auto dir=state_directory(true);
    auto lock=checkpoint_lock(dir.get(),true);
    if (!enabled) {
        if (unlinkat(dir.get(),background_file,0) && errno!=ENOENT)
            throw std::runtime_error("Cannot remove background telemetry consent");
        return;
    }
    Background state(dir.get());
    const auto scope=destination(cfg,revision);
    if (state.scope==scope) return;
    state.scope=scope;
    state.idle=state.hook=0;
    state.save(dir.get());
}

bool background_enabled(const Config& cfg,std::string_view revision) noexcept try {
    if (!cfg.ready() || cfg.mode!="heartbeat" || revision.empty() || revision=="absent") return false;
    auto dir=state_directory(false);
    auto lock=checkpoint_lock(dir.get(),false);
    return Background(dir.get()).scope==destination(cfg,revision);
} catch (...) { return false; }

void observe_codex_hook(const Config& cfg,std::string_view revision) noexcept try {
    auto dir=state_directory(false);
    // Missing consent is expected. Avoid opening or creating the checkpoint
    // for passive hooks on an installation without background reporting.
    if (faccessat(dir.get(),background_file,F_OK,AT_SYMLINK_NOFOLLOW)) return;
    auto lock=checkpoint_lock(dir.get(),true);
    Background state(dir.get());
    if (state.scope!=destination(cfg,revision)) return;
    state.hook=millis();
    state.save(dir.get());
} catch (...) {} // Reporting must never interrupt an agent tool.

std::optional<BackgroundClaim> claim_background(const Config& cfg,std::string_view revision) {
    auto dir=state_directory(false);
    auto lock=checkpoint_lock(dir.get(),true);
    Background background(dir.get());
    const auto scope=destination(cfg,revision);
    if (background.scope!=scope) return {};
    Checkpoint state(dir.get());
    const auto now=millis(),interval=uint64_t(1000)*heartbeat_interval_seconds();
    const auto& p=state.pending;
    const bool flush=state.scope==scope && (p.cli_calls || p.proxy_calls || p.saved_bytes);
    // An OS timer can start a fraction of a second early. Allow a two-second
    // margin for empty check-ins only. Activity retains the strict throttle.
    const auto grace=!flush && interval>=300000 ? 2000u : 0u;
    if (state.last && now+grace<state.last+interval) return {};
    if (!flush && background.idle && now+grace<background.idle+interval) return {};
    BackgroundClaim claim;
    auto& result=claim.summary;
    result=heartbeat_summary(flush?p:HeartbeatDelta{});
    result["heartbeat_reason"]=flush?"flush":"idle";
    if (background.hook && background.hook<=now) result["last_codex_hook_at_ms"]=background.hook;
    if (flush) {
        claim.counters=p;
        claim.claimed_at=now;
        if (state.pending_at && state.pending_at<=now) {
            claim.activity_at=state.pending_at;
            result["last_activity_at_ms"]=state.pending_at;
        }
        state.pending={};
        state.pending_at=0;
        state.last=now;
        state.save(dir.get());
    } else {
        // An idle check-in never consumes the activity window or another
        // destination's pending counts. All timer invocations share this lock.
        background.idle=now;
        background.save(dir.get());
    }
    return claim;
}

// Only DNS and connection failures prove that no HTTP request was submitted.
// Never overwrite concurrent usage or restore into a new consent generation.
bool restore_unconnected(const BackgroundClaim& claim,const Config& cfg,std::string_view revision) {
    if (!claim.claimed_at) return false;
    auto dir=state_directory(false);
    auto lock=checkpoint_lock(dir.get(),true);
    Checkpoint state(dir.get());
    if (state.last!=claim.claimed_at || state.scope!=destination(cfg,revision) ||
        Background(dir.get()).scope!=state.scope) return false;
    combine(state.pending,claim.counters);
    state.pending_at=std::max(state.pending_at,claim.activity_at);
    state.save(dir.get());
    return true;
}

std::optional<Json> claim_heartbeat(HeartbeatDelta delta,const Config& cfg,
                                    std::string_view revision) noexcept try {
    if (!delta.cli_calls && !delta.proxy_calls && !delta.saved_bytes) return {};
    // Keep consent generations and destinations separate, but never reset
    // the per-install throttle when the user changes the collector or ID.
    const auto scope=destination(cfg,revision);
    uint64_t hook=0,activity=0;
    {
        auto dir=state_directory(true);
        auto lock=checkpoint_lock(dir.get(),true);
        Checkpoint state(dir.get());
        const auto now=millis();
        activity=delta.measured_at_ms ? std::min(delta.measured_at_ms,now) : now;
        if (state.scope==scope) {
            combine(delta,state.pending);
            if (state.pending_at<=now) activity=std::max(activity,state.pending_at);
        }
        state.scope=scope;
        const uint64_t due=state.last+1000ULL*heartbeat_interval_seconds();
        if (state.last && now<due) {
            state.pending=delta;
            state.pending_at=activity;
            state.save(dir.get());
            debug::emit(debug::Event::queued,uint32_t(std::min<uint64_t>(UINT32_MAX,(due-now+999)/1000)));
            return {};
        }
        // Claim before network I/O. A lost response must never replay a batch.
        state.last=now;
        state.pending={};
        state.pending_at=0;
        state.save(dir.get());
        try {
            Background background(dir.get());
            if (background.scope==scope) {
                if (background.hook<=now) hook=background.hook;
            } else activity=0;
        } catch (...) { activity=0; } // Ordinary reporting needs no background state.
    }
    auto result=heartbeat_summary(delta);
    if (hook) result["last_codex_hook_at_ms"]=hook;
    if (activity) result["last_activity_at_ms"]=activity;
    return result;
} catch (...) {
    debug::emit(debug::Event::checkpoint);
    return {};
}

Json heartbeat_summary(const HeartbeatDelta& delta) {
    auto installed=[](bool codex) {
        try { return route_hook_installed(codex); } catch (...) { return false; }
    };
    return Json{{"cli_calls_delta",delta.cli_calls},{"proxy_calls_delta",delta.proxy_calls},
                {"saved_bytes_delta",delta.saved_bytes},{"tokens_saved_delta",tokens(delta)},
                {"codex_hook_installed",installed(true)},{"claude_hook_installed",installed(false)}};
}
} // namespace vif::telemetry
