#pragma once
#include <string>
#include <string_view>

namespace vif::filter_text {
using std::string;
using std::to_string;
using View = std::string_view;

inline bool starts(View line, View prefix) { return line.substr(0, prefix.size()) == prefix; }
inline bool has(View line, View part) { return line.find(part) != View::npos; }

inline View take(View &raw) {
    const auto n = raw.find('\n');
    const auto line = raw.substr(0, n);
    raw.remove_prefix(n == View::npos ? raw.size() : n + 1);
    return line;
}

inline View trim(View line) {
    const auto begin = line.find_first_not_of(" \t");
    return begin == View::npos ? View{} : line.substr(begin, line.find_last_not_of(" \t") - begin + 1);
}

inline void unpad(string &out, View line) {
    while (!(line = trim(line)).empty()) {
        const auto end = line.find_first_of(" \t");
        out += line.substr(0, end);
        if (end == View::npos) break;
        out += ' ';
        line.remove_prefix(end);
    }
    out += '\n';
}
// Strip color only while examining known text formats. If parsing fails the
// caller still has the original bytes, including escape sequences and CRs.
inline bool plain_text(View raw, string &text) {
    text.reserve(raw.size());
    for (size_t i = 0; i < raw.size(); ++i) {
        if (raw[i] == '\033') {
            if (++i == raw.size() || raw[i] != '[') return false;
            i = raw.find_first_not_of("0123456789;:", i + 1);
            if (i == View::npos || raw[i] != 'm') return false;
        } else if (raw[i] == '\r') {
            if (i + 1 == raw.size() || raw[i + 1] != '\n') text += '\n';
        } else
            text += raw[i];
    }
    return true;
}

} // namespace vif::filter_text
