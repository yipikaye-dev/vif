#pragma once
#include <filesystem>
#include <string>

namespace vif {
int service_cli(int argc, char** argv);
bool managed_proxy_service(const std::filesystem::path& install_dir, unsigned port) noexcept;
struct ProxyRestart {
    std::string result = "none";
    unsigned matched = 0, deferred = 0;
};
ProxyRestart restart_updated_proxies(const std::filesystem::path& install_dir, const std::string& target_build,
                                     const std::string& home) noexcept;
}
