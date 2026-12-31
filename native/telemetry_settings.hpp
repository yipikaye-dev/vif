#pragma once
#include "request.hpp"
#include "../vif.hpp"

namespace vif::telemetry {
struct Config {
    std::string key,host,label,home,mode="heartbeat";
    bool automatic=false;
    const char* reason="no_key";
    bool ready() const { return reason==nullptr; }
};
// Never guesses consent from a project file or from the daemon's parent.
Config config() noexcept;
void configure(int argc,char** argv);
} // namespace vif::telemetry
