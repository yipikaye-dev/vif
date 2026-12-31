#include "heartbeat.hpp"
#include "doctor.hpp"
#include "resident.hpp"
#include "telemetry_store.hpp"
#include "usage.hpp"
#include <ctime>

namespace vif::telemetry {
namespace {
using std::string;
using usage::Stats;
constexpr auto marker = "last-heartbeat";

local::Descriptor state_directory(bool create) {
    const auto* state = request::env("XDG_STATE_HOME");
    const bool xdg = state && *state;
    const auto* base = xdg ? state : request::env("HOME");
    if (!base || base[0] != '/' || !base[1]) throw std::invalid_argument("Missing state directory");
    return local::Descriptor(open_store(string(base) + (xdg ? "/vif" : "/.local/state/vif"), create));
}

string read_day(int dir) {
    auto day = read_private(dir,marker,11);
    if (day.empty()) return {};
    if (day.back() == '\n') day.pop_back();
    std::tm parsed{};
    if (day.size() != 10 || !strptime(day.c_str(),"%Y-%m-%d",&parsed) ||
        Stats::date(timegm(&parsed)/86400) != day)
        throw std::invalid_argument("Invalid heartbeat date");
    return day;
}
} // namespace

string last_heartbeat_utc() noexcept try {
    auto dir = state_directory(false);
    lock_store(dir.get(),false);
    return read_day(dir.get());
} catch (...) { return {}; }

bool claim_heartbeat() noexcept try {
    auto dir = state_directory(true);
    // Lock the directory, since publishing replaces the marker's inode.
    lock_store(dir.get(),true);
    const auto today = Stats::date(std::time(nullptr)/86400);
    if (today.empty() || today <= read_day(dir.get())) return false;
    publish_private(dir.get(),marker,today+"\n");
    return true;
} catch (...) { return false; }

Json heartbeat_properties() {
    using namespace std::chrono;
    const uint64_t now = duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
    string path;
    if (auto log = request::env("VIF_LOG"); log && *log) path = request::absolute(log).string();
    else if (auto home = request::env("HOME"); home && *home == '/') path = string(home)+"/.local/state/vif/usage.jsonl";

    // Reuse the stats reader's ownership checks and row validation. Never
    // serialize a log row, config contents, or user-controlled field names.
    usage::Tail<Stats> log;
    Stats::Options options;
    options.keep = 0;
    if (!path.empty()) log.refresh(path,false,4096,[&](Stats& stats,const string& line) {
        auto row = Json::parse(line,nullptr,false);
        auto ts = row.find("ts_ms");
        if (ts == row.end() || !ts->is_number_unsigned()) return;
        const auto when = ts->get<uint64_t>();
        if (when <= now && now-when < Stats::day_ms) stats.add_record(row,options);
    },nullptr,64 * 1024 * 1024);

    const auto& stats = log.state;
    const auto input = stats.input + stats.proxy.input;
    const auto output = stats.output + stats.proxy.output;
    auto installed = [](bool codex) {
        try { return route_hook_installed(codex); } catch (...) { return false; }
    };
    return {{"cli_calls_24h",stats.calls},{"proxy_calls_24h",stats.proxy.calls},
            {"saved_bytes_24h",input > output ? input-output : 0},
            {"codex_hook_installed",installed(true)},{"claude_hook_installed",installed(false)}};
}
} // namespace vif::telemetry
