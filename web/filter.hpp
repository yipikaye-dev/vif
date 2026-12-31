#pragma once
#include "web.hpp"
#include <algorithm>
#include <array>
#include <chrono>
#include <memory>
#define PCRE2_CODE_UNIT_WIDTH 8
#include <pcre2.h>

namespace vif::web {
// Compile once per batch. Callouts bound even a single pathological long line,
// where PCRE2's own match limit would reset for each starting position.
class LineFilter {
    using Clock = std::chrono::steady_clock;
    std::unique_ptr<pcre2_code, decltype(&pcre2_code_free)> code{nullptr, pcre2_code_free};
    std::unique_ptr<pcre2_match_data, decltype(&pcre2_match_data_free)> data{nullptr, pcre2_match_data_free};
    std::unique_ptr<pcre2_match_context, decltype(&pcre2_match_context_free)> context{
        pcre2_match_context_create(nullptr), pcre2_match_context_free};
    Clock::time_point deadline;
    size_t steps = 0;

    bool exhausted() {
        return (++steps & 4095) == 0 && Clock::now() > deadline;
    }

public:
    void begin() { deadline = Clock::now() + std::chrono::milliseconds(500); }

    bool matches(View line) {
        int rc = pcre2_match(code.get(), reinterpret_cast<PCRE2_SPTR>(line.data()),
                             line.size(), 0, 0, data.get(), context.get());
        if (exhausted() || (rc < 0 && rc != PCRE2_ERROR_NOMATCH))
            throw runtime_error("Regex limit reached or invalid UTF-8");
        return rc >= 0;
    }

    explicit LineFilter(const string& pattern) {
        if (pattern.empty() || pattern.size() > 2048)
            throw runtime_error("Expected a 1-2048 byte filter regex");
        int error;
        PCRE2_SIZE offset;
        code.reset(pcre2_compile(reinterpret_cast<PCRE2_SPTR>(pattern.data()), pattern.size(),
            PCRE2_UTF | PCRE2_UCP | PCRE2_NEVER_BACKSLASH_C | PCRE2_AUTO_CALLOUT,
            &error, &offset, nullptr));
        if (!code) throw runtime_error("Invalid filter regex at byte " + std::to_string(offset));
        data.reset(pcre2_match_data_create_from_pattern(code.get(), nullptr));
        if (!data || !context) throw std::bad_alloc();
        pcre2_set_callout(context.get(), [](pcre2_callout_block*, void* opaque) {
            return static_cast<LineFilter*>(opaque)->exhausted() ? PCRE2_ERROR_CALLOUT : 0;
        }, this);
        pcre2_set_match_limit(context.get(), 100000);
        pcre2_set_depth_limit(context.get(), 256);
        pcre2_set_heap_limit(context.get(), 4096);
    }

    void apply(Projection& projection, size_t limit) {
        begin();
        View rest = projection.data.get_ref<const string&>();
        string output;
        std::array<View, 6> pending{};
        View fence;
        bool first = true;
        auto append = [&](View line) {
            if (!first) output += '\n';
            first = false;
            output += line;
        };
        while (!rest.empty()) {
            auto end = rest.find_first_of("\r\n");
            auto line = rest.substr(0, end);
            if (end == View::npos) rest = {};
            else rest.remove_prefix(end + (rest.substr(end, 2) == "\r\n" ? 2 : 1));

            // Emit each ATX heading once, when its first descendant matches.
            // Ignore comment lines in fenced code and discard stale siblings.
            bool heading = false;
            auto prefix = line.substr(0, 3);
            if (!fence.empty()) {
                if (prefix == fence) fence = {};
            } else if (prefix == "```" || prefix == "~~~") fence = prefix;
            else if (!line.empty() && line.front() == '#') {
                size_t level = line.find_first_not_of('#');
                if (level <= pending.size() && (line[level] == ' ' || line[level] == '\t')) {
                    pending[level-1] = line;
                    std::fill(pending.begin() + level, pending.end(), View{});
                    heading = true;
                }
            }
            if (!matches(line)) continue;
            for (auto& section : pending) {
                if (!section.empty()) append(section);
                section = {};
            }
            if (!heading) append(line);
            if (output.size() > limit) { projection.truncated = true; break; }
        }
        projection.data = std::move(output);
    }
};
} // namespace vif::web
