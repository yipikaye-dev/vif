#pragma once
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

namespace vif {
// No sampling or footers. Empty means the caller should keep the original.
std::string compact_json_output(std::string_view raw, bool whitespace_only = false);
std::string compact_poll_output(std::string_view raw);
std::string compact_ax_output(std::string_view raw);

// Deterministic, UTF-8-safe body. The caller reserves room for the blob link.
// Keywords are literal ASCII-lowercased identifiers from the first observation.
// For MCP results already within the ceiling, remove redundant JSON only.
// A separate ceiling may admit a complete stack-folded result without sampling.
std::string prune_output(std::string_view raw, std::size_t max_bytes,
                         const std::vector<std::string>& keywords = {}, bool preserve_json = false,
                         std::size_t folded_ceiling = 0);
} // namespace vif
