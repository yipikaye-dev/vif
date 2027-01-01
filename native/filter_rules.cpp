#include "declarative.hpp"
#include "file_checks.h"
#include "filter_text.hpp"
#include <algorithm>
#include <chrono>
#include <stdexcept>
#define PCRE2_CODE_UNIT_WIDTH 8
#include <pcre2.h>

namespace vif::declarative {
namespace {
using std::string;
using View = std::string_view;
using Code = std::unique_ptr<pcre2_code, decltype(&pcre2_code_free)>;
constexpr size_t max_input = 4 * 1024 * 1024;

Code compile(View pattern) {
    if (pattern.empty() || pattern.size() > 256) throw std::invalid_argument("Expected 1..256 regex bytes");
    int err;
    PCRE2_SIZE offset;
    const auto flags = PCRE2_UTF | PCRE2_UCP | PCRE2_NEVER_BACKSLASH_C | PCRE2_AUTO_CALLOUT;
    Code code(pcre2_compile(reinterpret_cast<PCRE2_SPTR>(pattern.data()), pattern.size(), flags, &err, &offset,
                            nullptr),
              pcre2_code_free);
    if (!code) throw std::invalid_argument("Invalid filter regex at byte " + std::to_string(offset));
    return code;
}

// Compiled patterns are immutable. Offsets and resource budgets are shared
// across all patterns and rows of one invocation, never across callers.
struct Exhausted {};
struct Matcher {
    using Clock = std::chrono::steady_clock;
    // Under TSan a scheduling pause during PCRE2 callouts can exhaust the
    // wall clock alone. Keep the work, memory and output limits identical.
#ifdef VIF_TSAN_TEST
    static constexpr auto time_limit = std::chrono::seconds(5);
#else
    static constexpr auto time_limit = std::chrono::milliseconds(100);
#endif
    const Clock::time_point deadline = Clock::now() + time_limit;
    static constexpr size_t scan_limit = 128 * 1024 * 1024;
    size_t steps = 0, calls = 0, bytes = 0, cursor = 0, traversed = 0;
    std::unique_ptr<pcre2_match_context, decltype(&pcre2_match_context_free)> ctx{
        pcre2_match_context_create(nullptr), pcre2_match_context_free};
    std::unique_ptr<pcre2_match_data, decltype(&pcre2_match_data_free)> data{pcre2_match_data_create(1, nullptr),
                                                                             pcre2_match_data_free};

    // PCRE2's per-match limit resets on each unanchored start position.
    // A greedy lookahead can traverse a whole line between just two
    // callouts. Charge repeated forward scans as well as callout count.
    static int check(pcre2_callout_block *block, void *opaque) {
        auto &work = *static_cast<Matcher *>(opaque);
        if (block->current_position > work.cursor) work.traversed += block->current_position - work.cursor;
        work.cursor = block->current_position;
        if (work.traversed > scan_limit || ++work.steps >= 4000000 ||
            ((work.steps & 127) == 0 && Clock::now() >= work.deadline))
            return PCRE2_ERROR_CALLOUT;
        return 0;
    }
    Matcher() {
        if (!ctx || !data) throw Exhausted{};
        pcre2_set_callout(ctx.get(), check, this);
        pcre2_set_depth_limit(ctx.get(), 128);
        pcre2_set_match_limit(ctx.get(), 20000);
        pcre2_set_heap_limit(ctx.get(), 512); // KiB
    }
    const PCRE2_SIZE *find(const Code &pattern, View row, size_t start = 0) {
        bytes += row.size() - start;
        if (bytes > scan_limit || ++calls > 1000000) throw Exhausted{};
        cursor = start;
        int rc = pcre2_match(pattern.get(), reinterpret_cast<PCRE2_SPTR>(row.data()), row.size(), start,
                             PCRE2_NO_UTF_CHECK, data.get(), ctx.get());
        if (rc == PCRE2_ERROR_NOMATCH) return nullptr;
        if (rc < 0) throw Exhausted{};
        return pcre2_get_ovector_pointer(data.get());
    }
    bool any(const std::vector<Code> &patterns, View row) {
        for (const auto &code : patterns)
            if (find(code, row)) return true;
        return false;
    }

    // Literal replacement text only. A zero-width match must advance by one
    // entire Unicode scalar before trying another match on the same line.
    void replace(string &row, const Code &code, View with) {
        string out;
        size_t start = 0, copied = 0, matches = 0;
        while (const auto *span = find(code, row, start)) {
            if (span[0] < start || span[1] < span[0] || span[1] > row.size() || ++matches > 1024)
                throw Exhausted{};
            out.append(row, copied, span[0] - copied);
            out += with;
            copied = start = span[1];
            if (out.size() > max_input) throw Exhausted{};
            if (span[0] == span[1]) {
                if (start == row.size()) break;
                do {
                    ++start;
                } while (start < row.size() && (row[start] & 0xc0) == 0x80);
            }
        }
        if (matches) {
            out.append(row, copied);
            if (out.size() > max_input) throw Exhausted{};
            row.swap(out);
        }
    }
};

struct Row {
    string text;
    int rank;
    bool newline;
    size_t count = 1;
    bool include = false;
};

string render(std::vector<Row> &rows, size_t budget) {
    for (auto &row : rows) {
        if (row.count > 1) row.text += " x" + std::to_string(row.count);
        if (row.newline) row.text += '\n';
    }
    // Reserve space for explicit keeps and diagnostics, then head/tail, then
    // ordinary lines. Restore original order; prefer whole lines to fragments.
    size_t left = budget;
    Row *first = nullptr;
    for (int rank : {0, 1, 2}) {
        for (auto &row : rows) {
            if (row.rank != rank || row.text.empty()) continue;
            if (!first) first = &row;
            if (row.text.size() <= left) {
                row.include = true;
                left -= row.text.size();
            }
        }
        if (first && left == budget) {
            auto &text = first->text;
            while (left && (text[left] & 0xc0) == 0x80) --left;
            return text.substr(0, left);
        }
    }
    string result;
    result.reserve(budget - left);
    for (const auto &row : rows)
        if (row.include) result += row.text;
    return result;
}
} // namespace

struct Engine::Impl {
    Rule rule;
    std::vector<Code> strip, keep, replace;
    Code diagnostic = compile(
        R"((?i:\b(?:warn(?:ings?)?|err(?:ors?)?|fail(?:ed|ures?)?|fatal|panic|exception|critical|traceback)\b)|(?:Error|Exception)\b)");

    explicit Impl(const Rule &spec) : rule(spec) {
        if (rule.strip.size() + rule.keep.size() + rule.replace.size() > 32)
            throw std::invalid_argument("Expected at most 32 filter patterns");
        for (const auto &pattern : rule.strip) strip.push_back(compile(pattern));
        for (const auto &pattern : rule.keep) keep.push_back(compile(pattern));
        for (const auto &sub : rule.replace) {
            if (sub.with.size() > 256 || !vif_valid_text(sub.with.data(), sub.with.size(), 0))
                throw std::invalid_argument("Invalid replacement text");
            replace.push_back(compile(sub.pattern));
        }
    }

    string filter(View input, bool failed) const {
        Matcher match;
        const bool errors_only = failed && rule.on_error == "keep";
        size_t remaining =
            std::count(input.begin(), input.end(), '\n') + (!input.empty() && input.back() != '\n');
        if (remaining > 131072) throw Exhausted{};
        std::vector<Row> rows;
        size_t size = 0, index = 0;
        while (!input.empty()) {
            const size_t before = input.size();
            const View line = filter_text::take(input);
            const bool newline = line.size() < before;
            const bool edge = index++ < rule.keep_head || remaining <= rule.keep_tail;
            --remaining;
            const bool chosen = match.any(keep, line);
            if (!chosen && !edge && !errors_only && match.any(strip, line)) continue;
            const bool priority = chosen || match.find(diagnostic, line);
            if (!priority && !edge && errors_only) continue;

            string text(line);
            for (size_t i = 0; i < replace.size(); ++i) match.replace(text, replace[i], rule.replace[i].with);
            const int rank = priority ? 0 : edge ? 1 : 2;
            if (rule.dedup && !rows.empty() && rows.back().text == text) {
                auto &last = rows.back();
                ++last.count;
                last.rank = std::min(last.rank, rank);
                last.newline = newline;
            } else {
                size += text.size();
                if (size > max_input) throw Exhausted{};
                rows.push_back({std::move(text), rank, newline});
            }
        }
        return render(rows, rule.max_bytes);
    }
};

Engine::Engine(const Rule &rule) : impl(std::make_shared<Impl>(rule)) {}

string Engine::apply(View raw, int exit_code) const {
    if (raw.empty() || raw.size() > max_input || (exit_code && impl->rule.on_error == "passthrough") ||
        !vif_valid_text(raw.data(), raw.size(), 0))
        return string(raw);
    View input = raw;
    string plain;
    if (impl->rule.strip_ansi && raw.find_first_of("\033\r") != View::npos) {
        if (!filter_text::plain_text(raw, plain)) return string(raw);
        input = plain;
    }
    try {
        auto result = impl->filter(input, exit_code != 0);
        if (result.size() < raw.size() && (!exit_code || !result.empty())) return result;
    } catch (const Exhausted &) {
        // Never return a partially filtered stream on a resource or regex error.
    }
    return string(raw);
}
} // namespace vif::declarative
