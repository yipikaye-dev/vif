#pragma once
#include <string>
#include <string_view>
#include <filesystem>
#include <vector>

namespace vif {
std::vector<std::filesystem::path> blob_directories();
int blob_cli(int argc,char** argv);
std::string blob_search(std::string_view data,const std::string& pattern,size_t limit);
}
