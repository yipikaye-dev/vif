#pragma once
#include "../vif.hpp"
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <vector>

namespace vif {
struct ProxyMetrics {
    std::optional<double> ttft_ms, stream_ms, cost;
    std::optional<uint64_t> input_tokens, cached_tokens, output_tokens;
    int curl_code = 0, retry_curl_code = 0;
    uint64_t post_bytes = 0;
    int http_status = 0; // Only an observed final upstream status, never a local fallback.
    const char* error_kind = nullptr; // Fixed categories, never provider text.
    bool ok = true;
};
using ProxyFinish = std::function<void(const ProxyMetrics&)>;

// The transform receives the API route (without query parameters) and body.
// Calls are serialized. HTTP transfers, including streamed responses, are not.
// A non-empty finish callback opts into per-transfer metrics and may run
// concurrently with other requests. It receives no headers or content.
using ProxyTransform = std::function<std::string(const std::string&, const std::string&,
                                                 const std::vector<std::string>&, const std::string&, ProxyFinish&)>;
// Idle maintenance is serialized with transformations, never with SSE streams.
int serve_proxy(const std::string& listen, const std::string& upstream, const ProxyTransform& transform,
                const Json& health, unsigned drain_ms, const std::function<void()>& maintenance, char** argv);
}
