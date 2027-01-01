#pragma once
#include "heartbeat.hpp"

namespace vif::telemetry {
int codex_session(char** args,const Config& cfg,std::string_view revision,HeartbeatDelta& delta);
void record_codex(const char* path,const Config& cfg,std::string_view revision,uint64_t input,uint64_t output);
bool codex_hooks_enabled(const Config& cfg);
void record_codex_tool(const Config& cfg,std::string_view revision,uint64_t input,uint64_t output);
HeartbeatDelta codex_hook(const Config& cfg,std::string_view revision);
}
