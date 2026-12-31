#pragma once
#include "../vif.hpp"
#include "ab.hpp"
#include "request.hpp"
#include "log_file.h"
#include "shield.hpp"
#include "workflows.hpp"
#include <algorithm>
#include <array>
#include <cerrno>
#include <charconv>
#include <csignal>
#include <cstdlib>
#include <ctime>
#include <deque>
#include <fcntl.h>
#include <iomanip>
#include <iostream>
#include <map>
#include <poll.h>
#include <sstream>
#include <string_view>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace vif::usage {
using namespace std::chrono;
using std::string;
namespace fs = std::filesystem;

// Only fixed vocabulary can cross the logging boundary, even on invalid calls.
// The dashboard uses the same allowlist for untrusted or hand-edited logs.
inline const char* tool(const Json& name) {
    for (auto s : {"code_query","web_query","run_check","proxy","run","filter","bypass"}) if (name == s) return s;
    return "unknown";
}
inline const char* operation(std::string_view name, const Json& args) {
    if (name == "web_query") return "fetch";
    if (name == "run_check") return "check";
    if (name == "proxy") return "compress";
    auto op = args.find("op");
    if ((name == "run" || name == "filter" || name == "bypass") && op != args.end() && op->is_string()) {
        if (auto spec = workflow::lookup(op->get_ref<const string&>())) return spec->kind.data();
        for (auto s : {"git-status","git-log","git-diff","gh-pr-list","gh-pr-view","gh-pr-checks",
                       "gh-issue-list","gh-issue-view","docker-ps","docker-logs","kubectl-get",
                       "kubectl-logs","passthrough","declarative","tsc","eslint","ruff","mypy","cargo-check","cargo-clippy",
                       "pytest","go-test","jest","vitest","playwright"})
            if (*op == s) return s;
    }
    if (name == "code_query" && op != args.end())
        for (auto s : {"locate","pack","files","read","search","trace","aggregate","batch"})
            if (*op == s) return s;
    return "unknown";
}

struct Log {
    // Pin the directory, not the active file. MCP changes cwd after setup,
    // and a different process may rotate the log at any time.
    int fd = -1;
    string name;
    uint64_t cap = 0;

    explicit Log(const char* path, bool create = false) noexcept {
        if (!path || !*path) return;
        try {
            const fs::path target(path);
            auto parent = target.parent_path();
            name = target.filename().string();
            if (name.empty()) return;
            if (parent.empty()) parent = ".";
            else fs::create_directories(parent);
            fd = open(parent.c_str(), O_DIRECTORY | O_RDONLY | O_CLOEXEC);
            if (fd < 0) return;
            cap = vif_log_limit(request::env("VIF_LOG_MAX_BYTES"));
            std::signal(SIGXFSZ, [](int){});
            if (create) vif_log_row(fd, name.c_str(), cap, "", 0);
        } catch (...) {} // Telemetry must never interrupt the command.
    }
    void emit(const string& line) const noexcept {
        if (fd >= 0) vif_log_row(fd, name.c_str(), cap, line.data(), line.size());
    }
    ~Log() { if (fd >= 0) close(fd); }
    Log(const Log&) = delete;

    void append(steady_clock::time_point start, const Json& name, const Json& args,
                const Metrics& m, size_t output, int exit_code = 0) const noexcept {
        if (fd < 0) return;
        try {
            auto us = duration_cast<microseconds>(steady_clock::now() - start).count();
            auto ms = duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
            const char* label = tool(name);
            Json event = {{"ts_ms", ms}, {"tool", label}, {"op", operation(label, args)},
                          {"elapsed_us", us}, {"input_bytes", m.input_bytes}, {"output_bytes", output},
                          {"truncated", m.truncated}, {"cache_hit", m.cache_hit}, {"ok", !m.error_kind},
                          {"error_kind", m.error_kind ? Json(m.error_kind) : Json(nullptr)}};
            if (exit_code) event["exit_code"] = exit_code;
            auto line = event.dump() + '\n';
            emit(line);
        } catch (...) {}
    }
};

inline volatile std::sig_atomic_t stopped = 0;

// Measure the unstyled, fixed-vocabulary fields before adding terminal codes.
// Our only non-ASCII glyphs (rules, arrows, spinner) each occupy one column.
struct Frame {
    static constexpr auto bold = "\033[1m", dim = "\033[2m", cyan = "\033[36m",
                          green = "\033[32m", yellow = "\033[33m", red = "\033[31m";
    bool color, redraw;
    size_t width = 88, used = 0, height = SIZE_MAX, lines = 0;
    string text;
    Frame(bool color, bool redraw) : color(color), redraw(redraw) {
        struct winsize ws{};
        if (!request::active && ioctl(STDOUT_FILENO, TIOCGWINSZ, &ws) == 0) {
            if (ws.ws_col > 1) width = std::min<size_t>(160, ws.ws_col - redraw);
            if (redraw && ws.ws_row > 1) height = ws.ws_row - 1;
        } else if (auto columns = request::env("COLUMNS")) {
            std::string_view s(columns);
            size_t value = 0;
            auto [end, error] = std::from_chars(s.data(), s.data()+s.size(), value);
            if (error == std::errc{} && end == s.data()+s.size() && value >= 42)
                width = std::min<size_t>(160, value);
        }
    }
    void append(const Frame& section) {
        lines += section.lines;
        text += section.text;
    }
    void line() {
        ++lines;
        text += redraw ? "\033[K\n" : "\n";
        used = 0;
    }
    static size_t columns(const string& value) {
        return std::count_if(value.begin(), value.end(), [](unsigned char c){ return (c & 0xc0) != 0x80; });
    }
    void cell(const string& value, const char* style = "", size_t pad = 0, bool right = false) {
        size_t n = columns(value);
        if (n > width) {
            size_t cut = 0, glyphs = 0;
            while (cut < value.size() && glyphs < width - 1) {
                ++cut;
                while (cut < value.size() && (value[cut] & 0xc0) == 0x80) ++cut;
                ++glyphs;
            }
            return cell(value.substr(0, cut) + "…", style);
        }
        const auto size = std::min(width, std::max(n, pad));
        if (used && used + 2 + size > width) line();
        if (used) { text += "  "; used += 2; }
        if (right) text.append(size - n, ' ');
        if (color && *style) text += style;
        text += value;
        if (color && *style) text += "\033[0m";
        if (!right) text.append(size - n, ' ');
        used += size;
    }
    void rule() {
        string bar;
        for (size_t i = 0; i < width; ++i) bar += "─";
        cell(bar, dim);
        line();
    }
    void print() {
        if (redraw) {
            // A tiny window may not even fit the summary. Keep the newest
            // calls and clock visible without scrolling on each refresh.
            size_t start = 0;
            while (lines > height) {
                start = text.find('\n', start) + 1;
                --lines;
            }
            text.replace(0, start, "\033[H");
            text += "\033[J";
        }
        request::out() << text << std::flush;
    }
};

struct ToolTotals {
    struct Row { string name; uint64_t ts, us, in, out; bool ok, clipped, hit; };
    using Histogram = std::map<uint64_t, size_t>;
    Histogram latency;
    uint64_t input = 0, output = 0;
    size_t calls = 0, errors = 0, clipped = 0, hits = 0;

    void count(const Row& r) {
        ++calls; ++latency[r.us];
        input += r.in; output += r.out;
        errors += !r.ok; clipped += r.clipped; hits += r.hit;
    }
    static double percentile(const Histogram& h, size_t n, bool median) {
        auto at = [&](size_t rank) -> double {
            for (auto [us, count] : h) {
                if (rank <= count) return us;
                rank -= count;
            }
            return 0;
        };
        return median ? (at((n+1)/2) + at(n/2+1))/2 : at(n-n/20);
    }
    Json cli_json() const {
        return {{"calls",calls},{"errors",errors},{"truncated",clipped},{"cache_hits",hits},
                {"input_bytes",input},{"output_bytes",output},{"estimated_tokens_saved",(double(input)-output)/4},
                {"p50_ms",percentile(latency,calls,true)/1000},{"p95_ms",percentile(latency,calls,false)/1000}};
    }
};

struct Summary : ToolTotals {
    struct Proxy {
        struct OutputGroup {
            Histogram histogram;
            size_t count = 0;
            uint64_t total = 0;
            void add(uint64_t n) { ++histogram[n]; ++count; total += n; }
            double median() const { return percentile(histogram,count,true); }
            double mean() const { return count ? double(total)/count : 0; }
            Json json() const {
                return {{"count",count},{"median",count ? Json(median()) : Json(nullptr)},
                        {"mean",count ? Json(mean()) : Json(nullptr)}};
            }
        } shaped, holdout;
        size_t calls = 0, errors = 0, outputs = 0, replaced = 0, hits = 0;
        uint64_t input = 0, output = 0, elapsed = 0;
        uint64_t tools_raw = 0, tools_sent = 0;
        size_t tools_samples = 0;
        uint64_t recalled_blobs = 0, recalled_bytes = 0;
        size_t recall_requests = 0, masked_total = 0, mask_samples = 0;
        shield::Counts masked;
        bool known_recall = false;
        bool known_outputs = true;
        Histogram latency;
        // Missing provider counters are unknown, never zero. Only the paired
        // input + cached samples form the denominator for the KV hit rate.
        uint64_t tokens = 0, cached = 0, generated = 0, paired_input = 0;
        size_t input_samples = 0, cache_samples = 0, output_samples = 0, cost_samples = 0;
        double cost = 0;
        size_t priced_samples = 0;
        double priced_tokens = 0, priced_cost = 0;
        std::map<string,size_t> drift;
        void billing(const Json& j, bool ok) {
            auto field = [&](const char* key, const char* alias) -> const Json* {
                auto i = j.find(key);
                if (i == j.end()) i = j.find(alias);
                return i != j.end() && i->is_number_unsigned() ? &*i : nullptr;
            };
            const auto in = field("input_tokens","prompt_tokens");
            const auto out = field("output_tokens","completion_tokens");
            if (auto t = in) {
                ++input_samples;
                tokens += t->get<uint64_t>();
                const Json* c = field("cached_tokens","cache_read_input_tokens");
                for (auto detail : {"input_tokens_details","prompt_tokens_details"}) {
                    auto i = j.find(detail);
                    if (i != j.end() && i->contains("cached_tokens") && (*i)["cached_tokens"].is_number_unsigned()) {
                        c = &(*i)["cached_tokens"];
                        break;
                    }
                }
                if (c && *c <= *t) {
                    ++cache_samples;
                    cached += c->get<uint64_t>();
                    paired_input += t->get<uint64_t>();
                }
            }
            if (auto t = out) {
                ++output_samples;
                generated += t->get<uint64_t>();
                // Compare complete responses with explicit assignment only. A
                // reported zero counts, a missing provider measurement does not.
                auto mode = j.find("output_shaper_mode"), held = j.find("output_shaper_holdout");
                if (ok && mode != j.end() && (*mode == "terse" || *mode == "concise") &&
                    held != j.end() && held->is_boolean())
                    (held->get<bool>() ? holdout : shaped).add(t->get<uint64_t>());
            }
            if (auto i = j.find("cost"); i != j.end() && i->is_number() && *i >= 0 && *i <= 9007199254740991ULL) {
                ++cost_samples;
                cost += i->get<double>();
                // Only price complete request triples. Independent totals
                // may cover different requests, including failed streams.
                if (ok && in && out && *in > 0) {
                    ++priced_samples;
                    priced_cost += i->get<double>();
                    priced_tokens += in->get<double>() + out->get<double>();
                }
            }
            if (auto i = j.find("prefix_drift"); i != j.end())
                for (auto key : {"system_prompt_changed","tools_changed","early_message_mutated","volatile_prefix_token"})
                    if (*i == key) ++drift[key];
        }
        Json json() const {
            return {{"requests",calls},{"errors",errors},{"input_bytes",input},{"output_bytes",output},
                    {"bytes_pruned",input-output},{"estimated_tokens_saved",(input-output)/4.},
                    {"tools_raw_bytes",tools_samples ? Json(tools_raw):Json(nullptr)},
                    {"tools_sent_bytes",tools_samples ? Json(tools_sent):Json(nullptr)},
                    {"tools_saved_bytes",tools_samples ? Json(int64_t(tools_raw)-int64_t(tools_sent)):Json(nullptr)},
                    {"tools_samples",tools_samples},
                    {"p50_overhead_us",percentile(latency,calls,true)},{"p95_overhead_us",percentile(latency,calls,false)},
                    {"local_prefix_hits",hits},{"replaced",replaced},{"tool_outputs",known_outputs ? Json(outputs):Json(nullptr)},
                    {"recalled_blobs",known_recall ? Json(recalled_blobs):Json(nullptr)},
                    {"recalled_bytes",known_recall ? Json(recalled_bytes):Json(nullptr)},
                    {"recall_requests",known_recall ? Json(recall_requests):Json(nullptr)},
                    {"masked_secrets",mask_samples ? Json(masked):Json(nullptr)},
                    {"masked_total",mask_samples ? Json(masked_total):Json(nullptr)},
                    {"mask_samples",mask_samples},
                    {"output_shaper_tokens",{{"shaped",shaped.json()},{"holdout",holdout.json()}}},
                    {"prefix_drift",drift},{"input_tokens",input_samples ? Json(tokens):Json(nullptr)},
                    {"cached_tokens",cache_samples ? Json(cached):Json(nullptr)},
                    {"output_tokens",output_samples ? Json(generated):Json(nullptr)},
                    {"kv_hit_pct",paired_input ? Json(100.*cached/paired_input):Json(nullptr)},
                    {"cost",cost_samples ? Json(cost):Json(nullptr)},
                    {"reported",{{"input",input_samples},{"cached",cache_samples},{"output",output_samples},{"cost",cost_samples}}}};
        }
        bool add(const Json& j, const Row& r) {
            if (!j.contains("cache_hits") || !j["cache_hits"].is_number_unsigned() ||
                !j.contains("replaced") || !j["replaced"].is_number_unsigned() ||
                (j.contains("tool_outputs") && (!j["tool_outputs"].is_number_unsigned() ||
                                               j["tool_outputs"] < j["replaced"])) ||
                (r.ok && (r.out > r.in || j["cache_hits"] > j["replaced"]))) return false;
            ++calls; ++latency[r.us]; elapsed += r.us;
            billing(j,r.ok);
            // Recall modifies the new user message, independently of tool
            // compression and before the upstream can reject the request.
            auto blobs = j.find("recalled_blobs"), bytes = j.find("recalled_bytes");
            if (blobs != j.end() && blobs->is_number_unsigned() && bytes != j.end() && bytes->is_number_unsigned()) {
                known_recall = true;
                recalled_blobs += blobs->get<uint64_t>();
                recalled_bytes += bytes->get<uint64_t>();
                recall_requests += *blobs > 0;
            }
            if (auto masks=j.find("masked_secrets"); masks!=j.end() && masks->is_object()) {
                ++mask_samples;
                // Never print free-form labels from an untrusted usage file.
                for (auto category : shield::categories) {
                    auto n=masks->find(category);
                    if (n==masks->end() || !n->is_number_unsigned() || *n==0 || *n>UINT32_MAX) continue;
                    masked[category] += n->get<size_t>();
                    masked_total += n->get<size_t>();
                }
            }
            // Failed transformations spend time but save no bytes.
            if (!r.ok) { ++errors; return true; }
            input += r.in; output += r.out;
            // The request's tools[] schema is independent of tool output.
            // Only count complete measurement pairs, including unchanged arrays.
            auto raw = j.find("tools_raw_bytes"), sent = j.find("tools_sent_bytes");
            if (raw != j.end() && raw->is_number_unsigned() && *raw <= UINT32_MAX &&
                sent != j.end() && sent->is_number_unsigned() && *sent <= UINT32_MAX) {
                tools_raw += raw->get<uint64_t>();
                tools_sent += sent->get<uint64_t>();
                ++tools_samples;
            }
            hits += j["cache_hits"].get<size_t>();
            replaced += j["replaced"].get<size_t>();
            if (j.contains("tool_outputs")) outputs += j["tool_outputs"].get<size_t>();
            else known_outputs = false;
            return true;
        }
    } proxy;
    // Tool outputs are measured after CLI filtering. Schema bytes are a
    // separate request span. Never add total HTTP body or prefix bytes.
    struct Savings {
        double cli, outputs, schemas, shaper, blended_rate;
        bool have_cli, have_outputs, have_schemas, have_shaper;
        double combined() const { return cli + outputs + schemas + shaper; }
        Json json(size_t priced_samples) const {
            return {{"bytes_per_token",4},
                    {"cli_tokens",have_cli ? Json(cli) : Json(nullptr)},
                    {"proxy_tool_output_tokens",have_outputs ? Json(outputs) : Json(nullptr)},
                    {"proxy_schema_tokens",have_schemas ? Json(schemas) : Json(nullptr)},
                    {"output_shaper_tokens",have_shaper ? Json(shaper) : Json(nullptr)},
                    {"combined_estimated_tokens",combined()},
                    {"priced_requests",priced_samples},
                    {"blended_usd_per_million_tokens",priced_samples ? Json(blended_rate*1e6) : Json(nullptr)},
                    {"estimated_usd_if_billed",priced_samples ? Json(combined()*blended_rate) : Json(nullptr)}};
        }
    };
    Savings savings() const {
        const auto& p = proxy;
        const bool compare = p.holdout.count && p.shaped.count;
        return {(double(input)-output)/4, (double(p.input)-p.output)/4, (double(p.tools_raw)-p.tools_sent)/4,
                compare ? (p.holdout.mean()-p.shaped.mean())*p.shaped.count : 0,
                p.priced_tokens ? p.priced_cost/p.priced_tokens : 0,
                calls>0,p.calls>p.errors,p.tools_samples>0,compare};
    }
    Json totals() const {
        return {{"cli",cli_json()},{"proxy",proxy.json()},{"savings",savings().json(proxy.priced_samples)}};
    }
};

struct Stats : Summary {
    struct Options {
        size_t keep = 5, days = 0;
        bool daily = false, by_cmd = false, json = false;
        bool graph = false, recalls = false, secrets = false;
        uint64_t today = 0;
    };
    static constexpr uint64_t day_ms = 86400000;
    std::deque<Row> recent;
    std::map<string,size_t> groups;
    std::map<string,ToolTotals> commands;
    std::map<uint64_t,Summary> daily;

    static string date(uint64_t day) {
        time_t sec = day*86400;
        tm t{};
        char buf[16]{};
        if (gmtime_r(&sec,&t)) strftime(buf,sizeof(buf),"%Y-%m-%d",&t);
        return buf;
    }
    Json report(const Options& opts) const {
        auto result = totals();
        if (opts.by_cmd) {
            auto& items = result["by_cmd"] = Json::object();
            for (const auto& [key, value] : commands) items[key] = value.cli_json();
        }
        if (opts.daily || opts.graph) {
            auto& items = result["daily"] = Json::array();
            for (const auto& [day, value] : daily) {
                auto item = value.totals();
                item["date"] = date(day);
                items.push_back(std::move(item));
            }
        }
        auto& rows = result["history"] = Json::array();
        for (const auto& r : recent)
            rows.push_back({{"ts_ms",r.ts},{"cmd",r.name},{"elapsed_us",r.us},{"input_bytes",r.in},
                            {"output_bytes",r.out},{"ok",r.ok},{"truncated",r.clipped},{"cache_hit",r.hit}});
        return result;
    }
    void add(const string& line, const Options& opts) {
        auto j = Json::parse(line, nullptr, false);
        add_record(j, opts);
    }
    void add_record(Json& j, const Options& opts) {
        if (!j.is_object() || !j.contains("tool")) return;
        for (auto key : {"ts_ms","elapsed_us","input_bytes","output_bytes"})
            if (!j[key].is_number_unsigned()) return;
        for (auto key : {"ok","truncated","cache_hit"}) if (!j[key].is_boolean()) return;
        const auto day = j["ts_ms"].get<uint64_t>() / day_ms;
        if (j["ts_ms"] > 253402300799999ULL || (opts.days && (day > opts.today || opts.today-day >= opts.days))) return;
        string name = tool(j["tool"]);
        name += string(":") + operation(name, j);
        Row r{name, j["ts_ms"], j["elapsed_us"], j["input_bytes"], j["output_bytes"],
              j["ok"], j["truncated"], j["cache_hit"]};
        if (name == "proxy:compress") {
            if (!proxy.add(j,r)) return;
            if (opts.daily || opts.graph) daily[day].proxy.add(j,r);
            r.clipped = false; // Intentional compression is not a truncated query.
            r.hit = r.ok && j["cache_hits"] > 0;
        } else {
            count(r);
            ++groups[name];
            if (opts.daily || opts.graph) daily[day].count(r);
            if (opts.by_cmd) commands[name].count(r);
        }
        if (opts.keep) {
            recent.push_back(r);
            if (recent.size() > opts.keep) recent.pop_front();
        }
    }

    static string number(double value, int digits = 3) {
        std::ostringstream s;
        s << std::fixed << std::setprecision(digits) << value;
        return s.str();
    }
    static string usd(double value) {
        return "$" + number(value, value == 0 || value >= 0.10 ? 2 : value >= 0.01 ? 3 : 4);
    }
    static void show_savings(Frame& f, const Summary& summary) {
        const auto s = summary.savings();
        const auto& p = summary.proxy;
        if (!s.have_cli && !s.have_outputs) return;
        f.cell("Gross savings · estimated tokens", f.cyan);
        f.cell("4 B per input token", f.dim);
        f.line();
        auto layer = [&](const string& label, bool known, double value) {
            f.cell(label + " " + (known ? number(value,0) : "—"),
                   !known || !value ? f.dim : value > 0 ? f.green : f.yellow);
        };
        layer("CLI scans",s.have_cli,s.cli);
        layer("Proxy outputs",s.have_outputs,s.outputs);
        layer("Schemas",s.have_schemas,s.schemas);
        layer("Output shaper",s.have_shaper,s.shaper);
        f.line();
        layer("Combined",true,s.combined());
        f.cell("Measured layers only",f.dim);
        if (s.have_shaper) f.cell("Shaper uses the holdout mean gap",f.dim);
        else if (p.shaped.count || p.holdout.count) f.cell("Shaper needs both groups",f.dim);
        f.line();
        if (s.blended_rate && s.combined()) {
            const bool less = s.combined() > 0;
            f.cell(string(less ? "Est. saved ~" : "Est. extra ~") +
                   usd((less ? s.combined() : -s.combined()) * s.blended_rate), less ? f.green : f.yellow);
            f.cell("if all tokens were billed",f.dim);
            f.cell("CLI scans may never reach a model",f.dim);
            f.line();
            f.cell(usd(1e6*s.blended_rate) + "/M blended input + output",f.dim);
            f.cell(std::to_string(p.priced_samples) + "/" + std::to_string(p.calls) + " requests priced",f.dim);
            f.line();
        }
    }
    static void show_proxy_details(Frame& f, const Proxy& p) {
        if (p.tools_raw) {
            const bool saved = p.tools_raw >= p.tools_sent;
            f.cell("Tool schemas",f.cyan);
            f.cell(std::to_string(p.tools_raw) + " → " + std::to_string(p.tools_sent) + " B");
            f.cell(std::to_string(saved ? p.tools_raw-p.tools_sent : p.tools_sent-p.tools_raw) +
                   (saved ? " B saved" : " B extra"), !saved ? f.yellow : p.tools_raw>p.tools_sent ? f.green : f.dim);
            if (p.tools_samples < p.calls-p.errors)
                f.cell(std::to_string(p.tools_samples) + "/" + std::to_string(p.calls-p.errors) + " measured",f.dim);
            f.line();
        }
        if (p.known_recall) {
            f.cell("Recall",f.cyan);
            f.cell(std::to_string(p.recalled_blobs) + (p.recalled_blobs == 1 ? " blob" : " blobs"));
            f.cell(std::to_string(p.recalled_bytes) + " B");
            if (p.recalled_bytes) f.cell("Gross savings exclude recall",f.dim);
            f.line();
        }
        if (!p.shaped.count && !p.holdout.count) return;
        f.cell("Reported output tokens per request",f.cyan);
        f.line();
        auto group = [&](const char* label, const Proxy::OutputGroup& g) {
            f.cell(label,f.cyan,7);
            f.cell("n=" + std::to_string(g.count));
            if (g.count) {
                f.cell("median " + number(g.median(),1));
                f.cell("mean " + number(g.mean(),1));
            }
            f.line();
        };
        group("Shaped",p.shaped);
        group("Holdout",p.holdout);
    }
    static string clock(time_t sec, bool utc) {
        tm t{};
        if (utc) gmtime_r(&sec, &t); else localtime_r(&sec, &t);
        char buf[9]{};
        strftime(buf, sizeof(buf), "%H:%M:%S", &t);
        return string(buf);
    }
    static const char* tone(double ratio) {
        return ratio >= 1.05 ? Frame::green : ratio < 0.95 ? Frame::red : Frame::yellow;
    }
    static string speed(double ratio) {
        return ratio < 0.005 ? "<0.01×" : number(ratio, 2) + "×";
    }
    static void comparison(Frame& f, const Comparisons& ab, bool readable) {
        using std::to_string;
        f.rule();
        f.cell("Live A/B vs Stock Codex", f.bold);
        if (ab.pairs.empty()) {
            f.cell(readable ? "No completed pairs yet" : "Cannot read A/B log", f.dim);
            f.line();
            if (readable) {
                f.cell("node eval/live_ab.mjs --watch", f.cyan);
                f.cell("Replays spend Codex tokens", f.dim);
            } else f.cell("Check VIF_AB_LOG", f.yellow);
            f.line();
            return;
        }
        const auto& a = ab.total.base;
        const auto& b = ab.total.vif;
        f.cell(to_string(ab.pairs.size()) + (ab.pairs.size() == 1 ? " pair" : " pairs"));
        f.cell("Base → vif", f.cyan);
        f.line();
        const double ratio = ab.total.ratio();
        const bool less = a.ms >= b.ms;
        const auto change = less ? a.ms-b.ms : b.ms-a.ms;
        f.cell("Wall time", f.cyan);
        f.cell(number(a.ms/1000.) + " s → " + number(b.ms/1000.) + " s");
        f.cell(speed(ratio), tone(ratio));
        f.cell(change ? number(change * 100. / a.ms, 1) + (less ? "% less time" : "% more time")
                      : "Same time", tone(ratio));
        f.line();
        auto metric = [&](const string& label, uint64_t base, uint64_t vif) {
            const bool saved = base >= vif;
            auto values = label + " " + to_string(base) + " → " + to_string(vif);
            auto delta = base == vif ? "(unchanged)" :
                "(" + to_string(saved ? base-vif : vif-base) + (saved ? " saved)" : " extra)");
            if (f.used && f.used + 3 + Frame::columns(values) + delta.size() > f.width) f.line();
            auto style = base == vif ? f.dim : saved ? f.green : f.red;
            if (Frame::columns(values) + 1 + delta.size() > f.width) {
                f.cell(values);
                f.cell(delta, style);
            } else f.cell(values + " " + delta, style);
        };
        auto ties = ab.pairs.size()-ab.wins-ab.losses;
        f.cell("Wins " + to_string(ab.wins), ab.wins ? f.green : f.dim);
        f.cell("Near-ties " + to_string(ties), ties ? f.yellow : f.dim);
        f.cell("Losses " + to_string(ab.losses), ab.losses ? f.red : f.dim);
        metric("Turns", a.turns, b.turns);
        f.line();
        metric("Input", a.tokens, b.tokens);
        metric("Uncached", a.uncached, b.uncached);
        f.line();
    }

    static void recent_pairs(Frame& f, const Comparisons& ab, size_t limit) {
        if (!limit || ab.pairs.empty()) return;
        // Fit as many right-aligned columns as possible, dropping token
        // detail first on small terminals. Never print free text from logs.
        using Cells = std::array<string, 8>;
        const Cells header{"UTC", "VIA", "BASE s", "vif s", "SPEEDUP", "TURNS", "INPUT", "UNCACHED"};
        std::array<size_t, 8> widths{};
        auto measure = [&](const Cells& cells) {
            for (size_t i = 0; i < widths.size(); ++i)
                widths[i] = std::max(widths[i], Frame::columns(cells[i]));
        };
        measure(header);
        auto pair = [](uint64_t a, uint64_t b) { return std::to_string(a) + "→" + std::to_string(b); };
        std::vector<std::pair<Cells,double>> rows;
        for (auto it = ab.pairs.rbegin(); it != ab.pairs.rend() && rows.size() < limit; ++it) {
            const auto& p = it->second;
            const auto& a = p.base;
            const auto& b = p.vif;
            Cells row{clock(it->first.first/1000, true), p.via, number(a.ms/1000.), number(b.ms/1000.),
                      speed(p.ratio()), pair(a.turns,b.turns), pair(a.tokens,b.tokens), pair(a.uncached,b.uncached)};
            measure(row);
            rows.emplace_back(std::move(row), p.ratio());
        }
        size_t count = 0, used = 0;
        for (auto n : widths) {
            used += n + (count ? 2 : 0);
            if (used > f.width) break;
            ++count;
        }
        auto print = [&](const Cells& cells, double ratio) {
            for (size_t i = 0; i < count; ++i) {
                auto style = i == 0 || !ratio ? f.dim : i == 1 ? f.cyan : i == 4 ? tone(ratio) : "";
                f.cell(cells[i], style, widths[i], i > 1);
            }
            if (count < 5) f.cell(cells[4], ratio ? tone(ratio) : f.dim);
            f.line();
        };
        print(header, 0);
        for (auto it = rows.rbegin(); it != rows.rend(); ++it) print(it->first, it->second);
    }

    static void timings(Frame& f, const Histogram& histogram, size_t n, const string& label) {
        f.cell(label, f.cyan, 9);
        f.cell("median " + number(percentile(histogram,n,true)/1000) + " ms");
        f.cell("p95 " + number(percentile(histogram,n,false)/1000) + " ms");
    }

    void show_proxy(Frame& f) const {
        using std::to_string;
        if (calls) f.rule();
        f.cell("Live Proxy Usage", f.cyan);
        f.cell(to_string(proxy.calls) + (proxy.calls == 1 ? " request" : " requests"));
        if (proxy.errors) f.cell(to_string(proxy.errors) + (proxy.errors == 1 ? " error" : " errors"), f.red);
        f.line();
        timings(f, proxy.latency, proxy.calls, "Overhead");
        f.cell(number(proxy.elapsed/1000.) + " ms total");
        f.line();
        const auto saved = proxy.input - proxy.output;
        f.cell("Tool outputs", f.cyan);
        f.cell(to_string(proxy.input) + " → " + to_string(proxy.output));
        f.cell(to_string(saved) + " B saved", saved ? f.green : f.dim);
        f.cell("~" + number(saved/4., 0) + " tokens saved", saved ? f.green : f.dim);
        f.line();
        const auto eligible = proxy.known_outputs ? proxy.outputs : proxy.replaced;
        string reuse = "Local prefix hits ";
        if (eligible) reuse += to_string(proxy.hits) + "/" + to_string(eligible) +
                               (proxy.known_outputs ? " outputs" : " compressed outputs");
        else reuse += "—";
        f.cell(reuse, proxy.hits ? f.green : f.dim);
        if (proxy.known_outputs) f.cell(to_string(proxy.replaced) + " compressed");
        f.line();
        f.cell("p50 overhead " + number(percentile(proxy.latency,proxy.calls,true),1) + " µs");
        f.cell("Provider-reported tokens", f.cyan);
        f.line();
        auto reported = [&](const string& label, size_t samples, const string& value) {
            f.cell(label + " " + (samples ? value : "—") +
                   (samples && samples < proxy.calls ? " (" + to_string(samples) + "/" + to_string(proxy.calls) + ")" : ""));
        };
        reported("Input",proxy.input_samples,to_string(proxy.tokens));
        reported("Cached",proxy.cache_samples,to_string(proxy.cached));
        reported("Output",proxy.output_samples,to_string(proxy.generated));
        f.cell("KV hit " + (proxy.paired_input ? number(100.*proxy.cached/proxy.paired_input,1)+"%" : "—"));
        reported("Cost",proxy.cost_samples,usd(proxy.cost));
        f.line();
        show_proxy_details(f,proxy);
        show_savings(f,*this);
        f.cell("Prefix drift",f.cyan);
        if (proxy.drift.empty()) f.cell("None reported",f.dim);
        for (const auto& [reason,n] : proxy.drift) f.cell(reason+" "+to_string(n),f.yellow);
        f.line();
    }

    void show_tools(Frame& f) const {
        using namespace std;
        f.cell("Live Tool Usage", f.cyan);
        f.cell(to_string(calls) + (calls == 1 ? " call" : " calls"));
        f.line();
        f.rule();
        timings(f, latency, calls, "Latency");
        f.line();
        f.cell("Bytes", f.cyan, 9);
        f.cell(to_string(input) + " → " + to_string(output));
        f.cell(output ? number(double(input)/output, 2) + "x compression" : "compression n/a");
        const bool saving = input >= output;
        f.cell("~" + number((saving ? input-output : output-input)/4., 0)
               + (saving ? " tokens saved" : " extra tokens"), saving ? f.green : f.yellow);
        f.line();
        auto rate = [&](const string& label, size_t count, const char* style) {
            f.cell(label + to_string(count) + " (" + number(calls ? 100.*count/calls : 0, 1) + "%)", count ? style : "");
        };
        rate("Errors ", errors, f.red);
        rate("Truncated ", clipped, f.yellow);
        rate("Cache hits ", hits, f.green);
        f.line();
    }

    void show_extra(Frame& f,const Options& opts) const {
        using std::to_string;
        if (opts.recalls) {
            f.cell("Proxy recalls",f.cyan);
            if (!proxy.known_recall) f.cell("No measurements",f.dim);
            else {
                f.cell(to_string(proxy.recall_requests)+" requests");
                f.cell(to_string(proxy.recalled_blobs)+" blobs");
                f.cell(to_string(proxy.recalled_bytes)+" B");
            }
            f.line();
        }
        if (opts.secrets) {
            f.cell("Masked secrets",f.cyan);
            if (!proxy.mask_samples) f.cell("No measurements",f.dim);
            else {
                f.cell(to_string(proxy.masked_total)+" occurrences");
                f.cell(to_string(proxy.mask_samples)+" requests measured",f.dim);
                for (const auto& [key,n] : proxy.masked) f.cell(key+" "+to_string(n));
            }
            f.line();
        }
        if (!opts.graph) return;
        f.rule();
        f.cell("Daily calls · UTC",f.cyan);
        f.cell("# CLI  + proxy",f.dim);
        if (daily.empty()) f.cell("No calls",f.dim);
        f.line();
        size_t peak=1;
        for (auto& [day,d] : daily) peak=std::max(peak,d.calls+d.proxy.calls);
        for (auto& [day,d] : daily) {
            const string counts=to_string(d.calls)+" + "+to_string(d.proxy.calls);
            const size_t width=f.width>counts.size()+14 ? f.width-counts.size()-14 : 1;
            auto bars=[&](size_t n){return n ? std::max<size_t>(1,n*(width-1)/peak) : 0;};
            f.cell(date(day),f.dim);
            f.cell(counts);
            f.cell(string(bars(d.calls),'#')+string(bars(d.proxy.calls),'+'),f.cyan);
            f.line();
        }
    }
    void show(bool color, bool tty, bool watch, size_t tick, const Comparisons& pairs, bool readable, const Options& opts) const {
        using namespace std;
        Frame f(color, watch && tty && color);
        Frame ab = f;
        comparison(ab, pairs, readable);
        f.cell("vif stats", f.bold);
        if (calls || !proxy.calls) show_tools(f);
        if (proxy.calls) show_proxy(f);
        show_extra(f,opts);
        if (opts.daily && !daily.empty()) {
            f.rule();
            f.cell("Daily · UTC",f.cyan);
            f.line();
            for (const auto& [day, d] : daily) {
                f.cell(date(day),f.dim);
                f.cell("CLI " + to_string(d.calls) + " calls");
                f.cell(to_string(d.input) + " → " + to_string(d.output) + " B");
                f.cell("Proxy " + to_string(d.proxy.calls) + " requests");
                f.cell(to_string(d.proxy.input - d.proxy.output) + " B pruned");
                f.line();
                if (d.proxy.input_samples || d.proxy.cost_samples || d.proxy.output_samples) {
                    if (d.proxy.input_samples) f.cell("Provider input " + to_string(d.proxy.tokens));
                    if (d.proxy.paired_input) f.cell("KV hit " + number(100.*d.proxy.cached/d.proxy.paired_input,1)+"%");
                    if (d.proxy.output_samples) f.cell("Output " + to_string(d.proxy.generated));
                    if (d.proxy.cost_samples) f.cell("Cost " + usd(d.proxy.cost));
                    f.line();
                }
                show_proxy_details(f,d.proxy);
                if (d.proxy.calls) show_savings(f,d);
            }
        }
        size_t names = 7, counts = 5, times = 2, inputs = 2, outputs = 3, states = 5;
        for (const auto& [key, n] : groups) {
            names = max(names, key.size());
            counts = max(counts, to_string(n).size());
        }
        const size_t reserve = ab.lines + 2; // A/B summary and watch footer
        if (!groups.empty() && f.lines + groups.size() + 2 + reserve <= f.height) {
            f.rule();
            f.cell("TOOL:OP", f.dim, names);
            f.cell("CALLS", f.dim, counts, true);
            f.line();
            for (const auto& [key, n] : groups) {
                f.cell(key, f.cyan, names);
                f.cell(to_string(n), "", counts, true);
                if (auto it = commands.find(key); it != commands.end()) {
                    const auto& c = it->second;
                    timings(f,c.latency,c.calls,"Latency");
                    f.cell(to_string(c.input) + " → " + to_string(c.output) + " B");
                    f.cell(to_string(c.errors)+" errors",c.errors ? f.red : f.dim);
                }
                f.line();
            }
        }
        for (const auto& r : recent) {
            names = max(names, r.name.size());
            times = max(times, number(r.us/1000.).size());
            inputs = max(inputs, to_string(r.in).size());
            outputs = max(outputs, to_string(r.out).size());
            states = max<size_t>(states, (r.ok ? 2 : 3) + (r.name == "proxy:compress" ? 7 : 5)*r.hit + 5*r.clipped);
        }
        const bool compact = 8 + names + times + inputs + outputs + states + 10 > f.width;
        const size_t spare = f.height > f.lines + reserve ? f.height - f.lines - reserve : 0;
        const size_t ab_space = recent.empty() ? spare : spare / 2;
        if (ab_space > 1) recent_pairs(ab, pairs, min(opts.keep, ab_space-1)); // reserve a header row
        const size_t fixed = f.lines + (compact ? 2 : 3) + ab.lines + 2;
        const size_t available = f.height > fixed ? (f.height - fixed) / (compact ? 2 : 1) : 0;
        const size_t visible = min(recent.size(), available);
        if (visible) {
            f.rule();
            f.cell("Recent " + to_string(visible) + " · UTC", f.cyan);
            f.line();
            if (!compact) {
                f.cell("TIME", f.dim, 8);
                f.cell("TOOL:OP", f.dim, names);
                f.cell("MS", f.dim, times, true);
                f.cell("IN", f.dim, inputs, true);
                f.cell("OUT", f.dim, outputs, true);
                f.cell("STATE", f.dim);
                f.line();
            }
        }
        for (size_t i = recent.size() - visible; i < recent.size(); ++i) {
            const auto& r = recent[i];
            f.cell(clock(r.ts/1000, true), f.dim);
            f.cell(r.name, f.cyan, names);
            if (!compact) {
                f.cell(number(r.us/1000.), "", times, true);
                f.cell(to_string(r.in), "", inputs, true);
                f.cell(to_string(r.out), "", outputs, true);
            }
            f.cell(r.ok ? "OK" : "ERR", r.ok ? f.green : f.red);
            if (r.hit) f.cell(r.name == "proxy:compress" ? "REUSE" : "HIT", f.green);
            if (r.clipped) f.cell("CUT", f.yellow);
            f.line();
            if (compact) {
                f.cell("  " + number(r.us/1000.) + " ms");
                f.cell("IN " + to_string(r.in));
                f.cell("OUT " + to_string(r.out));
                f.line();
            }
        }
        f.append(ab);
        if (watch) {
            constexpr const char* spin[] = {"⠋","⠙","⠹","⠸","⠼","⠴","⠦","⠧","⠇","⠏"};
            f.rule();
            f.cell(spin[tick % 10], f.cyan);
            f.cell("Live " + clock(time(nullptr), false), f.dim);
            if (f.width >= 32) f.cell("Ctrl-C stops", f.dim);
            f.line();
        }
        f.print();
    }
};

// Follow each JSONL file independently. A short overlap detects a
// truncate-and-rewrite even if it grew past our last offset between polls.
template<class State>
struct Tail {
    State state;
    dev_t device{};
    ino_t inode{};
    off_t offset = 0;
    timespec modified{};
    string line, overlap;

    template<class Add>
    bool refresh(const string& path, bool watch, size_t max_line, Add add, size_t* oversized=nullptr,
                 off_t private_snapshot_limit=0) {
        struct File {
            int fd;
            ~File() { if (fd >= 0) close(fd); }
        } file{open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY)};
        if (file.fd < 0) {
            const bool missing = errno == ENOENT;
            *this = {};
            return missing && !private_snapshot_limit;
        }
        struct stat st{};
        // Automatic reports must check ownership and size on the exact
        // descriptor being read, including while the usage file rotates.
        if (fstat(file.fd,&st) || !S_ISREG(st.st_mode) ||
            (private_snapshot_limit && (!vif_log_private(&st) || st.st_size > private_snapshot_limit))) {
            *this = {};
            return false;
        }
#ifdef __APPLE__
        auto mtime = st.st_mtimespec;
#else
        auto mtime = st.st_mtim;
#endif
        // A same-length overwrite may only change fields near the beginning.
        const bool rewritten = st.st_size == offset &&
            (mtime.tv_sec != modified.tv_sec || mtime.tv_nsec != modified.tv_nsec);
        char buf[16384];
        if (st.st_ino != inode || st.st_dev != device || st.st_size < offset || rewritten ||
            (!overlap.empty() && (pread(file.fd, buf, overlap.size(), offset-off_t(overlap.size())) != ssize_t(overlap.size())
                                 || std::string_view(buf, overlap.size()) != overlap))) {
            *this = {};
            inode = st.st_ino;
            device = st.st_dev;
        }
        modified = mtime;
        while (!stopped && offset < st.st_size) {
            auto n = pread(file.fd, buf, std::min<off_t>(sizeof(buf), st.st_size - offset), offset);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return n == 0;
            offset += n;
            constexpr size_t window = 128;
            if (n >= ssize_t(window)) overlap.assign(buf+n-window, window);
            else {
                overlap.append(buf, size_t(n));
                if (overlap.size() > window) overlap.erase(0, overlap.size()-window);
            }
            for (auto c : std::string_view(buf, size_t(n))) {
                if (c == '\n') {
                    if (!line.empty() && line.size() <= max_line) add(state, line);
                    line.clear();
                } else if (line.size() <= max_line) {
                    if (line.size()==max_line && oversized) ++*oversized;
                    line += c;
                }
            }
        }
        if (!watch && !line.empty() && line.size() <= max_line) add(state, line);
        return true;
    }
};

inline int stats(int argc, char** argv) {
    const bool tty = request::active ? request::active->tty : isatty(STDOUT_FILENO);
    bool color = tty && !request::env("NO_COLOR");
    bool watch = false;
    Stats::Options opts;
    constexpr auto help = "vif stats [PATH] [--days N] [--daily] [--graph] [--recalls] [--secrets] [--history N|--recent N] [--by-cmd] [--json] [--watch] [--color|--no-color]";
    string path;
    for (int i = 2; i < argc; ++i) {
        std::string_view arg = argv[i];
        if (arg == "--watch") watch = true;
        else if (arg == "--color") color = true;
        else if (arg == "--no-color") color = false;
        else if (arg == "--json") opts.json = true;
        else if (arg == "--daily") opts.daily = true;
        else if (arg == "--graph") opts.graph = true;
        else if (arg == "--recalls") opts.recalls = true;
        else if (arg == "--secrets") opts.secrets = true;
        else if (arg == "--by-cmd") opts.by_cmd = true;
        else if (arg == "--help" || arg == "-h") {
            request::out() << help << "\n--days includes today and previous UTC dates. History defaults to 5 recent calls.\n"
                         "--graph shows daily CLI and proxy counts. --recalls and --secrets show proxy totals.\n"
                         "Provider tokens and cost include only reported values. Byte savings use ~4 bytes per token.\n"
                         "Gross savings sum CLI, tool outputs, schemas and (holdout mean − shaped mean) × shaped requests.\n"
                         "Est. saved prices these tokens at total cost / (input + output tokens) on complete reports.\n"
                         "Input, cache and output rates can differ. Scanned bytes may never be billed.\n";
            return 0;
        } else if ((arg == "--recent" || arg == "--history" || arg == "--days") && i+1 < argc) {
            std::string_view n = argv[++i];
            auto& value = arg == "--days" ? opts.days : opts.keep;
            auto [p, ec] = std::from_chars(n.data(), n.data()+n.size(), value);
            if (ec != std::errc{} || p != n.data()+n.size() || (arg == "--days" && value == 0))
                throw std::invalid_argument("Invalid " + string(arg));
        } else if (path.empty() && !arg.empty() && arg.front() != '-') path = arg;
        else throw std::invalid_argument(help);
    }
    if (path.empty()) {
        if (auto env = request::env("VIF_LOG"); env && *env) path = env;
        else if (auto home = request::env("HOME"); home && *home) path = string(home)+"/.local/state/vif/usage.jsonl";
        else throw std::invalid_argument("Specify the usage log path");
    }
    if (watch) std::signal(SIGINT, [](int){ stopped = 1; });
    auto env = request::env("VIF_AB_LOG");
    string ab_path = env && *env ? env : (fs::path(path).parent_path() / "ab.jsonl").string();
    if (request::active) {
        path = request::absolute(path).string();
        ab_path = request::absolute(ab_path).string();
    }
    Tail<Stats> usage;
    Tail<Comparisons> pairs;
    size_t tick = 0;
    do {
        uint64_t today = time(nullptr) / 86400;
        if (opts.days && opts.today != today) { usage = {}; pairs = {}; opts.today = today; }
        if (!usage.refresh(path, watch, 4096, [&](Stats& s, const string& line){ s.add(line, opts); }))
            throw std::runtime_error("Cannot read usage log");
        if (opts.json) request::out() << usage.state.report(opts).dump() << '\n' << std::flush;
        else {
            const auto until = today + 1;
            bool readable = pairs.refresh(ab_path, watch, 4096, [&](Comparisons& s, const string& line){
                auto since = opts.days < until ? (until - opts.days) * Stats::day_ms : 0;
                if (opts.days) s.add(line, since, until * Stats::day_ms);
                else s.add(line);
            });
            usage.state.show(color, tty, watch, tick++, pairs.state, readable, opts);
        }
        if (watch && !stopped) poll(nullptr,0,1000);
    } while (watch && !stopped && request::out());
    return 0;
}
} // namespace vif::usage
