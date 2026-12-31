#include "../vif.hpp"
#include "../ranking.hpp"
#include <unordered_set>
#include <map>
#include <queue>
#include <mutex>
#include "resident.hpp"
#include "blob.hpp"
#include "mapping.hpp"
#include "search_literals.hpp"
#include <array>
#include <charconv>
#include <cmath>
#include <future>
#include <atomic>
#include <thread>
#include <deque>
#include <list>
#include <optional>
#include <tuple>
#include <unordered_map>
#define PCRE2_CODE_UNIT_WIDTH 8
#include <pcre2.h>

namespace vif {
namespace {
using namespace local;
using SortRow = View;

// Bounded version of the native engine's streaming frequency index. New
// values own their bytes because each input buffer expires after its scan.
struct CountEntry {
    SortRow key;
    unsigned long long count;
};

struct CountTable {
    using Entry = CountEntry;
    std::deque<Entry> entries;
    std::deque<string> owned;
    size_t key_bytes = 0;
    // Each nonzero slot packs the low 32 hash bits above a one-based
    // entry offset. Most probes and resizes only touch the index. Equal
    // tags still require a full key comparison.
    std::vector<uint64_t> index;

    void grow() {
        // Grow large tables less often, keeping small groupings compact.
        size_t n = index.empty() ? 32 : index.size() * 2;
        if (n >= 32768 && n <= UINT32_MAX && n <= SIZE_MAX / 2) n *= 2;
        std::vector<uint64_t> larger(n);
        for (auto slot : index) {
            if (!slot) continue;
            size_t pos = (slot >> 32) & (n - 1);
            while (larger[pos]) pos = (pos + 1) & (n - 1);
            larger[pos] = slot;
        }
        index.swap(larger);
    }

    // Return true only for the first sighting of a key.
    bool add(View key, unsigned long long amount = 1) {
        // A constant column or binary category needs only one or two
        // comparisons. Hash new keys as usual so the merge stays uniform.
        if (entries.size() <= 2) {
            for (auto& item : entries) {
                if (item.key == key) {
                    item.count += amount;
                    return false;
                }
            }
        }
        auto hash = std::hash<View>{}(key);
        Entry e{key, amount};
        if (entries.size() * 3 >= index.size() * 2) grow();
        size_t mask = index.size() - 1;
        size_t pos = hash & mask;
        uint64_t tag = (uint64_t(hash) << 32) & ~uint64_t(UINT32_MAX);
        while (auto slot = index[pos]) {
            if ((slot & ~uint64_t(UINT32_MAX)) == tag) {
                Entry& item = entries[(slot & uint64_t(UINT32_MAX)) - 1];
                if (item.key == key) {
                    item.count += amount;
                    return false;
                }
            }
            pos = (pos + 1) & mask;
        }
        if (entries.size() >= 250000 || (key_bytes += key.size()) > 32 * 1024 * 1024)
            throw std::runtime_error("Too many distinct values. Filter or group the input.");
        e.key = owned.emplace_back(e.key);
        entries.push_back(e);
        index[pos] = tag | entries.size();
        return true;
    }
};

size_t number(const Json& args, const char* name, size_t fallback, size_t maximum, size_t minimum = 1) {
    if (!args.contains(name)) return fallback;
    const auto& value = args.at(name);
    if (!value.is_number_integer() || value < minimum || value > maximum)
        throw std::invalid_argument(string("Invalid integer for ") + name);
    return value.get<size_t>();
}

// Reuse only immutable, fully compiled search programs across requests.
// A match context (including its deadline and callout) belongs to one worker.
// Compiling outside the mutex allows unrelated patterns to progress. A racing
// miss takes the first published program, and eviction never invalidates a scan.
class SearchPrograms {
    using Code = std::shared_ptr<pcre2_code>;
    struct Entry {
        string pattern;
        uint32_t options;
        Code code;
        size_t bytes;
    };
    static constexpr size_t capacity = 2 * 1024 * 1024;
    std::mutex mutex;
    std::list<Entry> recent;
    size_t used = 0;

    Code lookup(const string& pattern, uint32_t options, Code program = {}, size_t charge = 0) {
        std::lock_guard lock(mutex);
        for (auto it=recent.begin(); it!=recent.end(); ++it) {
            if (it->options != options || it->pattern != pattern) continue;
            recent.splice(recent.begin(),recent,it);
            return it->code;
        }
        if (program && charge<=capacity) {
            recent.push_front({pattern,options,program,charge});
            used += charge;
            while (recent.size()>64 || used>capacity) {
                used -= recent.back().bytes;
                recent.pop_back();
            }
        }
        return program;
    }

public:
    static Code compile(const string& pattern, uint32_t options, bool search) {
        static SearchPrograms programs;
        if (search) {
            auto hit = programs.lookup(pattern,options);
            if (hit) return hit;
        }
        int error;
        PCRE2_SIZE offset;
        Code code(pcre2_compile(reinterpret_cast<PCRE2_SPTR>(pattern.data()),pattern.size(),
                                 options,&error,&offset,nullptr),pcre2_code_free);
        if (!code) throw std::invalid_argument("Invalid regex at byte " + std::to_string(offset));
        if (!search) return code;
        // JIT is optional. pcre2_match also accepts interpreter-only code.
        (void)pcre2_jit_compile(code.get(),PCRE2_JIT_COMPLETE);
        PCRE2_SIZE compiled=0, jit=0;
        if (pcre2_pattern_info(code.get(),PCRE2_INFO_SIZE,&compiled) ||
            pcre2_pattern_info(code.get(),PCRE2_INFO_JITSIZE,&jit) ||
            compiled>capacity || jit>capacity) return code;
        return programs.lookup(pattern,options,std::move(code),compiled+jit+pattern.size()+sizeof(Entry));
    }
};

struct Pattern {
    std::shared_ptr<pcre2_code> code;
    std::unique_ptr<pcre2_match_data, decltype(&pcre2_match_data_free)> data{nullptr, pcre2_match_data_free};
    std::unique_ptr<pcre2_match_context, decltype(&pcre2_match_context_free)> context{
        nullptr, pcre2_match_context_free};
    SearchLiterals literals;
    std::optional<size_t> group;
    std::chrono::steady_clock::time_point deadline;
    size_t steps = 0;

    // Match limits reset between attempted start positions. A time budget
    // also applies to a single very long, hostile input line.
    static int check(pcre2_callout_block*, void* opaque) {
        auto& pattern = *static_cast<Pattern*>(opaque);
        if ((++pattern.steps & 4095) == 0 && std::chrono::steady_clock::now() > pattern.deadline)
            return PCRE2_ERROR_CALLOUT;
        return 0;
    }

    Pattern(const Json& args, bool search, const Workspace& fs)
        : Pattern(args,search,fs.budget.deadline) {}
    Pattern(const Json& args, bool search, std::chrono::steady_clock::time_point until) : deadline(until) {
        if (!args.contains("pattern")) {
            if (search || args.contains("group")) throw std::invalid_argument("Expected a regex pattern");
            return;
        }
        const auto& pattern = args.at("pattern").get_ref<const string&>();
        if (pattern.size() > 2048) throw std::invalid_argument("Pattern exceeds 2048 bytes");
        const bool caseless = args.value("ignore_case", false);
        const bool fixed = search && args.value("fixed_strings", false);
        // Search and trace only see validated text. Aggregation can select a
        // capture or reject malformed UTF-8 and keeps its regex semantics.
        if (search && !caseless && !args.contains("group")) {
            literals = fixed ? SearchLiterals::fixed(pattern) : SearchLiterals::parse(pattern);
            if (literals.exact) return;
        }
        uint32_t options = PCRE2_UTF | PCRE2_UCP | PCRE2_NEVER_BACKSLASH_C | PCRE2_AUTO_CALLOUT;
        // Literal mode accepts a restricted set of PCRE2 options. Use its
        // Unicode case folding for -F -i without interpreting escapes or groups.
        if (fixed) options = PCRE2_UTF | PCRE2_LITERAL;
        if (caseless) options |= PCRE2_CASELESS;
        code = SearchPrograms::compile(pattern,options,search);
        prepare();
        if (args.contains("group")) {
            if (search) throw std::invalid_argument("group is only for aggregate");
            group = number(args, "group", 0, pcre2_get_ovector_count(data.get())-1, 0);
        }
    }

    // Share read-only compiled code. Each worker owns its offsets, limits
    // and deadline callback, and never mutates another worker's state.
    Pattern(const Pattern& source) : code(source.code), literals(source.literals),
        group(source.group), deadline(source.deadline) {
        if (code) prepare();
    }

    void prepare() {
        context.reset(pcre2_match_context_create(nullptr));
        data.reset(pcre2_match_data_create_from_pattern(code.get(), nullptr));
        if (!data || !context) throw std::bad_alloc();
        pcre2_set_callout(context.get(), check, this);
        pcre2_set_match_limit(context.get(), 100000);
        pcre2_set_depth_limit(context.get(), 256);
        pcre2_set_heap_limit(context.get(), 4096);
    }

    bool match(View& row, bool validated = false) const {
        if (!literals.candidate(row)) return false;
        if (!code) return true;
        auto run = [&](uint32_t flags) {
            return pcre2_match(code.get(), reinterpret_cast<PCRE2_SPTR>(row.data()), row.size(), 0,
                               flags, data.get(), context.get());
        };
        const uint32_t options = validated ? PCRE2_NO_UTF_CHECK : 0;
        int rc = run(options);
        if (rc == PCRE2_ERROR_JIT_STACKLIMIT) rc = run(options | PCRE2_NO_JIT);
        if (rc == PCRE2_ERROR_NOMATCH) return false;
        if (rc < 0) throw std::runtime_error("Regex resource limit reached or invalid UTF-8 input");
        if (group) {
            const auto* offsets = pcre2_get_ovector_pointer(data.get()) + 2 * *group;
            if (offsets[0] == PCRE2_UNSET) return false;
            if (offsets[0] > offsets[1] || offsets[1] > row.size())
                throw std::runtime_error("Invalid match bounds");
            row = row.substr(offsets[0], offsets[1] - offsets[0]);
        }
        return true;
    }
};

// Account for JSON quoting, separators and the final metadata. A partial
// text row is explicit, never a silently abbreviated ranking key.
struct Output {
    Json result = {{"results", Json::array()}, {"truncated", false}};
    size_t remaining;

    explicit Output(Budget budget, bool aggregate = false) : remaining(budget.max_bytes) {
        // Header plus maximum widths of files and skipped. Aggregates can
        // also include matches and distinct. Reserve these before adding rows.
        remaining -= std::min<size_t>(remaining, aggregate ? 104 : 64);
    }
    bool stop() {
        result["truncated"] = true;
        return false;
    }
    bool add(const Json& item) {
        auto n = item.dump().size() + 1;
        if (n > remaining) return stop();
        remaining -= n;
        result["results"].push_back(item);
        return true;
    }
    bool range(const string& path, size_t first, size_t last, View data) {
        return text({{"path",path},{"start",first},{"end",last}},data);
    }

    bool text(Json item, View value) {
        if (value.size() <= remaining) {
            item["text"] = value;
            const auto bytes = item.dump().size() + 1;
            if (bytes <= remaining) {
                remaining -= bytes;
                result["results"].push_back(std::move(item));
                return true;
            }
        }

        // Find the maximal prefix in the escaped JSON string. UTF-8 bytes
        // pass through, quotes and short escapes cost two, other controls six.
        item["partial"] = true;
        item["text"] = "";
        size_t bytes = item.dump().size() + 1;
        size_t n = 0;
        while (n < value.size()) {
            const auto c = static_cast<unsigned char>(value[n]);
            if (c == '"' || c == '\\' || c == '\b' || c == '\f' || c == '\n' || c == '\r' || c == '\t')
                bytes += 2;
            else bytes += c < 0x20 ? 6 : 1;
            if (bytes > remaining) break;
            ++n;
        }
        while (n && n < value.size() && (static_cast<unsigned char>(value[n]) & 0xc0) == 0x80) --n;
        if (!n) return stop();
        if (item.contains("start")) {
            // Split a line only if it alone exceeds the remaining budget.
            const auto last = value.substr(0, n).rfind('\n');
            if (last != View::npos) n = last + 1;
            auto lines = std::count(value.begin(), value.begin() + n, '\n') + (last == View::npos);
            item["end"] = item["start"].get<size_t>() + lines - 1;
        }
        item["text"] = value.substr(0, n);
        add(item);
        return stop();
    }
};

const Json& array(const Json& args, const char* key, size_t maximum = 128) {
    const auto items = args.find(key);
    if (items == args.end() || !items->is_array() || items->empty() || items->size() > maximum)
        throw std::invalid_argument(string(key) + " must be an array of 1 to " +
                                    std::to_string(maximum) + " elements");
    return *items;
}

void check_keys(const Json& args, std::initializer_list<View> names) {
    if (!args.is_object()) throw std::invalid_argument("Expected an object");
    for (auto it = args.begin(); it != args.end(); ++it)
        if (std::find(names.begin(), names.end(), View(it.key())) == names.end())
            throw std::invalid_argument("Unexpected code_query argument: " + it.key());
}

template<bool log_input = false, class Consume>
void visit_inputs(Workspace& fs, const Json& args, Consume consume) {
    fs.respect_ignore = args.value("respect_gitignore", true);
    if (args.contains("globs"))
        for (const auto& g : array(args, "globs")) fs.globs.emplace_back(g.get<string>());
    if (args.contains("paths")) {
        for (const auto& name : array(args, "paths")) {
            auto path = Workspace::relative(name.get<string>());
            if (!fs.walk<log_input>(fs.root.get(), "", path, consume)) break;
        }
    } else fs.walk<log_input>(fs.root.get(), "", "", consume);
}

template<bool log_input = false, class Consume>
void walk_inputs(Workspace& fs, const Json& args, Output& out, Consume consume) {
    visit_inputs<log_input>(fs,args,consume);
    out.result["files"] = fs.scanned.size() - fs.skipped;
    if (fs.skipped) out.result["skipped"] = fs.skipped;
}

size_t line_count(View data) {
    return std::count(data.begin(), data.end(), '\n') + (!data.empty() && data.back() != '\n');
}

Json list_files(Workspace& fs, const Json& args, Budget budget) {
    check_keys(args, {"op", "paths", "globs", "respect_gitignore", "limit", "max_bytes", "max_tokens"});
    const auto limit = number(args, "limit", 100, 10000);
    Output out(budget);
    try {
        walk_inputs(fs, args, out, [&](const string& path, View data) {
            if (out.result["results"].size() >= limit) return out.stop();
            return out.add({{"path", path}, {"bytes", data.size()}, {"lines", line_count(data)}});
        });
    } catch (const ScanLimit&) {
        // A partial inventory is useful even if a large repository exceeds
        // the scan limits. Never present an incomplete count as exhaustive.
        out.stop();
        if (fs.skipped) out.result["skipped"] = fs.skipped;
    }
    out.result["files"] = out.result["results"].size();
    return out.result;
}

template<class Sink>
size_t read_ranges(Workspace& fs, const Json& args, Sink& out) {
    check_keys(args, {"op", "ranges", "max_bytes", "max_tokens"});
    std::unordered_map<string, string> files;
    const auto& ranges = array(args, "ranges");
    for (const auto& req : ranges) {
        check_keys(req, {"path", "start", "end"});
        auto path = Workspace::relative(req.at("path").get_ref<const string&>());
        auto first = number(req, "start", 1, INT32_MAX);
        auto last = number(req, "end", INT32_MAX, INT32_MAX, first);
        string single;
        string* storage = &single;
        bool load = true;
        if (ranges.size() > 1) {
            auto [file, inserted] = files.try_emplace(path);
            storage = &file->second;
            load = inserted;
        }
        auto& data = *storage;
        if (load) {
            // Keep one byte beyond the output budget to distinguish an
            // oversized first line from an exact fit. Batches share full files.
            const auto prefix = ranges.size() == 1 && first == 1 ? out.remaining + 1 : 0;
            data = fs.load(path, fs.root.get(), prefix);
            if (!text_file(data)) throw std::invalid_argument("Expected a UTF-8 text file");
        }
        // A plain whole-file read needs neither line counting nor a second
        // output buffer. JSON still needs its exact ending line number.
        if constexpr (!std::is_same_v<Sink,Output>) {
            if (!out.headers && first == 1 && last == INT32_MAX) {
                if (ranges.size() == 1) {
                    out.cut = data.size() > out.remaining;
                    out.data = std::move(data);
                } else if (!out.append(data)) break;
                continue;
            }
        }
        View src(data);
        size_t pos = 0, line = 1;
        while (pos < src.size() && line < first) {
            auto nl = src.find('\n', pos);
            pos = nl == View::npos ? src.size() : nl + 1;
            if ((++line & 65535) == 0) fs.check_time();
        }
        auto start = pos;
        while (pos < src.size() && line <= last && pos - start <= out.remaining) {
            auto nl = src.find('\n', pos);
            pos = nl == View::npos ? src.size() : nl + 1;
            ++line;
        }
        if (!out.range(path,first,line-1,src.substr(start,pos-start))) break;
    }
    return ranges.size() == 1 ? 1 : files.size();
}

Json read_files(Workspace& fs, const Json& args, Budget budget) {
    Output out(budget);
    if (args.contains("ranges")) out.result["files"] = read_ranges(fs,args,out);
    else {
        check_keys(args, {"op", "paths", "globs", "respect_gitignore", "max_bytes", "max_tokens"});
        if (!args.contains("paths") && !args.contains("globs"))
            throw std::invalid_argument("read requires ranges, paths or globs");
        walk_inputs(fs, args, out, [&](const string& path, View data) {
            return out.range(path,1,line_count(data),data);
        });
    }
    return out.result;
}

void top(Output& out, const CountTable& table, size_t limit) {
    auto order = [](const auto* a, const auto* b) {
        return a->count != b->count ? a->count > b->count : a->key < b->key;
    };
    // The first excluded value determines whether the requested K splits
    // a tie, even if the byte budget subsequently clips a returned key.
    std::vector<const CountEntry*> keys;
    const auto k = std::min(limit + 1, table.entries.size());
    keys.reserve(k);
    for (const auto& item : table.entries) {
        if (keys.size() < k) {
            keys.push_back(&item);
            if (keys.size() == k && k < table.entries.size())
                std::make_heap(keys.begin(), keys.end(), order);
        } else if (order(&item, keys.front())) {
            std::pop_heap(keys.begin(), keys.end(), order);
            keys.back() = &item;
            std::push_heap(keys.begin(), keys.end(), order);
        }
    }
    std::sort(keys.begin(), keys.end(), order);
    if (keys.size() > limit) {
        out.result["tied_at_cutoff"] = keys[limit - 1]->count == keys[limit]->count;
        keys.pop_back();
        out.stop();
    }
    for (auto* item : keys) {
        if (item->key.size() > out.remaining) { out.stop(); break; }
        if (!out.add({{"value", item->key}, {"count", item->count}})) break;
    }
}

View trim_cr(View row) {
    if (!row.empty() && row.back() == '\r') row.remove_suffix(1);
    return row;
}

View next_line(View& rest) {
    const auto end = rest.find('\n');
    const auto row = rest.substr(0, end);
    rest.remove_prefix(end == View::npos ? rest.size() : end + 1);
    return trim_cr(row);
}

// Charge the match first, then the nearest context on each side. Inspect
// adjacent lines through views so a long neighbor never forces a large copy.
bool add_context(Output& out, size_t count, View before, View after) {
    constexpr size_t fields = sizeof(R"(,"before":[],"after":[])") - 1;
    if (out.remaining < fields) return out.stop();
    out.remaining -= fields;
    auto& match = out.result["results"].back();
    auto& prev = match["before"] = Json::array();
    auto& next = match["after"] = Json::array();
    auto append = [&](Json& lines, View row) {
        if (row.size() > out.remaining) return false;
        const auto bytes = Json(row).dump().size() + !lines.empty();
        if (bytes > out.remaining) return false;
        out.remaining -= bytes;
        lines.push_back(row);
        return true;
    };
    bool complete = true;
    for (size_t i = 0; i < count && complete; ++i) {
        if (!before.empty()) {
            before.remove_suffix(1); // newline preceding the current line
            const auto start = before.rfind('\n') + 1;
            complete = append(prev, trim_cr(before.substr(start)));
            before = before.substr(0, start);
        }
        if (!after.empty() && !append(next, next_line(after))) complete = false;
    }
    std::reverse(prev.begin(), prev.end());
    return complete || out.stop();
}

#include "search.hpp"

Json search(Workspace& fs, const Json& args, Budget budget, size_t default_context, bool direct = false) {
    Output out(budget);
    const auto scan = scan_search(fs,args,default_context,[&](const string& path, size_t line,
            View row, bool hit, size_t context, View before, View after) {
        if (!hit) return true; // JSON keeps context on each match.
        if (!out.text({{"path", path}, {"line", line}}, row)) return false;
        return !context || add_context(out,context,before,after);
    },direct);
    if (scan.limited) out.stop();
    out.result["files"] = scan.files;
    if (fs.skipped) out.result["skipped"] = fs.skipped;
    return out.result;
}

#include "records.hpp"
#include "trace.hpp"
#include "locate.hpp"
#include "pack.hpp"

Json single_query(const Json& args, const std::filesystem::path& root, Budget budget,
                  ScanBudget& limits, size_t default_context = 0) {
    if (!args.contains("op") || !args.at("op").is_string())
        throw std::invalid_argument("code_query requires a string op");
    const auto& op = args.at("op").get_ref<const string&>();
    if (op == "batch") throw std::invalid_argument("Nested batches are disabled");
    Workspace fs(root, limits);
    fs.check_time();
    if (op == "locate") {
        auto result = locate(fs, args, budget);
        if (budget.metrics && result.value("reused", 0) > 0) budget.metrics->cache_hit = true;
        return result;
    }
    if (op == "trace") return trace(fs, args, budget);
    if (op == "files") return list_files(fs, args, budget);
    if (op == "read") return read_files(fs, args, budget);
    if (op == "search")
        check_keys(args, {"op", "paths", "globs", "respect_gitignore", "pattern", "ignore_case",
                          "fixed_strings", "context_lines", "limit", "max_bytes", "max_tokens"});
    else if (op == "aggregate")
        check_keys(args, {"op", "paths", "globs", "respect_gitignore", "pattern", "ignore_case",
                          "mode", "text", "group", "group_by", "unique_by", "where", "include_schema", "top_k", "limit", "max_bytes", "max_tokens"});
    else throw std::invalid_argument("Expected locate, trace, files, read, search, aggregate or batch");
    return op == "search" ? search(fs, args, budget, default_context) : aggregate(fs, args, budget);
}
} // namespace

// Search the already authenticated bytes, never reopen a blob by pathname.
std::string blob_search(std::string_view data,const std::string& pattern,size_t limit) {
    if (!local::text_file(data)) throw std::invalid_argument("Expected a UTF-8 text blob");
    const auto until=std::chrono::steady_clock::now()+std::chrono::seconds(5);
    Pattern match(Json{{"pattern",pattern}},true,until);
    std::string result;
    for (size_t line=1; !data.empty(); ++line) {
        if (line%4096==0 && std::chrono::steady_clock::now()>until)
            throw std::runtime_error("Blob search deadline exceeded");
        auto row=next_line(data);
        if (!match.match(row,true)) continue;
        auto number=std::to_string(line)+":";
        if (result.size()+row.size()+number.size()+1>limit-12) {
            if (result.size()+number.size()+13>=limit) return result+"[truncated]\n";
            result+=number;
            size_t n=limit-13-result.size();
            while (n && n<row.size() && (row[n]&0xc0)==0x80) --n;
            result.append(row.substr(0,n));
            return result+"\n[truncated]\n";
        }
        result+=number;
        result.append(row);
        result+='\n';
    }
    return result;
}

Json code_pack(const Json& args, const std::filesystem::path& root, Budget budget) {
    local::ScanBudget limits;
    limits.metrics = budget.metrics;
    local::Workspace fs(root, limits);
    check_keys(args, {"op", "query", "paths", "globs", "respect_gitignore", "depth",
                      "include_tests", "limit", "max_bytes", "max_tokens"});
    if (!args.contains("query") || !args.at("query").is_string())
        throw std::invalid_argument("pack requires a string query");
    locating::Question question(args.at("query").get_ref<const string&>());
    const auto limit = number(args, "limit", 16, 10000);
    const auto depth = number(args, "depth", 3, 4);
    Output out(budget, true);
    out.remaining -= std::min<size_t>(16, out.remaining);
    locating::Corpus corpus(fs, args, out, &question.terms);
    locating::Ranking ranking(fs, corpus, question);
    locating::pack(ranking, question, depth, limit, out);
    if (budget.metrics && out.result.value("reused", 0) > 0) budget.metrics->cache_hit = true;
    return std::move(out.result);
}

// Charge the actual CLI bytes, including delimiters. Hold at most one
// budget's worth and reserve footer space only after a real overflow.
std::string code_text(const Json& args, const std::filesystem::path& root, Budget budget, bool headers, bool json) {
    struct Text {
        size_t remaining;
        bool headers;
        std::string data;
        bool cut = false;

        bool append(View s) {
            const auto n = std::min(s.size(),remaining);
            data.append(s.data(),n);
            remaining -= n;
            if (n < s.size()) cut = true;
            return !cut;
        }
        bool range(const string& path, size_t first, size_t last, View value) {
            if (headers) {
                if (!data.empty() && data.back()!='\n') append("\n");
                append("==> " + path + ":" + std::to_string(first) + "-" +
                       std::to_string(std::max(first,last)) + " <==\n");
            }
            return append(value);
        }
    } out{budget.max_bytes, headers && args.contains("ranges") && args.at("ranges").size()>1, {}};
    local::ScanBudget limits;
    limits.metrics = budget.metrics;
    local::Workspace fs(root,limits);
    if (json) {
        auto result = search(fs,args,budget,0,true);
        if (budget.metrics) budget.metrics->truncated = result.value("truncated",false);
        return result.dump();
    }
    if (args.at("op") == "read") read_ranges(fs,args,out);
    else {
        string single, previous;
        if (args.contains("paths") && args.at("paths").size()==1)
            single = Workspace::relative(args.at("paths")[0].get<string>());
        size_t printed = 0;
        const auto scan = scan_search(fs,args,0,[&](const string& path, size_t line, View row, bool hit,
                                                 size_t context, View before, View) {
            if (previous != path) { printed = 0; previous = path; }
            auto emit = [&](size_t at, View text, const char* sep) {
                printed = at;
                if (path != single) { out.append(path); out.append(sep); }
                return out.append(std::to_string(at)) && out.append(sep) && out.append(text) && out.append("\n");
            };
            // Preceding lines only fill gaps. Trailing context is emitted as
            // scanning proceeds so an adjacent match keeps its match marker.
            if (hit && context) {
                auto first = line, pos = before.size();
                while (first > printed+1 && line-first < context) {
                    pos = pos < 2 ? 0 : before.rfind('\n',pos-2)+1;
                    --first;
                }
                if (printed && first > printed+1) out.append("--\n");
                auto lines = before.substr(pos);
                for (; first<line; ++first)
                    if (!emit(first,next_line(lines),"-")) return false;
            }
            return emit(line,row,hit ? ":" : "-");
        },true);
        out.cut |= scan.limited;
    }
    if (out.cut) {
        constexpr View marker = "[truncated]\n";
        auto n = std::min(out.data.size(),budget.max_bytes - marker.size() - 1);
        while (n && n < out.data.size() && (out.data[n] & 0xc0)==0x80) --n;
        out.data.resize(n);
        if (n && out.data.back()!='\n') out.data += '\n';
        out.data += marker;
        if (budget.metrics) budget.metrics->truncated = true;
    }
    return std::move(out.data);
}

Json code_query(const Json& args, const std::filesystem::path& root, Budget budget,
                std::chrono::steady_clock::time_point deadline) {
    local::ScanBudget limits;
    limits.metrics = budget.metrics;
    limits.deadline = std::min(limits.deadline, deadline);
    if (!args.contains("op") || args.at("op") != "batch")
        return single_query(args, root, budget, limits);

    check_keys(args, {"op", "queries", "context_lines", "max_bytes", "max_tokens"});
    const auto default_context = number(args, "context_lines", 0, 10, 0);
    const auto& queries = array(args, "queries", 8);
    Json batch = {{"results", Json::array()}, {"truncated", false}};
    size_t remaining = budget.max_bytes - batch.dump().size();
    for (size_t i = 0; i < queries.size(); ++i) {
        if (remaining < 64) { batch["truncated"] = true; break; }
        // Divide unspent space fairly. At very small budgets, prefer a useful
        // prefix over eight empty answers. Account for each JSON separator.
        if (i) --remaining;
        const size_t share = std::min(remaining, std::max<size_t>(128, remaining / (queries.size() - i)));
        Json result;
        try {
            const auto& query = queries[i];
            if (query.contains("max_bytes") || query.contains("max_tokens"))
                throw std::invalid_argument("Set output limits on the batch only");
            result = single_query(query, root, {share, budget.metrics}, limits, default_context);
        } catch (const std::exception& e) {
            if (budget.metrics) budget.metrics->error_kind = "subquery";
            result = {{"error", e.what()}};
            if (result.dump().size() > share) result = {{"error", "Invalid subquery"}};
        }
        const auto bytes = result.dump().size();
        if (bytes > remaining) { batch["truncated"] = true; break; }
        remaining -= bytes;
        if (result.value("truncated", false)) batch["truncated"] = true;
        batch["results"].push_back(std::move(result));
    }
    return batch;
}

Json code_schema() {
    return Json::parse(R"schema({
      "type":"object","required":["op"],"properties":{
        "op":{"type":"string","enum":["locate","trace","files","read","search","aggregate","batch"]},
        "query":{"type":"string"},"include_schema":{"type":"boolean"},
        "pattern":{"type":"string"},"paths":{"type":"array","items":{"type":"string"}},
        "globs":{"type":"array","items":{"type":"string"}},
        "depth":{"type":"integer","default":3},"include_tests":{"type":"boolean"},
        "where":{"type":"object"},"group_by":{"type":"string"},"unique_by":{"type":"string"},"group":{"type":"integer"},
        "mode":{"type":"string","enum":["rank","filter","dedupe","count"]},"top_k":{"type":"integer"},
        "ranges":{"type":"array","items":{"type":"object"}},
        "queries":{"type":"array","items":{"type":"object"}},
        "text":{"type":"string"},"fixed_strings":{"type":"boolean"},"ignore_case":{"type":"boolean"},"respect_gitignore":{"type":"boolean"},
        "limit":{"type":"integer"},"context_lines":{"type":"integer"},
        "max_bytes":{"type":"integer"},"max_tokens":{"type":"integer"}
      }
    })schema");
}
} // namespace vif
