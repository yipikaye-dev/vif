#pragma once
#include "auto_report.hpp"
#include <cstdint>
#include <vector>
#include <string_view>
namespace vif {
struct ProxyMetrics;
namespace telemetry {
bool enabled() noexcept;
// Pin the caller's consent before fetching a release. A changed configuration
// or an empty revision suppresses the completion event.
std::string update_revision() noexcept;
void updated(std::string_view revision, std::string_view version, std::string_view build,
             bool automatic) noexcept;
void cli(std::string_view command, int64_t us, uint64_t input, uint64_t output,
         int code, const char* error) noexcept;
void proxy(std::string_view upstream, const ProxyMetrics& m, uint64_t raw,
           uint64_t out, uint64_t pruned_tools, std::string_view shaper, bool held,
           uint64_t secrets, uint64_t recalls) noexcept;
int command(int argc,char** argv);
void enqueue_report(reports::Failure failure);
reports::Result deliver_report(reports::Failure failure);
Json preview_report(reports::Failure failure);
int receive(int argc,char** argv) noexcept;
std::vector<char*> child_environment(char** env);
} // namespace telemetry
} // namespace vif
