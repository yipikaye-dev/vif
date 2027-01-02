#pragma once
#include "../vif.hpp"
#include <cstdint>
#include <optional>

namespace vif::telemetry {
struct Config;

// Additive measurements and the last observed command time only.
struct HeartbeatDelta {
    uint64_t cli_calls=0, proxy_calls=0, saved_bytes=0;
    uint64_t shaped=0, shaped_tokens=0, held=0, held_tokens=0;
    uint64_t measured_at_ms=0; // Last offline command, potentially much earlier than host reporting.
    void add(bool proxy, uint64_t input, uint64_t output, uint64_t schema_savings,
             std::optional<uint64_t> output_tokens, bool holdout);
};
Json heartbeat_summary(const HeartbeatDelta& delta);
uint32_t heartbeat_interval_seconds() noexcept;
std::string last_heartbeat_utc() noexcept;
// A separate, explicitly authorized timer can also claim the queue. It
// never changes the interval used by an installation's first activity.
void set_background(const Config&, std::string_view revision, bool enabled);
bool background_enabled(const Config&, std::string_view revision) noexcept;
void observe_codex_hook(const Config&, std::string_view revision) noexcept;
struct BackgroundClaim {
    Json summary;
    HeartbeatDelta counters;
    uint64_t claimed_at=0, activity_at=0;
};
std::optional<BackgroundClaim> claim_background(const Config&, std::string_view revision);
bool restore_unconnected(const BackgroundClaim&, const Config&, std::string_view revision);

std::optional<Json> claim_heartbeat(HeartbeatDelta delta, const Config& config,
                                    std::string_view revision) noexcept;
}
