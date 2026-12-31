#pragma once
#include "../vif.hpp"
#include <functional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace vif::web {
using View = std::string_view;
using std::string;
using std::runtime_error;

// Each projection gets its share of the response budget. The transport checks
// the exact encoded size again after adding metadata and escaping strings.
struct Projection {
    Json data;
    bool truncated = false;
    bool needs_browser = false;
    std::vector<size_t> plain_headings{};
    const char* extracted_from = nullptr;
};

string resolve_url(const string& base, View relative);
using LinkVisitor = std::function<bool(const string&)>;
Projection html(View body, const string& base, View format, View selector, size_t limit,
                bool filtered, bool include_chrome, const LinkVisitor& visit = {}, bool first = false);
Projection project_json(View body, View path, size_t limit, bool first = false);
bool closed_html_id(View body, View selector);
bool stable_html_prefix(View body, const string& base, View format, size_t limit);
Projection csv(View body, const Json& columns, size_t limit);
Projection pdf(View body, size_t limit);
} // namespace vif::web
