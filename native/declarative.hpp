#pragma once

#include <cstddef>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace vif::declarative {
struct Replacement {
    std::string pattern, with;
};
struct Rule {
    std::string name;
    std::vector<std::string> match;
    bool read_only = false, strip_ansi = true, dedup = false;
    std::string on_error = "keep";
    std::vector<std::string> strip, keep;
    std::vector<Replacement> replace;
    size_t keep_head = 0, keep_tail = 0, max_bytes = 8192;
};
Rule parse(std::string_view source);

class Engine {
    struct Impl;
    std::shared_ptr<Impl> impl;

  public:
    explicit Engine(const Rule &);
    std::string apply(std::string_view raw, int exit_code) const;
};
} // namespace vif::declarative
