#include "prune.hpp"
#include "prune_records.hpp"
#include "check.hpp"
#include "resident.hpp"
#include <algorithm>
#include <array>
#include <deque>
#include <map>
#include <queue>
#include <set>
#include <type_traits>
#include <unordered_map>
#include <unordered_set>

namespace vif {
namespace {
using diagnostics::has;
using diagnostics::starts;
using prune_records::take_line;
using std::size_t;
using std::string;
using std::to_string;
using View = std::string_view;

View prefix(View text, size_t n) {
    if (n >= text.size()) return text;
    while (n && (text[n] & 0xc0) == 0x80) --n;
    return text.substr(0, n);
}

// A minified line or a very long diagnostic can fill the entire packet.
string clip(View text, size_t limit) {
    if (text.size() <= limit) return string(text);
    if (limit < 12) return string(prefix(text, limit));
    const auto left = prefix(text, (limit - 3) * 2 / 3);
    size_t start = text.size() - (limit - 3 - left.size());
    while (start < text.size() && (text[start] & 0xc0) == 0x80) ++start;
    return string(left) + "…" + string(text.substr(start));
}

struct Hit {
    size_t score = 0, at = View::npos, length = 0;
};

// Fold ASCII once per value. No regular expressions or interpolation of user
// text. Match identifiers inside paths and punctuation-delimited code.
struct Query {
    const std::vector<string>& words;
    string lower;

    Hit match(View s) {
        Hit hit;
        if (words.empty() || s.empty()) return hit;
        lower.resize(s.size());
        for (size_t i = 0; i < s.size(); ++i) lower[i] = s[i] >= 'A' && s[i] <= 'Z' ? char(s[i] + 32) : s[i];
        for (auto& word : words) {
            if (word.empty()) continue;
            auto pos = lower.find(word);
            if (pos == string::npos) continue;
            if (word.size() > hit.length) hit.at = pos, hit.length = word.size();
            hit.score += std::min<size_t>(word.size(), 64) * (s.size() == word.size() ? 3 : 1);
        }
        return hit;
    }
};

// A single minified line or long JSON value can hide the only matching text.
string excerpt(View text, size_t room, Hit hit) {
    if (!hit.length || text.size() <= room || room < 12) return clip(text, room);
    auto width = room - 6;
    auto before = (width - std::min(width, hit.length)) / 2;
    auto at = std::min(text.size() - width, hit.at - std::min(before, hit.at));
    while (at && (text[at] & 0xc0) == 0x80) --at;
    auto center = prefix(text.substr(at), width);
    return (at ? "…" : "") + string(center) + (at + center.size() < text.size() ? "…" : "");
}

bool cursor(View key) {
    return key == "nextCursor" || key == "next_cursor" || key == "nextPageToken" || key == "next_page_token";
}

// Diagnostic values often have little or no lexical overlap with the question.
bool diagnostic_key(View key) {
    return key == "file" || key == "filename" || key == "line" || key == "lineno" || key == "lineNumber" ||
           key == "line_number" || key == "column" || key == "component" || key == "request" ||
           key == "request_id" || key == "requestId" || key == "requestID" || key == "retry_after" ||
           key == "retryAfter" || key == "Retry-After" || key == "retry-after" || key == "retry_after_ms" ||
           key == "retryDelay" || key == "retry_delay";
}

struct WideObject {};
struct TooLarge {};
struct EvidenceOverflow {};
bool application_frame(View);
// Share limits across the outer document and JSON in MCP text blocks.
template <class Node> Node parse_tree(View raw, size_t& events) {
    std::array<size_t, 50> keys{};
    return Node::parse(
        raw.begin(), raw.end(),
        [&](int depth, typename Node::parse_event_t event, Node&) {
            if (depth > 48 || ++events > 512000) throw TooLarge{};
            if constexpr (std::is_same_v<Node, nlohmann::ordered_json>) {
                if (event == Node::parse_event_t::object_start) keys[depth + 1] = 0;
                if (event == Node::parse_event_t::key && ++keys[depth] > 256) throw WideObject{};
            }
            return true;
        },
        false);
}

// Codex polling repeats marker IDs both beside and inside each marker.
// A poll can report progress from a previous turn, so compare the actual
// identifiers before removing any of these fields.
template <class Node> void compact_poll(Node& node) {
    auto schema = node.find("schemaVersion");
    if (schema != node.end() &&
        ((*schema == 1 && node.contains("thread") && node.at("thread").contains("id") &&
          (node.contains("latestTurn") || (node.contains("turns") && node.contains("page")))) ||
         (*schema == 4 && node.contains("threads") && node.contains("sidebarPreferences") &&
          node.contains("pinnedThreads"))))
        node.erase(schema);
    if (!node.contains("latestTurn")) return;
    auto marker = [&](const char* key, const char* id) {
        auto it = node.find(key);
        if (it == node.end() || !it->is_object()) return;
        const auto& turn = node.at("latestTurn");
        bool duplicate = turn.contains(key) && turn.at(key) == *it;
        if (!duplicate && turn.contains("id") && it->contains("turnId") && it->at("turnId") == turn.at("id")) {
            it->erase("turnId");
            duplicate = turn.contains(key) && turn.at(key) == *it;
        }
        if (node.contains(id) && it->contains("id") && it->at("id") == node.at(id)) node.erase(id);
        if (duplicate) node.erase(key);
    };
    marker("latestAssistantMessage", "latestAssistantMessageId");
    marker("latestToolMarker", "latestToolMarkerId");
}

// Strip only object fields, never positional nulls, false flags or zeroes.
// An outer pagination cursor is actionable. Nested ones mostly repeat opaque
// state. Empty reasoning placeholders are not turns or command results.
template <class Node> bool clean(Node& node, size_t& events, bool preserve, bool root = true, bool wrapped = false,
                                const Node* document = nullptr) {
    bool embedded = false;
    if (!document) document = &node;
    if (node.is_array() && !preserve) {
        auto& values = node.template get_ref<typename Node::array_t&>();
        values.erase(std::remove_if(values.begin(), values.end(),
                                    [](auto& v) {
                                        if (!v.is_object()) return false;
                                        auto type = v.find("type");
                                        if (type == v.end() || *type != "reasoning") return false;
                                        for (auto it = v.begin(); it != v.end(); ++it)
                                            if (it.key() != "type" && it.key() != "id" && it.key() != "status" &&
                                                !it->empty())
                                                return false;
                                        return true;
                                    }),
                     values.end());
    }
    if (node.is_array()) {
        for (auto& v : node) embedded |= clean(v, events, preserve, false, wrapped, document);
    } else if (node.is_object()) {
        for (auto it = node.begin(); it != node.end();) {
            if (!wrapped && it.key() == "text" && it->is_string() && node.contains("type") &&
                node.at("type") == "text") {
                auto& s = it->template get_ref<const string&>();
                auto start = s.find_first_not_of(" \t\r\n");
                if (start != string::npos && (s[start] == '{' || s[start] == '[')) {
                    auto nested = parse_tree<Node>(s, events);
                    if (nested.is_structured()) {
                        clean(nested, events, preserve, true, true);
                        *it = std::move(nested);
                        embedded = true;
                    }
                }
            } else {
                // read_thread places its actionable cursor in page.nextCursor.
                const bool structured = root && it.key() == "structuredContent";
                const bool page = root && it.key() == "page";
                embedded |= clean(*it, events, preserve, page || structured, wrapped, structured ? &*it : document);
            }
            const bool redundant = !root && cursor(it.key()) &&
                                   (!preserve || (document->contains(it.key()) && document->at(it.key()) == *it));
            if (it->is_null() || (it->is_array() && it->empty()) || redundant)
                it = node.erase(it);
            else
                ++it;
        }
        if (preserve) {
            compact_poll(node);
            // Some MCP servers echo the complete structured result as a JSON
            // text block too. Keep the original text envelope once.
            if (embedded && node.contains("structuredContent") && node.contains("content")) {
                const auto& blocks = node.at("content");
                if (blocks.is_array() && blocks.size() == 1 && blocks[0].contains("type") &&
                    blocks[0].at("type") == "text" && blocks[0].contains("text") &&
                    blocks[0].at("text") == node.at("structuredContent"))
                    node.erase("structuredContent");
            }
        }
    }
    return embedded;
}

// MCP content blocks carry JSON as a string, including after pruning.
template <class Node> void restore_text(Node& node) {
    if (node.is_object() && node.contains("type") && node.at("type") == "text" && node.contains("text") &&
        node.at("text").is_structured())
        node["text"] = node["text"].dump();
    if (node.is_structured())
        for (auto& child : node) restore_text(child);
}

bool failure_word(View token) {
    if (token.size() < 4 || token.size() > 10) return false;
    char lower[10];
    for (size_t i = 0; i < token.size(); ++i)
        lower[i] = token[i] >= 'A' && token[i] <= 'Z' ? char(token[i] + 32) : token[i];
    View word(lower, token.size());
    return word == "fail" || word == "failed" || word == "failure" || word == "error" ||
           word == "fatal" || word == "panic" || word == "critical" || word == "exception" ||
           word == "timeout" || word == "denied";
}

// Observe fields during the existing recursive index walk. Keep references
// into the immutable JSON tree, not copies or a row-by-column matrix.
template <class Node> struct Table {
    struct Cell { const Node *row = nullptr, *value = nullptr; };
    struct Category { Cell first; size_t count = 1; };
    struct Column {
        View name;
        Cell low, high;
        size_t seen = 0;
        std::vector<Category> values;
    };
    std::vector<Column> columns;

    bool observe(const Node& row, View name, const Node& value) {
        const bool categorical = name == "status" || name == "level" || name == "state" || name == "ok" ||
                                 name == "error" || name == "type";
        const bool failure = categorical &&
            ((name == "ok" && (value == false || value == 0)) ||
             (name == "status" && value.is_number() && value >= 400 && value < 600) ||
             (value.is_string() && (failure_word(value.template get_ref<const string&>()) ||
                                    prune_records::failed(name, value.template get_ref<const string&>()))));
        if (name.size() > 128) return failure;
        auto it = std::find_if(columns.begin(), columns.end(), [&](const auto& c) { return c.name == name; });
        if (it == columns.end()) {
            if (columns.size() == 64) return failure;
            columns.push_back({name, {}, {}, 0, {}});
            it = columns.end() - 1;
        }
        Cell here{&row, &value};
        if (value.is_number()) {
            if (!it->low.row || value < *it->low.value) it->low = here;
            if (!it->high.row || value > *it->high.value) it->high = here;
        }
        // Only profile small vocabularies. Distinct IDs and free-form
        // messages would make every row look anomalous.
        if (!categorical || !value.is_primitive() || it->values.size() > 16 ||
            (value.is_string() && value.template get_ref<const string&>().size() > 128)) return failure;
        ++it->seen;
        for (auto& item : it->values) {
            if (*item.first.value == value) {
                ++item.count;
                return failure;
            }
        }
        it->values.push_back({here});
        return failure;
    }
};

template <class Node> struct Project {
    Query& query;
    std::unordered_map<const Node*, Hit> hits;
    std::unordered_set<const Node*> required;
    std::unordered_map<const Node*, std::vector<View>> schemas;
    size_t retained = 0;

    // Precompute once across all levels. A hit inside a turn raises that
    // turn as well as its specific child, even after reducing the budget.
    size_t index(const Node& j, Table<Node>* parent = nullptr) {
        Hit hit;
        if (j.is_string()) {
            const auto& s = j.template get_ref<const string&>();
            hit = query.match(s);
            if (application_frame(s)) {
                required.insert(&j);
                hit.score = std::max<size_t>(hit.score, 2000);
            }
        }
        if (j.is_structured()) {
            bool diagnostic = false;
            Table<Node> table;
            const bool records = j.is_array() && j.size() >= 8;
            for (auto i = j.begin(); i != j.end(); ++i) {
                auto score = index(*i, records && i->is_object() ? &table : nullptr);
                if (j.is_object()) {
                    const auto& k = i.key();
                    if (parent && parent->observe(j, k, *i)) score = std::max<size_t>(score, 1800);
                    const bool error = (k == "error" || k == "errors" || k == "exception" ||
                                        k == "errorMessage" || k == "error_message") &&
                                       !i->empty() && *i != false && *i != 0 && *i != "";
                    if (error || k == "line" || k == "lineno" || k == "lineNumber" || k == "line_number") {
                        diagnostic = true;
                        score = std::max<size_t>(score, 2000);
                    }
                    if ((k == "type" || k == "phase") && i->is_string()) {
                        auto& type = i->template get_ref<const string&>();
                        if (type == "final_answer" || type == "error")
                            score += 3000;
                        else if (type == "agentMessage" || type == "agent_message")
                            score += 2;
                        else if (type == "commandExecution" || type == "command_execution")
                            score += 1;
                    }
                    if (k == "final_answer" || k == "finalAnswer") score += 3000;
                    // Match map keys like API routes, not repeated JSON field names.
                    if (k.find_first_of("/.-") != string::npos) score += query.match(k).score;
                    if (score) hits[&*i].score = score;
                }
                hit.score = std::max(hit.score, score);
            }
            if (!table.columns.empty()) {
                auto& schema = schemas[&j];
                auto boost = [&](const auto& cell, size_t score) {
                    // Rank the field too, or a wide row may hide the very
                    // measurement for which it was selected.
                    for (auto p : {cell.row, cell.value}) {
                        auto& current = hits[p].score;
                        current = std::max(current, score);
                    }
                    hit.score = std::max(hit.score, score);
                };
                for (const auto& col : table.columns) {
                    schema.push_back(col.name);
                    if (col.low.row != col.high.row) {
                        boost(col.low, 1100);
                        boost(col.high, 1100);
                    }
                    if (col.values.size() > 16) continue;
                    for (const auto& value : col.values)
                        if (value.count <= std::max<size_t>(1, col.seen / 10)) boost(value.first, 1400);
                }
            }
            if (diagnostic)
                for (auto i = j.begin(); i != j.end(); ++i)
                    if (i->is_primitive() && (diagnostic_key(i.key()) || i.key() == "error" ||
                                               i.key() == "error_message" || i.key() == "errorMessage"))
                        required.insert(&*i);
        }
        if (hit.score) hits.emplace(&j, hit);
        return hit.score;
    }

    Hit signal(const Node& j) const {
        auto it = hits.find(&j);
        return it == hits.end() ? Hit{} : it->second;
    }

    Json sample(const Node& j, size_t width, size_t& nodes, View key = {}, int depth = 0, bool sparse = false) {
        if (!nodes || depth > 24) return "…";
        --nodes;
        if (required.count(&j)) {
            ++retained;
            return j;
        }
        if (j.is_string()) {
            auto& s = j.template get_ref<const string&>();
            return excerpt(s, width * 32, signal(j));
        }
        if (!j.is_structured()) return j;
        const bool array = j.is_array();
        const auto fields = std::min<size_t>(width * 4, 32);
        Json top = array ? Json::array() : Json::object();
        size_t count = 0;
        const bool timeline = key == "turns" || key == "threads" || key == "items" || key == "content";
        const bool table = array && !timeline && schemas.count(&j);
        if (array) {
            // Reserve the first and last two slots. Rank remaining matches,
            // then restore source order. For ties prefer recent activity.
            std::vector<std::pair<size_t, size_t>> chosen;
            auto keep = std::min<size_t>(width * 3 + 3, 256);
            if (table) keep = std::max<size_t>(keep, 12);
            std::array<size_t, 3> weak{};
            for (size_t n = j.size(); n-- > 0;) {
                auto score = signal(j[n]).score;
                if (!n || n + 2 >= j.size()) score += 10000;
                // Avoid spending the entire budget on the same repeated
                // command type while a complete answer or target row fits.
                else if (score && score <= 2 && ++weak[score] > 2)
                    continue;
                if (score) chosen.emplace_back(score, n);
            }
            if (chosen.size() > keep) {
                std::nth_element(chosen.begin(), chosen.begin() + keep, chosen.end(), std::greater<>());
                chosen.resize(keep);
            }
            std::sort(chosen.begin(), chosen.end(), [](auto a, auto b) { return a.second < b.second; });
            for (auto& entry : chosen) {
                if (!nodes) break;
                top.push_back(sample(j[entry.second], width, nodes, {}, depth + 1, table && width == 1));
                ++count;
            }
            if (timeline || (count == j.size() && !(table && width == 1))) return top;
        } else if (sparse) {
            // At the smallest budget drop unrelated columns before discarding
            // a distinct anomaly or query match. Retain row identity.
            const bool id = j.contains("id");
            for (auto i = j.begin(); i != j.end() && nodes; ++i)
                if ((!id && i == j.begin()) || i.key() == "id" || i.key() == "name" ||
                    signal(*i).score || required.count(&*i))
                    top[clip(i.key(), 80)] = sample(*i, width, nodes, i.key(), depth + 1);
            return top;
        } else {
            // A common term can match every operation in an API schema.
            // Cap map fan-out even then. Break equal scores by source order.
            using Entry = std::pair<std::pair<size_t, size_t>, typename Node::const_iterator>;
            std::vector<Entry> keys;
            size_t order = j.size(), reserved = 0;
            auto higher = [](const Entry& a, const Entry& b) { return a.first > b.first; };
            auto emit = [&](auto i) {
                if (!nodes) return;
                top[clip(i.key(), 80)] = sample(*i, width, nodes, i.key(), depth + 1);
                ++count;
            };
            for (auto i = j.begin(); i != j.end(); ++i) {
                const auto& name = i.key();
                if (cursor(name) && i->is_primitive()) {
                    top[name] = *i;
                    ++count;
                    continue;
                }
                // Reserve the scalar evidence before ranking optional keys.
                if (j.size() <= fields || (i->is_primitive() && diagnostic_key(name))) {
                    emit(i);
                    ++reserved;
                    continue;
                }
                size_t weight = signal(*i).score;
                if (name == "id" || name == "title" || name == "type" || name == "text" || name == "items")
                    weight += 1000;
                if (i == j.begin()) weight += 10000;
                auto rank = std::make_pair(weight, order--);
                if (keys.size() == fields) {
                    if (rank <= keys.front().first) continue;
                    std::pop_heap(keys.begin(), keys.end(), higher);
                    keys.pop_back();
                }
                keys.emplace_back(rank, i);
                std::push_heap(keys.begin(), keys.end(), higher);
            }
            std::sort_heap(keys.begin(), keys.end(), higher);
            for (auto& entry : keys) {
                if (reserved >= fields && entry.first.first < 2000) break;
                emit(entry.second);
                ++reserved;
            }
            if (count == j.size()) return top;
        }
        Json out = {{"count", j.size()}, {"items", std::move(top)}};
        if (table && width == 1) out["projected"] = true;
        if (!array) {
            auto& object = out["items"];
            for (auto i = object.begin(); i != object.end();) {
                if (!cursor(i.key())) {
                    ++i;
                    continue;
                }
                out[i.key()] = std::move(*i);
                i = object.erase(i);
            }
        }
        if (array && !j.empty() && j.front().is_object()) {
            auto& names = out["fields"] = Json::array();
            auto schema = schemas.find(&j);
            if (schema != schemas.end()) {
                for (auto name : schema->second) {
                    if (names.size() >= fields) break;
                    names.push_back(clip(name, 64));
                }
            } else {
                for (auto it = j.front().begin(); it != j.front().end() && names.size() < fields; ++it)
                    names.push_back(clip(it.key(), 64));
            }
        }
        return out;
    }
};

template <class Node> string fold_json_as(View raw, size_t budget, Query& query, bool preserve) {
    if (raw.size() > 16 * 1024 * 1024 || budget < 64) return {};
    size_t events = 0;
    auto root = parse_tree<Node>(raw, events);
    if (!root.is_structured()) return {};
    const bool embedded = clean(root, events, preserve);
    if (preserve) {
        if (embedded) restore_text(root);
        auto compact = root.dump();
        return compact.size() <= budget ? compact : string{};
    }
    // Prefer a complete document when cleanup alone yields a meaningful
    // saving. A near-duplicate plus a blob link buys very little for MCP.
    string compact;
    if (events < budget && raw.size() <= budget * 16) {
        if (embedded) {
            auto copy = root;
            restore_text(copy);
            compact = copy.dump();
        } else
            compact = root.dump();
        if (compact.size() > budget)
            compact.clear();
        else if (raw.size() < 2048 || compact.size() <= raw.size() * 3 / 4)
            return compact;
    }
    Project<Node> project{query, {}, {}, {}};
    project.index(root);
    for (size_t width : {128, 32, 12, 6, 3, 2, 1}) {
        size_t nodes = std::clamp<size_t>(budget / 2, 128, 4096);
        project.retained = 0;
        auto out = project.sample(root, width, nodes);
        if (project.retained != project.required.size()) continue;
        if (embedded) restore_text(out);
        auto result = out.dump();
        if (result.size() <= budget && (compact.empty() || result.size() < compact.size())) return result;
    }
    if (!project.required.empty() && compact.empty()) throw EvidenceOverflow{};
    return compact;
}

string fold_json(View raw, size_t budget, Query& query, bool preserve) {
    try {
        return fold_json_as<nlohmann::ordered_json>(raw, budget, query, preserve);
    } catch (const WideObject&) {
        try {
            return fold_json_as<Json>(raw, budget, query, preserve);
        } catch (const TooLarge&) {
            return {};
        }
    } catch (const TooLarge&) {
        return {};
    }
}
struct Line {
    size_t n;
    View text;
};
struct Match {
    Hit hit;
    Line row;
    bool operator<(const Match& other) const {
        return hit.score == other.hit.score ? row.n > other.row.n : hit.score > other.hit.score;
    }
};
struct Selection {
    std::map<size_t, string> rows;
    size_t bytes = 0;
    void add(Line line, size_t limit, Hit hit = {}) {
        if (bytes + 1 >= limit || rows.count(line.n)) return;
        size_t room = limit - bytes - 1;
        if (line.text.size() > room && room < 24) return;
        auto s = excerpt(line.text, room, hit);
        bytes += s.size() + 1;
        rows.emplace(line.n, std::move(s));
    }
    string render(size_t line_count, size_t budget) const {
        if (rows.empty()) return {};
        string text;
        const size_t missing = line_count - rows.size();
        const auto omitted = "[" + to_string(missing) + (missing == 1 ? " line omitted]" : " lines omitted]");
        size_t prev = 0;
        bool marked = false;
        for (auto& [n, line] : rows) {
            if (prev && n > prev + 1 && !marked && bytes + omitted.size() <= budget) {
                text += omitted + "\n";
                marked = true;
            }
            text += line + "\n";
            prev = n;
        }
        if (!text.empty()) text.pop_back();
        if (missing && !marked && text.size() + omitted.size() + 1 <= budget) text += "\n" + omitted;
        return text;
    }
};

// Remove terminal styling before matching runner summaries. No clock, cwd,
// file references or command execution participates in proxy compression.
string unstyle(View input) {
    string text;
    text.reserve(input.size());
    for (size_t i = 0; i < input.size(); ++i) {
        unsigned char ch = input[i];
        if (ch == 27 && i + 1 < input.size() && input[i + 1] == '[') {
            i += 2;
            while (i < input.size() && (input[i] < 64 || input[i] > 126)) ++i;
        } else if (ch == '\n' || ch == '\t' || (ch >= 32 && ch != 127)) text += char(ch);
    }
    return text;
}

bool failed_summary(View line, bool summary) {
    for (View marker : {"# fail ", "ℹ fail "})
        if (starts(line, marker) && line.size() > marker.size() && line[marker.size()] != '0') return true;
    // An isolated "HTTP 500 error" is not a test failure. Only recognize
    // singular "1 error" in an actual runner summary (e.g. pytest setup).
    for (View marker : {" failed", summary ? " error" : " errors", " tests failed"}) {
        auto i = line.find(marker);
        if (i == View::npos) continue;
        while (i && line[i - 1] == '0') --i;
        if (i && line[i - 1] >= '1' && line[i - 1] <= '9') return true;
    }
    return false;
}

// Consume one line, plus any source lines belonging to a recognized runtime
// frame. Unknown paths and application frames break the run and stay intact.
bool library_frame(View& rest) {
    auto line = take_line(rest);
    auto start = line.find_first_not_of(" \t");
    if (start == View::npos) return false;
    line.remove_prefix(start);
    if (diagnostics::python_frame(line)) {
        if (!diagnostics::python_library(line)) return false;
        // Python 3.11+ may underline the source expression.
        if (starts(rest, "    ")) {
            take_line(rest);
            if (starts(rest, "    ")) {
                auto next = rest;
                auto caret = take_line(next);
                if (caret.find_first_not_of(" \t^~") == View::npos) rest = next;
            }
        }
        return true;
    }
    if (starts(line, "at "))
        return has(line, "node:") || has(line, "/node_modules/") || has(line, "(internal/");
    // Go pairs the function with a tab-indented source location.
    if (starts(rest, "\t") && has(line, "(")) {
        auto next = rest;
        auto location = take_line(next);
        // A user's GOPATH may also end in go/src. Restrict stdlib paths to
        // common GOROOTs or an explicit runtime symbol.
        if (has(location, ".go:") && (has(location, "/usr/local/go/src/") || has(location, "/usr/lib/go") ||
            has(location, "/pkg/mod/") || has(location, "/libexec/src/") || starts(line, "runtime."))) {
            rest = next;
            return true;
        }
    }
    // Rust backtraces may omit the source location on release builds.
    auto digits = line.find_first_not_of("0123456789");
    if (!digits || digits == View::npos || !starts(line.substr(digits), ": ")) return false;
    auto symbol = line.substr(digits + 2);
    if (!has(symbol, "::")) return false;
    auto next = rest;
    auto source = take_line(next);
    bool location = has(source, "at ") && has(source, ".rs:");
    if (!starts(symbol, "core::") && !starts(symbol, "std::") && !starts(symbol, "alloc::") &&
        !(location && (has(source, "/rustc/") || has(source, "/.cargo/registry/")))) return false;
    if (location) rest = next;
    return true;
}

// First and last frames locate the boundaries of each library call. Copy
// lazily so ordinary logs require no second full-size buffer or line index.
string fold_stacks(View raw) {
    if (!has(raw, "File \"") && !has(raw, "at ") && !has(raw, ".go:") && !has(raw, "stack backtrace:"))
        return {};
    string out;
    View rest = raw;
    size_t copied = 0;
    while (!rest.empty()) {
        if (!library_frame(rest)) continue;
        const auto first_end = raw.size() - rest.size();
        size_t last = first_end, count = 1;
        while (!rest.empty()) {
            auto next = rest;
            if (!library_frame(next)) break;
            last = raw.size() - rest.size();
            rest = next;
            ++count;
        }
        if (count < 3) continue;
        out += raw.substr(copied, first_end - copied);
        out += "[" + to_string(count - 2) + (count == 3 ? " library frame folded]\n" : " library frames folded]\n");
        copied = last;
    }
    if (copied) out += raw.substr(copied);
    return out;
}

// Match source locations without interpreting paths or opening files. Skip
// known runtime frames even when they survived as library stack endpoints.
bool application_frame(View s) {
    if (diagnostics::python_frame(s) || starts(s, "at ")) {
        auto frame = s;
        return !library_frame(frame);
    }
    if (has(s, "/usr/local/go/src/") || has(s, "/usr/lib/go") || has(s, "/pkg/mod/") ||
        has(s, "/libexec/src/") || has(s, "/.cargo/registry/") || has(s, "/rustc/")) return false;
    auto digit = [](char c) { return c >= '0' && c <= '9'; };
    auto loc = s.find("line ");
    if (loc != View::npos && loc + 5 < s.size() && digit(s[loc+5])) {
        auto end = s.find_first_not_of("0123456789", loc + 5);
        if (end == View::npos || s[end] == ':' || s[end] == ',' ||
            (loc && (s[loc-1] == ' ' || s[loc-1] == '('))) return true;
    }
    // A file extension distinguishes file:line[:column] from timestamps.
    size_t dot = View::npos;
    for (size_t i = 0; i + 1 < s.size(); ++i) {
        if (s[i] == '.') dot = i;
        else if (s[i] == '/' || s[i] == ' ' || s[i] == '\t') dot = View::npos;
        else if (s[i] == ':' && dot != View::npos && i > dot + 1 && !digit(s[dot+1]) && digit(s[i+1]))
            return true;
    }
    return false;
}

// Keep whole logical records. A config value is only useful with its
// section path, so admit the row and all missing ancestors together.
string fold_records(View raw, size_t limit, Query& query) {
    if (limit < 64 || raw.size() <= limit || raw.find('\n') == View::npos) return {};
    if (starts(raw, "\xef\xbb\xbf")) raw.remove_prefix(3);
    auto first = prune_records::trim(raw.substr(0, raw.find('\n')));
    const bool config = first.find_first_of("=:") != View::npos || starts(first, "#");
    const char sep = config ? 0 : has(first, "\t") ? '\t' : has(first, ",") ? ',' : 0;
    if (!sep && first.find_first_of(":=#[") == View::npos && first != "---" && !first.empty()) return {};
    struct Row {
        size_t score;
        View text;
        std::vector<View> path;
        bool operator<(const Row& other) const {
            return score != other.score ? score > other.score : text.data() < other.text.data();
        }
    };
    std::priority_queue<Row> best;
    Row last{};
    size_t seen = 0, mandatory = 0;
    const size_t cap = std::clamp<size_t>(limit / 8, 32, 512);
    auto emit = [&](View row, const std::vector<View>& path, bool header, bool error) {
        auto hit = query.match(row);
        size_t score = hit.score ? 3000 + hit.score : header ? 500 : 0;
        constexpr View separators = " \t\r\n,=:.\"'[](){}-";
        auto rest = row;
        while (!rest.empty() && !error) {
            auto end = rest.find_first_of(separators);
            auto word = rest.substr(0, end);
            error = failure_word(word);
            if (end == View::npos) break;
            rest.remove_prefix(end+1);
        }
        if (error) score += 4000;
        auto trimmed = prune_records::trim(row);
        auto key = prune_records::trim(trimmed.substr(0, trimmed.find_first_of("=:")));
        if (++seen <= 2 || application_frame(trimmed) || (!sep && diagnostic_key(key))) {
            score += 10000;
            ++mandatory;
        }
        if (best.size() < cap || best.top().score < score) {
            best.push({score, row, path});
            if (best.size() > cap) best.pop();
        }
        last.text = row;
        last.path = path;
    };
    auto label = sep ? prune_records::delimited(raw, sep, emit) : prune_records::config(raw, emit);
    if (label.empty() || label.size() + 3 >= limit || mandatory > cap) return {};
    string footer = "\n[" + label + "]";
    std::vector<Row> ranked;
    while (!best.empty()) {
        ranked.push_back(best.top());
        best.pop();
    }
    ranked.push_back(std::move(last));
    size_t used = footer.size() - 1;
    std::map<const char*, View> chosen;
    for (auto it = ranked.rbegin(); it != ranked.rend(); ++it) {
        if (chosen.count(it->text.data())) continue;
        auto cost = it->text.size() + 1;
        for (auto row : it->path)
            if (!chosen.count(row.data())) cost += row.size() + 1;
        if (cost + used > limit) {
            if (it == ranked.rbegin() || it->score >= 10000) return {};
            continue;
        }
        used += cost;
        for (auto row : it->path) chosen.emplace(row.data(), row);
        chosen.emplace(it->text.data(), it->text);
    }
    string out;
    for (auto [offset, row] : chosen) {
        if (!out.empty()) out += '\n';
        out += row;
    }
    return out + footer;
}

string fold_lines(View raw, size_t limit, Query& query) {
    int64_t passed = -1;
    bool failed = false, suspicious = false, changed = false;
    size_t n = 0;
    View last;
    const size_t cap = std::clamp<size_t>(limit / 4, 32, 4096);
    std::unordered_set<View> seen;
    std::vector<Line> head, errors, frames, hunks, summaries, definitions;
    Selection out;
    Line previous{};
    // A partial file:line is misleading. If the mandatory spans alone exceed
    // the cap, decline replacement and let the proxy forward the original.
    auto reserve = [&](Line row) {
        if (out.rows.count(row.n)) return true;
        if (out.bytes + row.text.size() + 1 > limit) return false;
        out.add(row, limit);
        return true;
    };
    std::priority_queue<Match> matches;
    std::deque<Line> tail;
    View rest = raw;
    for (; !rest.empty();) {
        View line = take_line(rest);
        ++n;
        auto first = line.find_first_not_of(" \t");
        if (first == View::npos) continue;
        const auto t = line.substr(first);
        last = t;
        const Line prior = previous;
        previous = {n, line};
        if (has(t, "pass")) diagnostics::count_passes(t, passed);
        if (seen.size() < 8192 ? !seen.insert(line).second : seen.count(line)) continue;
        Line row{n, line};
        if (head.size() < cap) head.push_back(row);
        if (tail.size() >= cap) tail.pop_front();
        tail.push_back(row);
        if (starts(t, "ok ") || starts(t, "PASS ") || starts(t, "✔") || starts(t, "# Subtest:")) continue;
        const bool summary = diagnostics::test_summary(t);
        if (summary && summaries.size() < cap) summaries.push_back({n, t});
        Hit hit = query.match(line);
        if (hit.score) {
            matches.push({hit, row});
            if (matches.size() > std::min<size_t>(cap, 256)) matches.pop();
        }
        const bool test = diagnostics::failure(t, true) || failed_summary(t, summary);
        const bool compiler = has(t, ": error:") || has(t, ": fatal error:") || starts(t, "error[");
        // Shell exit metadata signals an error, but stdout may still be useful.
        const bool exit_error = (starts(t, "Process exited with code ") && t != "Process exited with code 0") ||
                                (starts(t, "Exit code: ") && t != "Exit code: 0");
        const bool alert = test || compiler || exit_error || has(t, "ERROR") || has(t, "FATAL") ||
                           has(t, "Exception:") || has(t, "Error:") || has(t, "error:") || has(t, "level=error") ||
                           has(t, "[error]") || has(t, "panicked at") || starts(t, "Traceback (") ||
                           starts(t, "panic:") || starts(t, "FAIL:");
        const bool marker = starts(t, "@@ ") || starts(t, "diff --git ");
        // A tighter budget must never turn a failed assertion into a bare
        // exception name or remove the only way to retrieve an earlier result.
        const bool assertion = starts(t, "Expected:") || starts(t, "Received:") || starts(t, "expected:") ||
            starts(t, "actual:") || starts(t, "operator:") || starts(t, "E ") ||
            has(t, " !== ") || starts(t, "assertion failed") || starts(t, "assert ");
        if (application_frame(t)) {
            // Go and Rust put the symbol and source location on two lines.
            if (prior.n + 1 == n && ((has(t, ".go:") && has(prior.text, "(")) ||
                                    (has(t, ".rs:") && has(prior.text, "::"))) && !reserve(prior))
                return {};
            if (!reserve(row)) return {};
            // The next statement can identify the operation that failed,
            // e.g. a Python client's HTTP verb and endpoint.
            if (starts(t, "File \"") && starts(rest, "    ")) {
                View next = rest;
                const auto source = take_line(next);
                if (!reserve({n+1, source})) return {};
            }
        } else if (assertion || test || compiler || starts(t,"Traceback (") || has(t, "Exception:") ||
                   has(t,"[vif proxy:") || has(t,"[vif proxy recall ") ||
                   diagnostic_key(t.substr(0, t.find_first_of("=:"))) ||
                   (alert && (has(t, "request") || has(t, "component") || has(t, "retry")))) {
            if (!reserve(row)) return {};
        }
        if (marker) changed = true;
        if (alert) {
            failed |= test || compiler;
            suspicious = true;
            if (errors.size() < cap) errors.push_back(row);
        } else if (starts(t,"function ") || starts(t,"class ") || starts(t,"def ") || starts(t,"fn ") ||
                   starts(t,"func ") || starts(t,"async def ") || starts(t,"async function ") ||
                   (starts(t,"export ") && (has(t,"function ") || has(t,"class ")))) {
            if (definitions.size()<cap) definitions.push_back(row);
        } else if ((diagnostics::diagnostic(t, true) && !starts(t,"import ") && !starts(t,"from ")) ||
                   starts(t, "File \"")) {
            if (frames.size() < cap && !has(t, "node:internal")) frames.push_back(row);
        } else if (marker || (changed && (line.front() == '+' || line.front() == '-'))) {
            if (hunks.size() < cap) hunks.push_back(row);
        }
    }
    if (head.empty()) return {};
    if (passed >= 0 && !suspicious && !out.bytes) return clip("PASS — " + to_string(passed) + " passed", limit);
    if (!suspicious && !out.bytes && (starts(last, "[100%] Built target ") || starts(last, "[  PASSED  ] ") ||
                        starts(last, "BUILD SUCCESSFUL")))
        return clip("PASS — " + string(last), limit);
    // Keep summary lines whole on failure. TAP separates pass and fail
    // counts, often after enough diagnostics to exhaust the entire budget.
    if (suspicious)
        for (auto row : summaries)
            if (!reserve(row)) return {};
    // A diagnostic-only failure packet omits individual successful tests.
    // Otherwise allocate head and tail first, then prioritize interior hits.
    const size_t budget = failed && !summaries.empty() ? limit : limit - std::min<size_t>(32, limit / 4);
    if (!failed) {
        out.add(head.front(), budget / 4, query.match(head.front().text));
        out.add(tail.back(), budget / 2, query.match(tail.back().text));
    }
    std::vector<Match> ranked;
    while (!matches.empty()) {
        ranked.push_back(matches.top());
        matches.pop();
    }
    std::reverse(ranked.begin(), ranked.end());
    for (auto row : errors) out.add(row, budget);
    if (suspicious) for (auto row : frames) out.add(row, budget);
    for (auto& match : ranked) out.add(match.row, budget, match.hit);
    if (!failed) {
        for (auto row : definitions) out.add(row, budget);
        if (!suspicious) for (auto row : frames) out.add(row, budget);
        // Recover neighbors from the original text, without retaining a
        // potentially enormous index of every line in a log.
        for (auto& match : ranked) {
            auto row = match.row;
            auto at = size_t(row.text.data() - raw.data());
            if (row.n > 1 && at) {
                auto before = raw.substr(0, at - 1);
                before.remove_prefix(before.rfind('\n') + 1);
                if (!before.empty()) out.add({row.n - 1, before}, budget);
            }
            auto after = raw.substr(at);
            take_line(after);
            if (!after.empty()) out.add({row.n + 1, take_line(after)}, budget);
        }
        for (auto row : hunks) out.add(row, budget);
        for (size_t i = 0; i < head.size(); ++i) {
            out.add(head[i], budget);
            out.add(tail[tail.size() - 1 - i], budget);
        }
    }
    auto result = out.render(n, limit);
    return result.empty() ? clip(raw, limit) : result;
}
// Preserve the optional Codex shell envelope while processing its payload.
View output_body(View raw) {
    auto body = raw;
    if (starts(raw, "Chunk ID: ") || starts(raw, "Exit code: ") || starts(raw, "Wall time: ") ||
        starts(raw, "Process exited with code ")) {
        const auto at = raw.substr(0, 512).find("\nOutput:");
        if (at != View::npos) body.remove_prefix(at + 1);
    }
    if (starts(body, "Output:\n")) return body.substr(8);
    if (starts(body, "Output:\r\n")) return body.substr(9);
    return raw;
}

// Preserve scalars by copying tokens verbatim: a DOM round trip can round large
// identifiers, turn -0 into 0, or rewrite decimals and escaped string contents.
// Json::accept validates syntax and UTF-8 before this bounded lexical walk.
// Each member can roll back its own key, comma and value. Array slots, even
// empty/null ones, never roll back. Reject duplicate keys after unescaping.
struct CompactJson {
    View rest;
    string out;
    bool whitespace_only;
    size_t events = 0;

    void spaces() { rest.remove_prefix(std::min(rest.size(), rest.find_first_not_of(" \t\r\n"))); }

    View quoted() {
        size_t i = 1;
        while (rest[i] != '"') i += rest[i] == '\\' ? 2 : 1;
        auto token = rest.substr(0, i + 1);
        rest.remove_prefix(i + 1);
        return token;
    }

    bool value(unsigned depth) {
        if (depth > 48 || ++events > 512000) throw TooLarge{};
        spaces();
        const char open = rest.front();
        if (open == '"') {
            out += quoted();
            return true;
        }
        if (open != '{' && open != '[') {
            const auto token = rest.substr(0, rest.find_first_of(" \r\n\t,]}"));
            out += token;
            rest.remove_prefix(token.size());
            return token != "null";
        }
        const bool object = open == '{';
        const char close = object ? '}' : ']';
        std::set<string> keys;
        out += open;
        rest.remove_prefix(1);
        spaces();
        bool any = false;
        while (rest.front() != close) {
            size_t checkpoint = out.size();
            if (any) out += ',';
            if (object) {
                const auto key = quoted();
                if (keys.size() > 65535) throw TooLarge{};
                auto name = key.find('\\') == View::npos ? string(key.substr(1, key.size()-2))
                                                          : Json::parse(key).get<string>();
                if (!keys.insert(std::move(name)).second) throw TooLarge{};
                out += key;
                out += ':';
                spaces();
                rest.remove_prefix(1); // colon
            }
            if (!value(depth + 1) && object && !whitespace_only) out.resize(checkpoint);
            else any = true;
            spaces();
            if (rest.front() == ',') {
                rest.remove_prefix(1);
                spaces();
            }
        }
        out += close;
        rest.remove_prefix(1);
        return any;
    }
};

// Browser snapshots are interaction maps, not logs. Generic line ranking
// would discard a visible button or break an index used by the next action.
bool ax_tree(View raw) {
    auto head = output_body(raw).substr(0, 4096);
    if (has(head, "AXWebArea") || has(head, "RootWebArea")) {
        while (!head.empty()) {
            auto line = take_line(head);
            auto start = line.find_first_not_of(" \t-[]().:#0123456789");
            if (start != View::npos && (starts(line.substr(start), "AXWebArea") ||
                                        starts(line.substr(start), "RootWebArea"))) return true;
        }
    }
    return has(head, "cua_repl") && has(head, "Secondary Actions:");
}

bool ax_hidden(View row) {
    // Ignore metadata-looking text inside a quoted label. Require a whole
    // attribute value: opacity 0.5 and hidden: false are visible.
    while (!row.empty()) {
        const auto start = row.find_first_not_of(" \t[](){},;");
        if (start == View::npos) break;
        row.remove_prefix(start);
        if (row.front() == '"' || row.front() == '\'') {
            char quote = row.front();
            size_t n = 1;
            while (n < row.size() && row[n] != quote) n += row[n] == '\\' ? 2 : 1;
            if (n >= row.size()) return false;
            row.remove_prefix(n+1);
            continue;
        }
        auto key = row.substr(0, row.find_first_of(" \t[](){},;:=\"'"));
        row.remove_prefix(key.size());
        if (row.empty()) break;
        const bool hidden = key == "hidden" || key == "aria-hidden" || key == "isHidden";
        if (hidden && (row.front() == ']' || row.front() == ')')) return true;
        if (row.front() != ':' && row.front() != '=') continue;
        row.remove_prefix(1);
        if (!hidden && key != "opacity") continue;
        auto attr = prune_records::trim(row);
        attr = prune_records::unquote(attr.substr(0, attr.find_first_of(" \t[](){},;")));
        if (hidden && (attr == "true" || attr == "1")) return true;
        if (key == "opacity" && (attr == "0" || (starts(attr, "0.") && attr.size()>2 &&
                                                  attr.find_first_not_of('0', 2) == View::npos))) return true;
    }
    return false;
}
} // namespace

std::string compact_json_output(View raw, bool whitespace_only) {
    if (raw.size() < (whitespace_only ? 512 : 1024)) return {};
    const auto body = output_body(raw);
    const auto first = body.find_first_not_of(" \r\t\n");
    if (first == View::npos || (body[first] != '[' && body[first] != '{') ||
        !local::text_file(raw) || !Json::accept(body)) return {};
    CompactJson json{body, string(raw.substr(0, raw.size()-body.size())),whitespace_only};
    json.out.reserve(raw.size());
    try {
        json.value(0);
    } catch (const TooLarge&) {
        return {};
    }
    if (json.out.size() >= raw.size()) return {};
    return std::move(json.out);
}

// Small thread polls often copy marker IDs and entire messages from
// latestTurn. Only fold verified duplicates, without sampling any rows.
std::string compact_poll_output(View raw) {
    if (raw.size()<512 || raw.size()>=2048 || raw.find("\"latestTurn\"")==View::npos) return {};
    const auto body=output_body(raw);
    size_t events=0;
    nlohmann::ordered_json root;
    try {
        root=parse_tree<nlohmann::ordered_json>(body,events);
    } catch (const WideObject&) { return {}; }
      catch (const TooLarge&) { return {}; }
    if (!root.is_object() || !root.contains("polls") || !root.at("polls").is_array()) return {};
    // Refuse ambiguous keys, rounded numbers and other non-round-tripping tokens.
    const auto packed=compact_json_output(body,true);
    if (root.dump()!=(packed.empty()?body:View(packed))) return {};
    for (auto& poll:root.at("polls"))
        if (poll.is_object() && poll.contains("latestTurn")) compact_poll(poll);
    auto out=root.dump();
    if (out.size()>=body.size()) return {};
    auto result=string(raw.substr(0,raw.size()-body.size()))+out;
    if (raw.size()>=1024 && result.size()>=1024) {
        auto stripped=compact_json_output(result);
        if (!stripped.empty()) return stripped;
    }
    return result;
}

std::string compact_ax_output(View raw) {
    if (!ax_tree(raw) || !local::text_file(raw)) return {};
    string result;
    size_t hidden_at = View::npos;
    View previous_actions;
    View rest = raw;
    while (!rest.empty()) {
        const auto before = rest;
        const auto line = take_line(rest);
        const auto indent = line.find_first_not_of(" \t");
        if (indent == View::npos || indent > hidden_at) continue;
        hidden_at = View::npos;
        auto row = prune_records::trim(line);
        if (starts(row, "- ")) row.remove_prefix(2);
        if (ax_hidden(row)) {
            hidden_at = indent;
            continue;
        }
        if (row == "container" || row == "container:" || row == "AXGroup" || row == "generic") continue;
        if (starts(row, "Secondary Actions:")) {
            if (row == "Secondary Actions:" || row == previous_actions) continue;
            previous_actions = row;
        }
        result += before.substr(0, before.size()-rest.size());
    }
    if (result.size() >= raw.size()) return {};
    return result;
}

std::string prune_output(std::string_view raw, std::size_t max_bytes, const std::vector<string>& keywords,
                         bool preserve_json, size_t folded_ceiling) {
    Query query{keywords, {}};
    if (raw.empty() || !max_bytes) return {};
    if (ax_tree(raw)) {
        auto snapshot = compact_ax_output(raw);
        return snapshot.size() <= max_bytes ? snapshot : string{};
    }
    string clean;
    if (raw.find('\x1b') != View::npos || raw.find('\0') != View::npos) {
        clean = unstyle(raw);
        raw = clean;
    }
    if (!local::text_file(raw)) return {};
    const auto pos = raw.find_first_not_of(" \r\t\n");
    if (pos == View::npos) return {};
    // Leave a meaningful saving even when the original is smaller than
    // the configured ceiling and the caller still has to add a blob link.
    const auto ceiling = max_bytes;
    max_bytes = std::min(max_bytes, std::max<size_t>(128, raw.size() / 2));
    // Codex prepends command metadata even when stdout is pure JSON.
    // Keep the status and wrapper intact. Only fold a complete JSON payload.
    View payload = output_body(raw);
    if (raw.size() - payload.size() >= max_bytes) payload = raw;
    const auto start = payload.find_first_not_of(" \r\t\n");
    if (start != View::npos && (payload[start] == '[' || payload[start] == '{')) {
        const auto offset = raw.size() - payload.size();
        try {
            auto json = fold_json(payload, ceiling - offset, query, preserve_json);
            if (!json.empty() && json.size() < payload.size()) return string(raw.substr(0, offset)) + json;
            if (preserve_json) return {}; // A blob link never justifies discarding real data.
        } catch (const EvidenceOverflow&) {
            return {}; // Do not fall back to a lossy text excerpt of a diagnostic.
        }
    }
    if (raw.find('\n') == View::npos && raw.size() > max_bytes) {
        if (application_frame(raw)) return {};
        return excerpt(raw, max_bytes, query.match(raw));
    }
    const auto offset = raw.size() - payload.size();
    auto records = fold_records(payload, max_bytes - offset, query);
    if (!records.empty()) return string(raw.substr(0, offset)) + records;
    // Remove library noise before trading useful stdout for a target ratio.
    auto folded = fold_stacks(raw);
    if (!folded.empty()) {
        if (folded.size() <= std::max(ceiling,folded_ceiling)) return folded;
        return fold_lines(folded, ceiling, query);
    }
    auto result = fold_lines(raw, max_bytes, query);
    if (raw.size() <= max_bytes && result.size() >= raw.size()) return string(raw);
    return result;
}
} // namespace vif
