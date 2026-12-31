#include "telemetry_settings.hpp"
#include "telemetry_store.hpp"
#include "telemetry.hpp"
#include <charconv>
#include <limits.h>
#include <unistd.h>

namespace vif::telemetry {
namespace {
using std::string;
using View=std::string_view;

bool letter(char c) {return (c>='a' && c<='z') || (c>='A' && c<='Z');}
bool digit(char c) {return c>='0' && c<='9';}

// The collector is an origin, never a general URL. No userinfo, query,
// fragments, redirects, proxy environment, cookies or response logging.
bool origin(string& value) {
    if (value.empty()) value="https://us.i.posthog.com";
    if (value.back()=='/') value.pop_back();
    View s=value;
    const bool tls=s.substr(0,8)=="https://";
    if (!tls && s.substr(0,7)!="http://") return false;
    s.remove_prefix(tls?8:7);
    auto end=s.find(':');
    const auto host=s.substr(0,end);
    if (host.empty() || host.size()>253 || host.front()=='.' || host.back()=='.' ||
        host.find("..")!=View::npos) return false;
    for (char c:host) if (!letter(c) && !digit(c) && c!='.' && c!='-') return false;
    if (end!=View::npos) {
        s.remove_prefix(end+1);
        unsigned port=0;
        auto [at,ec]=std::from_chars(s.data(),s.data()+s.size(),port);
        if (ec!=std::errc{} || at!=s.data()+s.size() || port==0 || port>65535) return false;
    }
    if (!tls && host=="localhost") {value.replace(7,9,"127.0.0.1");return true;}
    return tls || host=="127.0.0.1";
}

const char* denied() {
    auto set=[](const char* key) {
        auto value=request::env(key);
        return value && View(value)=="1";
    };
    if (set("DO_NOT_TRACK")) return "do_not_track";
    if (set("VIF_NO_TELEMETRY")) return "env_disabled";
    return nullptr;
}

// The original six-field VIF1 SDK frames can't convey DNT or config overrides.
// Keep them outside telemetry even when HOME points at an opted-in user.
bool scoped() {
    return (!request::active || request::active->socket>=0) && geteuid()==getuid() && getegid()==getgid();
}
bool valid(Config& c) {
    if (c.mode!="heartbeat" && c.mode!="full") return false;
    if (!c.key.empty()) {
        if (c.key.size()<8 || c.key.size()>128 || c.key.compare(0,4,"phc_")) return false;
        for (char ch:c.key) if (!letter(ch) && !digit(ch) && ch!='_' && ch!='-') return false;
    }
    if (c.label.size()>32 || c.host.size()>300 || c.home.size()>PATH_MAX) return false;
    if (!c.label.empty()) {
        if (c.label.front()<'a' || c.label.front()>'z' || !c.label.compare(0,3,"sk-") ||
            !c.label.compare(0,3,"xox")) return false;
        for (char ch:c.label) if ((ch<'a'||ch>'z') && !digit(ch) && ch!='-') return false;
    }
    return origin(c.host);
}
Config decode(const Json& doc,bool overlay) {
    auto value=[&](const char* key,const char* env,const char* fallback="")->string {
        if (overlay) if (auto v=request::env(env)) return v;
        return doc.value(key,string(fallback));
    };
    Config c;
    c.automatic=doc.value("auto_bugreport",false);
    if (overlay) {
        if (auto home=request::env("HOME")) c.home=home;
        if (auto auto_env=request::env("VIF_AUTO_BUGREPORT")) c.automatic=View(auto_env)=="1";
    }
    c.mode=value("mode","VIF_TELEMETRY_MODE","heartbeat");
    c.key=value("posthog_key","VIF_POSTHOG_KEY");
    c.host=value("posthog_host","VIF_POSTHOG_HOST");
    c.label=value("telemetry_id","VIF_TELEMETRY_ID");
    if (overlay && c.label.empty() && !c.key.empty()) {
        const std::filesystem::path home(c.home);
        if (!home.is_absolute() || home.lexically_normal()=="/")
            throw std::invalid_argument("Invalid telemetry home");
        for (const auto& part:home) if (part=="..") throw std::invalid_argument("Invalid telemetry home");
    }
    if (!valid(c)) throw std::invalid_argument("Invalid telemetry key, mode, label or endpoint");
    const char* key=overlay?request::env("VIF_POSTHOG_KEY"):nullptr;
    if (key && !*key) c.reason="no_key";
    else if (!key && !doc.value("enabled",false)) c.reason=doc.contains("enabled")?"config_disabled":"no_key";
    else if (!c.key.empty()) c.reason=nullptr;
    return c;
}
} // namespace

Config config() noexcept {
    Config c;
    if (!scoped()) return c;
    try {
        c=decode(read_config(),true);
    } catch (...) {
        c.reason="invalid_config";
        auto v=request::env("VIF_AUTO_BUGREPORT");
        c.automatic=v && std::string_view(v)=="1";
    }
    if (auto why=denied()) c.reason=why;
    return c;
}

// An existence check avoids parsing a settings file on every successful
// request. The sender checks the effective policy again before dispatch.
bool enabled() noexcept try {
    if (!scoped() || denied()) return false;
    if (auto v=request::env("VIF_POSTHOG_KEY")) return *v;
    return access(config_path().c_str(),F_OK)==0;
} catch (...) { return false; }

void configure(int argc,char** argv) {
    const bool on=std::string_view(argv[2])=="on";
    Json changes={{"enabled",on}};
    if (!on && argc!=3) throw std::invalid_argument("Expected vif telemetry off");
    for (int i=3;i<argc;++i) {
        std::string_view option=argv[i];
        const char* field=option=="--key"?"posthog_key":option=="--host"?"posthog_host":
            option=="--id"?"telemetry_id":option=="--mode"?"mode":
            (option=="--auto-bugreport" || option=="--no-auto-bugreport")?"auto_bugreport":nullptr;
        if (!field || changes.contains(field)) throw std::invalid_argument("Unknown or repeated telemetry option");
        if (std::string_view(field)=="auto_bugreport") changes[field]=option=="--auto-bugreport";
        else if (++i==argc || !*argv[i] || std::string_view(argv[i]).substr(0,2)=="--")
            throw std::invalid_argument("Missing telemetry option value");
        else changes[field]=argv[i];
    }
    if (on) {
        if (!changes.contains("posthog_key"))
            if (auto key=request::env("VIF_POSTHOG_KEY");key && *key) changes["posthog_key"]=key;
        // Keep an environment-provided capture key paired with its collector.
        if (!changes.contains("posthog_host"))
            if (auto host=request::env("VIF_POSTHOG_HOST");host && *host) changes["posthog_host"]=host;
    }
    update_config(changes,[](const Json& doc){
        if (doc.at("enabled")==true && !decode(doc,false).ready())
            throw std::invalid_argument("Set VIF_POSTHOG_KEY or supply --key to enable telemetry");
    });
    auto c=config();
    std::cout<<"Telemetry "<<(c.ready()?"enabled":"disabled");
    if (c.ready()) std::cout<<" ("<<c.mode<<")";
    if (on && !c.ready()) std::cout<<" ("<<c.reason<<")";
    if (!on && c.ready()) std::cout<<". Unset VIF_POSTHOG_KEY or set VIF_NO_TELEMETRY=1 to override the environment";
    std::cout<<'\n';
}
} // namespace vif::telemetry

namespace vif::reports {
bool enabled() noexcept {
    if (request::active && request::active->socket<0) return false;
    if (auto v=request::env("VIF_AUTO_BUGREPORT")) return std::string_view(v)=="1";
    return telemetry::config().automatic;
}
} // namespace vif::reports
