// Included next to the other code_query operations. Trace links are lexical
// evidence, not compiler-resolved calls. Never open a path found in source.
namespace tracing {
bool starts(View s, View prefix) { return s.substr(0, prefix.size()) == prefix; }
View left(View s) {
    const auto first = s.find_first_not_of(" \t");
    return first == View::npos ? View{} : s.substr(first);
}
bool word(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
           (c >= '0' && c <= '9') || c == '_' || c == '$';
}
string lower(View s) {
    string result(s);
    for (auto& c : result) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return result;
}
bool test_path(const string& path) {
    auto s = "/" + lower(path);
    for (auto token : {"/test/", "/tests/", "/spec/", "/specs/", "/__tests__/", "/test_",
                       ".test.", ".spec.", "_test.", "_spec.", "test.java", "tests.cs"})
        if (s.find(token) != string::npos) return true;
    return false;
}

// Return only local module names. Resolution below is a lookup in the
// already-filtered file set, including for "../" and Python parent packages.
string module(View row) {
    row = left(row);
    if (starts(row, "from .")) {
        auto name = row.substr(5);
        auto end = name.find_first_of(" \t");
        if (end == View::npos || end > 512) return {};
        name = name.substr(0, end);
        string path = "./";
        name.remove_prefix(1);
        while (starts(name, ".")) { path += "../"; name.remove_prefix(1); }
        for (auto c : name) path += c == '.' ? '/' : c;
        return path;
    }
    const bool header = starts(row, "#include");
    auto pos = row.find("require(");
    if (pos == View::npos) {
        pos = row.find("from ");
        if (pos == View::npos && !header && !starts(row, "import ")) return {};
        if (pos == View::npos) pos = 0;
    }
    auto begin = row.find_first_of("\"'", pos);
    if (begin == View::npos) return {};
    auto end = row.find(row[begin], begin + 1);
    if (end == View::npos || end - begin > 513) return {};
    auto name = row.substr(begin + 1, end - begin - 1);
    if (name.empty() || name.front() == '/' || (!header && name.front() != '.')) return {};
    return string(name);
}

enum Kind { literal = 1, call = 2, declaration = 4, reference = 8 };

// Recognize strings and standalone identifiers rather than matching a name
// as a substring of another symbol. No user-controlled regex is constructed.
template<class Visit>
void tokens(View row, Visit visit) {
    View previous;
    for (size_t i = 0; i < row.size();) {
        auto c = row[i++];
        if (c == '/' && i < row.size() && row[i] == '/') break;
        if (c == '"' || c == '\'' || c == '`') {
            const auto start = i;
            while (i < row.size() && row[i] != c) {
                if (row[i] == '\\' && i + 1 < row.size()) ++i;
                ++i;
            }
            if (i < row.size()) {
                visit(row.substr(start, i - start), literal);
                ++i;
            }
            continue;
        }
        if (!word(c)) continue;
        auto begin = i - 1;
        while (i < row.size() && word(row[i])) ++i;
        auto name = row.substr(begin, i - begin);
        if (name.size() > 128 || (c >= '0' && c <= '9')) continue;
        const auto rest = left(row.substr(i));
        Kind kind = reference;
        if (previous == "function" || previous == "def" || previous == "fn" || previous == "class" ||
            previous == "func" || previous == "define" ||
            (starts(rest, "=") && !starts(rest, "==") && !starts(rest, "=>")) ||
            (starts(rest, ":") && !starts(rest, "::"))) kind = declaration;
        else if (starts(rest, "(")) {
            auto prefix = row.substr(0, begin).find_last_not_of(" \t");
            const bool signature = prefix != View::npos && (word(row[prefix]) || row[prefix] == '*') &&
                                   !previous.empty() && previous != "return" && previous != "await" &&
                                   (row[begin - 1] == ' ' || row[begin - 1] == '*');
            kind = signature ? declaration : call;
        }
        previous = name;
        if (kind == reference && begin && (row[begin-1] == '.' || row[begin-1] == '>')) continue;
        if (name == "if" || name == "for" || name == "while" || name == "return" || name == "new" ||
            name == "import" || name == "export" || name == "const" || name == "require" ||
            name == "function" || name == "def" || name == "class" || name == "this") continue;
        visit(name, kind);
    }
}

struct Source {
    string path, body;
    bool test;
    std::vector<View> lines;
    std::vector<bool> used;

    Source(const string& name, View data, bool is_test) : path(name), body(data), test(is_test) {}

    // Include bounded multi-line calls, brace blocks and indented definitions.
    // Stop before a previously emitted row even when snippets overlap.
    size_t end(size_t begin) const {
        const auto first = left(lines[begin]);
        bool indent = !first.empty() && first.back() == ':';
        size_t spaces = lines[begin].size() - first.size();
        int balance = 0;
        size_t i = begin;
        while (i < lines.size() && i < begin + 20 && !used[i]) {
            auto row = lines[i];
            if (indent && i != begin && !left(row).empty() && row.size() - left(row).size() <= spaces) break;
            for (char c : row) {
                if (c == '{' || c == '(' || c == '[') ++balance;
                if (c == '}' || c == ')' || c == ']') --balance;
            }
            ++i;
            if (!indent && balance <= 0) break;
        }
        // When a matching table entry was returned earlier, don't repeat
        // the neighboring entries just to show the enclosing declaration.
        if (i < lines.size() && used[i] && first.find("= {") != View::npos) return begin + 1;
        return i;
    }
};

struct Hit {
    Source* file;
    size_t line;
    string via;
};

using Index = std::unordered_map<string, Source*>;
Source* resolve(const Index& index, const Source& source, const string& spec) {
    namespace fs = std::filesystem;
    auto path = (fs::path(source.path).parent_path() / spec).lexically_normal();
    if (path.extension() == ".js" && !index.count(path.string())) path.replace_extension("");
    for (auto suffix : {"", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py",
                        "/index.ts", "/index.tsx", "/index.js", "/__init__.py"}) {
        auto found = index.find(path.string() + suffix);
        if (found != index.end()) return found->second;
    }
    return nullptr;
}

struct Links {
    std::unordered_map<View, int> names;
    std::set<string> keywords;
    std::unordered_map<const Source*, string> imports;
    std::unordered_map<View, std::set<const Source*>> bindings;

    void learn(View row, bool anchor) {
        tokens(row, [&](View name, Kind kind) {
            if (anchor && keywords.size() < 128) {
                for (size_t i = 0; i < name.size() && keywords.size() < 128;) {
                    if (!word(name[i])) { ++i; continue; }
                    auto begin = i++;
                    while (i < name.size() && word(name[i])) ++i;
                    if (i - begin >= 3 && i - begin <= 64) keywords.insert(lower(name.substr(begin, i - begin)));
                }
            }
            if (name.empty() || name.size() > 128 || names.size() >= 1024) return;
            if (kind == literal && name.find_first_of(" \t/\\") != View::npos) return;
            if (kind == declaration && !anchor) return;
            if (kind == reference && name.size() < 3 && !(name.front() >= 'A' && name.front() <= 'Z')) return;
            names[name] |= kind;
        });
    }

    void dependencies(const Index& index, const Source& source) {
        for (auto row : source.lines) {
            const auto spec = module(row);
            if (spec.empty()) continue;
            auto target = resolve(index, source, spec);
            if (!target || target == &source) continue;
            bool used = starts(left(row), "#include") || starts(left(row), "import \"") ||
                        starts(left(row), "import '");
            tokens(row, [&](View name, Kind kind) {
                if (kind == literal || !names.count(name)) return;
                bindings[name].insert(target);
                used = true;
            });
            if (used) imports.emplace(target, "import " + spec);
        }
    }

    View edge(const Source& source, View row) const {
        View match;
        tokens(row, [&](View name, Kind kind) {
            auto it = names.find(name);
            if (it == names.end() || !match.empty()) return;
            auto binding = bindings.find(name);
            if (binding != bindings.end() && !binding->second.count(&source)) return;
            const int from = it->second;
            if ((kind == declaration && (from & (literal | call | reference))) ||
                (kind == literal && (from & (literal | declaration))) ||
                ((kind == reference || kind == call) && (from & declaration))) match = name;
        });
        return match;
    }

    int score(View row) const {
        int result = 0;
        for (size_t i = 0; i < row.size();) {
            if (!word(row[i])) { ++i; continue; }
            auto start = i++;
            while (i < row.size() && word(row[i])) ++i;
            if (i - start >= 3 && i - start <= 64 && keywords.count(lower(row.substr(start, i - start))))
                ++result;
        }
        return result;
    }
};

// Collect same-depth links together. Direct module bindings take precedence
// over an unqualified symbol elsewhere. Rank tests by anchor terms in both the
// filename and the line, which favors feature-specific tests over generic ones.
std::vector<Hit> follow(const Workspace& fs, const Links& links, std::deque<Source>& files, Output& out) {
    std::vector<Hit> direct, symbols, tests;
    std::unordered_map<string, size_t> frequency;
    int best = 0;
    for (auto& file : files) {
        fs.check_time();
        if (file.test && links.keywords.empty()) continue;
        const auto imported = links.imports.find(&file);
        const auto priority = file.test ? 2 * links.score(file.path) : 0;
        size_t fallback = file.lines.size();
        bool matched = false;
        for (size_t i = 0; i < file.lines.size(); ++i) {
            if ((i & 4095) == 0) fs.check_time();
            if (file.used[i]) continue;
            auto row = left(file.lines[i]);
            if (row.empty() || starts(row, "//") || starts(row, "/*")) continue;
            if (file.test) {
                int score = links.score(row);
                if (!score || score + priority < best) continue;
                if (score + priority > best) { best = score + priority; tests.clear(); }
                if (tests.size() < 12) tests.push_back({&file, i, "test"});
                continue;
            }
            if (!module(row).empty()) continue;
            fallback = std::min(i, fallback);
            auto edge = links.edge(file, row);
            if (edge.empty()) continue;
            matched = true;
            const bool bound = imported != links.imports.end() && links.bindings.count(edge);
            string via = bound ? imported->second : "symbol " + string(edge);
            // An unbound local or repeated string can occur in hundreds of
            // unrelated functions. Prefer specific evidence to these hubs.
            if (!bound && ++frequency[via] > 4) continue;
            auto& hits = bound ? direct : symbols;
            if (hits.size() < 256) hits.push_back({&file, i, std::move(via)});
            else out.stop();
        }
        if (!matched && imported != links.imports.end() && fallback < file.lines.size()) {
            if (direct.size() < 256) direct.push_back({&file, fallback, imported->second});
            else out.stop();
        }
    }
    for (auto& hit : symbols)
        if (frequency[hit.via] <= 4) direct.push_back(std::move(hit));
    direct.insert(direct.end(), tests.begin(), tests.end());
    return direct;
}
} // namespace tracing

Json trace(Workspace& fs, const Json& args, Budget budget) {
    using namespace tracing;
    check_keys(args, {"op", "pattern", "ignore_case", "paths", "globs", "respect_gitignore",
                      "include_tests", "depth", "limit", "max_bytes", "max_tokens"});
    const auto depth = number(args, "depth", 3, 4);
    const auto limit = number(args, "limit", 100, 10000);
    if (!args.value("include_tests", true)) fs.exclude = test_path;
    Pattern pattern(args, true, fs);
    Output out(budget);

    // Views into retained buffers stay valid through all breadth-first passes.
    std::deque<Source> files;
    Index index;
    std::vector<Hit> frontier;
    size_t rows = 0;
    walk_inputs(fs, args, out, [&](const string& path, View data) {
        auto& source = files.emplace_back(path, data, test_path(path));
        index.emplace(path, &source);
        View rest(source.body);
        while (!rest.empty()) {
            if ((++rows & 4095) == 0) fs.check_time();
            if (rows > 1000000) { source.used.resize(source.lines.size()); return out.stop(); }
            auto row = next_line(rest);
            if (pattern.match(row)) {
                if (frontier.size() < limit) frontier.push_back({&source, source.lines.size(), "anchor"});
                else out.stop();
            }
            source.lines.push_back(row);
        }
        source.used.resize(source.lines.size());
        return true;
    });

    for (size_t hop = 0; hop <= depth && !frontier.empty(); ++hop) {
        Links links;
        std::set<const Source*> active;
        for (auto& hit : frontier) {
            auto& file = *hit.file;
            if (file.used[hit.line]) continue;
            if (out.result["results"].size() >= limit) { out.stop(); return out.result; }
            const auto end = file.end(hit.line);
            const auto first = file.lines[hit.line], last = file.lines[end - 1];
            View body(first.data(), last.data() + last.size() - first.data());
            if (!out.text({{"path", file.path}, {"line", hit.line + 1}, {"via", hit.via}}, body))
                return out.result;
            for (size_t i = hit.line; i < end; ++i) {
                file.used[i] = true;
                if (hop < depth && (!file.test || !hop)) links.learn(file.lines[i], !hop && i == hit.line);
            }
            if (hop < depth && (!file.test || !hop)) active.insert(&file);
        }
        if (active.empty()) break;
        // Resolve in source order, independent of pointer addresses.
        for (const auto& file : files)
            if (active.count(&file)) links.dependencies(index, file);
        frontier = follow(fs, links, files, out);
    }
    return out.result;
}
