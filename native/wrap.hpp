#pragma once
#include "../vif.hpp"
#include <map>
namespace vif {
// Only whitelisted fields from a loopback Vif health check. Empty on failure.
Json proxy_health(unsigned port);
int wrap_cli(int argc, char** argv);
int launch_agent(std::string command,char** args,const std::map<std::string,std::string>& env);
}
