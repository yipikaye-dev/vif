// Resident per-file inverted indexes. Graph endpoints are names and relative
// modules until query time: an ignored or out-of-scope file can never be reached
// through an edge left behind by an earlier query.
namespace locating {
using namespace tracing;

// Prose such as "HTTP(S)" looks like a declaration to a lexical parser.
// Keep non-source documents searchable without turning them into graph nodes.
bool is_source(const string& path) {
    auto file = std::filesystem::path(lower(path));
    const auto name = file.filename().string();
    if (name == "cmakelists.txt") return true;
    if (name == "license" || name == "notice" || name == "readme" || name == "dockerfile" ||
        starts(name, "license-") || starts(name, "notice-") || starts(name, "dockerfile.")) return false;
    static const std::set<string> prose{".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc",
        ".json", ".jsonl", ".ndjson", ".geojson", ".yaml", ".yml", ".toml", ".ini", ".csv",
        ".tsv", ".log", ".xml", ".svg", ".map", ".lock", ".dockerfile"};
    return !prose.count(file.extension().string());
}

// Applied only to locate's implicit directory selection. Inventory, search
// and targeted reads retain their normal scope.
bool generated(const string& path, size_t bytes) {
    const auto name = lower(View(path).substr(path.rfind('/') + 1));
    static const std::set<string> locks{
        "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock",
        "cargo.lock", "composer.lock", "poetry.lock", "uv.lock", "pipfile.lock", "gemfile.lock",
        "podfile.lock", "go.sum", "gradle.lockfile", "packages.lock.json", "package.resolved"
    };
    if (locks.count(name)) return true;
    if (bytes <= 256 * 1024) return false;
    for (View suffix : {".json", ".geojson", ".jsonl", ".ndjson", ".csv", ".tsv", ".xml",
                        ".svg", ".map", ".min.js", ".min.mjs", ".min.css", ".log"}) {
        if (name.size() >= suffix.size() && View(name).substr(name.size() - suffix.size()) == suffix)
            return true;
    }
    return false;
}

// Index a compact version key alongside the original terms, e.g. HTTP/2,
// HTTP2 and HTTP_VERSION_2TLS all contribute http2. Keep this code-specific
// normalization separate from the web ranker's natural-language tokenizer.
template<class Fn>
void code_terms(View text, Fn emit) {
    string previous;
    for_terms(text, [&](View term) {
        emit(term);
        if (term == "version" || term == "v") return;
        auto digits = term.find_first_not_of("0123456789");
        if (digits && !previous.empty())
            emit(previous + string(term.substr(0, digits)));
        if (term.size() >= 2 && term.size() <= 24 && term.find_first_not_of("abcdefghijklmnopqrstuvwxyz") == View::npos)
            previous = term;
        else previous.clear();
    });
}

struct Posting {
    size_t block;
    unsigned value; // term frequency or a bit set of lexical roles
};
struct Block {
    size_t begin, end, length = 0;
};

// In CMake the first argument declares the option. References in its help
// text or in a later if()/target_compile_definitions() are not defaults.
View cmake_option(View text) {
    text = left(text);
    auto end = text.find_first_of(" \t(");
    if (end == View::npos) return {};
    auto command = lower(text.substr(0, end));
    if (command != "option" && command != "cmake_dependent_option") return {};
    text = left(text.substr(end));
    if (!starts(text, "(")) return {};
    const auto first = text.find_first_not_of(" \t\r\n", 1);
    if (first == View::npos) return {};
    text.remove_prefix(first);
    if (text.front() == '"') {
        auto close = text.find('"', 1);
        return close == View::npos ? View{} : text.substr(1, close - 1);
    }
    return text.substr(0, text.find_first_of(" \t\r\n)"));
}

struct Segment {
    struct stat revision;
    Source source;
    bool code;
    std::vector<Block> blocks;
    std::unordered_map<string, std::vector<Posting>> terms;
    std::unordered_map<View, std::vector<Posting>> names;
    struct Import { View names; string spec; size_t line; };
    std::vector<Import> imports;
    size_t length = 0, cost = 0;

    // Charge strings, table nodes, vector growth and individual postings.
    // The filesystem walk independently caps bytes, paths and elapsed time.
    static constexpr size_t capacity = 128 * 1024 * 1024;
    struct Full {};
    const size_t available;
    void charge(size_t bytes) {
        if (bytes > available - cost) throw Full{};
        cost += bytes;
    }
    View text(const Block& block) const {
        auto offset = [&](size_t n) {
            return n == source.lines.size() ? source.body.size() :
                   size_t(source.lines[n].data() - source.body.data());
        };
        const auto start = offset(block.begin);
        return View(source.body).substr(start, offset(block.end) - start);
    }
    static constexpr unsigned option_definition = 1u << 4; // additional role alongside tracing::Kind
    void index_block(size_t begin, size_t end, View stem, bool cmake,
                     const std::unordered_set<View>* wanted) {
        const auto idx = blocks.size();
        charge(2 * sizeof(Block));
        blocks.push_back({begin, end});
        auto add = [&](View term) {
            // The one-shot pack index only needs queried postings, but
            // BM25 still depends on the full length of every document.
            ++blocks.back().length;
            if (wanted && !wanted->count(term)) return;
            auto& hits = terms[string(term)];
            if (hits.empty()) charge(144 + term.size());
            if (hits.empty() || hits.back().block != idx) {
                charge(2 * sizeof(Posting));
                hits.push_back({idx, 0});
            }
            ++hits.back().value;
        };
        for_terms(stem, add);
        code_terms(text(blocks.back()), add);
        length += blocks.back().length;
        if (!code) return;
        const View option = cmake ? cmake_option(text(blocks.back())) : View{};
        for (size_t i = begin; i < end; ++i) {
            tokens(source.lines[i], [&](View name, Kind role) {
                if (name.empty() || name.size() > 512) return;
                auto& hits = names[name];
                if (hits.empty()) charge(128);
                if (hits.empty() || hits.back().block != idx) {
                    charge(2 * sizeof(Posting));
                    hits.push_back({idx, 0});
                }
                hits.back().value |= role;
                if (name == option) hits.back().value |= declaration | option_definition;
            });
        }
    }
    Segment(const Workspace& fs, const string& path, const struct stat& stamp, string data, size_t room,
            const std::unordered_set<View>* wanted)
        : revision(stamp), source(path, {}, test_path(path)), code(is_source(path)), available(room) {
        charge(sizeof(Segment) + 256 + path.size() * 2 + data.size());
        source.body = std::move(data);
        View rest(source.body);
        while (!rest.empty()) {
            charge(2 * sizeof(View) + 1);
            source.lines.push_back(next_line(rest));
        }
        source.used.resize(source.lines.size());
        const std::filesystem::path file(path);
        const bool cmake = lower(file.filename().string()) == "cmakelists.txt" || lower(file.extension().string()) == ".cmake";
        auto stem = file.stem().string();
        for (size_t i = 0; i < source.lines.size();) {
            if ((i & 255) == 0) fs.check_time();
            auto row = left(source.lines[i]);
            auto spec = code ? module(row) : string{};
            if (!spec.empty()) {
                const auto require = row.find("require(");
                if (require == View::npos || row.substr(0, require).find('=') != View::npos) {
                    charge(128 + spec.size());
                    imports.push_back({row.substr(0, require), std::move(spec), i});
                }
                // require() is an expression. Its enclosing statement can
                // also be a route, declaration or call worth indexing.
                if (require == View::npos) { ++i; continue; }
            }
            if (!row.empty() && row != "}" && row != "};") {
                // Keep functions and test cases together. Object table entries
                // and individual route registrations remain separately ranked.
                size_t end = row.find('(') != View::npos ? source.end(i) : i + 1;
                index_block(i, end, stem, cmake, wanted);
                i = end;
                continue;
            }
            ++i;
        }
    }
};

struct Resident {
    struct stat root{};
    std::unordered_map<string, std::shared_ptr<Segment>> files;
};

struct File {
    const Segment* segment;
    size_t base;
};

struct Corpus {
    // References into a shared segment remain valid until ranking finishes.
    std::unique_lock<std::mutex> guard;
    std::vector<File> files;
    Index paths;
    std::unordered_map<const Source*, size_t> positions;
    size_t docs = 0, length = 0;

    struct Candidate {
        string path;
        struct stat stamp;
        unsigned priority;

        Descriptor open(Workspace& fs) const {
            return fs.at_file(path, fs.root.get(), [&](int dir, const string& name) {
                return Workspace::open_entry(dir, name, stamp);
            });
        }
    };

    // Cold, one-shot packs build independent segments. Reserve source bytes
    // up front and split the remaining posting budget between workers. Never
    // expose a partial index or let scheduling decide which files fit.
    static bool prepare(Workspace& fs, const std::vector<Candidate>& candidates,
                        const std::unordered_set<View>& wanted, Resident& next,
                        std::vector<string>& inputs) {
        // Use the prioritized streaming loader for scans near the memory
        // ceiling. Avoid spawning threads for a single file or tiny inputs.
        if (candidates.size() < 2) return false;
        size_t bytes = 0;
        for (const auto& task : candidates) {
            bytes += size_t(task.stamp.st_size);
            if (bytes > Segment::capacity / 8 || bytes > Workspace::max_input - fs.budget.bytes)
                return false;
        }
        if (bytes < 256 * 1024) return false;
        const auto workers = std::min<size_t>({8, candidates.size(), bytes / (128 * 1024),
                                              std::thread::hardware_concurrency()});
        if (workers < 2) return false;
        inputs.resize(candidates.size());
        std::vector<std::shared_ptr<Segment>> segments(candidates.size());
        std::atomic<size_t> cursor{0};
        std::atomic<bool> full{false};
        auto run = [&] {
            size_t room = (Segment::capacity - bytes) / workers;
            for (;;) {
                // Walk each priority group largest first to balance the tail.
                const auto pos = cursor.fetch_add(1, std::memory_order_relaxed);
                if (pos >= candidates.size()) return;
                const auto i = candidates.size() - 1 - pos;
                const auto& task = candidates[i];
                fs.check_time();
                auto file = task.open(fs);
                inputs[i] = OpenInput{file.get(), task.stamp}.read_all();
                if (full.load(std::memory_order_relaxed) || !text_file(inputs[i])) continue;
                try {
                    segments[i] = std::make_shared<Segment>(fs, task.path, task.stamp, inputs[i],
                                                            room, &wanted);
                    room -= segments[i]->cost;
                } catch (const Segment::Full&) { full.store(true, std::memory_order_relaxed); }
            }
        };
        std::vector<std::future<void>> pool;
        for (size_t n = 1; n < workers; ++n) {
            try { pool.push_back(std::async(std::launch::async, run)); }
            catch (const std::system_error& e) {
                if (e.code() != std::errc::resource_unavailable_try_again) throw;
                break;
            }
        }
        run();
        for (auto& task : pool) task.get();
        if (fs.budget.metrics) fs.budget.metrics->input_bytes += bytes;
        // A worker may fill even though the whole index fits. Fall back to
        // ordered allocation from the same validated bytes, without rereads.
        if (full) return false;
        fs.budget.bytes += bytes;
        for (size_t i = 0; i < segments.size(); ++i) {
            if (segments[i]) next.files.emplace(candidates[i].path, std::move(segments[i]));
            else if (!candidates[i].priority) throw std::invalid_argument("Expected a text file");
            else ++fs.skipped;
        }
        return true;
    }

    Corpus(Workspace& fs, const Json& args, Output& out, const std::set<string>* terms = nullptr) {
        // MCP is sequential. Daemon workers share the most recent index.
        // Pack stores only the requested postings, so invalidate on any
        // change in query terms and never mix these with a full locate index.
        static std::mutex mutex;
        static Resident cache;
        static std::optional<std::set<string>> selection;
        guard=std::unique_lock<std::mutex>(mutex);
        if (terms ? (!selection || *terms!=*selection) : bool(selection)) {
            cache.files.clear();
            selection=terms ? std::make_optional(*terms) : std::nullopt;
        }
        std::unordered_set<View> wanted;
        if (terms) wanted.insert(terms->begin(), terms->end());
        Resident next;
        if (fstat(fs.root.get(), &next.root)) throw std::runtime_error("Cannot identify root");
        if (next.root.st_dev != cache.root.st_dev || next.root.st_ino != cache.root.st_ino)
            cache.files.clear();
        // Collect only metadata first. A lexicographically early export must
        // not exhaust the shared input or posting budget before src/ or tests/.
        std::vector<Candidate> candidates;
        std::set<string> named;
        if (args.contains("paths"))
            for (const auto& p : array(args, "paths")) named.insert(Workspace::relative(p.get<string>()));
        bool positive = false;
        if (args.contains("globs"))
            for (const auto& g : array(args, "globs")) {
                const auto& glob = g.get_ref<const string&>();
                if (!glob.empty() && glob.front() != '!') positive = true;
            }
        if (!args.value("include_tests", true)) fs.exclude = test_path;
        walk_inputs(fs, args, out, [&](const string& path, const struct stat& st) {
            const bool direct = named.count(path);
            if (!direct && !positive && generated(path, size_t(st.st_size))) ++fs.skipped;
            else candidates.push_back({path, st, direct ? 0u : is_source(path) ? 1u : 2u});
            return true;
        });
        std::stable_sort(candidates.begin(), candidates.end(), [](const Candidate& a, const Candidate& b) {
            return std::tie(a.priority, a.stamp.st_size) < std::tie(b.priority, b.stamp.st_size);
        });

        size_t room = Segment::capacity, reused = 0;
        std::vector<string> inputs;
        if (terms && cache.files.empty() && prepare(fs, candidates, wanted, next, inputs)) {
            candidates.clear();
            inputs.clear();
        }
        for (size_t i = 0; i < candidates.size(); ++i) {
            const auto& [path, stamp, priority] = candidates[i];
            fs.check_time();
            const auto bytes = size_t(stamp.st_size);
            if (bytes > Workspace::max_input - fs.budget.bytes || bytes + sizeof(Segment) > room) {
                ++fs.skipped;
                out.stop();
                continue;
            }
            // Recheck identity and access even on a cache hit. No descriptors
            // survive between iterations, regardless of repository size.
            std::optional<Descriptor> file;
            if (inputs.empty()) file.emplace(candidates[i].open(fs));
            fs.budget.bytes += bytes;
            auto previous = cache.files.find(path);
            std::shared_ptr<Segment> segment;
            if (previous != cache.files.end() && same_revision(previous->second->revision, stamp)) {
                segment = previous->second;
                if (segment->cost > room) {
                    ++fs.skipped;
                    out.stop();
                    continue;
                }
                ++reused;
            } else {
                auto data = file ? OpenInput{file->get(), stamp, fs.budget.metrics}.read_all()
                                 : std::move(inputs[i]);
                if (!text_file(data)) {
                    if (priority == 0) throw std::invalid_argument("Expected a text file");
                    ++fs.skipped;
                    continue;
                }
                try {
                    segment = std::make_shared<Segment>(fs, path, stamp, std::move(data), room,
                                                        terms ? &wanted : nullptr);
                } catch (const Segment::Full&) {
                    // Discard only this incomplete segment, never publish
                    // partial postings, and keep looking for smaller fits.
                    ++fs.skipped;
                    out.stop();
                    continue;
                }
            }
            room -= segment->cost;
            next.files.emplace(path, std::move(segment));
        }
        // Keep ranking and graph traversal independent of allocation order.
        for (const auto& path : fs.scanned) {
            const auto found = next.files.find(path);
            if (found == next.files.end()) continue;
            const auto& segment = found->second;
            paths.emplace(path, &segment->source);
            positions.emplace(&segment->source, files.size());
            files.push_back({segment.get(), docs});
            docs += segment->blocks.size();
            length += segment->length;
        }
        cache = std::move(next);
        out.result["files"] = files.size();
        if (fs.skipped) out.result["skipped"] = fs.skipped;
        out.result["indexed"] = files.size() - reused;
        out.result["reused"] = reused;
    }
};

struct Question {
    View text;
    std::set<string> terms, subjects, versions;
    std::set<View> identifiers, routes;
    explicit Question(View query) : text(query) {
        if (query.empty() || query.size() > 8192 || !text_file(query))
            throw std::invalid_argument("locate requires a nonempty query of up to 8192 bytes");
        static const std::set<View> stop = {
            "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "how",
            "i", "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "what", "when",
            "where", "which", "why", "with"
        };
        code_terms(query, [&](View term) {
            if (stop.count(term) || terms.size() >= 96) return;
            terms.emplace(term);
            // Retain exact terms and try common verb forms against identifiers.
            for (View suffix : {"ing", "ed"}) {
                if (term.size() < suffix.size() + 4 || term.substr(term.size() - suffix.size()) != suffix) continue;
                auto base = term.substr(0, term.size() - suffix.size());
                terms.emplace(base);
                terms.emplace(string(base) + "e");
            }
        });
        // In a versioned query a standalone digit would also retrieve every
        // unrelated integer literal. Match the version as a unit instead.
        for (auto slash = query.find('/'); slash != View::npos; slash = query.find('/', slash + 1)) {
            size_t start = slash, end = slash + 1;
            while (start && word(query[start - 1])) --start;
            while (end < query.size() && query[end] >= '0' && query[end] <= '9') ++end;
            if (slash - start < 2 || end == slash + 1) continue;
            auto digits = string(query.substr(slash + 1, end - slash - 1));
            auto version = lower(query.substr(start, slash - start)) + digits;
            if (terms.count(version)) {
                versions.insert(version);
                terms.erase(digits);
                terms.erase(lower(query.substr(start, slash - start)));
            }
        }
        for (size_t i = 0; i < query.size() && identifiers.size() + routes.size() < 128;) {
            if (query[i] == '/' && (i == 0 || !word(query[i-1]))) {
                auto start = i++;
                while (i < query.size() && (word(query[i]) || View("/:.-{}").find(query[i]) != View::npos)) ++i;
                auto path = query.substr(start, i - start);
                if (path.back() == '.') path.remove_suffix(1);
                if (path.size() > 1) {
                    routes.insert(path);
                    for_terms(path, [&](View term) {
                        if (term.size() >= 3) subjects.emplace(term);
                    });
                }
            } else if (word(query[i])) {
                auto start = i++;
                while (i < query.size() && word(query[i])) ++i;
                auto name = query.substr(start, i - start);
                if (name.size() > 1 && !stop.count(name)) identifiers.insert(name);
            } else ++i;
        }
        if (terms.empty() && routes.empty())
            throw std::invalid_argument("locate needs a route, identifier or search terms");
    }
};

struct Evidence {
    const Segment* segment;
    const Block* block;
    double lexical = 0, topic = 0, rank = 0;
    const char* via = "terms";
    bool exact_route = false, version = false, detail = false;
    void offer(double score, const char* reason) {
        if (score > rank) { rank = score; via = reason; }
    }
};


// Query exact symbols and routes independently of BM25. This keeps a rare
// identifier useful even when surrounded by many natural-language terms.
struct Ranking {
    const Workspace& fs;
    const Corpus& corpus;
    std::vector<Evidence> docs;
    bool routed = false;

    Ranking(const Workspace& workspace, const Corpus& index, const Question& question)
        : fs(workspace), corpus(index) {
        docs.reserve(corpus.docs);
        for (auto file : corpus.files)
            for (const auto& block : file.segment->blocks)
                docs.push_back({file.segment, &block});
        if (docs.empty()) return;

        const double average = double(corpus.length) / docs.size();
        for (const auto& term : question.terms) {
            fs.check_time();
            size_t df = 0;
            for (auto file : corpus.files) {
                auto it = file.segment->terms.find(term);
                if (it != file.segment->terms.end()) df += it->second.size();
            }
            if (!df) continue;
            const bool subject = question.subjects.count(term);
            const bool version = question.versions.count(term);
            for (auto file : corpus.files) {
                auto it = file.segment->terms.find(term);
                if (it == file.segment->terms.end()) continue;
                for (auto hit : it->second) {
                    auto& doc = docs[file.base + hit.block];
                    const auto weight = bm25(hit.value, df, docs.size(), doc.block->length, average);
                    doc.lexical += weight;
                    if (version) doc.version = true;
                    else doc.detail = true;
                    if (subject) doc.topic += weight;
                }
            }
        }

        double peak = 0, source_peak = 0;
        for (auto& doc : docs) {
            peak = std::max(peak, doc.lexical);
            if (doc.segment->code) source_peak = std::max(source_peak, doc.lexical);
        }
        bool prefer_code = source_peak > 0;
        for (const auto* term : {"docs", "documentation", "readme", "packaging", "license", "notice"})
            if (question.terms.count(term)) prefer_code = false;
        if (prefer_code) {
            peak = source_peak;
            for (auto& doc : docs) {
                if (doc.segment->code) continue;
                doc.lexical = std::min(0.1 * doc.lexical, 0.25 * peak);
                doc.topic *= 0.1;
            }
        }
        const auto relevance = [&](const Evidence& doc) { return peak ? 10 * doc.lexical / peak : 0; };
        for (auto& doc : docs)
            if (doc.lexical) doc.offer(relevance(doc), doc.segment->source.test ? "test" : "terms");

        for (auto file : corpus.files) {
            fs.check_time();
            if (!file.segment->code) continue;
            for (auto route : question.routes) {
                auto found = file.segment->names.find(route);
                if (found == file.segment->names.end()) continue;
                for (auto hit : found->second) {
                    auto& doc = docs[file.base + hit.block];
                    if (hit.value & literal) {
                        doc.exact_route = true;
                        doc.offer(60 + relevance(doc), "route");
                        routed = true;
                    }
                }
            }
            for (auto name : question.identifiers) {
                auto found = file.segment->names.find(name);
                if (found == file.segment->names.end()) continue;
                const bool precise = question.identifiers.size() == 1 ||
                                     name.find_first_of("_ABCDEFGHIJKLMNOPQRSTUVWXYZ") != View::npos;
                if (!precise && !question.routes.empty()) continue;
                for (auto hit : found->second) {
                    auto& doc = docs[file.base + hit.block];
                    // Award only the strongest symbol boost, independent of
                    // the number or order of identifiers in this question.
                    if ((hit.value & Segment::option_definition) && prefer_code &&
                        (question.identifiers.size() == 1 || question.terms.count("default") ||
                         question.terms.count("option") || question.terms.count("cmake")))
                        doc.offer(46 + relevance(doc), "definition");
                    else if (hit.value & declaration) doc.offer((precise ? 35 : 12) + relevance(doc), "definition");
                    else if (precise && (hit.value & call)) doc.offer(12 + relevance(doc), "call");
                }
            }
        }
        if (!routed && prefer_code && !question.versions.empty()) {
            for (auto& doc : docs) {
                if (!doc.version || !doc.segment->code || doc.segment->source.test) continue;
                doc.offer((doc.detail ? 50 : 16) + relevance(doc), "terms");
            }
        }
        if (routed) {
            // Tests often exercise a helper instead of spelling out the URL.
            // Rank their full-question evidence separately from route terms.
            // These are results only. Exact routes still seed the graph.
            double best_lexical = 0, best_topic = 0;
            for (const auto& doc : docs) {
                if (doc.exact_route || !doc.segment->source.test) continue;
                best_lexical = std::max(best_lexical, doc.lexical);
                best_topic = std::max(best_topic, doc.topic);
            }
            for (auto& doc : docs) {
                if (doc.exact_route) continue;
                if (doc.segment->source.test && doc.lexical > 0) {
                    const double lexical = doc.lexical / best_lexical;
                    const double topic = best_topic ? doc.topic / best_topic : 0;
                    if (lexical >= 0.5 || topic >= 0.5) {
                        // At most 32, below even the weakest direct route edge.
                        doc.rank = 18 + 8 * lexical + 6 * topic;
                        doc.via = "test";
                        continue;
                    }
                }
                if (!question.subjects.empty())
                    doc.rank = doc.topic ? doc.topic + 0.1 * doc.rank : 0;
            }
        }
    }

    // Resolve only references from the selected blocks. A named relative
    // binding wins over identically named functions in unrelated modules.
    template<class Visit>
    void neighbors(const Evidence& doc, bool reverse, Visit visit) const {
        const auto& file = *doc.segment;
        if (!file.code) return;
        std::unordered_map<View, unsigned> links;
        struct Binding { const File* file; View exported; };
        std::unordered_map<View, Binding> bound;
        auto target = [&](const string& spec) -> const File* {
            const auto* source = resolve(corpus.paths, file.source, spec);
            return source ? &corpus.files[corpus.positions.at(source)] : nullptr;
        };
        for (auto i = doc.block->begin; i < doc.block->end; ++i) {
            auto row = file.source.lines[i];
            tokens(row, [&](View name, Kind kind) {
                if (name.empty() || name.size() > 128 || links.size() >= 64) return;
                if (kind == literal && name.find_first_of(" \t/\\") != View::npos) return;
                if (kind == declaration && (!reverse || i != doc.block->begin)) return;
                links[name] |= kind;
            });
            // An inline require('./handlers').create has no local binding.
            // The property is an edge to the named export of this module.
            const auto require = row.find("require(");
            if (require == View::npos) continue;
            const auto close = row.find(')', require + 8);
            if (close == View::npos) continue;
            auto suffix = left(row.substr(close + 1));
            if (!starts(suffix, ".")) continue;
            suffix = left(suffix.substr(1));
            size_t n = 0;
            while (n < suffix.size() && word(suffix[n])) ++n;
            auto spec = module(row.substr(require));
            if (!n || n > 128 || spec.empty()) continue;
            const auto name = suffix.substr(0, n);
            links[name] |= reference;
            bound[name] = {target(spec), name};
        }
        for (const auto& entry : file.imports) {
            const auto& row = entry.names;
            // Keep the original export for named aliases such as
            // import { run as handler, cancel } from './worker'.
            auto names = row;
            if (starts(row, "import ")) names = row.substr(0, row.rfind("from "));
            const auto* dependency = target(entry.spec);
            auto bind = [&](View local, View exported) {
                if (links.count(local)) bound[local] = {dependency, exported};
            };
            View previous;
            bool alias = false;
            tokens(names, [&](View name, Kind kind) {
                if (kind == literal) return;
                if (name == "as") { alias = true; return; }
                if (alias && !previous.empty()) {
                    bind(name, previous);
                    previous = {};
                } else {
                    if (!previous.empty()) bind(previous, previous);
                    previous = name;
                }
                alias = false;
            });
            if (!previous.empty()) bind(previous, previous);
        }
        for (auto [name, roles] : links) {
            auto binding = bound.find(name);
            if (binding != bound.end() && !binding->second.file) continue;
            if (binding == bound.end() && roles == reference &&
                !(name.front() >= 'A' && name.front() <= 'Z')) continue;
            std::vector<size_t> matches;
            for (auto candidate : corpus.files) {
                if (!candidate.segment->code) continue;
                if (binding != bound.end() && candidate.segment != binding->second.file->segment) continue;
                auto found = candidate.segment->names.find(binding == bound.end() ? name : binding->second.exported);
                if (found == candidate.segment->names.end()) continue;
                for (auto hit : found->second) {
                    const auto idx = candidate.base + hit.block;
                    if (&doc == &docs[idx]) continue;
                    if (((roles & (literal | reference | call)) && (hit.value & declaration)) ||
                        ((roles & (literal | declaration)) && (hit.value & literal)) ||
                        ((roles & declaration) && (hit.value & (reference | call))))
                        matches.push_back(idx);
                    if (matches.size() > 12) break;
                }
                if (matches.size() > 12) break;
            }
            // Broad names are poor edges. They still contribute lexical evidence.
            if (matches.size() > 12) continue;
            for (auto idx : matches) {
                if (docs[idx].segment->source.test) visit(idx, 0.6, "test");
                else if (binding != bound.end()) visit(idx, 0.9, "import");
                else if (roles & literal) visit(idx, 0.84, "binding");
                else if (roles & call) visit(idx, 0.8, "definition");
                else visit(idx, 0.63, "reference");
            }
        }
    }

    std::vector<size_t> top(size_t depth) {
        auto better = [&](size_t a, size_t b) {
            const auto& x = docs[a];
            const auto& y = docs[b];
            if (x.exact_route != y.exact_route) return x.exact_route;
            if (x.rank != y.rank) return x.rank > y.rank;
            if (x.lexical != y.lexical) return x.lexical > y.lexical;
            if (x.segment != y.segment) return x.segment->source.path < y.segment->source.path;
            return x.block->begin < y.block->begin;
        };
        std::vector<size_t> frontier;
        for (size_t i = 0; i < docs.size(); ++i)
            if (docs[i].rank > 0 && (!routed || docs[i].exact_route)) frontier.push_back(i);
        if (frontier.empty()) return {};

        // Expand the strongest distinct starting points. Keep hop scores
        // separate so a cycle cannot amplify its own evidence.
        std::vector<bool> visited(docs.size());
        for (size_t hop = 0; hop < depth && !frontier.empty(); ++hop) {
            size_t n = std::min<size_t>(frontier.size(), hop ? 12 : 3);
            std::partial_sort(frontier.begin(), frontier.begin() + n, frontier.end(), better);
            std::vector<size_t> next;
            for (size_t i = 0; i < n; ++i) {
                fs.check_time();
                const auto idx = frontier[i];
                if (visited[idx]) continue;
                visited[idx] = true;
                const double base = std::max(docs[idx].rank, hop ? 0.0 : 16.0);
                neighbors(docs[idx], !hop, [&](size_t neighbor, double decay, const char* via) {
                    if (visited[neighbor] || docs[neighbor].exact_route) return;
                    docs[neighbor].offer(base * decay, via);
                    next.push_back(neighbor);
                });
            }
            std::sort(next.begin(), next.end());
            next.erase(std::unique(next.begin(), next.end()), next.end());
            frontier = std::move(next);
        }
        std::vector<size_t> results;
        for (size_t i = 0; i < docs.size(); ++i)
            if (docs[i].rank > 0) results.push_back(i);
        std::sort(results.begin(), results.end(), better);
        // Leave space for implementation evidence when many tests repeat a
        // symbol. Matching tests beyond the first three remain retrievable.
        size_t tests = 0;
        std::vector<size_t> more;
        auto dst = results.begin();
        for (auto i : results) {
            if (docs[i].segment->source.test && ++tests > 3) more.push_back(i);
            else *dst++ = i;
        }
        std::copy(more.begin(), more.end(), dst);
        return results;
    }
};
} // namespace locating

Json locate(Workspace& fs, const Json& args, Budget budget) {
    check_keys(args, {"op", "query", "paths", "globs", "respect_gitignore", "depth",
                      "include_tests", "limit", "max_bytes", "max_tokens"});
    if (!args.contains("query") || !args.at("query").is_string())
        throw std::invalid_argument("locate requires a string query");
    locating::Question question(args.at("query").get_ref<const string&>());
    const auto limit = number(args, "limit", 8, 10000);
    const auto depth = number(args, "depth", 3, 4);
    Output out(budget, true);
    // Besides the normal scan metadata, reserve indexed, reused and omitted.
    out.remaining -= std::min<size_t>(16, out.remaining);
    locating::Corpus corpus(fs, args, out);
    locating::Ranking ranking(fs, corpus, question);
    auto order = ranking.top(depth);
    for (auto idx : order) {
        if (out.result["results"].size() >= limit) break;
        const auto& item = ranking.docs[idx];
        auto block = *item.block;
        // Keep the actual match visible when a long function's prologue
        // would otherwise consume the available space.
        if (item.version && item.segment->text(block).size() > out.remaining / 2) {
            const auto& rows = item.segment->source.lines;
            for (size_t line = block.begin; line < block.end; ++line) {
                bool found = false;
                locating::code_terms(rows[line], [&](View term) {
                    if (question.versions.count(string(term))) found = true;
                });
                if (!found) continue;
                block.begin = std::max(block.begin, line > 2 ? line - 2 : 0);
                block.end = std::min(block.end, line + 3);
                break;
            }
        }
        if (!out.text({{"path", item.segment->source.path}, {"start", block.begin + 1},
                       {"end", block.end}, {"via", item.via}}, item.segment->text(block))) break;
    }
    const auto omitted = order.size() - out.result["results"].size();
    out.result["omitted"] = omitted;
    if (omitted) out.stop();
    return out.result;
}
