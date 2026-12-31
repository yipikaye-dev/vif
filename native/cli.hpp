#pragma once
#include "../vif.hpp"
#include "request.hpp"
#include <algorithm>
#include <charconv>
#include <cstdlib>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>

namespace vif::cli {
using std::string;
using std::string_view;

// Read this common option before either parser so a malformed query can
// still produce a metadata-only failure event. Keep literals after -- intact.
inline const char* log_path(int& argc, char** argv) {
    const char* path = nullptr;
    for (int i = 2; i < argc;) {
        const string_view arg = argv[i];
        if (arg == "--") break;
        if (arg != "--log" && arg.substr(0, 6) != "--log=") { ++i; continue; }
        if (path) throw std::invalid_argument("Duplicate option --log");
        const int count = arg == "--log" ? 2 : 1;
        if (count == 2 && (i+1 == argc || string_view(argv[i+1]).substr(0, 2) == "--"))
            throw std::invalid_argument("Expected --log PATH");
        path = count == 2 ? argv[i+1] : argv[i]+6;
        if (!*path) throw std::invalid_argument("Expected --log PATH");
        std::copy(argv+i+count, argv+argc+1, argv+i);
        argc -= count;
    }
    return path ? path : request::env("VIF_LOG");
}

// Keep disk writes under operator control. The cache directory is never
// a web_query argument that a remote MCP caller can choose.
inline void web_cache(const string& path) {
    if (request::active && !path.empty()) request::active->cache=request::absolute(path).string();
    else if (path.empty() || setenv("VIF_WEB_CACHE", std::filesystem::absolute(path).c_str(), 1))
        throw std::invalid_argument("Expected a cache directory");
}

inline size_t integer(const string& flag, const string& raw) {
    size_t value;
    auto end = raw.data() + raw.size();
    auto parsed = std::from_chars(raw.data(), end, value);
    if (parsed.ec != std::errc{} || parsed.ptr != end)
        throw std::invalid_argument(flag + " requires an integer");
    return value;
}

// Infer booleans and numeric literals for type-sensitive JSONL predicates.
// Quotes preserved by the shell force string equality (e.g. 'id="123"').
inline Json scalar(string_view raw) {
    if (raw.empty()) throw std::invalid_argument("Missing --where value");
    if (raw == "true" || raw == "false" || raw.front() == '"' || raw.front() == '-' ||
        (raw.front() >= '0' && raw.front() <= '9')) {
        auto value = Json::parse(raw.begin(), raw.end(), nullptr, false);
        if (value.is_number() || value.is_boolean() || value.is_string()) return value;
        if (raw.front() == '"') throw std::invalid_argument("Invalid quoted --where value");
    }
    return string(raw);
}

inline string_view trim(string_view s) {
    constexpr string_view space = " \t\n\r";
    auto start = s.find_first_not_of(space);
    return start == s.npos ? string_view{} : s.substr(start, s.find_last_not_of(space)-start+1);
}

inline void predicates(Json& where, string_view spec) {
    for (;;) {
        auto sep = spec.find_first_of("=<>");
        if (sep == 0 || sep == string_view::npos || spec.find(',') < sep)
            throw std::invalid_argument("Expected --where field=value,field=value");
        string key(trim(spec.substr(0, sep)));
        if (key.empty()) throw std::invalid_argument("Missing --where field");
        if (where.contains(key)) throw std::invalid_argument("Duplicate --where field");
        spec.remove_prefix(sep + (spec[sep] == '='));
        spec = trim(spec);
        size_t end = spec.find(',');
        if (!spec.empty() && (spec.front() == '[' || spec.front() == '"')) {
            // A bracketed range or a quoted string can itself contain commas.
            const char finish = spec.front() == '[' ? ']' : '"';
            size_t close = 1;
            for (; close < spec.size() && spec[close] != finish; ++close)
                if (spec[close] == '\\') ++close;
            if (close >= spec.size()) throw std::invalid_argument("Unterminated --where value");
            end = spec.find(',',close+1);
            if (!trim(spec.substr(close+1,end-(close+1))).empty())
                throw std::invalid_argument("Unexpected text after --where value");
        }
        auto raw = trim(spec.substr(0, end));
        auto range = raw.find("..");
        if (!raw.empty() && raw.front() == '[') {
            raw = raw.substr(1,raw.size()-2);
            range = raw.find(',');
            if (range == string_view::npos) throw std::invalid_argument("Expected --where field=[min,max]");
            where[key] = Json::array({scalar(trim(raw.substr(0,range))),scalar(trim(raw.substr(range+1)))});
        } else if (range != string_view::npos && raw.front() != '"') {
            where[key] = Json::array({scalar(trim(raw.substr(0,range))),scalar(trim(raw.substr(range+2)))});
        } else if (!raw.empty() && (raw.front() == '>' || raw.front() == '<')) {
            auto op = raw.substr(0,raw.size() > 1 && raw[1] == '=' ? 2 : 1);
            auto n = trim(raw.substr(op.size()));
            if (!scalar(n).is_number()) throw std::invalid_argument("Expected numeric --where comparison");
            where[key] = string(op) + string(n);
        } else {
            where[key] = scalar(raw);
        }
        if (end == string_view::npos || end == spec.size()) return;
        spec.remove_prefix(end+1);
    }
}

// A bare line number selects exactly one line. An open end means through EOF.
inline Json read_spec(const string& spec) {
    auto colon = spec.rfind(':');
    if (spec.empty() || !colon) throw std::invalid_argument("Expected FILE[:START[-END]]");
    if (colon == string::npos) return {{"path",spec}};
    const auto dash = spec.find('-',colon+1);
    auto start = integer("Range start",spec.substr(colon+1,dash-colon-1));
    Json range = {{"path",spec.substr(0,colon)},{"start",start}};
    if (dash == string::npos) range["end"] = start;
    else if (dash+1 < spec.size()) range["end"] = integer("Range end",spec.substr(dash+1));
    return range;
}

// Presentation flags stay outside the shared CLI/MCP query object.
inline Json arguments(const string& command, int argc, char** argv, std::filesystem::path& root,
                      bool& json, bool& headers) {
    const bool locate = command == "locate" || command == "pack", agg = command == "agg", web = command == "web";
    const bool read = command == "read", search = command == "search";
    const char* hint = agg ? "\nvif agg PATH ... [--where k=v,...] [--group-by FIELD] [--unique-by ID]"
                             " [--top K] [--mode rank|count|filter|dedupe]" : "";
    Json args = Json::object();
    if (!web) args["op"] = agg ? "aggregate" : command;
    std::set<string> seen;
    bool positional = false;
    for (int i = 2; i < argc; ++i) {
        string flag = argv[i];
        if (!positional && flag == "--") { positional = true; continue; }
        if (positional || flag.empty() || flag[0] != '-') {
            if (read) args["ranges"].push_back(read_spec(flag));
            else if (search && !args.contains("pattern")) args["pattern"] = flag;
            else if (locate) {
                if (args.contains("query")) throw std::invalid_argument("Quote the " + command + " query and use --paths for files");
                args["query"] = flag;
            } else args[web ? "urls" : "paths"].push_back(flag);
            continue;
        }
        if (search && flag == "-F") flag = "--fixed-strings";
        if (search && flag == "-n") continue; // Text matches always include line numbers.
        if (search && flag == "-i") flag = "--ignore-case";
        if (search && flag == "-C") flag = "--context";
        else if (search && flag.rfind("-C",0) == 0) flag = "--context=" + flag.substr(2);
        const auto equals = flag.find('=');
        string value;
        if (equals != string::npos) {
            value = flag.substr(equals+1);
            flag.resize(equals);
        }
        // These aliases take a field, never a boolean. Normalize before
        // duplicate detection so a second spelling cannot override the first.
        if (agg && (flag == "--unique" || flag == "--dedupe")) flag = "--unique-by";
        const bool list = (locate && flag == "--paths") || ((locate || search) && flag == "--globs");
        if (!list && !(agg && flag == "--where") && !seen.insert(flag).second)
            throw std::invalid_argument("Duplicate option " + flag);
        if (flag == "--json") {
            if (equals != string::npos) throw std::invalid_argument("--json takes no value");
            json = true;
            continue;
        }
        if ((read && flag == "--no-headers") || (search && (flag == "--ignore-case" || flag == "--fixed-strings"))) {
            if (equals != string::npos) throw std::invalid_argument(flag + " takes no value");
            if (read) headers = false;
            else args[flag == "--fixed-strings" ? "fixed_strings" : "ignore_case"] = true;
            continue;
        }
        if (web && flag == "--follow" && equals == string::npos) {
            // A bare flag can precede the URL as well as another option.
            string_view next = i+1 < argc ? argv[i+1] : "";
            if (next.empty() || next.substr(0,2) == "--" || next.find("://") != next.npos) value = "8";
        }
        if (web && flag == "--first-match") {
            if (equals != string::npos) throw std::invalid_argument("--first-match takes no value");
            args["first_match"] = true;
            continue;
        }
        if (locate && flag == "--no-tests") {
            if (equals != string::npos) throw std::invalid_argument("--no-tests takes no value");
            args["include_tests"] = false;
            continue;
        }
        if (equals == string::npos && value.empty() && i+1 < argc && string_view(argv[i+1]).substr(0,2) != "--")
            value = argv[++i];
        if (value.empty()) throw std::invalid_argument("Missing value or unknown option " + flag + hint);
        if (!web && flag == "--root") root = value;
        else if (flag == "--max-bytes") args["max_bytes"] = integer(flag,value);
        else if (flag == "--max-tokens") args["max_tokens"] = integer(flag,value);
        else if (list) {
            auto& items = args[flag.substr(2)];
            items.push_back(value);
            while (i+1 < argc && argv[i+1][0] != '-') items.push_back(argv[++i]);
        } else if ((locate && flag == "--depth") || ((locate || search) && flag == "--limit"))
            args[flag.substr(2)] = integer(flag,value);
        else if (search && flag == "--context") args["context_lines"] = integer(flag,value);
        else if (agg && flag == "--where") {
            while (value.back() == ',' && i+1 < argc && string_view(argv[i+1]).substr(0,2) != "--")
                value += argv[++i];
            predicates(args["where"],value);
        }
        else if (agg && flag == "--group-by") args["group_by"] = value;
        else if (agg && flag == "--unique-by") args["unique_by"] = value;
        else if (agg && flag == "--top") args["top_k"] = integer(flag,value);
        else if (agg && flag == "--mode") args["mode"] = value;
        else if (web && flag == "--cache-dir") web_cache(value);
        else if (web && flag == "--follow") args["follow_links"] = {{"max_pages",integer(flag,value)}};
        else if (web && (flag == "--query" || flag == "--selector" || flag == "--path" ||
                         flag == "--filter" || flag == "--format")) args[flag.substr(2)] = value;
        else throw std::invalid_argument("Unknown " + command + " option " + flag + hint);
    }
    if (locate && !args.contains("query")) throw std::invalid_argument("Expected " + command + " QUERY [--paths FILE ...]");
    if (read && !args.contains("ranges")) throw std::invalid_argument("Expected read FILE[:START[-END]] ...");
    if (search && !args.contains("pattern")) throw std::invalid_argument("Expected search PATTERN [PATH ...]");
    if (json && !headers) throw std::invalid_argument("--no-headers only applies to text output");
    if (agg && !args.contains("paths")) throw std::invalid_argument("Expected agg PATH [PATH ...]");
    if (web && !args.contains("urls")) throw std::invalid_argument("Expected web URL [URL ...]");
    return args;
}
} // namespace vif::cli
