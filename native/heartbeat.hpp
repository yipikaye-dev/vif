#pragma once
#include "../vif.hpp"
#include <cstdint>
#include <optional>

namespace vif::telemetry {
struct Config;

// Only additive measurements cross the worker/checkpoint boundary.
struct HeartbeatDelta {
    uint64_t cli_calls=0, proxy_calls=0, saved_bytes=0;
    uint64_t shaped=0, shaped_tokens=0, held=0, held_tokens=0;
    void add(bool proxy, uint64_t input, uint64_t output, uint64_t schema_savings,
             std::optional<uint64_t> output_tokens, bool holdout);
};
Json heartbeat_summary(const HeartbeatDelta& delta);
uint32_t heartbeat_interval_seconds() noexcept;
std::string last_heartbeat_utc() noexcept;
// Returns no payload until fresh activity arrives after the interval.
std::optional<Json> claim_heartbeat(HeartbeatDelta delta, const Config& config,
                                    std::string_view revision) noexcept;
}
