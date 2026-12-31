#pragma once
#include "../vif.hpp"
#include <string>
#include <string_view>

namespace vif::telemetry {
std::string config_path();
Json read_config();
void update_config(const Json& changes, void (*validate)(const Json&));

// Shared by the config and daily heartbeat stores. The caller owns the
// directory fd (-1 for a missing read-only store) and holds its lock until close.
int open_store(std::string path, bool create);
void lock_store(int dir, bool writing);
std::string read_private(int dir, const char* filename, size_t max_size);
void publish_private(int dir, const char* filename, std::string_view bytes);
} // namespace vif::telemetry
