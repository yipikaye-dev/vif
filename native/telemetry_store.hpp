#pragma once
#include "../vif.hpp"
#include <string>
#include <string_view>

namespace vif::telemetry {
std::string config_path();
Json read_config();
void update_config(const Json& changes, void (*validate)(const Json&));

// Shared by the config and heartbeat stores. The caller owns the
// directory fd (-1 for a missing read-only store). Lock a stable fd for writes.
int open_store(std::string path, bool create);
void lock_store(int fd, bool writing, unsigned retries=200);
std::string read_private(int dir, const char* filename, size_t max_size);
enum class Durability { persistent, temporary };
void publish_private(int dir, const char* filename, std::string_view bytes,
                     Durability durability=Durability::persistent);
} // namespace vif::telemetry
