#pragma once
#include "../vif.hpp"
namespace vif {
// Only whitelisted fields from a loopback Vif health check. Empty on failure.
Json proxy_health(unsigned port);
int wrap_cli(int argc, char** argv);
}
