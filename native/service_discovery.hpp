#pragma once
#include "../vif.hpp"

namespace vif::service {
// Priority when an installation owns multiple proxies. A deferred legacy
// upgrade must remain visible even if an idle companion restarted.
enum class Decision { none, current, handover, restarted, unverified, failed, deferred_active };

template <typename Job, typename Probe>
Decision notify(const Job& job, const std::string& target, Probe health) {
    auto response = health(job.port);
    if (!response.contains("active_streams")) return Decision::unverified;
    if (response["build_id"] == target) return Decision::current;
    if (response.contains("managed"))
        return response["managed"] == true ? Decision::handover : Decision::unverified;
    if (response["active_streams"] != 0) return Decision::deferred_active;
    // A legacy proxy has no idle watcher. Check the loaded service and
    // query again immediately before asking the manager for a graceful stop.
    if (!response["build_id"].is_string() || !job.loaded()) return Decision::unverified;
    auto latest = health(job.port);
    if (!latest.contains("active_streams") || latest.contains("managed") ||
        latest["build_id"] != response["build_id"]) return Decision::unverified;
    if (latest["active_streams"] != 0) return Decision::deferred_active;
    return job.restart() ? Decision::restarted : Decision::failed;
}

} // namespace vif::service
