#pragma once
#include <map>
#include <string>
#include <string_view>
#include <vector>

namespace vif {
int shield_cli(int argc,char** argv);
namespace shield {
inline constexpr const char* categories[]={"AWS","GITHUB","OPENAI","ANTHROPIC","STRIPE","SLACK",
                                           "PEM","BEARER","DATABASE","ASSIGNMENT","CREDENTIAL"};
using Counts=std::map<std::string,size_t>;

// Owned by a single authenticated history checkpoint. Never serialize this
// dictionary or retain the original credential as a map key.
class Session {
    struct Alias {const char* category; std::string token; size_t order;};
    std::map<std::string,Alias> placeholders;
    Counts next;
public:
    size_t checkpoint() const {return placeholders.size();}
    void rewind(size_t checkpoint);
    // Empty means unchanged. Counts are per scan, not lifetime cardinalities.
    std::string mask(std::string_view text,std::string_view field,Counts& counts,
                     const std::vector<std::string>& auth={});
};
} // namespace shield
} // namespace vif
