#pragma once
#include <cstdlib>
#include <filesystem>
#include <sstream>
#include <iostream>
#include <string>
#include <string_view>
#include <vector>

namespace vif::request {
// A daemon handles several clients at once. Never chdir, dup2 stdio or
// mutate process-wide environment variables on behalf of a client.
struct Context {
    int socket;
    bool tty;
    std::filesystem::path cwd;
    std::vector<std::pair<std::string_view,const char*>> env;
    std::string cache, output, errors;
    std::ostringstream stream;
};
inline thread_local Context* active = nullptr;
inline std::ostream& out() { return active ? active->stream : std::cout; }
inline const char* env(const char* key) {
    if (!active) return std::getenv(key);
    if (!active->cache.empty() && std::string_view(key)=="VIF_WEB_CACHE") return active->cache.c_str();
    for (const auto& [name,value] : active->env) if (name==key) return value;
    return nullptr;
}
inline std::filesystem::path cwd() {
    return active ? active->cwd : std::filesystem::current_path();
}
inline std::filesystem::path absolute(const std::filesystem::path& path) {
    return path.is_absolute() ? path : cwd()/path;
}
std::string input(size_t limit);
int daemon_cli(int argc, char** argv);
int serve(int (*dispatch)(int, char**));
} // namespace vif::request
