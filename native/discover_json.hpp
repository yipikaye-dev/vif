#pragma once
#include "../vif.hpp"
#include "file_checks.h"
#include <yajl/yajl_parse.h>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>

namespace vif::discover {

// Parse each entire record, but don't allocate a DOM for model reasoning,
// tool schemas, token accounting, images or other unrelated payloads. Keep
// complete argument objects: read fingerprints include offsets and ranges.
class SessionJson {
    using View = std::string_view;
    struct Frame {
        Json *object;
        Json *next;
        bool all;
        bool keep_all;
    };
    Frame stack[49];
    size_t depth = 0;
    Json root;

    Json *slot() {
        if (!depth) return &root;
        auto &f = stack[depth - 1];
        if (f.object && f.object->is_array()) return &f.object->emplace_back(nullptr);
        return f.next;
    }
    int enter(bool array) {
        if (depth >= 49) return 0;
        auto node = slot();
        if (node) *node = array ? Json::array() : Json::object();
        bool all = depth && stack[depth - 1].keep_all;
        stack[depth++] = {node, nullptr, all, all};
        return 1;
    }
    int key(View k) {
        if (depth > 48) return 0;
        auto &f = stack[depth - 1];
        if (!f.object) return 1;
        f.next = nullptr;
        f.keep_all = f.all || k == "arguments" || k == "input";
        if (f.keep_all || k == "type" || k == "cwd" ||
            (depth == 1 ? k == "timestamp" || k == "ts_ms" || k == "payload" || k == "message"
                        : k == "item" || k == "originator" || k == "role" || k == "call_id" || k == "id" ||
                              k == "callId" || k == "name" || k == "server" || k == "tool" || k == "result" ||
                              k == "cmd" || k == "command" || k == "workdir" || k == "tool_use_id" ||
                              k == "exit_code" || k == "exitCode" || k == "is_error" || k == "isError" ||
                              k == "status" || k == "aggregated_output" || k == "aggregatedOutput" ||
                              k == "stdout" || k == "stderr" || k == "content" || k == "output" || k == "text"))
            f.next = &(*f.object)[std::string(k)];
        return 1;
    }
    template <class Value> int put(Value value) {
        if (depth > 48) return 0;
        if (auto dest = slot()) *dest = value;
        return 1;
    }
    using Self = SessionJson;

  public:
    Json read(View bytes) {
        // YAJL accepts overlong UTF-8 and may repair unpaired UTF-16 escapes.
        // Validate bytes strictly and delegate surrogate pairs to the original
        // parser so even malformed *unselected* fields count as skipped.
        if (!vif_valid_text(bytes.data(), bytes.size(), 0)) return {};
        for (auto i = bytes.find("\\u"); i != View::npos; i = bytes.find("\\u", i + 2))
            if (i + 3 < bytes.size() && (bytes[i + 2] == 'd' || bytes[i + 2] == 'D') && bytes[i + 3] >= '8')
                return {};
        static const yajl_callbacks callbacks{
            [](void *ctx) { return static_cast<Self *>(ctx)->put(nullptr); },
            [](void *ctx, int b) { return static_cast<Self *>(ctx)->put(bool(b)); },
            [](void *ctx, long long n) {
                auto &s = *static_cast<Self *>(ctx);
                return n < 0 ? s.put(n) : s.put(uint64_t(n));
            },
            [](void *ctx, double n) { return static_cast<Self *>(ctx)->put(n); },
            nullptr,
            [](void *ctx, const unsigned char *p, size_t n) {
                return static_cast<Self *>(ctx)->put(View(reinterpret_cast<const char *>(p), n));
            },
            [](void *ctx) { return static_cast<Self *>(ctx)->enter(false); },
            [](void *ctx, const unsigned char *p, size_t n) {
                return static_cast<Self *>(ctx)->key(View(reinterpret_cast<const char *>(p), n));
            },
            [](void *ctx) {
                --static_cast<Self *>(ctx)->depth;
                return 1;
            },
            [](void *ctx) { return static_cast<Self *>(ctx)->enter(true); },
            [](void *ctx) {
                --static_cast<Self *>(ctx)->depth;
                return 1;
            }};
        auto parser = yajl_alloc(&callbacks, nullptr, this);
        if (!parser) return {};
        std::unique_ptr<yajl_handle_t, decltype(&yajl_free)> cleanup(parser, &yajl_free);
        yajl_config(parser, yajl_dont_validate_strings, 1);
        if (yajl_parse(parser, reinterpret_cast<const unsigned char *>(bytes.data()), bytes.size()) !=
                yajl_status_ok ||
            yajl_complete_parse(parser) != yajl_status_ok)
            return {};
        return std::move(root);
    }
};
} // namespace vif::discover
