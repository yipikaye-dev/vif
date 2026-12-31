#pragma once

#include <string>
#include <string_view>
#include <vector>

namespace vif::prune_records {
using View = std::string_view;
using std::size_t;
using std::string;
using std::to_string;

inline View trim(View s) {
    auto start = s.find_first_not_of(" \t\r");
    return start == View::npos ? View{} : s.substr(start, s.find_last_not_of(" \t\r") - start + 1);
}

inline View unquote(View s) {
    s = trim(s);
    return s.size() > 1 && s.front() == '"' && s.back() == '"' ? s.substr(1, s.size()-2) : s;
}

// 400..599 is a common range of row IDs. Only promote HTTP codes
// and negative success flags in columns that actually declare them.
inline bool failed(View key, View value) {
    if (key == "ok" || key == "OK") return value == "false" || value == "FALSE" || value == "0";
    return (key == "status" || key == "Status" || key == "STATUS" || key == "status_code" ||
            key == "http_status") && value.size() == 3 && (value[0] == '4' || value[0] == '5') &&
            value.find_first_not_of("0123456789") == View::npos;
}

// Return slices into the original output. Delimiters and newlines inside
// quotes belong to the field. Never report a count for a malformed table.
template <class Emit> string delimited(View raw, char sep, Emit& emit) {
    size_t rows = 0, fields = 0, begin = 0, field = 0;
    std::vector<View> columns;
    bool header = true, error = false;
    enum { start, plain, quoted, closed } state = start;
    for (size_t i = 0; i <= raw.size(); ++i) {
        char c = i == raw.size() ? '\n' : raw[i];
        if (state == quoted) {
            if (c == '"') state = closed;
        } else if (c == sep || c == '\n' || c == '\r') {
            state = start;
            if (i != begin || c == sep) {
                if (++fields > 4096) return {};
                auto cell = unquote(raw.substr(field, i-field));
                if (header) columns.push_back(cell);
                else if (fields > columns.size()) return {};
                else error |= failed(columns[fields-1], cell);
                if (c == sep) {
                    field = i + 1;
                    continue;
                }
                auto row = raw.substr(begin, i - begin);
                if (fields != columns.size() || fields < 2) return {};
                if (header && (row.find_first_of("=:{};") != View::npos ||
                    row.find_first_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") == View::npos)) return {};
                emit(row, {}, header, error);
                if (!header) ++rows;
                header = error = false;
            }
            if (c == '\r' && i + 1 < raw.size() && raw[i+1] == '\n') ++i;
            field = begin = i + 1;
            fields = 0;
        } else if (c == '"') {
            if (state == plain) return {};
            state = quoted;
        } else {
            if (state == closed) return {};
            state = plain;
        }
    }
    if (state == quoted || rows < 3) return {};
    return string(sep == ',' ? "CSV" : "TSV") + ": " + to_string(rows) + " rows, " +
           to_string(columns.size()) + " columns";
}

inline View take_line(View& rest) {
    auto end = rest.find('\n');
    auto text = rest.substr(0, end);
    rest.remove_prefix(end == View::npos ? rest.size() : end + 1);
    if (!text.empty() && text.back() == '\r') text.remove_suffix(1);
    return text;
}

// Recognize block-style YAML and TOML assignments. Ambiguous free text,
// flow documents, or unsupported multiline forms go to the line pruner.
// Count mapping keys / assignments, not delimiters in values or comments.
template <class Emit> string config(View raw, Emit& emit) {
    bool yaml = false, toml = false;
    size_t keys = 0, roots = 0, tables = 0;
    std::vector<View> parents;
    while (!raw.empty()) {
        auto row = take_line(raw);
        auto key = trim(row);
        if (key.empty() || key.front() == '#') continue;
        if (key == "---" || key == "...") {
            if (toml || (keys && key == "---")) return {};
            yaml = true;
            continue;
        }
        if (key.front() == '[') {
            auto name = trim(key.substr(0, key.find('#')));
            if (yaml || name.size() < 3 || name.back() != ']' || name.find('=') != View::npos) return {};
            toml = true;
            ++tables;
            parents.clear();
            emit(row, parents, true, false);
            parents.push_back(row);
            continue;
        }
        size_t indent = size_t(key.data() - row.data());
        const bool sequence = key.substr(0, 2) == "- ";
        if (sequence) {
            if (toml) return {};
            yaml = true;
            key = trim(key.substr(2));
        }
        auto pos = key.find_first_of(":=");
        if (!key.empty() && (key.front() == '"' || key.front() == '\'')) {
            auto end = key.find(key.front(), 1);
            if (end == View::npos) return {};
            pos = key.find_first_not_of(" \t", end + 1);
            if (pos == View::npos || (key[pos] != ':' && key[pos] != '=')) pos = View::npos;
        }
        const bool scalar = sequence && (pos == View::npos || key[pos] != ':' ||
            (pos + 1 < key.size() && key[pos+1] != ' ' && key[pos+1] != '\t'));
        if (!scalar) {
            if (!pos || pos == View::npos || key.substr(0, pos).find_first_of("{}();") != View::npos) return {};
            if (key[pos] == ':') {
                if (toml || (pos + 1 < key.size() && key[pos+1] != ' ' && key[pos+1] != '\t')) return {};
                yaml = true;
            } else {
                if (yaml || (key.front() != '"' && key.front() != '\'' &&
                    trim(key.substr(0, pos)).find_first_not_of(
                        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-_") != View::npos))
                    return {};
                toml = true;
            }
            ++keys;
        }
        auto value = scalar ? key : trim(key.substr(pos+1));
        if (toml) {
            // Avoid classifying shell logs such as level=info status=200.
            if (value.empty() || value.substr(0, 3) == "\"\"\"" || value.substr(0, 3) == "'''") return {};
            auto literal = trim(value.substr(0, value.find('#')));
            if (value.front() == '[' || value.front() == '{') {
                if (literal.back() != (value.front() == '[' ? ']' : '}')) return {};
            } else if (value.front() != '"' && value.front() != '\'' && literal != "true" && literal != "false" &&
                       (literal.find_first_of("+-0123456789") != 0 || literal.find('=') != View::npos)) return {};
        } else {
            while (!parents.empty()) {
                auto depth = parents.back().find_first_not_of(" \t");
                if (depth < indent || (sequence && depth == indent && parents.back()[depth] != '-')) break;
                parents.pop_back();
            }
            if (!indent && !sequence) ++roots;
            if (!value.empty() && (value.front() == '|' || value.front() == '>')) {
                // An indented scalar can contain text which looks like keys.
                while (!raw.empty()) {
                    auto next = raw;
                    auto part = take_line(next);
                    if (part.find_first_not_of(" \t") <= indent) break;
                    raw = next;
                    row = View(row.data(), size_t(part.data() + part.size() - row.data()));
                }
            }
        }
        emit(row, parents, yaml && !indent && !sequence,
             !scalar && failed(unquote(key.substr(0, pos)), unquote(value)));
        if (yaml && !scalar && (sequence || value.empty() || value.front() == '#')) {
            if (parents.size() >= 24) return {};
            parents.push_back(row);
        }
    }
    if (!keys || (keys < 3 && !tables && !yaml)) return {};
    return string(yaml ? "YAML" : "TOML") + ": " + to_string(keys) + " keys, " +
           (yaml ? to_string(roots) + " top-level" : to_string(tables) + " tables");
}
} // namespace vif::prune_records
