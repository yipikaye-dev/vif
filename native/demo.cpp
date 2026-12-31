#include "demo.hpp"
#include "check.hpp"
#include "shield.hpp"
#include "text.hpp"

#include <iomanip>
#include <iostream>

namespace vif {
namespace {
// The captured failure from eval/v04_tasks.mjs, generated entirely in memory.
// o200k_base counts include the final newline in both the log and check output.
std::string delivery_log() {
    std::string log;
    for (int i = 0; i < 235; ++i) {
        if (i == 121)
            log += "ERROR request=tx719 component=dispatch reason=capacity_exhausted status=429\n";
        else
            log += "INFO request=tx" + std::to_string(300 + i) +
                   " component=metrics operation=poll status=200 duration_ms=" + std::to_string(3 + i % 5) + "\n";
    }
    log += "Traceback (most recent call last):\n"
           "  File \"/srv/queue/delivery.py\", line 83, in submit\n"
           "    transport.post(\"/jobs\", job)\n";
    for (int line = 502; line < 534; ++line)
        log += "  File \"/usr/lib/python3.12/urllib/request.py\", line " + std::to_string(line) +
               ", in _call_chain\n    result = func(*args)\n";
    return log + "urllib.error.HTTPError: HTTP Error 429: Too Many Requests\n";
}
} // namespace

int demo_cli(int argc, char** argv) {
    if (argc == 3 && (std::string_view(argv[2]) == "--help" || std::string_view(argv[2]) == "-h")) {
        std::cout << "vif demo\nRun the offline check, agg and shield examples on synthetic data. No files are written.\n";
        return 0;
    }
    if (argc != 2) throw std::invalid_argument("Expected vif demo without arguments");

    auto log = delivery_log();
    const auto start = std::chrono::steady_clock::now();
    const auto summary = diagnostics::summarize_capture(log, 1);
    const std::chrono::duration<double, std::milli> elapsed = std::chrono::steady_clock::now() - start;
    std::cout << "vif demo  |  Offline, synthetic data\n\n"
              << "1. vif check  |  Captured failure, 5,471 → 76 tokens (o200k_base fixture)\n"
              << log.size() << " → " << summary.size() << " bytes, filtered in " << std::fixed
              << std::setprecision(3) << elapsed.count() << " ms\n" << summary;

    log += "ERROR component=dispatch status=429\n"
           "ERROR component=worker status=503\n"
           "ERROR component=dispatch status=500\n";
    const Json query = {{"op", "aggregate"}, {"text", std::move(log)}, {"group_by", "component"},
                        {"where", {{"status", {400, 599}}}}};
    std::string ranked;
    cli::aggregate_text(ranked, code_query(query, std::filesystem::current_path(), {1024}), query);
    std::cout << "\n2. vif agg  |  HTTP 400–599 by component after three more failures\n" << ranked;

    shield::Counts counts;
    const auto sample = "Authorization: Bearer " + std::string(12, '0') +
                        "-dummy\ncommit=0123456789abcdef0123456789abcdef01234567";
    const auto masked = shield::Session{}.mask(sample, "", counts);
    std::cout << "\n3. vif shield  |  " << counts.at("BEARER") << " credential masked, commit preserved\n"
              << masked << '\n';
    return 0;
}
} // namespace vif
