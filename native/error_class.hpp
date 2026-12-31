#pragma once
#include <initializer_list>
#include <string_view>

namespace vif {
// Both local reports and opt-in events use the same closed vocabulary. A
// diagnostic string, command argument or provider message is never a class.
inline const char* error_class(std::string_view value) {
    for (const char* name : {"none","exit","timeout","invalid_args","invalid_params","query","truncated",
                            "daemon_disconnect","command","output_limit","subquery","unknown_tool","web_url","proxy",
                            "client_abort","client_timeout","upstream_3xx","upstream_4xx","upstream_5xx",
                            "upstream_error","upstream_timeout","upstream_disconnect","upstream_network"})
        if (value == name) return name;
    return "unknown";
}
} // namespace vif
