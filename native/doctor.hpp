#pragma once
#include "../vif.hpp"

namespace vif {
// Inspect only the route hook, without running daemon or provider probes.
bool route_hook_installed(bool codex);
// Fixed labels only. Presence does not establish Codex trust or execution.
std::string codex_telemetry_hooks();
// Inspect the image headers without executing a candidate update.
std::string executable_arch(const std::filesystem::path& binary);
bool release_pair_matches(const std::filesystem::path& directory, const std::string& version, const std::string& build);
bool supports_proxy_handover(const std::filesystem::path& directory);
Json doctor_report();
int doctor_cli(int argc, char** argv);
}
