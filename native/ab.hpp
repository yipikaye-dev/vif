#pragma once
#include "../vif.hpp"
#include <cstdint>
#include <map>
#include <string>

namespace vif::usage {
// Match eval/live_ab.mjs Ledger and live_table.mjs. A new record for a
// prompt supersedes its previous value, even if the new pair is incomplete.
struct Comparisons {
    struct Arm {
        uint64_t ms = 0, turns = 0, tokens = 0, uncached = 0;
        bool read(const Json& j, bool baseline) {
            if (!j.is_object() || !j.contains("status") || j["status"] != "completed") return false;
            for (auto key : {"wall_ms", "llm_turns", "input_tokens", "cached_input_tokens",
                             "uncached_input_tokens", "vif_calls"})
                if (!j.contains(key) || !j[key].is_number_unsigned() ||
                    j[key].get<uint64_t>() > 9007199254740991ULL) return false;
            if ((j["vif_calls"] == 0) != baseline) return false;
            if (j.contains("web_calls") && j["web_calls"] != 0) return false;
            if (baseline && j.contains("shell_calls") &&
                (!j["shell_calls"].is_number_unsigned() || j["shell_calls"] == 0)) return false;
            ms = j["wall_ms"];
            turns = j["llm_turns"];
            tokens = j["input_tokens"];
            uncached = j["uncached_input_tokens"];
            return ms && turns && tokens && tokens == uncached + j["cached_input_tokens"].get<uint64_t>();
        }
        void update(const Arm& a, bool add) {
            ms = add ? ms + a.ms : ms - a.ms;
            turns = add ? turns + a.turns : turns - a.turns;
            tokens = add ? tokens + a.tokens : tokens - a.tokens;
            uncached = add ? uncached + a.uncached : uncached - a.uncached;
        }
    };
    struct Pair {
        Arm base, vif;
        const char* via = "—";
        double ratio() const { return double(base.ms) / vif.ms; }
    };
    using Key = std::pair<uint64_t, size_t>; // UTC timestamp, then ledger position
    std::map<Key, Pair> pairs;
    std::map<std::string, Key> by_id;
    size_t position = 0, wins = 0, losses = 0;
    Pair total;

    void update(const Pair& pair, bool add) {
        total.base.update(pair.base, add);
        total.vif.update(pair.vif, add);
        if (pair.ratio() >= 1.05) add ? ++wins : --wins;
        if (pair.ratio() < 0.95) add ? ++losses : --losses;
    }
    void add(const std::string& line, uint64_t since = 0, uint64_t until = UINT64_MAX) {
        auto j = Json::parse(line, nullptr, false);
        if (!j.is_object() || !j["id"].is_string()) return;
        const auto& id = j["id"].get_ref<const std::string&>();
        if (id.size() < 32 || id.size() > 36 || id.find_first_not_of("0123456789abcdef-") != std::string::npos)
            return;
        if (auto old = by_id.find(id); old != by_id.end()) {
            auto found = pairs.find(old->second);
            update(found->second, false);
            pairs.erase(found);
            by_id.erase(old);
        }
        Pair pair;
        if (j["status"] != "done" || !j["ts_ms"].is_number_unsigned() ||
            j["ts_ms"].get<uint64_t>() > 8640000000000000ULL ||
            j["ts_ms"] < since || j["ts_ms"] >= until ||
            !pair.base.read(j["base"], true) || !pair.vif.read(j["vif"], false)) return;
        // No prompt preview, model, ID or other arbitrary text enters the UI.
        for (auto label : {"cli", "mcp", "mixed"}) if (j["transport"] == label) pair.via = label;
        Key key{j["ts_ms"].get<uint64_t>(), ++position};
        pairs.emplace(key, pair);
        by_id.emplace(id, key);
        update(pair, true);
    }
};
} // namespace vif::usage
