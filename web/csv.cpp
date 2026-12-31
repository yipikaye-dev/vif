#include "web.hpp"
#include <set>

namespace vif::web {
Projection csv(View body, const Json& columns, size_t limit) {
    if (body.substr(0, 3) == "\xef\xbb\xbf") body.remove_prefix(3);
    enum Phase { start, plain, quoted, closing } phase = start;
    bool header = true, active = false;
    std::set<string> wanted, seen;
    for (const auto& key : columns) wanted.insert(key.get<string>());
    std::vector<string> keys;
    size_t column = 0, used = 2;
    Json rows = Json::array(), row = Json::object();
    string value;
    auto finish = [&](bool last) {
        if (header) {
            if (keys.size() == 4096) throw runtime_error("too many CSV columns");
            if (!seen.insert(value).second) throw runtime_error("duplicate CSV header");
            keys.push_back(value);
        } else {
            if (column >= keys.size()) throw runtime_error("too many CSV fields");
            if (wanted.empty() || wanted.count(keys[column])) row[keys[column]] = std::move(value);
        }
        value.clear();
        ++column;
        phase = start;
        if (!last) return;
        if (header) {
            for (auto& key : wanted)
                if (!seen.count(key)) throw runtime_error("CSV column not found");
            header = false;
        } else {
            if (column != keys.size()) throw runtime_error("wrong CSV field count");
            used += row.dump().size() + (rows.empty() ? 0 : 1);
            rows.push_back(std::move(row));
            row = Json::object();
        }
        column = 0;
        active = false;
    };

    // Embedded CR/LF and doubled quotes belong to the field.
    while (!body.empty()) {
        char c = body.front();
        body.remove_prefix(1);
        active = true;
        if (phase == quoted) {
            if (c == '"') phase = closing;
            else value += c;
        } else if (c == ',' || c == '\n' || c == '\r') {
            if (c == '\r' && !body.empty() && body.front() == '\n') body.remove_prefix(1);
            finish(c != ',');
            if (used > limit) return {std::move(rows), true};
        } else if (c == '"') {
            if (phase == plain) throw runtime_error("invalid CSV quoting");
            if (phase == closing) value += '"';
            phase = quoted;
        } else {
            if (phase == closing) throw runtime_error("invalid CSV quoting");
            value += c;
            phase = plain;
        }
    }
    if (phase == quoted) throw runtime_error("unterminated CSV field");
    if (active) finish(true);
    if (header) throw runtime_error("missing CSV header");
    return {std::move(rows), used > limit};
}
} // namespace vif::web
