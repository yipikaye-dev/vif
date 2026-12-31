// The pack CLI uses locate's filtered corpus and forward graph. Add incoming
// edges for a selected declaration, then reserve space for each kind of proof.
namespace locating {
struct Snippet {
    const Segment* file;
    Block block;
    size_t focus;
    View role;
    double score;
};

// A filename contributes terms to every block in the file. Short import
// lines otherwise beat the assertion on BM25 length alone and can occupy
// both test slots. Keep such lines as context, not standalone test evidence.
bool test_preamble(const Evidence& doc) {
    if (!doc.segment->source.test || !doc.segment->code) return false;
    auto row = left(doc.segment->source.lines[doc.block->begin]);
    return starts(row, "import ") || starts(row, "#include") || starts(row, "package ") ||
           starts(row, "using ") || row.find_first_not_of(" \t{}]);,") == View::npos ||
           (starts(row, "from ") && row.find(" import ") != View::npos);
}

View declared_name(const Evidence& doc) {
    if (!doc.segment->code) return {};
    View name;
    auto row = doc.segment->source.lines[doc.block->begin];
    if (starts(left(row), "<")) return {}; // Markup attributes are not declarations.
    tokens(row, [&](View token, Kind kind) {
        if (name.empty() && kind == declaration) name = token;
    });
    if (name.empty()) name = cmake_option(row);
    return name;
}

// Resolve only bindings in the existing corpus. This includes named aliases
// in import { run as work }, from .jobs import run as work and require().
View local_name(View row, View symbol) {
    if (row.find(symbol) == View::npos) return {};
    View local;
    bool alias = false;
    tokens(row, [&](View name, Kind kind) {
        if (kind == literal) return;
        if (alias) { local = name; alias = false; }
        else if (name == symbol) {
            local = symbol;
            alias = starts(left(row.substr(name.data() + name.size() - row.data())), ":");
        }
        else if (local == symbol && name == "as") alias = true;
    });
    return local;
}

Block enclosing(const Segment&, Block);

// Look up callers by posting, not by rescanning the text of every file.
// Unqualified calls are lexical hints. Prefer an explicit module binding
// and reject a same-named binding to a different module.
template<class Visit>
void callers(const Ranking& rank, size_t anchor, Visit visit) {
    const auto& origin = rank.docs[anchor];
    const auto symbol = declared_name(origin);
    if (symbol.empty()) return;
    for (auto file : rank.corpus.files) {
        rank.fs.check_time();
        const auto& segment = *file.segment;
        if (!segment.code) continue;
        View local = symbol;
        bool elsewhere = false;
        std::optional<size_t> imported;
        for (const auto& entry : segment.imports) {
            auto name = local_name(entry.names, symbol);
            if (name.empty() && !starts(entry.names, "#include")) continue;
            auto target = resolve(rank.corpus.paths, segment.source, entry.spec);
            if (target == &origin.segment->source) {
                if (!name.empty()) local = name;
                imported = entry.line;
                break;
            }
            if (name == symbol) elsewhere = true;
        }
        if (elsewhere && !imported) continue;
        const auto found = segment.names.find(local);
        bool used = false;
        if (found != segment.names.end()) {
            for (auto hit : found->second) {
                const auto idx = file.base + hit.block;
                if (idx == anchor || !(hit.value & (call | reference))) continue;
                const auto& doc = rank.docs[idx];
                for (auto i = doc.block->begin; i < doc.block->end; ++i) {
                    bool matches = false;
                    tokens(segment.source.lines[i], [&](View token, Kind kind) {
                        if (local == token && (kind == call || (imported && kind == reference))) matches = true;
                    });
                    if (!matches) continue;
                    auto block = enclosing(segment,*doc.block);
                    // The call may fall in a continuation block. Follow
                    // the declaration's posting to reach its own callers.
                    auto owner = idx;
                    if (block.begin < doc.block->begin) {
                        const auto& blocks = segment.blocks;
                        auto it = std::lower_bound(blocks.begin(),blocks.end(),block.begin,
                            [](Block b, size_t n) { return b.begin < n; });
                        if (it != blocks.end() && it->begin == block.begin)
                            owner = file.base + size_t(it - blocks.begin());
                    }
                    if (imported && *imported + 1 == block.begin) block.begin = *imported;
                    visit(owner, Snippet{&segment, block, i, segment.source.test ? "test" : "caller",
                                       doc.lexical + (imported ? 20 : 0)});
                    used = true;
                    break;
                }
            }
        }
        if (imported && !used && !segment.source.test)
            visit(anchor, Snippet{&segment, {*imported, *imported + 1}, *imported, "importer", -1});
    }
}

// The lexical index slices functions into short blocks to keep ranking
// local. Rejoin their enclosing indentation or brace scope only for pack.
// A long generated statement must not trigger an unbounded backwards walk.
Block enclosing(const Segment& file, Block hit) {
    if (!file.code) return hit;
    const auto& lines = file.source.lines;
    auto indent = [&](size_t i) { return lines[i].size() - left(lines[i]).size(); };
    size_t start = hit.begin, level = indent(start);
    for (size_t i = start; level && i && i + 128 > hit.begin;) {
        const auto row = left(lines[--i]);
        if (row.empty() || indent(i) >= level) continue;
        if (row.front() == '}' || row.front() == ']' || row.front() == ')') break;
        if (row.find_first_of("{[(") == View::npos && row.back() != ':') break;
        start = i;
        level = indent(i);
    }
    auto end = hit.end;
    for (size_t i = end; i < lines.size() && i < hit.begin + 192; ++i) {
        const auto row = left(lines[i]);
        if (row.empty()) continue;
        if (indent(i) < level) break;
        if (indent(i) == level && row.find_first_of("{}])") != 0) break;
        end = i + 1;
    }
    return {start, end};
}

// Co-located module constants often encode aliases, allowed flags or
// registration lists outside a function body. Bundle adjacent declarations
// with their table, without appending the next unrelated function.
bool initializer(View row) {
    const auto eq = row.find('=');
    if (eq == View::npos || eq >= row.find_first_of("(.") || row.find("=>") != View::npos) return false;
    auto rhs = left(row.substr(eq + 1));
    return starts(rhs, "{") || starts(rhs, "[") || (starts(rhs, "new ") && rhs.find('[') != View::npos);
}

void expand(Snippet& item) {
    if (item.role == "importer" || !item.file->code) return;
    auto& block = item.block;
    const auto& lines = item.file->source.lines;
    block = enclosing(*item.file, block);
    // Tiny suites often put one scenario per line. Keep those siblings in
    // one snippet so the two-test cap cannot hide a neighboring edge case.
    const bool tiny_suite = lines.size() <= 8 && item.file->source.body.size() <= 1024;
    if (item.role == "test" && (tiny_suite || (lines.size() <= 24 && block.end > block.begin + 1))) {
        block = {0, lines.size()};
    } else if (initializer(lines[block.begin])) {
        while (block.begin && item.focus < block.begin + 32 &&
               initializer(lines[block.begin - 1])) --block.begin;
        while (block.end < lines.size() && block.end < item.focus + 32 && initializer(lines[block.end]))
            block.end = enclosing(*item.file, {block.end,block.end + 1}).end;
    }
}

// An operation name often lives in a registry rather than in a function.
// Look in the strongest source files and the modules imported by the
// selected test. Require a literal/key or identifier match in the table.
// Also surface its use site so an edit can be checked against the consumer.
std::vector<Snippet> supporting_code(const Ranking& rank, const Question& question,
                                     const std::vector<Snippet>& choices, size_t primary, size_t depth) {
    std::set<const Source*> targets;
    std::set<size_t> entrypoints;
    std::unordered_set<string> terms;
    for (size_t i = 0; i < primary; ++i) {
        const auto& file = *choices[i].file;
        if (!file.source.test) {
            targets.insert(&file.source);
            continue;
        }
        auto test = choices[i];
        expand(test);
        // A test can exercise multiple exported functions in one assertion.
        // Keep those direct imports ahead of weak lexical matches.
        rank.neighbors(Evidence{&file, &test.block},false,[&](size_t idx, double, View via) {
            if (via == "import" && !declared_name(rank.docs[idx]).empty()) entrypoints.insert(idx);
        });
        for_terms(file.text(test.block).substr(0,4096), [&](View term) {
            if (term.size() >= 3 && terms.size() < 96) terms.emplace(term);
        });
        for (const auto& entry : file.imports) {
            if (targets.size() >= 8) break;
            if (auto source = resolve(rank.corpus.paths,file.source,entry.spec)) targets.insert(source);
        }
    }
    std::vector<Snippet> tables, uses;
    for (auto source : targets) {
        if (source->test) continue;
        const auto file = rank.corpus.files[rank.corpus.positions.at(source)];
        if (!file.segment->code) continue;
        const auto& lines = source->lines;
        std::optional<Snippet> best;
        View binding;
        for (size_t i = 0; i < file.segment->blocks.size(); ++i) {
            if (!(i % 256)) rank.fs.check_time();
            const auto& doc = rank.docs[file.base + i];
            const auto start = doc.block->begin;
            if (!initializer(lines[start])) continue;
            auto block = enclosing(*file.segment, *doc.block);
            size_t focus = start;
            double score = 0;
            for (auto n = start; n < block.end; ++n) {
                tokens(lines[n], [&](View name, Kind kind) {
                    if (kind != literal && kind != declaration) return;
                    // Prefer lookup keys and list entries over descriptive
                    // values such as the type in {type: 'event'}.
                    bool key = n != start;
                    if (kind == literal) {
                        const auto prefix = lines[n].substr(0, name.data() - lines[n].data() - 1);
                        const auto pos = prefix.find_last_not_of(" \t");
                        key = pos == View::npos || prefix[pos] != ':';
                    }
                    double value = 0;
                    if (question.identifiers.count(name)) value += key ? 8 : 2;
                    if (!terms.empty() && terms.count(string(name))) value += key ? 6 : 1;
                    if (value > score) { score = value; focus = n; }
                });
            }
            if (!score) continue;
            // A member named by a test outweighs the name of the table
            // itself, even if the latter also matches a general query term.
            score += std::min(doc.lexical, 2.0);
            if (!best || score > best->score) {
                best = Snippet{file.segment, block, focus, "definition", score};
                binding = declared_name(doc);
            }
        }
        if (!best) continue;
        tables.push_back(*best);
        // A second registry can extend the matching one (e.g. a set
        // initialized from another set). Include consumers of the grouped
        // declarations, not just the first declaration's first reference.
        auto group = *best;
        expand(group);
        std::set<size_t> seen;
        auto consumer = [&](View symbol) {
            auto found = file.segment->names.find(symbol);
            if (found == file.segment->names.end()) return;
            for (auto hit : found->second) {
                if (!(hit.value & reference)) continue;
                const auto& doc = rank.docs[file.base + hit.block];
                const auto begin = doc.block->begin;
                if (begin >= group.block.begin && begin < group.block.end) continue;
                if (seen.insert(begin).second)
                    uses.push_back({file.segment, *doc.block, begin, "related", best->score});
                return;
            }
        };
        consumer(binding);
        for (auto n=group.block.begin; n<group.block.end && seen.size()<3; ++n) {
            if (!initializer(lines[n])) continue;
            View name;
            tokens(lines[n],[&](View token,Kind kind) {
                if (name.empty() && kind == declaration) name = token;
            });
            if (!name.empty() && name != binding) consumer(name);
        }
    }
    auto better = [](const Snippet& a, const Snippet& b) {
        if (a.score != b.score) return a.score > b.score;
        return std::tie(a.file->source.path,a.focus) < std::tie(b.file->source.path,b.focus);
    };
    std::sort(tables.begin(), tables.end(), better);
    std::sort(uses.begin(), uses.end(), better);
    std::set<size_t> helpers;
    size_t expanded = 0;
    for (auto idx : entrypoints) {
        const auto& entry = rank.docs[idx];
        tables.push_back({entry.segment,*entry.block,entry.block->begin,"definition",entry.lexical});
        if (depth < 2 || helpers.size() >= 8 || expanded >= 4) continue;
        ++expanded;
        rank.fs.check_time();
        rank.neighbors(entry,false,[&](size_t next, double, View via) {
            const auto& doc = rank.docs[next];
            if (via == "definition" && doc.segment == entry.segment && !declared_name(doc).empty())
                helpers.insert(next);
        });
    }
    tables.insert(tables.end(), uses.begin(), uses.end());
    for (auto idx : helpers) {
        const auto& doc = rank.docs[idx];
        tables.push_back({doc.segment,*doc.block,doc.block->begin,"related",doc.lexical});
    }
    return tables;
}

// Cut whole lines around the evidence, not just a prefix of a long caller.
// Charge escaped JSON through the same bounded writer as the other queries.
void write_snippet(Output& out, const Snippet& item, size_t allowance) {
    auto block = item.block;
    const auto saved = out.remaining - allowance;
    out.remaining = allowance;
    const auto& file = *item.file;
    // Clip oversized blocks to a sensible line window before encoding.
    // Reserve enough room for the row header and final truncation flag.
    while (block.end > block.begin + 1 && file.text(block).size() + 64 > allowance) {
        if (item.focus - block.begin > block.end - item.focus - 1) ++block.begin;
        else --block.end;
    }
    for (;;) {
        Json row = {{"path", file.source.path}, {"start", block.begin + 1},
                    {"end", block.end}, {"via", item.role}};
        const auto text = file.text(block);
        if (block.begin != item.block.begin || block.end != item.block.end) {
            row["partial"] = true;
            out.stop();
        }
        if (block.end == block.begin + 1) {
            out.text(std::move(row), text);
            break;
        }
        if (text.size() <= allowance) {
            row["text"] = text;
            if (row.dump().size() + 1 <= allowance) {
                out.add(row);
                break;
            }
        }
        if (item.focus - block.begin > block.end - item.focus - 1) ++block.begin;
        else --block.end;
    }
    out.remaining += saved;
}

// A build manifest or a namesake in another directory can score higher
// on filename terms than the actual implementation. Resolve explicit
// project paths against the existing, scope-filtered index only.
std::vector<unsigned char> path_priority(const Ranking& rank, const Question& question) {
    std::vector<unsigned char> priority;
    auto query = question.text;
    while (!query.empty()) {
        auto end = query.find_first_of(" \r\n\t,:;()[]{}'\"`");
        auto path = query.substr(0, end);
        query.remove_prefix(end == View::npos ? query.size() : end + 1);
        if (starts(path, "./")) path.remove_prefix(2);
        if (path.find('.') == View::npos) continue;
        auto file = rank.corpus.paths.find(string(path));
        if (file == rank.corpus.paths.end()) continue;
        const auto& target = rank.corpus.files[rank.corpus.positions.at(file->second)];
        if (priority.empty()) priority.resize(rank.docs.size());
        if (target.segment->blocks.empty() || priority[target.base]) continue;
        std::fill_n(priority.begin() + target.base, target.segment->blocks.size(), 1);
        // Prefer actual topic hits to blocks matching only the file stem.
        auto terms = question.terms;
        code_terms(path, [&](View term) { terms.erase(string(term)); });
        for (const auto& term : terms) {
            auto hits = target.segment->terms.find(term);
            if (hits == target.segment->terms.end()) continue;
            for (auto hit : hits->second) {
                auto& level = priority[target.base + hit.block];
                level = std::min(3u, level + hit.value);
            }
        }
    }
    return priority;
}

void pack(Ranking& rank, const Question& question, size_t depth, size_t limit, Output& out) {
    auto order = rank.top(depth);
    out.result["omitted"] = 0;
    if (order.empty()) return;
    size_t anchor = order.front();
    // A graph-only helper reached from the strongest terms is useful context,
    // but should not itself become the root for a new caller traversal.
    if (!rank.routed) {
        const auto priority = path_priority(rank, question);
        std::pair<int, double> best{};
        for (auto i : order) {
            const auto& doc = rank.docs[i];
            if (doc.segment->source.test || !doc.segment->code || !doc.lexical) continue;
            const auto name = declared_name(doc);
            const bool exact = !name.empty() && question.identifiers.count(name);
            const bool precise = exact && (question.identifiers.size() == 1 ||
                                           name.find_first_of("_ABCDEFGHIJKLMNOPQRSTUVWXYZ") != View::npos);
            const auto head = doc.segment->source.lines[doc.block->begin];
            if (starts(left(head), "<")) continue;
            const bool function = !name.empty() && head.find('(') != View::npos;
            const double score = doc.lexical + (doc.version ? 40 : 0) + (precise ? 40 : exact ? 6 : 0) +
                                 (function ? 5 : 0);
            const auto candidate = std::make_pair(priority.empty() ? 0 : priority[i], score);
            if (candidate > best) { best = candidate; anchor = i; }
        }
    }
    const auto& root = rank.docs[anchor];
    auto role = [](const Evidence& doc) -> View {
        if (doc.segment->source.test) return "test";
        if (doc.exact_route) return "route";
        if (!declared_name(doc).empty()) return "definition";
        return "related";
    };
    std::vector<Snippet> choices;
    auto add = [&](const Evidence& doc) {
        const auto via = role(doc);
        const bool function = via == "definition" && doc.segment->source.lines[doc.block->begin].find('(') != View::npos;
        choices.push_back({doc.segment, *doc.block, doc.block->begin, via, doc.rank + (function ? 5 : 0)});
    };
    add(root);
    // In versioned questions the useful configuration can be at the end
    // of a large initializer. Center short windows on that evidence.
    if (root.version) {
        for (size_t i = root.block->begin; i < root.block->end; ++i) {
            code_terms(root.segment->source.lines[i], [&](View term) {
                if (question.versions.count(string(term))) choices.front().focus = i;
            });
        }
    }
    std::set<size_t> visited{anchor};
    std::set<std::pair<View,size_t>> imports;
    std::vector<size_t> frontier{anchor};
    for (size_t hop = 0; hop < depth && !frontier.empty(); ++hop) {
        std::vector<std::pair<double, size_t>> next;
        for (auto from : frontier) {
            callers(rank, from, [&](size_t idx, Snippet snippet) {
                if (snippet.role == "importer") {
                    if (!imports.emplace(snippet.file->source.path, snippet.focus).second) return;
                } else if (!visited.insert(idx).second) return;
                if (snippet.role == "caller") next.emplace_back(-snippet.score, idx);
                snippet.score += 100.0 / (hop + 1);
                choices.push_back(snippet);
            });
        }
        // A bounded reverse walk finds tests that use a public wrapper.
        frontier.clear();
        std::sort(next.begin(), next.end());
        for (auto [score, idx] : next) {
            if (frontier.size() == 3) break;
            if (!declared_name(rank.docs[idx]).empty()) frontier.push_back(idx);
        }
    }
    for (auto i : order) {
        if (visited.count(i)) continue;
        const auto& doc = rank.docs[i];
        if (test_preamble(doc)) continue;
        if (doc.rank >= 0.25 * rank.docs[order.front()].rank ||
            (doc.segment->source.test && doc.rank >= 0.1 * rank.docs[order.front()].rank))
            add(doc);
    }
    std::stable_sort(choices.begin() + 1, choices.end(),
        [](const Snippet& a, const Snippet& b) { return a.score > b.score; });

    // Keep the strongest caller and test ahead of repeated references.
    // When a feature is missing there may be no call edge to its regression
    // test yet. Prefer a test module explicitly named by the question over
    // generic tests of the same entry point.
    if (!rank.routed && limit > 1) {
        const Evidence* named = nullptr;
        for (const auto& file : rank.corpus.files) {
            const auto& source = file.segment->source;
            if (!source.test || !file.segment->code) continue;
            auto stem = lower(std::filesystem::path(source.path).stem().stem().string());
            if (stem.size() < 3 || (!question.terms.count(stem) && !question.identifiers.count(stem))) continue;
            for (size_t i = 0; i < file.segment->blocks.size(); ++i) {
                const auto& doc = rank.docs[file.base+i];
                if (doc.lexical > 0 && (!named || doc.lexical > named->lexical) && !test_preamble(doc))
                    named = &doc;
            }
        }
        if (named && root.segment != named->segment)
            choices.insert(choices.begin()+1, {named->segment, *named->block, named->block->begin, "test", named->rank});
    }
    size_t primary = 1;
    for (View wanted : {"caller", "test"}) {
        if (choices.front().role == wanted) continue;
        auto first = choices.begin() + primary;
        auto it = std::find_if(first, choices.end(), [&](const auto& s) {
            return s.role == wanted || (wanted == "caller" && s.role == "importer");
        });
        if (it != choices.end()) {
            std::rotate(first, it, it + 1);
            ++primary;
        }
    }
    // Do not let a repeated test suite crowd out the implementation chain.
    // Keep the strongest alternate test ahead of weak lexical detail.
    auto extra = choices.begin() + primary;
    auto tests = std::stable_partition(extra, choices.end(), [](const auto& s) { return s.role != "test"; });
    if (tests != choices.end() && tests - extra > 3) std::rotate(extra + 3, tests, tests + 1);
    primary = std::min(primary, limit);
    if (primary < limit) {
        auto context = supporting_code(rank,question,choices,primary,depth);
        choices.insert(choices.begin() + primary,context.begin(),context.end());
    }
    std::map<const Segment*, std::map<size_t,size_t>> ranges;
    size_t tests_kept = 0, duplicates = 0;
    std::vector<Snippet> selected;
    for (auto choice : choices) {
        if (selected.size() >= limit) break;
        expand(choice);
        auto& seen = ranges[choice.file];
        auto next = seen.lower_bound(choice.block.begin);
        if ((next != seen.end() && next->first < choice.block.end) ||
            (next != seen.begin() && std::prev(next)->second > choice.block.begin)) {
            ++duplicates;
            continue;
        }
        if (choice.role == "test" && ++tests_kept > 2) continue;
        seen.emplace_hint(next,choice.block.begin,choice.block.end);
        selected.push_back(choice);
    }
    primary = std::min(primary,selected.size());
    size_t count = 0;
    for (const auto& choice : selected) {
        if (count >= limit || !out.remaining) break;
        size_t share = count < primary ? out.remaining / (primary - count) : out.remaining;
        write_snippet(out, choice, std::min(out.remaining, std::max<size_t>(160, share)));
        count = out.result["results"].size();
    }
    out.result["omitted"] = choices.size() - duplicates - count;
    if (choices.size() > duplicates + count) out.stop();
}
} // namespace locating
