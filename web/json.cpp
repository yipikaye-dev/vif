#include "web.hpp"
#include "../native/request.hpp"
#include "project.hpp"
#include <charconv>
#include <cstdlib>
#include <memory>
#include <yajl/yajl_gen.h>
#include <yajl/yajl_parse.h>

extern "C" int vif_yajl_advance(yajl_handle, const char*, size_t, size_t, size_t, int);

namespace vif::web {
namespace {
using Bytes = const unsigned char*;
struct Step {
    static constexpr int key = -2, wildcard = -1;
    int index;
    View name;
};

std::vector<Step> parse_path(View path) {
    std::vector<Step> result;
    bool root = !path.empty() && path.front() == '$';
    if (root) path.remove_prefix(1);
    while (!path.empty()) {
        if (result.size() == 64) throw runtime_error("JSON path too deep");
        if (path.front() == '[') {
            auto end = path.find(']');
            if (end == View::npos) throw runtime_error("unclosed JSON path index");
            auto value = path.substr(1, end - 1);
            int index = Step::wildcard;
            if (value != "*") {
                auto last = value.data() + value.size();
                auto parsed = std::from_chars(value.data(), last, index);
                if (parsed.ec != std::errc{} || parsed.ptr != last || index < 0)
                    throw runtime_error("invalid JSON path index");
            }
            result.push_back({index, {}});
            path.remove_prefix(end + 1);
        } else {
            if (path.front() == '.') path.remove_prefix(1);
            else if (root || !result.empty()) throw runtime_error("expected JSON path separator");
            auto key = path.substr(0, path.find_first_of(".[]"));
            if (key.empty()) throw runtime_error("expected JSON path key");
            result.push_back({Step::key, key});
            path.remove_prefix(key.size());
        }
    }
    return result;
}

// Keep only the path prefix and the current array index for nonmatching
// containers. YAJL generates JSON only for selected subtrees.
class Scanner {
    struct Frame {
        bool matched, array;
        bool key = false;
        int index = 0;
    };
    std::vector<Step> path;
    std::vector<Frame> stack;
    std::unique_ptr<yajl_gen_t, decltype(&yajl_gen_free)> gen{nullptr, yajl_gen_free};
    Json results = Json::array();
    size_t limit, bytes = 0, nodes = 0;
    bool truncated = false, many = false;
    const char* error = "invalid JSON";

    View input;
    yajl_handle parser = nullptr;
    detail::LayoutCache selected, ignored;
    bool accelerate = true, first = false;
    static constexpr size_t max_depth = 96;

    bool matches() {
        if (stack.empty()) return true;
        auto& parent = stack.back();
        if (!parent.matched || stack.size() > path.size()) return false;
        if (!parent.array) return parent.key;
        int index = parent.index++;
        int wanted = path[stack.size()-1].index;
        return wanted == Step::wildcard || index == wanted;
    }

    bool start(bool matched) {
        if (!matched || stack.size() != path.size()) return true;
        if (truncated) return true;
        if (!many && !results.empty()) {
            error = "ambiguous JSON path";
            return false;
        }
        gen.reset(yajl_gen_alloc(nullptr));
        return gen != nullptr;
    }

    bool emit() {
        Bytes data;
        size_t n;
        if (yajl_gen_get_buf(gen.get(), &data, &n) != yajl_gen_status_ok) return false;
        auto ok = append(data, n);
        gen.reset();
        return ok;
    }

    bool append(Bytes data, size_t n) {
        auto item = Json::parse(data, data+n, nullptr, false);
        if (item.is_discarded()) return false;
        results.push_back(std::move(item));
        bytes += n + 1;
        truncated = bytes > limit;
        // An explicit first-match query may cancel after the full selected
        // value has passed YAJL and type conversion, even inside a larger object.
        return !first;
    }

    int key(Bytes value, size_t length) {
        if (gen) return yajl_gen_string(gen.get(), value, length) == yajl_gen_status_ok;
        if (stack.size() <= path.size()) {
            const auto& step = path[stack.size()-1];
            stack.back().key = step.index == Step::key &&
                step.name == View(reinterpret_cast<const char*>(value), length);
        }
        return 1;
    }

    // Called only inside a YAJL open callback. Advance to the matching
    // close only after validation. YAJL still handles the parent, array
    // positions, trailing bytes and every unsupported/partial container.
    int project(bool array, const View* key) {
        const size_t from = yajl_get_bytes_consumed(parser);
        if (!from || from >= input.size()) return 1;
        View value;
        auto& layouts = key ? selected : ignored;
        auto n = layouts.scan(input.substr(from), stack.size(), int(max_depth - stack.size()),
                              array, key, value);
        if (!n || !vif_yajl_advance(parser, input.data(), input.size(), from, from+n-1, array)) return 1;
        if (!value.data() || truncated) return 1;
        if (++nodes > 150000) { error = "select a smaller JSON subtree"; return 0; }
        // The cursor excludes the quotes from unescaped strings. Restore
        // them for exactly the same type conversion and byte charge as YAJL.
        if (value.data()[-1] == '"') value = View(value.data()-1, value.size()+2);
        return append(reinterpret_cast<Bytes>(value.data()), value.size());
    }

    int open(bool array) {
        if (stack.size() == max_depth) { error = "JSON nesting too deep"; return 0; }
        bool match = matches();
        if (!start(match)) return 0;
        bool skip = !match && !stack.empty() && stack.back().matched;
        stack.push_back({match, array});
        if (!gen) {
            if (!accelerate) return 1;
            if (skip) return project(array, nullptr);
            // Repeated matches on a non-wildcard path need YAJL's ambiguity check.
            if (match && !array && stack.size() == path.size() && path.back().index == Step::key &&
                (many || results.empty())) return project(false, &path.back().name);
            return 1;
        }
        if (++nodes > 150000) { error = "select a smaller JSON subtree"; return 0; }
        return (array ? yajl_gen_array_open(gen.get()) : yajl_gen_map_open(gen.get())) == yajl_gen_status_ok;
    }

    int close() {
        bool array = stack.back().array;
        stack.pop_back();
        if (!gen) return 1;
        if ((array ? yajl_gen_array_close(gen.get()) : yajl_gen_map_close(gen.get())) != yajl_gen_status_ok)
            return 0;
        return stack.size() != path.size() || emit();
    }

    template<typename Generate> int scalar(Generate generate) {
        if (!start(matches())) return 0;
        if (!gen) return 1;
        if (++nodes > 150000) { error = "select a smaller JSON subtree"; return 0; }
        if (generate(gen.get()) != yajl_gen_status_ok) return 0;
        return stack.size() != path.size() || emit();
    }

    static Scanner& self(void* context) { return *static_cast<Scanner*>(context); }
    static const yajl_callbacks callbacks;

public:
    Scanner(View query, size_t budget, bool stop) : path(parse_path(query)), limit(budget), first(stop) {
        if (const char* engine = request::env("VIF_JSON_ENGINE")) accelerate = View(engine) != "yajl";
        for (auto& step : path) many |= step.index == Step::wildcard;
        // A speculative container scan can read past the requested value.
        if (first) {
            if (many || path.empty()) throw runtime_error("first_match needs an exact JSON path");
            accelerate = false;
        }
    }
    Projection scan(View body) {
        std::unique_ptr<yajl_handle_t, decltype(&yajl_free)> owner(
            yajl_alloc(&callbacks, nullptr, this), yajl_free);
        parser = owner.get();
        input = body;
        if (!parser) throw runtime_error(error);
        auto status = yajl_parse(parser, reinterpret_cast<Bytes>(body.data()), body.size());
        if (first && status == yajl_status_client_canceled && !results.empty())
            return {std::move(results.front())};
        // Never finish a partial number by injecting a synthetic EOF. An
        // exact nested value must be complete before the parent can close.
        if (status != yajl_status_ok || yajl_complete_parse(parser) != yajl_status_ok)
            throw runtime_error(error);
        if (!many && results.empty()) throw runtime_error("JSON path not found");
        if (many) return {std::move(results), truncated};
        return {std::move(results.front())};
    }
};

const yajl_callbacks Scanner::callbacks = {
    [](void* p) { return self(p).scalar(yajl_gen_null); },
    [](void* p, int b) { return self(p).scalar([=](auto g) { return yajl_gen_bool(g, b); }); },
    nullptr, nullptr,
    [](void* p, const char* v, size_t n) {
        return self(p).scalar([=](auto g) { return yajl_gen_number(g, v, n); });
    },
    [](void* p, Bytes v, size_t n) {
        return self(p).scalar([=](auto g) { return yajl_gen_string(g, v, n); });
    },
    [](void* p) { return self(p).open(false); },
    [](void* p, Bytes v, size_t n) { return self(p).key(v, n); },
    [](void* p) { return self(p).close(); },
    [](void* p) { return self(p).open(true); },
    [](void* p) { return self(p).close(); }
};
} // namespace

Projection project_json(View body, View path, size_t limit, bool first) {
    return Scanner(path, limit, first).scan(body);
}
} // namespace vif::web
