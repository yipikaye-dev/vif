#pragma once
#include "web.hpp"
#include "../ranking.hpp"
#include <algorithm>
#include <array>
#include <vector>

namespace vif::web {
// The transport uses UTF-8 JSON strings, including two-byte escaped newlines.
inline size_t escaped_width(unsigned char c) {
    if (c == '"' || c == '\\' || c == '\b' || c == '\f' || c == '\n' || c == '\r' || c == '\t') return 2;
    return c < 0x20 ? 6 : 1;
}

// A section keeps its full heading path. Split long sections into neighboring
// paragraphs so a term at the end of a chapter can outrank the introduction.
class Sections {
    static constexpr size_t none = View::npos;
    struct Heading {
        View line, title;
        size_t parent, offset;
    };
    struct Block {
        View body;
        size_t parent;
        double score = 0;
    };
    struct Section {
        View body;
        size_t first, end;
        double score = 0;
    };
    std::vector<Heading> headings;
    std::vector<Block> blocks;
    std::vector<Section> sections;
    bool capped = false;

    static View strip(View s) {
        auto first = s.find_first_not_of(" \t\r\n");
        return first == none ? View{} : s.substr(first, s.find_last_not_of(" \t\r\n") + 1 - first);
    }

    void split(View text, size_t parent, size_t width, size_t next_level = 0) {
        const auto first = blocks.size();
        const auto body = strip(text);
        if (body.empty() && parent != none &&
            headings[parent].line.find_first_not_of('#') >= next_level && blocks.size() < 65536)
            blocks.push_back({{}, parent});
        for (text = body; !text.empty(); text = strip(text)) {
            if (blocks.size() == 65536) { capped = true; break; }
            size_t n = text.size();
            if (n > width) {
                auto line = text.rfind('\n', width);
                if (line == none || line < width / 3) line = text.find_last_of(" \t\n", width);
                n = line == none || line < width / 3 ? width : line;
                while (n && (text[n] & 0xc0) == 0x80) --n;
                if (!n) throw runtime_error("invalid UTF-8 in document");
            }
            blocks.push_back({text.substr(0, n), parent});
            text.remove_prefix(n);
        }
        if (first != blocks.size()) sections.push_back({body, first, blocks.size()});
    }

    static string lowercase(View text) {
        string value(text);
        for (auto& c : value) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
        return value;
    }

public:
    Sections(View text, bool rank, size_t room, const std::vector<size_t>& plain) {
        // Preserve plain text without injecting Markdown heading markers.
        if (!rank && !plain.empty()) {
            for (auto start : plain) {
                if (start >= text.size()) continue;
                auto rest = text.substr(start);
                auto title = strip(rest.substr(0, rest.find('\n')));
                if (!title.empty()) headings.push_back({title, title, none, start});
            }
            return;
        }
        size_t parent = none, start = 0;
        size_t width = std::clamp<size_t>(room / 2, 120, 640);
        View fence;
        for (size_t pos = 0; pos < text.size();) {
            auto end = text.find('\n', pos);
            if (end == none) end = text.size();
            auto line = strip(text.substr(pos, end - pos));
            auto prefix = line.substr(0, 3);
            if (!fence.empty()) {
                if (prefix == fence) fence = {};
            } else if (prefix == "```" || prefix == "~~~") fence = prefix;
            else if (!line.empty() && line.front() == '#') {
                auto level = line.find_first_not_of('#');
                if (level <= 6 && (line[level] == ' ' || line[level] == '\t')) {
                    if (rank) split(text.substr(start, pos - start), parent, width, level);
                    if (capped || headings.size() == 65536) { capped = true; return; }
                    while (parent != none && headings[parent].line.find_first_not_of('#') >= level)
                        parent = headings[parent].parent;
                    headings.push_back({line, strip(line.substr(level)), parent, rank ? none : pos});
                    parent = headings.size() - 1;
                    start = end;
                }
            }
            pos = end + 1;
        }
        if (rank) split(text.substr(start), parent, width);
    }

    // Each block stores only query term frequencies. Title terms count more
    // toward relevance but only once toward BM25 document length.
    string rank(View query, size_t room, bool& truncated) {
        constexpr size_t max_terms = 32;
        std::vector<string> terms;
        for_terms(query, [&](View term) {
            if (terms.size() < max_terms && std::find(terms.begin(), terms.end(), term) == terms.end())
                terms.emplace_back(term);
        });
        if (terms.empty()) throw runtime_error("query needs searchable words");
        auto phrase = lowercase(strip(query));
        struct Counts {
            std::array<size_t, max_terms> tf{};
            size_t length = 0;
        };
        std::vector<Counts> counts(blocks.size());
        std::array<size_t, max_terms> df{};
        size_t length = 0;
        for (size_t i = 0; i < blocks.size(); ++i) {
            auto& block = blocks[i];
            auto& count = counts[i];
            auto add = [&](View text, size_t weight) {
                bool hit = false;
                for_terms(text, [&](View term) {
                    ++count.length;
                    auto found = std::find(terms.begin(), terms.end(), term);
                    if (found == terms.end()) return;
                    hit = true;
                    size_t index = found - terms.begin();
                    if (!count.tf[index]) ++df[index];
                    count.tf[index] += weight;
                    if (weight > 1) block.score += 0.75;
                });
                if (hit && lowercase(text).find(phrase) != none) block.score += 2 * weight;
            };
            add(block.body, 1);
            for (size_t h = block.parent; h != none; h = headings[h].parent)
                add(headings[h].title.substr(0, 256), h == block.parent ? 3 : 2);
            length += count.length;
        }
        const double avg = blocks.empty() ? 0 : double(length) / blocks.size();
        for (size_t i = 0; i < blocks.size(); ++i)
            for (size_t t = 0; t < terms.size(); ++t)
                blocks[i].score += bm25(counts[i].tf[t], df[t], blocks.size(), counts[i].length, avg);
        // Local phrases win on their own strength. Emit the original section
        // span so an internal scoring boundary never inserts a line break.
        for (auto& section : sections)
            for (auto i = section.first; i < section.end; ++i)
                section.score = std::max(section.score, blocks[i].score);
        std::stable_sort(sections.begin(), sections.end(), [](const Section& a, const Section& b) {
            return a.score > b.score;
        });
        truncated |= capped;
        string out;
        std::vector<size_t> previous;
        const double cutoff = sections.empty() ? 0 : sections.front().score * 0.12;
        size_t used = 2; // JSON string quotes
        auto cost = [](View text) {
            size_t bytes = 0;
            for (unsigned char c : text) bytes += escaped_width(c);
            return bytes;
        };
        auto append = [&](View text) {
            if (!out.empty()) { out += '\n'; used += 2; }
            auto offset = out.size();
            out += text;
            used += cost(text);
            return offset;
        };
        for (const auto& section : sections) {
            if (section.score <= 0 || section.score < cutoff) break;
            if (used >= room) { truncated = true; break; }
            std::vector<size_t> path;
            for (size_t h = blocks[section.first].parent; h != none; h = headings[h].parent)
                path.push_back(h);
            std::reverse(path.begin(), path.end());
            for (size_t i = 0; i < path.size(); ++i) {
                if (i < previous.size() && path[i] == previous[i]) continue;
                auto& heading = headings[path[i]];
                auto offset = append(heading.line);
                if (heading.offset == none) heading.offset = offset;
            }
            previous = std::move(path);
            if (section.body.empty()) continue;
            size_t left = room - std::min(room, used + (out.empty() ? 0 : 2));
            if (section.body.size() <= left && cost(section.body) <= left) {
                append(section.body);
                continue;
            }

            // For oversized chapters (including headingless text), reserve
            // space for the strongest matches before restoring reading order.
            // The caller clips the best block if even that exceeds the budget.
            truncated = true;
            std::vector<size_t> picks;
            for (auto i = section.first; i < section.end; ++i)
                if (blocks[i].score >= cutoff) picks.push_back(i);
            std::stable_sort(picks.begin(), picks.end(), [&](size_t a, size_t b) {
                return blocks[a].score > blocks[b].score;
            });
            size_t n = 0;
            for (auto i : picks) {
                const auto bytes = cost(blocks[i].body) + (n ? 2 : 0);
                if (n && bytes > left) continue;
                picks[n++] = i;
                if (bytes >= left) break;
                left -= bytes;
            }
            picks.resize(n);
            std::sort(picks.begin(), picks.end());
            for (auto i : picks) append(blocks[i].body);
        }
        return out;
    }

    Json omitted(size_t shown, size_t room) const {
        Json titles = Json::array();
        // Prefer the tail of a long manual, which prefix clipping hides first.
        for (auto it = headings.rbegin(); it != headings.rend() && titles.size() < 10; ++it) {
            if (it->offset < shown || it->title.empty() || it->title.size() > 96) continue;
            if (std::find(titles.begin(), titles.end(), it->title) != titles.end()) continue;
            size_t bytes = Json(it->title).dump().size() + 1;
            if (bytes > room) continue;
            room -= bytes;
            titles.push_back(it->title);
        }
        std::reverse(titles.begin(), titles.end());
        return titles;
    }
};
} // namespace vif::web
