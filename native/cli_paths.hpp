#pragma once
#include "../vif.hpp"
#include <algorithm>
#include <stdexcept>
#include <string>

namespace vif::cli {

// CLI convenience only. Remove a verified project prefix, leaving the actual
// traversal to Workspace's descriptor-relative, non-following opens. Resolving
// the input with canonical() first would hide symlinks inside the project.
inline void normalize_paths(Json& args, const std::filesystem::path& canonical_root,
                            const std::filesystem::path& requested_root) {
    namespace fs = std::filesystem;
    const auto has_parent = [](const fs::path& p) {
        return std::find(p.begin(), p.end(), "..") != p.end();
    };
    const auto normalize = [&](Json& value, bool in_batch) {
        if (!value.is_string()) return;
        auto& text = value.get_ref<std::string&>();
        if (text.empty() || text.front() != '/') return;
        if (text.size() <= 4096 && text.find('\0') == std::string::npos) {
            const fs::path input(text);
            if (!has_parent(input)) {
                const auto path = input.lexically_normal();
                const auto strip = [&](const fs::path& root) {
                    auto suffix = path.lexically_relative(root);
                    if (suffix.empty() || suffix == "." || *suffix.begin() == "..") return false;
                    text = suffix.native();
                    return true;
                };
                if (strip(canonical_root)) return;
                // The configured root may use an alias such as /tmp on macOS.
                if (requested_root != canonical_root && !has_parent(requested_root) &&
                    strip(fs::absolute(requested_root).lexically_normal())) return;
#ifdef __APPLE__
                // getcwd() returns /private/var/... even if the caller used
                // $TMPDIR=/var/... . Recognize only these system aliases.
                for (const auto& alias : {"/var", "/tmp"}) {
                    const auto physical = std::string("/private") + alias;
                    if (canonical_root.native().find(physical + "/") != 0) continue;
                    std::error_code ec;
                    if (fs::equivalent(alias, physical, ec) &&
                        strip(fs::path(alias) / canonical_root.lexically_relative(physical))) return;
                }
#endif
            }
        }
        // Workspace rejects the unchanged absolute path in a batch, keeping
        // the error local to that subquery and retaining its siblings.
        if (!in_batch) throw std::invalid_argument("Expected a path inside the configured root without '..'");
    };
    const auto visit = [&](Json& query, bool in_batch) {
        if (auto it = query.find("paths"); it != query.end() && it->is_array())
            for (auto& path : *it) normalize(path, in_batch);
        if (auto it = query.find("ranges"); it != query.end() && it->is_array())
            for (auto& range : *it)
                if (auto path = range.find("path"); path != range.end()) normalize(*path, in_batch);
    };
    visit(args, false);
    if (auto it = args.find("queries"); it != args.end() && it->is_array())
        for (auto& query : *it) visit(query, true);
}

} // namespace vif::cli
