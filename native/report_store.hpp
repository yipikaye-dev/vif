#pragma once
#include <cstdint>
#include <string>
#include <string_view>

namespace vif::reports {
struct State { uint64_t sent=0, suppressed=0; };
struct Ticket { bool accepted=false; uint64_t duplicates=0; const char* reason="storage_unavailable"; };

std::string directory() noexcept;
State status() noexcept;
// All operations run in the reporting helper, outside the CLI/proxy request.
// A granted ticket consumes the allowance even if capture later fails.
Ticket reserve(std::string_view signature) noexcept;
bool save(std::string_view json) noexcept;
void delivered() noexcept;
}
