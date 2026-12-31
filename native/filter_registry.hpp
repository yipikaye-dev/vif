#pragma once
#include "declarative.hpp"
#include <optional>

namespace vif::declarative {
using Args = std::vector<std::string>;
using View = std::string_view;
struct Selection {
    std::string name;
    Engine engine;
};
struct Result {
    std::string bytes;
    int status;
};

// --test exercises the same exit status and size gate as the live filter.
Result evaluate(const Engine &engine, View raw, int status);
Args native_names();
int list(bool json);
int test(const std::string &path);
bool routable(const Args &args);
std::optional<Selection> select(const Args &args, View kind, const std::string &file, bool routed);
} // namespace vif::declarative
