#pragma once
#include <cstddef>
#include <chrono>
#include <filesystem>
#include <nlohmann/json.hpp>

namespace vif {
using Json = nlohmann::json;
struct Metrics {
    std::size_t input_bytes = 0;
    bool cache_hit = false, truncated = false;
    const char* error_kind = nullptr;
};
struct Budget {
    // Effective serialized tool-text allowance. Convert the estimate once,
    // before distributing any bytes across URLs or subqueries.
    std::size_t max_bytes;
    Metrics* metrics = nullptr;
};

Json code_schema();
Json code_pack(const Json& args, const std::filesystem::path& root, Budget budget);
std::string code_text(const Json& args, const std::filesystem::path& root, Budget budget, bool headers, bool json);
Json code_query(const Json& args, const std::filesystem::path& root, Budget budget,
                std::chrono::steady_clock::time_point deadline = std::chrono::steady_clock::time_point::max());
Json web_schema();
Json web_query(const Json& args, Budget budget);
}
