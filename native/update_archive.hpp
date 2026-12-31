#pragma once
#include <filesystem>
#include <string>

namespace vif::update {
// Validate the entire release, then create only vif and vifd in a private staging directory.
void extract(const std::filesystem::path& archive, const std::filesystem::path& staging,
             const std::string& package);
} // namespace vif::update
