#include "declarative.hpp"
#include "file_checks.h"

#include <algorithm>
#include <set>
#include <stdexcept>
#include <utility>

namespace vif::declarative {
namespace {
using View = std::string_view;
bool lower(char c) { return c >= 'a' && c <= 'z'; }
bool digit(char c) { return c >= '0' && c <= '9'; }

bool has_control(View value) {
    for (size_t i = 0; i < value.size(); ++i) {
        auto c = static_cast<unsigned char>(value[i]);
        if (c < 32 || c == 127) return true;
        if (c == 0xc2 && i + 1 < value.size() && (value[i + 1] & 0xe0) == 0x80) return true;
    }
    return false;
}

// A fixed, non-recursive TOML grammar. Only arrays allow embedded newlines.
// No dynamic keys, general tables, string interpolation or external includes.
class FilterParser {
    View rest;
    size_t line = 1, patterns = 0;

    [[noreturn]] void fail(const char *reason) const {
        throw std::invalid_argument("filter TOML line " + std::to_string(line) + ": " + reason);
    }
    char peek() const { return rest.empty() ? '\0' : rest.front(); }
    bool take(char c) {
        if (peek() != c) return false;
        rest.remove_prefix(1);
        return true;
    }
    void space() {
        while (take(' ') || take('\t')) {
        }
    }
    bool end_line() {
        space();
        if (take('#')) {
            while (!rest.empty() && peek() != '\r' && peek() != '\n') {
                auto c = static_cast<unsigned char>(peek());
                if ((c < 32 && c != '\t') || c == 127) fail("invalid comment character");
                rest.remove_prefix(1);
            }
        }
        if (take('\r') && peek() != '\n') fail("expected LF after CR");
        if (!take('\n')) return false;
        ++line;
        return true;
    }
    void gaps() {
        while (end_line()) {
        }
    }
    View key() {
        space();
        size_t n = 0;
        while (n < rest.size() && (lower(rest[n]) || rest[n] == '_')) ++n;
        if (!n) fail("expected a bare filter field name");
        View name = rest.substr(0, n);
        rest.remove_prefix(n);
        space();
        if (!take('=')) fail("expected '=' after field name");
        space();
        return name;
    }
    bool boolean() {
        if (rest.substr(0, 4) == "true") {
            rest.remove_prefix(4);
            return true;
        }
        if (rest.substr(0, 5) == "false") {
            rest.remove_prefix(5);
            return false;
        }
        fail("expected true or false");
    }
    size_t integer(size_t min, size_t max) {
        take('+');
        if (!digit(peek())) fail("expected a nonnegative decimal integer");
        bool leading_zero = peek() == '0';
        size_t n = 0;
        do {
            n = n * 10 + (peek() - '0');
            if (n > max) fail("integer exceeds field limit");
            rest.remove_prefix(1);
            if (take('_') && !digit(peek())) fail("expected a digit after '_'");
            if (leading_zero && digit(peek())) fail("leading zero in integer");
        } while (digit(peek()));
        if (n < min) fail("integer below field minimum");
        return n;
    }
    void unicode(std::string &out, int digits) {
        uint32_t cp = 0;
        while (digits--) {
            char c = peek();
            if (digit(c))
                cp = cp * 16 + (c - '0');
            else if (c >= 'a' && c <= 'f')
                cp = cp * 16 + (c - 'a' + 10);
            else if (c >= 'A' && c <= 'F')
                cp = cp * 16 + (c - 'A' + 10);
            else
                fail("invalid Unicode escape");
            rest.remove_prefix(1);
        }
        if (!cp || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail("invalid Unicode scalar or NUL");
        if (cp < 0x80) {
            out += static_cast<char>(cp);
            return;
        }
        int shift = cp < 0x800 ? 6 : cp < 0x10000 ? 12 : 18;
        int prefix = shift == 6 ? 0xc0 : shift == 12 ? 0xe0 : 0xf0;
        out += static_cast<char>(prefix | (cp >> shift));
        while (shift) {
            shift -= 6;
            out += static_cast<char>(0x80 | ((cp >> shift) & 63));
        }
    }
    std::string string() {
        char quote = peek();
        if (!take('"') && !take('\'')) fail("expected a quoted string");
        std::string value;
        while (!take(quote)) {
            auto c = static_cast<unsigned char>(peek());
            if ((c < 32 && c != '\t') || c == 127) fail("control character or unterminated string");
            rest.remove_prefix(1);
            if (quote == '"' && c == '\\') {
                if (rest.empty()) fail("incomplete escape");
                char escape = peek();
                rest.remove_prefix(1);
                if (escape == 'u' || escape == 'U')
                    unicode(value, escape == 'u' ? 4 : 8);
                else {
                    constexpr View escapes = "\"\\btnfr";
                    size_t i = escapes.find(escape);
                    if (i == View::npos) fail("invalid escape (use single quotes for literal regexes)");
                    value += "\"\\\b\t\n\f\r"[i];
                }
            } else
                value += static_cast<char>(c);
        }
        return value;
    }
    template <class Item> void array(Item item) {
        if (!take('[')) fail("expected an array");
        gaps();
        while (!take(']')) {
            item();
            gaps();
            if (take(']')) break;
            if (!take(',')) fail("expected ',' or ']'");
            gaps();
        }
    }
    std::string pattern() {
        if (++patterns > 32) fail("at most 32 strip, keep and replace rules combined");
        auto value = string();
        if (value.empty() || value.size() > 256) fail("pattern must contain 1..256 bytes");
        return value;
    }
    Replacement replacement() {
        if (!take('{')) fail("expected an inline replacement table");
        Replacement result;
        bool have_with = false;
        for (;;) {
            auto field = key();
            if (field == "pattern" && result.pattern.empty())
                result.pattern = pattern();
            else if (field == "with" && !have_with) {
                result.with = string();
                if (result.with.size() > 256 || has_control(result.with))
                    fail("replacement must be at most 256 bytes without control characters");
                have_with = true;
            } else
                fail("unknown or duplicate replacement field");
            space();
            if (take('}')) break;
            if (!take(',')) fail("expected ',' or '}'");
        }
        if (!have_with || result.pattern.empty()) fail("replacement requires pattern and with");
        return result;
    }
    void argument(std::vector<std::string> &argv) {
        if (argv.size() == 16) fail("match supports at most 16 arguments");
        auto token = string();
        if (token.find_first_not_of(' ') == std::string::npos || has_control(token))
            fail("match requires nonblank arguments without control characters");
        if (argv.empty() && (token == "." || token == ".." || token.find_first_of("/\\") != std::string::npos))
            fail("match must start with an executable basename");
        argv.push_back(std::move(token));
    }

  public:
    explicit FilterParser(View source) : rest(source) {}
    Rule run() {
        if (rest.size() > 65536) fail("filter exceeds 64 KiB");
        if (!vif_valid_text(rest.data(), rest.size(), 0)) fail("invalid UTF-8 or NUL byte");
        Rule rule;
        std::set<View> seen;
        gaps();
        while (!rest.empty()) {
            auto k = key();
            if (!seen.insert(k).second) fail("duplicate filter field");
            if (k == "name") {
                rule.name = string();
                if (rule.name.empty() || rule.name.size() > 48 || !lower(rule.name[0]) ||
                    !std::all_of(rule.name.begin(), rule.name.end(),
                                 [](char c) { return lower(c) || digit(c) || c == '-'; }))
                    fail("name must match [a-z][a-z0-9-]{0,47}");
            } else if (k == "match") {
                array([&] { argument(rule.match); });
                if (rule.match.empty()) fail("match cannot be empty");
            } else if (k == "read_only")
                rule.read_only = boolean();
            else if (k == "strip_ansi")
                rule.strip_ansi = boolean();
            else if (k == "dedup")
                rule.dedup = boolean();
            else if (k == "on_error") {
                rule.on_error = string();
                if (rule.on_error != "keep" && rule.on_error != "filter" && rule.on_error != "passthrough")
                    fail("on_error must be keep, filter or passthrough");
            } else if (k == "keep")
                array([&] { rule.keep.push_back(pattern()); });
            else if (k == "strip")
                array([&] { rule.strip.push_back(pattern()); });
            else if (k == "replace")
                array([&] { rule.replace.push_back(replacement()); });
            else if (k == "keep_head")
                rule.keep_head = integer(0, 1000);
            else if (k == "keep_tail")
                rule.keep_tail = integer(0, 1000);
            else if (k == "max_bytes")
                rule.max_bytes = integer(1, 4194304);
            else
                fail("unknown filter field");
            if (!end_line() && !rest.empty()) fail("unexpected characters after value");
            gaps();
        }
        if (rule.name.empty() || rule.match.empty()) fail("filter requires name and match");
        return rule;
    }
};
} // namespace

Rule parse(std::string_view source) { return FilterParser(source).run(); }
} // namespace vif::declarative
