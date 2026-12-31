#pragma once
#include "proxy_http.hpp"
#include <yajl/yajl_parse.h>
#include <algorithm>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <memory>
#include <string_view>

namespace vif::proxy {

// Passive observer for one transfer. The client receives every chunk before
// inspection. YAJL sees data fragments as they arrive, never a joined stream.
// Only numeric fields from a complete, valid provider envelope are committed.
class UsageTap {
    using View = std::string_view;
    using Clock = std::chrono::steady_clock;
    using Time = Clock::time_point;
    static constexpr uint64_t max_exact = 9007199254740991ULL;
    // Bound even an unterminated string in YAJL's partial-token storage.
    static constexpr size_t event_limit = 8 * 1024 * 1024;

    struct Counts {
        ProxyMetrics sample;
        std::optional<uint64_t> read, created;
        void merge(const Counts& other) {
            sample.ok = sample.ok && other.sample.ok;
            if (other.sample.input_tokens) sample.input_tokens = other.sample.input_tokens;
            if (other.sample.cached_tokens) sample.cached_tokens = other.sample.cached_tokens;
            if (other.sample.output_tokens) sample.output_tokens = other.sample.output_tokens;
            if (other.sample.cost) sample.cost = other.sample.cost;
            if (other.read) read = other.read;
            if (other.created) created = other.created;
        }
    } totals, event;

    // Only these paths can contain provider usage. For example, a model's
    // tool arguments or choices[].message.usage are never trusted as counters.
    enum Field { ignore, root, envelope, usage, details, input, cached, output, cost, read, created,
                 event_type, provider_error };
    Field scope[4]{}, field = ignore;
    size_t depth = 0;
    static int enter(void* p, bool object) {
        auto& t = *static_cast<UsageTap*>(p);
        if (t.depth >= 96) return 0;
        if (object && t.field == provider_error) t.event.sample.ok = false;
        if (t.depth < 4) t.scope[t.depth] = object ? (t.depth ? t.field : root) : ignore;
        ++t.depth;
        t.field = ignore;
        return 1;
    }
    static int leave(void* p) {
        auto& t = *static_cast<UsageTap*>(p);
        --t.depth;
        t.field = ignore;
        return 1;
    }
    static int key(void* p, const unsigned char* data, size_t len) {
        auto& t = *static_cast<UsageTap*>(p);
        const View name(reinterpret_cast<const char*>(data),len);
        auto parent = t.depth > 4 ? ignore : t.scope[t.depth - 1];
        auto& f = t.field;
        f = ignore;
        if (parent == root && name == "type") f = event_type;
        if ((parent == root || parent == envelope) && name == "error") f = provider_error;
        if (parent == root && (name == "response" || name == "message")) f = envelope;
        if ((parent == root || parent == envelope) && name == "usage") f = usage;
        if (parent == usage) {
            // Some gateways include both schemas. Prefer the Responses
            // counters within one event, even when a Chat alias follows.
            const auto& s = t.event.sample;
            if (name == "input_tokens" || (name == "prompt_tokens" && !s.input_tokens)) f = input;
            if (name == "output_tokens" || (name == "completion_tokens" && !s.output_tokens)) f = output;
            if (name == "input_tokens_details" || (name == "prompt_tokens_details" && !s.cached_tokens)) f = details;
            if (name == "cache_read_input_tokens") f = read;
            if (name == "cache_creation_input_tokens") f = created;
            if (name == "cost" || name == "total_cost") f = cost;
        }
        if (name == "cached_tokens" && (parent == details || (parent == usage && !t.event.sample.cached_tokens))) f = cached;
        return 1;
    }
    // Providers can fail after a 200 stream has already started.
    static int text(void* p, const unsigned char* data, size_t len) {
        auto& t = *static_cast<UsageTap*>(p);
        if (t.field == event_type) {
            const View type(reinterpret_cast<const char*>(data),len);
            if (type == "error" || type == "response.failed") t.event.sample.ok = false;
        }
        return 1;
    }
    static int numeric(void* p, const char* data, size_t len) {
        auto& t = *static_cast<UsageTap*>(p);
        if (t.field == cost && len < 64) {
            char text[64]{};
            std::copy_n(data,len,text);
            char* end;
            const double value = std::strtod(text,&end);
            if (end == text + len && value >= 0 && value <= max_exact && std::isfinite(value))
                t.event.sample.cost = value;
        } else if (t.field != ignore && len <= 16) {
            uint64_t value;
            auto n = std::from_chars(data,data + len,value);
            if (n.ec != std::errc{} || n.ptr != data + len || value > max_exact) return 1;
            switch (t.field) {
                case input: t.event.sample.input_tokens = value; break;
                case cached: t.event.sample.cached_tokens = value; break;
                case output: t.event.sample.output_tokens = value; break;
                case read: t.event.read = value; break;
                case created: t.event.created = value; break;
                default: break;
            }
        }
        return 1;
    }
    static constexpr yajl_callbacks callbacks{
        nullptr,nullptr,nullptr,nullptr,numeric,text,
        [](void* p){return enter(p,true);},key,leave,
        [](void* p){return enter(p,false);},leave
    };

    std::unique_ptr<yajl_handle_t, decltype(&yajl_free)> parser{nullptr,yajl_free};
    size_t bytes = 0;
    bool invalid = false;
    void feed(View s) {
        if (invalid || s.empty()) return;
        if (s.size() > event_limit - bytes) {
            parser.reset();
            invalid = true;
            return;
        }
        bytes += s.size();
        if (!parser) parser.reset(yajl_alloc(&callbacks,nullptr,this));
        if (!parser || yajl_parse(parser.get(),reinterpret_cast<const unsigned char*>(s.data()),s.size()) != yajl_status_ok)
            invalid = true;
    }
    void commit() {
        if (!invalid && parser && yajl_complete_parse(parser.get()) == yajl_status_ok)
            totals.merge(event);
        parser.reset();
        event = {};
        invalid = false;
        bytes = depth = 0;
        field = ignore;
    }

    Time start{};
    double elapsed(Time now) const {
        return std::chrono::duration<double,std::milli>(now-start).count();
    }
    // A line prefix can straddle any number of HTTP callbacks. Ignore SSE
    // comments, event names, IDs and retries, including pre-token keepalives.
    size_t prefix = 0;
    bool after_cr = false;
    void line(View s, Time now) {
        constexpr View data = "data:";
        if (prefix == View::npos) return;
        while (!s.empty() && prefix < data.size()) {
            if (s.front() != data[prefix]) { prefix = View::npos; return; }
            ++prefix;
            s.remove_prefix(1);
            if (prefix == data.size() && bytes) feed("\n");
        }
        if (s.empty()) return;
        if (!totals.sample.ttft_ms && s.find_first_not_of(" \t") != View::npos)
            totals.sample.ttft_ms = elapsed(now);
        feed(s);
    }

public:
    bool sse = false, json = false;
    void begin(Time now) { start = now; }
    void observe(View s, Time now) {
        if (json) { feed(s); return; }
        if (!sse) return;
        while (!s.empty()) {
            if (after_cr && s.front() == '\n') s.remove_prefix(1);
            after_cr = false;
            if (s.empty()) break;
            auto n = s.find_first_of("\r\n");
            line(s.substr(0,n),now);
            if (n == View::npos) break;
            if (!prefix) commit();
            prefix = 0;
            after_cr = s[n] == '\r';
            s.remove_prefix(n+1);
        }
    }
    ProxyMetrics finish(Time now) {
        if (start == Time{}) return {};
        commit();
        auto m = totals.sample;
        m.stream_ms = elapsed(now);
        // Anthropic reports uncached input separately from cache reads and
        // writes. OpenAI's input count already includes its cached tokens.
        if (totals.read || totals.created) {
            m.cached_tokens = totals.read;
            if (m.input_tokens) {
                auto total = *m.input_tokens + totals.read.value_or(0) + totals.created.value_or(0);
                if (total <= max_exact) m.input_tokens = total;
                else m.input_tokens.reset();
            }
        }
        if (m.input_tokens && m.cached_tokens > m.input_tokens) m.cached_tokens.reset();
        return m;
    }
};
} // namespace vif::proxy
