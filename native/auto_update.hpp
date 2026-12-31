#pragma once
#include "../vif.hpp"
#include "service.hpp"
#include <functional>

namespace vif::update {
// Independent of the CLI and scheduling policy. Both paths use the same
// transport, SemVer comparison, validation and transactional installer.
void validate_url(const std::string& url);
bool newer_than_current(const std::string& version);
struct Outcome {
    std::string latest;
    const char* result="check_failed";
    ProxyRestart proxy;
    std::string proxy_build;
};
void apply_background(const std::string& url,Outcome& outcome,const std::function<bool()>& authorized,
                      const std::string& home,bool retry_deferred);

namespace automatic {
inline constexpr auto default_url="https://vif.yipikaye.dev/releases/latest.json";
Json status();
bool needs_proxy_check(const Json& last);
void remember_proxy(const Outcome& outcome) noexcept;
void configure(bool enabled, const std::string& url);
void schedule() noexcept;
void worker() noexcept;
} // namespace automatic
} // namespace vif::update
