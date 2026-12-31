#pragma once
#include "filter_text.hpp"
#include <initializer_list>

namespace vif::packages {
using namespace vif::filter_text;

inline bool begins(View line, std::initializer_list<View> prefixes) {
    for (auto prefix : prefixes)
        if (starts(line, prefix)) return true;
    return false;
}

inline string outdated(View raw) {
    auto first = take(raw);
    if (!starts(first, "Package") || !has(first, "Current") || !has(first, "Wanted") || !has(first, "Latest"))
        return {};
    string out;
    unpad(out, first);
    while (!raw.empty()) unpad(out, take(raw));
    return out;
}

// Keep the affected package, vulnerability range, severity, advisory URL,
// dependency chain and remediation. Only discard repeated paths and table rules.
inline string audit(View raw) {
    string out;
    bool recognized = false;
    while (!raw.empty()) {
        auto row = take(raw);
        auto s = trim(row);
        recognized |= s == "# npm audit report" || starts(s, "Severity:") || has(s, "vulnerabilities found");
        if (s.empty() || begins(s, {"node_modules/", "┌─", "├─", "└─"})) continue;
        if (starts(s, "│"))
            unpad(out, s);
        else {
            out += row;
            out += '\n';
        }
    }
    return recognized ? out : string{};
}

inline bool progress(View kind, View s) {
    if (kind == "npm-install")
        return begins(s, {"npm http fetch ", "npm http cache ", "npm sill ", "npm silly ", "npm timing ",
                          "npm verbose ", "npm verb "});
    if (kind == "pnpm-install")
        return starts(s, "Progress: resolved ") || (s.size() >= 4 && s.find_first_not_of("+-") == View::npos);
    if (kind == "yarn-install")
        return begins(s, {"verbose ", "➤ YN0013:", "➤ YN0000: ┌", "➤ YN0000: └"}) ||
               (s.size() > 5 && s[0] == '[' && s[1] >= '0' && s[1] <= '9' && s[2] == '/' && s[3] >= '0' &&
                s[3] <= '9' && s[4] == ']');
    if (kind == "bun-install")
        return begins(s, {"Resolving dependencies", "Resolved, downloaded and extracted", "Saved lockfile"});
    if (kind == "pip-install")
        return begins(s, {"Collecting ", "Requirement already satisfied: ", "Using cached ", "Downloading ",
                          "Building wheel for ", "Preparing metadata ", "Installing collected packages:",
                          "Getting requirements to build wheel", "Installing build dependencies", "━━━━━━━━"});
    if (kind == "uv-sync" || kind == "uv-pip-install")
        return begins(s, {"Downloading ", "Downloaded ", "Building ", "Built ", "Preparing ", "Unpacking "});
    return false;
}

inline string compact(View kind, View raw, bool failed) {
    const auto first = raw.find_first_not_of(" \n\t");
    if (first == View::npos || raw[first] == '{' || starts(raw.substr(first), "[{")) return {};
    if (kind == "npm-outdated") return outdated(raw);
    if (kind == "npm-audit" || kind == "pnpm-audit") return audit(raw);

    size_t hidden = 0, satisfied = 0, added = 0;
    constexpr View success = "Successfully installed ";
    bool summarized = false;
    const bool list =
        kind == "uv-sync" || kind == "uv-pip-install" || kind == "pnpm-install" || kind == "bun-install";
    string out;
    while (!raw.empty()) {
        const auto row = take(raw), s = trim(row);
        // Preserve error and peer-conflict explanations even in progress rows.
        const bool diagnostic = has(s, "WARN") || has(s, "warn") || has(s, "ERR") || has(s, "error") ||
                                has(s, "Error") || has(s, "Warn") || has(s, "Failed") || has(s, "failed") ||
                                has(s, "peer ") || has(s, "conflict") || has(s, "deprecated");
        if (!diagnostic && progress(kind, s)) {
            if (starts(s, "Requirement already satisfied: "))
                ++satisfied;
            else
                ++hidden;
            continue;
        }
        // Long pip success lines and uv/bun/pnpm dependency inventories are
        // useful in small quantities. Never sample removals, upgrades or errors.
        if (!diagnostic && !failed && list && starts(s, "+ ") && (has(s, "==") || has(s, "@")) &&
            s.find_first_of(" \t", 2) == View::npos && ++added > 8)
            continue;
        if (kind == "pip-install" && !failed && !diagnostic && starts(s, success) && s.size() > 256) {
            auto names = s.substr(success.size());
            size_t n = 0;
            while (!names.empty()) {
                ++n;
                const auto end = names.find_first_of(" \t");
                if (end == View::npos) break;
                names = trim(names.substr(end));
            }
            summarized = true;
            out += "Successfully installed " + to_string(n) + " packages\n";
            continue;
        }
        out += row;
        out += '\n';
    }
    if (!summarized && !hidden && !satisfied && added <= 8) return {};
    if (satisfied) out += "[already satisfied: " + to_string(satisfied) + "]\n";
    if (hidden) out += "[" + to_string(hidden) + " progress lines omitted]\n";
    if (added > 8) out += "[" + to_string(added - 8) + " more packages added]\n";
    return out;
}
} // namespace vif::packages
