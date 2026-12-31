#pragma once
#include "../vif.hpp"
#include <algorithm>
#include <charconv>
#include <cstdint>
#include <string_view>

namespace vif {
// Explicit local CLI execution. Never exposed through the MCP tool dispatcher.
int check_cli(int argc, char** argv);
void verify_release_binary(const std::filesystem::path& image, const std::string& expected);

// Only initialized by the MCP entry point. An optional pin further restricts
// the built-in check command set to one exact argv.
struct Checks {
    bool enabled = false;
    Json pin = nullptr;
    void validate() const;
    Json run(const Json& args, Budget budget) const;
};

// Pure output classifiers used by both the check runner and the proxy.
// They must not interpret a pasted filename as an instruction to read it.
namespace diagnostics {
using View = std::string_view;
// Format captured output offline, without running a child or opening source files.
std::string summarize_capture(View output, int exit_code);
inline bool starts(View line, View prefix) {
    return line.substr(0, prefix.size()) == prefix;
}
inline bool has(View line, View part) {
    return line.find(part) != View::npos;
}

inline bool python_frame(View line) {
    return starts(line, "File \"") && has(line, "\", line ");
}

inline bool python_library(View frame) {
    return has(frame, "/lib/python3") || has(frame, "/lib/python2") || has(frame, "/site-packages/") ||
           has(frame, "/dist-packages/") || starts(frame, "File \"<frozen ");
}

inline bool failure(View line, bool compact) {
    return starts(line, "not ok ") || starts(line, "✖ ") || starts(line, "FAIL ") || starts(line, "FAILED ") ||
           starts(line, "--- FAIL: ") || (starts(line, "test ") && has(line, " ... FAILED")) ||
           (compact && (has(line, "***Failed") || has(line, "***Exception") || starts(line, "[  FAILED  ]") ||
                        starts(line, "❯ ")));
}

inline bool diagnostic(View line, bool compact) {
    return has(line, "error:") || has(line, "Error") || has(line, "error[") || starts(line, "expected") ||
           starts(line, "actual") || starts(line, "Expected") || starts(line, "Received") ||
           starts(line, "operator:") || starts(line, "E ") || starts(line, "panic") || starts(line, "at ") ||
           has(line, " !== ") || has(line, "undefined reference") || has(line, "Assertion") ||
           (compact &&
            (has(line, "panicked at") || has(line, ": error ") || starts(line, "error ") ||
             starts(line, "ERROR ") || starts(line, ">>> ") || starts(line, "fatal:") || starts(line, "--> ") ||
             starts(line, "assertion ") || has(line, " exception:") || has(line, "Exception:")));
}

// These runners report total cases (including skipped and failed tests)
// instead of a simple "N passed". Never subtract an unknown component.
struct RunnerTotals {
    int64_t passed = -1, skipped = -1;
};

inline bool runner_totals(View line, RunnerTotals& totals) {
    auto after = [&](View marker, int64_t fallback = 0) -> int64_t {
        auto pos = line.find(marker);
        if (pos == View::npos) return fallback;
        pos = line.find_first_not_of(" \t", pos + marker.size());
        unsigned n;
        if (pos == View::npos || std::from_chars(line.data() + pos, line.data() + line.size(), n).ec != std::errc{})
            return -1;
        return n;
    };
    int64_t cases = -1, failed = 0, errors = 0, skipped = 0;
    if ((starts(line, "Passed!") || starts(line, "Failed!")) && has(line, "Total:")) {
        totals.passed = after("Passed:", -1);
        totals.skipped = after("Skipped:", -1);
        return totals.passed >= 0;
    }
    if (starts(line, "Tests run: ") || starts(line, "[INFO] Tests run: ") || starts(line, "[ERROR] Tests run: ")) {
        cases = after("Tests run: ");
        failed = after("Failures:", -1);
        errors = after("Errors:", -1);
        skipped = after("Skipped:", -1);
    } else if (starts(line, "Tests: ") && has(line, "Assertions:")) {
        cases = after("Tests: ");
        failed = after("Failures:");
        errors = after("Errors:");
        skipped = after("Skipped:") + after("Incomplete:") + after("Risky:");
    } else if (starts(line, "OK (") && has(line, " test") && has(line, " assertion")) {
        cases = after("OK (");
    } else if (!line.empty() && line.front() >= '0' && line.front() <= '9') {
        auto space = line.find(' ');
        if (space == View::npos) return false;
        const auto rest = line.substr(space);
        if (starts(rest, " examples, ") || starts(rest, " example, ")) {
            cases = after("");
            failed = after(starts(rest, " examples, ") ? " examples, " : " example, ");
            if (has(rest, " pending")) skipped = after(" failures, ", after(" failure, ", -1));
        } else if (starts(rest, " tests completed") || starts(rest, " test completed")) {
            cases = after("");
            if (has(rest, " failed")) failed = after("completed, ");
            if (has(rest, " skipped")) skipped = after("failed, ", after("completed, ", -1));
        }
    }
    if (cases < 0) return false;
    if (skipped >= 0 && failed >= 0 && errors >= 0 && cases >= skipped + failed + errors) {
        totals.skipped = skipped;
        totals.passed = cases - failed - errors - skipped;
    }
    return true;
}

// Recognize complete count lines separately from individual passing tests.
// A failed run still needs its pass count, including when the runner prints
// the two counts on separate lines. Callers supply unstyled, left-trimmed text.
inline bool test_summary(View line) {
    if (line.empty() || line.size() > 512) return false;
    line = line.substr(0, line.find_last_not_of(" \t\r") + 1);
    RunnerTotals totals;
    if (runner_totals(line, totals)) return true;
    for (View marker : {"# pass ", "# fail ", "# skipped ", "ℹ pass ", "ℹ fail ", "ℹ skipped "}) {
        if (!starts(line, marker)) continue;
        line.remove_prefix(marker.size());
        return !line.empty() && line.find_first_not_of("0123456789") == View::npos;
    }
    // pytest banners, Jest/Vitest and Cargo.
    for (View marker : {"===", "Tests:", "Tests ", "Test Suites:", "Test Files ", "test result: FAILED.", "test result: ok."}) {
        if (!starts(line, marker)) continue;
        line.remove_prefix(marker.size());
        auto start = line.find_first_not_of("= \t");
        if (start == View::npos) return false;
        line.remove_prefix(start);
        break;
    }
    auto end = line.find_first_not_of("0123456789");
    if (!end || end == View::npos) return false;
    line.remove_prefix(end);
    if (starts(line, "% tests passed, ") && has(line, " tests failed out of ")) return true;
    for (View count : {" passed", " failed", " error", " errors", " skipped"}) {
        if (!starts(line, count)) continue;
        auto rest = line.substr(count.size());
        if (rest.empty() || rest.front() == ',' || rest.front() == ';' || starts(rest, " in ") ||
            starts(rest, " | ") || starts(rest, " (") || starts(rest, " ===")) return true;
    }
    return false;
}

inline void count_skips(View line, int64_t& skipped) {
    auto end = line.find(" skipped");
    if (end == View::npos) return;
    auto start = end;
    while (start && line[start - 1] >= '0' && line[start - 1] <= '9') --start;
    if (start != end)
        std::from_chars(line.data() + start, line.data() + end, skipped);
    else if (starts(line, "# skipped ") || starts(line, "ℹ skipped "))
        std::from_chars(line.data() + end + 9, line.data() + line.size(), skipped);
}

inline void count_passes(View line, int64_t& passed) {
    auto number = [](View s) -> int64_t {
        unsigned n = 0;
        return std::from_chars(s.data(), s.data() + s.size(), n).ec == std::errc{} ? n : -1LL;
    };
    // Node TAP/spec and CTest.
    for (View prefix : {"# pass ", "ℹ pass ", "100% tests passed, 0 tests failed out of "}) {
        if (starts(line, prefix)) {
            passed = number(line.substr(prefix.size()));
            return;
        }
    }
    // pytest, Jest, Vitest, Cargo. Cargo prints one summary per binary.
    const auto end = line.find(" passed");
    if (end == View::npos) return;
    auto start = end;
    while (start && line[start - 1] >= '0' && line[start - 1] <= '9') --start;
    if (start == end) return;
    auto n = number(line.substr(start, end - start));
    if (n < 0) return;
    if (starts(line, "test result: ok.")) passed = std::max<int64_t>(0, passed) + n;
    else if (!start || starts(line, "===") || starts(line, "Tests")) passed = n;
}
} // namespace diagnostics
} // namespace vif
