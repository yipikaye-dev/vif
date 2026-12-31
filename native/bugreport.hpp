#pragma once
#include "../vif.hpp"
#include <string>

namespace vif {
// The full body is local only. Only summary may enter an automatic event.
struct AutoSnapshot {
    std::string body;
    Json summary;
};
AutoSnapshot auto_snapshot(const Json& trigger);
int bugreport(int argc, char** argv);
}
