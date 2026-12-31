#pragma once
#include "check.hpp"
#include <map>
#include <string>
#include <vector>

namespace vif::diagnostics {

// Incremental, text-only parser. No filesystem access here: the check runner
// resolves one representative location per group after the child exits.
// Stdin filters can use the same parser without trusting paths from a pipe.
class Groups {
    using string = std::string;
    struct Issue {
        string file, severity, rule, message;
        unsigned line = 0, column = 0;
        size_t count = 1;
        bool zero_column = false;
        string text() const {
            string result;
            if (!file.empty()) {
                result = file;
                if (line) result += ":" + std::to_string(line);
                if (column || zero_column) result += ":" + std::to_string(column);
                result += ": ";
            }
            result += severity;
            if (!rule.empty()) result += " " + rule;
            result += ": " + message;
            if (count > 1) result += " (x" + std::to_string(count) + ")";
            return result;
        }
    };
    struct Test {
        string title, assertions, diff, frames;
        size_t removed = 0, added = 0;
    };
    std::vector<Issue> issues;
    std::vector<Test> failures;
    std::vector<string> standalone;
    size_t errors = 0, warnings = 0;
    size_t go_fail = 0, go_pass = 0, go_skip = 0;
    // Group keys and representative messages are bounded independently of
    // the number of lines emitted by a verbose build.
    std::map<string, size_t> seen;
    string eslint_file, pending, suite, completion;
    Issue rust, heading;
    bool gradle_reason = false, rspec = false;
    size_t current = View::npos;
    bool clipped = false;

    static View trim(View s) {
        auto first = s.find_first_not_of(" \t");
        return first == View::npos ? View{} : s.substr(first, s.find_last_not_of(" \t") - first + 1);
    }
    static unsigned number(View& s) {
        unsigned value = 0;
        if (s.empty()) return 0;
        auto parsed = std::from_chars(s.data(), s.data() + s.size(), value);
        if (parsed.ec != std::errc{} || !value) return 0;
        s.remove_prefix(parsed.ptr - s.data());
        return value;
    }
    // file:line[:column], file(line,column), or just line:column in ESLint.
    static bool location(View& rest, Issue& issue, View default_file = {}) {
        View file = default_file;
        if (file.empty()) {
            const auto sep = rest.find_first_of(":(");
            if (sep == View::npos || !has(rest.substr(0, sep), ".")) return false;
            file = rest.substr(0, sep);
            rest.remove_prefix(sep);
        }
        const bool parens = starts(rest, "(");
        const bool bracketed = starts(rest, ":["); // Maven file.java:[line,column]
        if (default_file.empty()) rest.remove_prefix(1);
        if (bracketed) rest.remove_prefix(1);
        if (!(issue.line = number(rest))) return false;
        if (parens || bracketed) {
            if (!starts(rest, ",")) return false;
            rest.remove_prefix(1);
            issue.column = number(rest);
            if (!issue.column || !starts(rest, bracketed ? "]" : ")")) return false;
            rest.remove_prefix(1);
        } else if (starts(rest, ":")) {
            rest.remove_prefix(1);
            if (starts(rest, "0:")) { // pylint counts columns from zero
                issue.zero_column = true;
                rest.remove_prefix(1);
            } else issue.column = number(rest);
        }
        if (starts(rest, ":")) rest.remove_prefix(1);
        rest = trim(rest);
        if (starts(rest, "- ")) rest = trim(rest.substr(2));
        issue.file = file;
        return true;
    }
    static bool ruff(View line) {
        const auto token = line.substr(0, line.find(' '));
        const auto letters = token.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
        return letters && letters <= 6 && letters < token.size() &&
               token.find_first_not_of("0123456789", letters) == View::npos && token.size() <= 12;
    }
    static bool parse(View text, Issue& issue, bool eslint) {
        if (auto at = text.rfind(" [");
            at != View::npos && text.back() == ']' &&
            (starts(text.substr(at + 2), "Error/") || starts(text.substr(at + 2), "Warning/"))) {
            // ESLint's Unix formatter puts the severity after the message.
            issue.severity = text[at + 2] == 'E' ? "error" : "warning";
            auto code = text.find('/', at) + 1;
            issue.rule = text.substr(code, text.size() - code - 1);
            text = trim(text.substr(0, at));
        } else if (ruff(text)) {
            issue.severity = starts(text, "W") ? "warning" : "error";
            issue.rule = text.substr(0, text.find(' '));
            text = trim(text.substr(issue.rule.size()));
        } else {
            if (starts(text, "error"))
                issue.severity = "error";
            else if (starts(text, "warning"))
                issue.severity = "warning";
            else
                return false;
            text.remove_prefix(issue.severity.size());
            if (starts(text, "[")) {
                auto end = text.find(']');
                if (end == View::npos) return false;
                issue.rule = text.substr(1, end - 1);
                text.remove_prefix(end + 1);
            }
            if (starts(text, ":"))
                text.remove_prefix(1);
            else if (!starts(text, " "))
                return false;
            text = trim(text);
            auto end = text.find(':');
            if (end != View::npos && end < text.find(' ') && ruff(text.substr(0, end))) {
                issue.rule = text.substr(0, end);
                text = trim(text.substr(end + 1));
            } else if (eslint && text.find_last_of(" \t") != View::npos) {
                const auto split = text.find_last_of(" \t");
                if (split && (text[split - 1] == ' ' || text[split] == '\t')) {
                    issue.rule = text.substr(split + 1);
                    text = trim(text.substr(0, split));
                }
            } else if (!text.empty() && text.back() == ']' && text.rfind(" [") != View::npos) {
                const auto start = text.rfind(" [");
                issue.rule = text.substr(start + 1);
                text = trim(text.substr(0, start));
            }
        }
        issue.message = text;
        return !issue.message.empty();
    }
    void add(Issue item) {
        ++(item.severity == "warning" ? warnings : errors);
        auto key = item.file + '\n' + item.severity + '\n' + (item.rule.empty() ? item.message : item.rule);
        auto it = seen.find(key);
        if (it != seen.end())
            ++issues[it->second].count;
        else if (issues.size() < 64) {
            seen.emplace(std::move(key), issues.size());
            issues.push_back(std::move(item));
        } else
            clipped = true;
    }
    void finish_rust() {
        if (rust.line) {
            add(std::move(rust));
            rust = {};
        }
    }
    // Biome, CMake, Next.js and webpack print a location on a separate
    // line before the first diagnostic. Hold only one pending header.
    void finish_heading(View message = "diagnostic") {
        if (!heading.line) return;
        heading.message = message;
        add(std::move(heading));
        heading = {};
    }
    bool language(View text, Issue& issue) {
        if (text.empty()) return false;
        auto file = View(issue.file);
        const auto ext = file.substr(file.rfind('.') + 1);
        const auto split = text.find(':');
        if (ext == "go") {
            // In go test the same prefix introduces a test assertion.
            if (current != View::npos || starts(text, "in ")) return false;
            issue.severity = "error";
            const auto at = text.rfind(" (");
            if (at != View::npos && text.back() == ')' && at + 3 < text.size()) {
                auto name = text.substr(at + 2, text.size() - at - 3);
                if (name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789_-") == View::npos) {
                    issue.rule = name;
                    text = text.substr(0, at);
                }
            }
        } else if (ext == "py" && split != View::npos && split < text.find(' ') && ruff(text.substr(0, split))) {
            issue.severity = text[0] == 'E' || text[0] == 'F' ? "error" : "warning";
            issue.rule = text.substr(0, split);
            text = trim(text.substr(split + 1));
        } else if (ext == "rb" && split == 1 && has("CEWFR", text.substr(0, 1))) {
            issue.severity = text[0] == 'E' || text[0] == 'F' ? "error" : "warning";
            text = trim(text.substr(2));
            constexpr View correctable = "[Correctable] ";
            if (starts(text, correctable)) text.remove_prefix(correctable.size());
            auto at = text.find(':');
            if (at != View::npos && has(text.substr(0, at), "/")) {
                issue.rule = text.substr(0, at);
                text = trim(text.substr(at + 1));
            }
        } else if (starts(text, "lint/") || starts(text, "format ") || starts(text, "parse ")) {
            issue.rule = text.substr(0, text.find_first_of(" \t"));
            issue.severity = "error";
            heading = std::move(issue);
            return true;
        } else {
            return false;
        }
        issue.message = text;
        add(std::move(issue));
        return true;
    }
    void unpaired() {
        if (pending.empty()) return;
        if (starts(pending, "warning: "))
            add({{}, "warning", {}, pending.substr(9)});
        else if (standalone.size() < 64)
            standalone.push_back(std::move(pending));
        else
            clipped = true;
        pending.clear();
    }
    bool compiler(View text) {
        if (heading.line) {
            if (heading.rule == "CMake" || heading.rule == "webpack" || starts(text, "Type error:") ||
                starts(text, "Syntax error:") || starts(text, "Error:")) {
                finish_heading(text);
                return true;
            }
            for (View marker : {"× ", "✖ ", "! ", "⚠ ", "i "}) {
                if (!starts(text, marker)) continue;
                if (marker != "× " && marker != "✖ ") heading.severity = "warning";
                finish_heading(trim(text.substr(marker.size())));
                return true;
            }
            finish_heading();
        }
        // Clippy prints the rule below the arrow and the annotated snippet.
        if (rust.line && (starts(text, "|") || starts(text, "=") ||
                          (text.front() >= '0' && text.front() <= '9' && has(text, " |")))) {
            if (starts(text, "=")) {
                const auto at = text.find("clippy::"), help = text.find("rust-clippy/");
                if (at != View::npos || (help != View::npos && text.find('#', help) != View::npos)) {
                    auto name = text.substr(at != View::npos ? at + 8 : text.find('#', help) + 1);
                    constexpr auto valid = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";
                    rust.rule = "clippy::" + string(name.substr(0, name.find_first_not_of(valid)));
                }
            }
            return true;
        }
        finish_rust();
        if (!pending.empty()) {
            if (starts(text, "--> ")) {
                auto rest = trim(text.substr(4));
                if (location(rest, rust) && parse(pending, rust, false)) {
                    pending.clear();
                    return true;
                }
                rust = {};
            }
            unpaired();
        }
        if (starts(text, "error[") || starts(text, "warning: ") || starts(text, "error: ") || ruff(text)) {
            pending = text;
            return true;
        }
        // Maven prefixes both diagnostics and normal progress with a level.
        const bool maven = starts(text, "[ERROR] ") || starts(text, "[WARNING] ");
        auto rest = maven ? trim(text.substr(text.find(']') + 1)) : text;
        if (starts(rest, "vet: ")) rest.remove_prefix(5);
        Issue item;
        if (starts(text, "CMake Error at ") || starts(text, "CMake Warning at ")) {
            rest.remove_prefix(text.find(" at ") + 4);
            if (location(rest, item)) {
                item.rule = "CMake";
                item.severity = starts(text, "CMake Error") ? "error" : "warning";
                heading = std::move(item);
            } else add({{}, "error", "CMake", string(text)});
            return true;
        }
        if (starts(text, "ERROR in ") || starts(text, "WARNING in ")) {
            rest.remove_prefix(text.find(" in ") + 4);
            item.severity = starts(text, "ERROR") ? "error" : "warning";
            item.rule = "webpack";
            const auto space = rest.rfind(' ');
            if (space != View::npos && has(rest.substr(0, space), ".")) {
                auto coords = rest.substr(space + 1);
                location(coords, item, rest.substr(0, space));
            }
            if (!item.line) location(rest, item);
            if (item.line) heading = std::move(item);
            else {
                item.message = text;
                add(std::move(item));
            }
            return true;
        }
        // Project-level tsc diagnostics (e.g. no inputs) have a rule but
        // no source location. Count them alongside file-specific failures.
        if ((starts(text, "error ") || starts(text, "warning ")) && parse(text, item, false) &&
            ruff(item.rule)) {
            add(std::move(item));
            return true;
        }
        const bool eslint = text.front() >= '0' && text.front() <= '9' && !eslint_file.empty();
        if (location(rest, item, eslint ? View(eslint_file) : View{})) {
            if (!eslint && language(rest, item)) return true;
            if (current == View::npos && item.column && rest.empty() &&
                (has(item.file, ".ts") || has(item.file, ".js")) && !starts(text, "at ") && !starts(text, "❯ ")) {
                item.severity = "error";
                heading = std::move(item);
                return true;
            }
            if (starts(rest, "fatal error: ") || starts(rest, "ERROR: ") || starts(rest, "WARNING: ")) {
                item.severity = starts(rest, "WARNING") ? "warning" : "error";
                item.message = trim(rest.substr(rest.find(':') + 1));
                add(std::move(item));
                return true;
            }
            if (parse(rest, item, eslint) &&
                (!item.rule.empty() || eslint || has(item.file, ".py") || has(item.file, ".rs") ||
                 has(item.file, ".java") || has(item.file, ".kt") ||
                 item.severity == "warning")) {
                add(std::move(item));
                return true;
            }
            if (maven && !rest.empty()) {
                item.severity = starts(text, "[ERROR]") ? "error" : "warning";
                item.message = rest;
                add(std::move(item));
                return true;
            }
        }
        if ((starts(text, "[warn] ") || starts(text, "[error] ")) && !has(text, "Code style issues found")) {
            auto path = text.substr(text.find(' ') + 1);
            if (has(path, ".") && path.back() != '.' && !has(path, ":") && !has(path, ". ")) {
                add({string(path), starts(text, "[warn]") ? "warning" : "error", "prettier", "check formatting"});
                return true;
            }
        }
        if (starts(text, "[WARNING] ") || starts(text, "WARNING: ")) {
            add({{}, "warning", {}, string(trim(text.substr(text.find(' ') + 1)))});
            return true;
        }
        if (starts(text, "* What went wrong:")) {
            gradle_reason = true;
            return true;
        }
        if (starts(text, "* ") || starts(text, "BUILD ")) gradle_reason = false;
        if (starts(text, "Error code: P") || starts(text, "Error: P") || starts(text, "PrismaClient") ||
            starts(text, "[ERROR] Failed to execute goal") || starts(text, "Execution failed for task ") ||
            (starts(text, "> Task ") && has(text, " FAILED")) || gradle_reason) {
            add({{}, "error", {}, string(text)});
            return true;
        }
        // ESLint's default stylish formatter lists the filename on its own.
        auto dot = text.rfind('.');
        if (dot != View::npos && !has(text, ":")) {
            const auto ext = text.substr(dot);
            for (View suffix : {".ts", ".tsx", ".js", ".jsx", ".vue", ".mjs", ".cjs", ".mts", ".cts"})
                if (ext == suffix) {
                    eslint_file = text;
                    break;
                }
        }
        return false;
    }
    void begin(View title) {
        for (size_t i = 0; i < failures.size(); ++i)
            if (failures[i].title == title) {
                current = i;
                return;
            }
        current = View::npos;
        if (failures.size() == 32) {
            clipped = true;
            return;
        }
        current = failures.size();
        failures.push_back({string(title), {}, {}, {}});
    }
    bool test(View text) {
        if (starts(text, "--- PASS: ") || starts(text, "--- SKIP: ")) {
            ++(starts(text, "--- PASS: ") ? go_pass : go_skip);
            current = View::npos;
            return true;
        }
        if (starts(text, "--- FAIL: ")) ++go_fail;
        // With pytest --tb=no the last ERROR row may be the only detail.
        const bool collection = starts(text, "ERROR ") && (has(text, ".py") || has(text, "::"));
        if (collection || starts(text, "--- FAIL: ") || starts(text, "FAILED ") || starts(text, "FAIL ") ||
            starts(text, "FAIL\t") || (starts(text, "Failed ") && has(text, " [")) ||
            (starts(text, "[ERROR] ") && (has(text, "<<< FAILURE!") || has(text, "<<< ERROR!"))) ||
            (has(text, " > ") && text.size() > 7 && text.substr(text.size()-7) == " FAILED")) {
            if (starts(text, "FAIL ")) suite = trim(text.substr(5));
            begin(text);
            return true;
        }
        if (starts(text, "● ")) {
            begin(suite.empty() ? string(text) : suite + " " + string(text));
            return true;
        }
        if (starts(text, "___") && has(text, " __")) {
            auto first = text.find_first_not_of("_ ");
            if (first != View::npos) begin(text.substr(first, text.find_last_not_of("_ ") - first + 1));
            return true;
        }
        auto remainder = text;
        if (number(remainder) && starts(remainder, ") ") &&
            (has(text, " › ") || has(text, "::") || rspec)) {
            begin(text);
            return true;
        }
        if (current == View::npos) return false;
        // Jest/Vitest print deep equality failures as a unified diff. Keep
        // the first changes on each side, even for very asymmetric objects.
        auto& failure = failures[current];
        const bool removed = starts(text, "- ");
        if ((removed || starts(text, "+ ")) &&
            (!failure.diff.empty() || starts(text, "- Expected") || starts(text, "+ Received") ||
             starts(text, "- Snapshot"))) {
            auto& used = removed ? failure.removed : failure.added;
            constexpr size_t per_side = 384;
            if (used + text.size() + 1 > per_side) {
                clipped = true;
                if (used + 3 >= per_side) return true;
                size_t end = per_side - used - 1;
                while (end && (text[end] & 0xc0) == 0x80) --end;
                text = text.substr(0, end);
            }
            failure.diff += '\n';
            failure.diff += text;
            used += text.size() + 1;
            return true;
        }
        const bool assertion = starts(text, "> ") || starts(text, "E ") || starts(text, "Expected") ||
                               starts(text, "Received") || starts(text, "expect(") ||
                               starts(text, "Error:") || starts(text, "AssertionError") ||
                               starts(text, "TypeError") || starts(text, "ReferenceError") ||
                               starts(text, "Failure/Error:") || starts(text, "expected:") ||
                               starts(text, "got:") || starts(text, "Failed asserting ") ||
                               starts(text, "Actual") || starts(text, "Assert.") ||
                               starts(text, "Error Message:") || has(text, "AssertionFailedError:") ||
                               has(text, "Exception:");
        const bool frame =
            starts(text, "at ") || starts(text, "❯ ") || has(text, ".go:") || has(text, ".py:") ||
            has(text, ".php:") || has(text, ".rb:") || has(text, ".java:") || has(text, ".kt:");
        if (!assertion && !frame) return false;
        if (frame && (has(text, "node:internal") || has(text, "node_modules/"))) return true;
        // Keep space for the first project frame even after long assertion diffs.
        auto& details = frame ? failures[current].frames : failures[current].assertions;
        if (details.size() + text.size() + 1 > 768)
            clipped = true;
        else if (details.find(text) == string::npos)
            details += "\n" + string(text);
        return true;
    }

public:
    bool consume(View text) {
        text = trim(text);
        if (text == "Failures:" || text == "Failed examples:") rspec = true;
        if (text.size() <= 160 && (starts(text, "BUILD SUCCESSFUL") || starts(text, "[INFO] BUILD SUCCESS") ||
            text == "Build succeeded." || starts(text, "Finished `") || starts(text, "✓ built in ") ||
            starts(text, "✓ Compiled successfully") || starts(text, "[100%] Built target ") ||
            starts(text, "-- Build files have been written to: ") || starts(text, "webpack compiled successfully") ||
            starts(text, "All matched files use Prettier") || (starts(text, "Checked ") && has(text, " files in ")) ||
            starts(text, "Your code has been rated at ") || (starts(text, "The schema at ") && has(text, " is valid")))) {
            completion = text;
            return true;
        }
        return !text.empty() && (compiler(text) || test(text));
    }
    bool has_issues() const { return !issues.empty() || rust.line || heading.line || starts(pending, "warning: "); }
    const string& build_summary() const { return completion; }
    // go test -v emits outcomes (including subtests), without an aggregate.
    // Don't infer missing counts from the default failure-only format.
    string go_totals() const {
        if (!go_pass && !go_skip) return {};
        return "Go test events: " + std::to_string(go_pass) + " passed, " +
               std::to_string(go_fail) + " failed, " + std::to_string(go_skip) + " skipped";
    }

    template <class Diagnostic, class Failure> bool finish(Diagnostic diagnostic, Failure failure,
                                                          bool include_completion = true) {
        finish_rust();
        finish_heading();
        unpaired();
        if (errors || warnings)
            diagnostic(std::to_string(errors) + (errors == 1 ? " error, " : " errors, ") +
                           std::to_string(warnings) + (warnings == 1 ? " warning" : " warnings"),
                       string{}, 0);
        for (bool warning : {false, true})
            for (const auto& item : issues)
                if ((item.severity == "warning") == warning) diagnostic(item.text(), item.file, item.line);
        for (const auto& line : standalone) diagnostic(line, string{}, 0);
        for (const auto& test : failures) failure(test.title, test.assertions + test.diff + test.frames);
        if (include_completion && !completion.empty() && !errors && failures.empty()) diagnostic(completion, string{}, 0);
        return clipped;
    }
};
} // namespace vif::diagnostics
