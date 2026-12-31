#pragma once
#include "../vif.hpp"
#include <string>

namespace vif::telemetry {
std::string last_heartbeat_utc() noexcept;
// Reserve before sending. A failed or stalled delivery still consumes the day.
bool claim_heartbeat() noexcept;
Json heartbeat_properties();
}
