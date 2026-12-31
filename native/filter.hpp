#pragma once
#include <string>
#include <vector>

namespace vif {
// Empty for commands which should retain their original I/O and invocation.
std::string filter_kind(const std::vector<std::string>& args);
int filter_cli(int argc, char** argv);
}
