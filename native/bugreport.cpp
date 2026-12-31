#include "bugreport.hpp"
#include "doctor.hpp"
#include "error_class.hpp"
#include "request.hpp"
#include "usage.hpp"
#include <map>

namespace vif {
namespace {
using std::string;
using View = std::string_view;

const char* shell_kind() {
    const auto shell = request::env("SHELL");
    if (!shell || !*shell) return "unknown";
    View name(shell);
    name.remove_prefix(name.rfind('/') + 1);
    for (auto kind : {"sh","bash","zsh","fish","dash","ksh","tcsh","csh","nu","pwsh"})
        if (name == kind) return kind;
    return "other";
}

// Reuse doctor's native checks without spawning a command or serializing
// its human messages. Even a local proxy or a substitute launcher could
// supply arbitrary free text, paths or library names.
Json installation() {
    auto doctor = doctor_report();
    for (auto& check : doctor.at("checks")) {
        Json out = {{"name",check.at("name")},{"status",check.at("status")}};
        for (const char* key : {"bytes","files","directories","ping_us"})
            if (check.contains(key) && check[key].is_number_integer()) out[key] = check[key];
        if (check.contains("arch")) {
            // doctor derives these from the ELF / Mach-O header and parses
            // strictly numeric versions and lowercase hex build IDs.
            for (const char* key : {"arch","version","build_id"}) out[key] = check.at(key);
            auto& libraries = out["libraries"] = Json::array();
            for (const auto& lib : check.at("libraries")) {
                const char* name = "other";
                for (const char* known : {"libSystem.B.dylib","libc++.1.dylib","libc.so.6","libstdc++.so.6",
                                         "libgcc_s.so.1","libm.so.6","libpthread.so.0"})
                    if (lib == known) name = known;
                libraries.push_back(name);
            }
        }
        // proxy_health returns a projection of typed counters, switches,
        // version markers and the hard-coded output shaper vocabulary.
        if (check.contains("health")) out["health"] = check.at("health");
        check = std::move(out);
    }
    return doctor;
}

using Errors = std::multimap<uint64_t, Json>;

const char* collect_error(const Json& row, uint64_t ts, Errors& errors) {
    auto number = [&](const char* key, unsigned high) -> unsigned {
        auto i = row.find(key);
        return i != row.end() && i->is_number_unsigned() && *i <= high ? i->get<unsigned>() : 0;
    };
    auto code = number("exit_code",255), status = number("http_status",599);
    if (!code && status < 400 && !(row.contains("ok") && row["ok"] == false)) return nullptr;
    const auto* tool = row.contains("tool") ? usage::tool(row["tool"]) : "unknown";
    const auto* kind = code ? "exit" : "unknown";
    for (auto key : {"error_kind","error_class"}) {
        auto it = row.find(key);
        if (it != row.end() && it->is_string()) {
            kind = error_class(it->get_ref<const string&>());
            break;
        }
    }
    Json event = {{"ts_ms",ts},{"tool",tool},{"op",usage::operation(tool,row)},{"error_class",kind}};
    if (code) event["exit_code"] = code;
    if (status >= 100) event["http_status"] = status;
    for (auto key : {"elapsed_us","input_bytes","output_bytes","curl_code","retry_curl_code"})
        if (row.contains(key) && row[key].is_number_unsigned()) event[key] = row[key];
    errors.emplace(ts,std::move(event));
    if (errors.size() > 50) errors.erase(errors.begin());
    return kind;
}

// Count the rolling window independently of the local report's calendar
// days and its capped list of recent failures. No free text crosses here.
struct Window {
    uint64_t cli = 0, proxy = 0, errors = 0, input = 0, output = 0;
    std::map<string,uint64_t> classes;

    Json summary(const Json& doctor) const {
        size_t pass = 0;
        Json warned = Json::array(), failed = Json::array();
        for (const auto& check : doctor.at("checks")) {
            const auto& status = check.at("status");
            if (status == "PASS") ++pass;
            if (status != "WARN" && status != "FAIL") continue;
            const char* label = "other";
            for (const auto* name : {"vif","vifd","socket","codex.instructions","codex.hook",
                                     "claude.instructions","claude.hook","proxy","provider.config","blobs","usage"})
                if (check.at("name") == name) label = name;
            (status == "WARN" ? warned : failed).push_back(label);
        }
        return {{"doctor_summary",{{"pass",pass},{"warn",warned.size()},{"fail",failed.size()},
                                   {"warned",warned},{"failed",failed}}},
                {"stats_summary",{{"cli_calls",cli},{"proxy_calls",proxy},{"errors",errors},
                                  {"input_bytes",input},{"output_bytes",output}}},
                {"recent_error_counts",classes}};
    }
};

Json collect(size_t days, Window* window = nullptr) {
    using usage::Stats;
    Stats::Options options;
    options.by_cmd = options.recalls = options.secrets = options.json = true;
    options.days = days;
    const auto now = uint64_t(std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count());
    options.today = now / Stats::day_ms;
    Errors errors;
    usage::Tail<Stats> log;
    string path;
    if (const auto* custom = request::env("VIF_LOG"); custom && *custom) path = custom;
    else if (const auto* home = request::env("HOME"); home && *home) path = string(home)+"/.local/state/vif/usage.jsonl";
    if (!path.empty() && request::active) path = request::absolute(path).string();

    // Bound unattended scans just above the default 50 MiB rotation size.
    constexpr off_t auto_limit = 64 * 1024 * 1024;
    bool readable = !path.empty() && log.refresh(path,false,4096,[&](Stats& stats,const string& line) {
        auto row = Json::parse(line,nullptr,false);
        if (!row.contains("ts_ms") || !row["ts_ms"].is_number_unsigned()) return;
        auto ts = row["ts_ms"].get<uint64_t>(), day = ts / Stats::day_ms;
        if (day > options.today || options.today - day >= days) return;
        const auto* failure = collect_error(row,ts,errors);
        auto cli = stats.calls, proxy = stats.proxy.calls;
        stats.add_record(row,options);
        if (!window || ts > now || now - ts >= Stats::day_ms) return;
        if (failure) {
            ++window->errors;
            ++window->classes[failure];
        }
        // Only use validated usage rows accepted by the stats reader.
        if (stats.calls == cli && stats.proxy.calls == proxy) return;
        window->cli += stats.calls - cli;
        window->proxy += stats.proxy.calls - proxy;
        window->input += row.at("input_bytes").get<uint64_t>();
        window->output += row.at("output_bytes").get<uint64_t>();
    },nullptr,window ? auto_limit : 0);
    auto doctor = installation();
    // Tail treats an absent log as an empty snapshot so stats can start
    // before the first record. Distinguish it from an existing empty file.
    for (const auto& check : doctor.at("checks"))
        if (check.at("name") == "usage" && check.at("status") == "INFO") readable = false;
    Json report = {{"version",doctor.at("version")},{"build_id",doctor.at("build_id")},
#ifdef __APPLE__
                   {"os","macos"},
#else
                   {"os","linux"},
#endif
#if defined(__aarch64__)
                   {"arch","arm64"},
#else
                   {"arch","x86_64"},
#endif
                   {"shell",shell_kind()},{"days",days},{"stats",log.state.report(options)},
                   {"usage_readable",readable},{"recent_errors",Json::array()}};
    for (const auto& check : doctor.at("checks"))
        if (check.at("name") == "vif") report["launcher"] = check;
    report["doctor"] = std::move(doctor);
    for (auto it = errors.rbegin(); it != errors.rend(); ++it)
        report["recent_errors"].push_back(std::move(it->second));
    return report;
}

string serialize(const Json& report, bool compact) {
    auto body = report.dump(compact ? -1 : 2) + '\n';
    // Final independent check. Never try to repair serialized JSON by
    // substituting inside strings or field names.
    shield::Counts counts;
    if (!shield::Session{}.mask(body,"",counts).empty())
        throw std::runtime_error("Refusing to export unsafe diagnostics");
    return body;
}

void save(const char* path, View data) {
    int fd = open(path,O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,0600);
    if (fd < 0) throw std::runtime_error("Cannot create bug report. Choose a new file in a writable directory");
    while (!data.empty()) {
        auto n = write(fd,data.data(),data.size());
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        data.remove_prefix(size_t(n));
    }
    if (close(fd) || !data.empty()) {
        unlink(path);
        throw std::runtime_error("Cannot write bug report");
    }
}
} // namespace

AutoSnapshot auto_snapshot(const Json& trigger) {
    Window last_day;
    auto report = collect(7,&last_day);
    // Keep the trigger even if the user didn't enable local usage logging.
    report["trigger"] = trigger;
    return {serialize(report,true),last_day.summary(report.at("doctor"))};
}

int bugreport(int argc, char** argv) {
    constexpr auto help = "vif bugreport [--out PATH] [--json] [--days N]";
    size_t days = 7;
    const char* path = nullptr;
    bool compact = false;
    for (int i = 2; i < argc; ++i) {
        View arg = argv[i];
        if (arg == "--help" || arg == "-h") {
            std::cout << help << "\nvif bugreport --test-auto [--dry-run]\n"
                      << "Local diagnostics and up to 50 recent errors. Defaults to 7 UTC days.\n"
                      << "Print JSON or create a new private file with --out. --json also prints compact JSON.\n";
            return 0;
        }
        if (arg == "--json") compact = true;
        else if (arg == "--out" && !path && i+1 < argc && *argv[i+1] && argv[i+1][0]!='-') path = argv[++i];
        else if (arg == "--days" && i+1 < argc) {
            View n = argv[++i];
            auto [end,ec] = std::from_chars(n.data(),n.data()+n.size(),days);
            if (ec != std::errc{} || end != n.data()+n.size() || !days)
                throw std::invalid_argument("Expected a positive --days count");
        } else throw std::invalid_argument(help);
    }
    auto body = serialize(collect(days),compact);
    if (path) save(path,body);
    if (!path || compact) std::cout << body;
    return 0;
}
} // namespace vif
