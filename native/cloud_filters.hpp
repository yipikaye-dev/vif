#pragma once
#include "../vif.hpp"
#include "filter_text.hpp"

namespace vif::cloud {
using namespace vif::filter_text;

// Keep the entire table, including unhealthy containers, restarts and events.
// Collapse padding only after recognizing the tool's human-readable header.
inline string table(View kind, View raw) {
    auto rest = raw;
    const auto head = trim(take(rest));
    if (kind == "docker-images") {
        if (!(starts(head, "REPOSITORY") && has(head, "TAG") && has(head, "IMAGE ID")) &&
            !(starts(head, "IMAGE ") && has(head, "ID") && has(head, "SIZE")))
            return {};
    } else if (kind == "docker-compose-ps") {
        if (!starts(head, "NAME") || !has(head, "STATUS")) return {};
    } else if (kind == "kubectl-events") {
        if (!has(head, "TYPE") || !has(head, "REASON") || !has(head, "MESSAGE")) return {};
    } else if (kind == "kubectl-top") {
        if (!has(head, "NAME") || !has(head, "CPU") || !has(head, "MEMORY")) return {};
    } else
        return {};
    string out;
    while (!raw.empty()) unpad(out, take(raw));
    return out;
}

inline string logs(View raw) {
    string out;
    while (!raw.empty()) {
        auto block = raw;
        const auto line = take(raw);
        size_t count = 1;
        while (!raw.empty()) {
            auto next = raw;
            if (take(next) != line) break;
            raw = next;
            ++count;
        }
        block = block.substr(0, block.size() - raw.size());
        if (count == 1) {
            out += block;
            continue;
        }
        const string suffix = " x" + to_string(count) + (block.back() == '\n' ? "\n" : "");
        if (line.size() + suffix.size() >= block.size())
            out += block;
        else {
            out += line;
            out += suffix;
        }
    }
    return out;
}

inline string describe(View raw) {
    bool named = false, recognized = false;
    size_t skip_indent = View::npos;
    string out;
    while (!raw.empty()) {
        const auto full = take(raw);
        auto line = trim(full);
        if (line.empty()) continue;
        const size_t indent = full.find_first_not_of(" \t");
        if (indent > skip_indent) continue;
        skip_indent = View::npos;
        if (starts(line, "Annotations:") || starts(line, "Managed Fields:") || starts(line, "managedFields:")) {
            skip_indent = indent;
            continue;
        }
        named |= starts(line, "Name:");
        recognized |= starts(line, "Namespace:") || starts(line, "Status:") || starts(line, "Events:") ||
                      starts(line, "Conditions:");
        out.append(indent / 2, ' ');
        unpad(out, line);
    }
    return named && recognized ? out : string{};
}

// BuildKit's numbered progress records and legacy Docker layer messages
// interleave arbitrary build output. Keep unrecognized payloads verbatim.
inline string build(View raw, bool failed) {
    size_t skipped = 0;
    bool known = false, error = false;
    string out;
    while (!raw.empty()) {
        auto line = take(raw);
        auto msg = trim(line);
        const bool is_error =
            has(msg, "ERROR") || has(msg, "failed") || has(msg, "error:") || has(msg, "non-zero code");
        const bool diagnostic = is_error || has(msg, "WARN") || has(msg, "warning:");
        error |= is_error;
        if (msg.size() > 2 && msg[0] == '#' && msg[1] >= '0' && msg[1] <= '9') {
            auto at = msg.find_first_not_of("0123456789", 1);
            if (at != View::npos && msg[at] == ' ') {
                auto body = trim(msg.substr(at));
                known |= starts(body, "[") || starts(body, "DONE") || starts(body, "CACHED");
                if (!diagnostic && (starts(body, "transferring ") || starts(body, "extracting ") ||
                                    starts(body, "sha256:") || starts(body, "resolve ") || starts(body, "DONE") ||
                                    starts(body, "CACHED") || starts(body, "exporting layers"))) {
                    ++skipped;
                    continue;
                }
            }
        }
        known |=
            starts(msg, "Step ") || starts(msg, "Successfully built ") || starts(msg, "Successfully tagged ");
        if (!diagnostic && (starts(msg, "Sending build context to Docker daemon") ||
                            starts(msg, "Removing intermediate container ") || starts(msg, "---> "))) {
            ++skipped;
            continue;
        }
        out += line;
        out += '\n';
    }
    if (!known || !skipped || (failed && !error)) return {};
    return out + "[" + to_string(skipped) + " layer progress lines omitted]\n";
}

// Never replace a confirmation prompt or guess what an unfamiliar plan means.
// Preserve changes, resource addresses, final counts, outputs and diagnostics.
inline string terraform(View raw) {
    size_t skipped = 0;
    bool summary = false, error = false, resource = false;
    string out;
    while (!raw.empty()) {
        auto line = take(raw);
        const auto s = trim(line);
        if (starts(s, "Enter a value:") || starts(s, "Do you want to perform these actions")) return {};
        summary |= starts(s, "Plan:") || starts(s, "Apply complete!") || starts(s, "No changes.") ||
                   starts(s, "Destroy complete!") || starts(s, "Changes to Outputs:");
        error |= starts(s, "Error:") || starts(s, "│ Error:");
        if (starts(s, "# ")) resource = true;
        if (summary || error || starts(s, "╷") || starts(s, "Warning:")) resource = false;
        const bool unchanged = resource && starts(line, "    ") && has(s, " = ") && !s.empty() &&
                               s.find_first_of("+-~#") != 0 && !has(s, "->");
        // Match only the address prefix. A changed attribute may itself
        // contain a Terraform progress message, which is still real evidence.
        const auto space = s.find_first_of(" \t");
        const auto progress = space && space != View::npos && s[space - 1] == ':' ? s.substr(space + 1) : View{};
        if (!error && (unchanged || starts(progress, "Refreshing state...") ||
                       starts(progress, "Still creating...") || starts(progress, "Still modifying...") ||
                       starts(progress, "Still destroying...") || (starts(s, "# (") && has(s, "unchanged")))) {
            ++skipped;
            continue;
        }
        out += line;
        out += '\n';
    }
    // A detailed-exitcode plan with changes exits 2 and still has a summary.
    if (!skipped || (!summary && !error)) return {};
    return "[" + to_string(skipped) + " unchanged or progress lines omitted]\n" + out;
}

inline bool aws_key(View key) {
    for (View suffix :
         {"Id",      "ID",        "Ids",        "IDs",         "Arn",      "ARN",    "Arns",   "ARNs",
          "Name",    "Names",     "State",      "Status",      "Code",     "Error",  "Errors", "Reason",
          "Message", "Count",     "Type",       "Address",     "Region",   "Zone",   "Health", "Tags",
          "Time",    "NextToken", "NextMarker", "IsTruncated", "Failures", "Failure"})
        if (key.size() >= suffix.size() && key.substr(key.size() - suffix.size()) == suffix) return true;
    return key == "id" || key == "name" || key == "state" || key == "status" || key == "error" ||
           key == "errors" || key == "message" || key == "arn" || key == "Key" || key == "Size";
}

// Keep the original nesting. Do not merge array elements from different
// resources or discard an entire error payload just because it is unusual.
inline bool project(Json &value, size_t &removed) {
    bool kept = false;
    if (value.is_array()) {
        for (auto &item : value) kept |= project(item, removed);
    } else if (value.is_object()) {
        for (auto it = value.begin(); it != value.end();) {
            if (aws_key(it.key()) || project(*it, removed)) {
                kept = true;
                ++it;
            } else {
                it = value.erase(it);
                ++removed;
            }
        }
    }
    return kept;
}

inline string aws(View raw) {
    const auto start = raw.find_first_not_of(" \t\n");
    if (start == View::npos) return {};
    raw.remove_prefix(start);
    if (raw.front() == '{' || raw.front() == '[') {
        struct TooLarge {};
        size_t nodes = 0, removed = 0;
        try {
            auto data = Json::parse(
                raw,
                [&](int depth, auto, auto &) {
                    if (depth > 48 || ++nodes > 200000) throw TooLarge{};
                    return true;
                },
                false);
            if (data.is_discarded() || !project(data, removed)) return {};
            auto out = data.dump();
            if (removed) out = "[AWS summary, " + to_string(removed) + " fields omitted]\n" + out;
            return out + "\n";
        } catch (TooLarge &) {
            return {};
        } catch (const Json::exception &) {
            return {};
        }
    }
    // AWS tables have horizontal rules and pipe-delimited columns.
    if (!starts(raw, "----") && !starts(raw, "+---")) return {};
    bool columns = false;
    string out;
    while (!raw.empty()) {
        auto s = trim(take(raw));
        if (s.empty() || s.find_first_not_of("+-=") == View::npos) continue;
        if (s.front() != '|' || s.back() != '|') return {};
        columns = true;
        unpad(out, s);
    }
    return columns ? out : string{};
}

inline string compact(View kind, View raw, bool failed) {
    if (kind == "docker-build") return build(raw, failed);
    if (kind == "terraform-plan" || kind == "terraform-apply") return terraform(raw);
    if (kind == "aws") return aws(raw);
    if (failed) return {};
    if (kind == "docker-compose-logs") return logs(raw);
    if (kind == "kubectl-describe") return describe(raw);
    return table(kind, raw);
}
} // namespace vif::cloud
