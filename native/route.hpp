#pragma once
#include <string>
namespace vif {
std::string route_hook_command(const std::string& executable, const std::string& format);
std::string telemetry_hook_command(const std::string& executable);
int route_cli(int argc, char** argv);
}
