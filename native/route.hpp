#pragma once
#include <string>
namespace vif {
std::string route_hook_command(const std::string& executable, const std::string& format);
int route_cli(int argc, char** argv);
}
