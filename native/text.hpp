#pragma once
#include "../vif.hpp"
#include "file_checks.h"
#include <string>
#include <string_view>

namespace vif::cli {
using std::string;

// The shared producers already bound these packets. Render directly from
// their typed fields so text output never needs a JSON round trip.
inline string display(const Json& value) {
    return value.is_string() ? value.get<string>() :
        value.dump(-1, ' ', false, Json::error_handler_t::replace);
}

inline void source_text(string& out, const Json& packet, bool roles = false) {
    for (const auto& row : packet.at("results")) {
        out += display(row.at("path")) + ":" + display(row.at("start"));
        if (row.at("start") != row.at("end")) out += "-" + display(row.at("end"));
        if (roles) out += " [" + display(row.at("via")) + "]";
        if (row.value("partial",false)) out += " [partial]";
        out += "\n" + display(row.at("text"));
        if (out.back() != '\n') out += '\n';
    }
    if (out.empty() && !packet.value("omitted",0)) out += "No matches\n";
    if (packet.value("omitted",0)) out += "[" + display(packet.at("omitted")) +
        (roles ? " other matches omitted]\n" : " omitted]\n");
    if (packet.value("skipped",0)) out += "[" + display(packet.at("skipped")) + " files skipped]\n";
}

inline void aggregate_text(string& out, const Json& packet, const Json& args) {
    for (const auto& row : packet.at("results")) {
        if (row.is_object()) out += display(row.at("count")) + "  " + display(row.at("value"));
        else out += display(row);
        out += '\n';
    }
    out += display(packet.at("matches"));
    if (args.value("mode","rank") != "count" || packet.contains("detected_format")) {
        out += packet.at("matches") == 1 ? " match" : " matches";
        if (packet.contains("distinct")) out += ", " + display(packet.at("distinct")) + " distinct";
        if (packet.value("tied_at_cutoff",false)) out += ", tie at cutoff (ASCII ascending)";
        if (packet.contains("detected_format")) {
            out += " | " + display(packet.at("detected_format"));
            for (const auto& field : packet.at("fields")) out += " " + display(field);
            for (const auto& sample : packet.at("samples")) out += "\n" + display(sample);
        }
    }
    out += '\n';
}

inline void web_text(string& out, const Json& packet) {
    for (const auto& row : packet.at("results")) {
        out += row.contains("url") ? display(row.at("url")) : "URL #" + display(row.at("url_index"));
        out += " [" + display(row.at("status")) + " " + display(row.at("cache"));
        for (auto flag : {"needs_browser","early_stop","truncated"})
            if (row.value(flag,false)) out += string(" ") + flag;
        if (row.contains("extracted_from")) out += " " + display(row.at("extracted_from"));
        out += "]\n";
        if (row.contains("error")) out += "Error: " + display(row.at("error"));
        else if (row.contains("data")) out += display(row.at("data"));
        if (out.back() != '\n') out += '\n';
        if (row.contains("omitted_headings")) {
            out += "Omitted:";
            for (const auto& title : row.at("omitted_headings")) out += " " + display(title);
            out += '\n';
        }
    }
}

inline void sanitize_terminal(string& out) {
    vif_sanitize_terminal(out.data(),out.size());
}

inline string plain_text(const Json& packet, const Json& args, Budget budget) {
    string out;
    const auto op = args.value("op","web");
    if (op == "locate" || op == "pack") source_text(out,packet,op == "pack");
    else if (op == "aggregate") aggregate_text(out,packet,args);
    else web_text(out,packet);

    sanitize_terminal(out);
    if (!out.empty() && out.back() == '\n') out.pop_back();
    // Requested top-K selection is complete even when more keys exist.
    const bool top_k = packet.contains("order") && packet.at("results").size() == args.value("top_k",size_t(10));
    constexpr std::string_view suffix = "\n[truncated]";
    if (packet.value("truncated",false) && !packet.value("omitted",0) && !top_k) out += suffix;
    if (out.size() > budget.max_bytes) {
        size_t n = budget.max_bytes - suffix.size();
        while (n && (out[n] & 0xc0) == 0x80) --n;
        out.resize(n);
        out += suffix;
        if (budget.metrics) budget.metrics->truncated = true;
    }
    return out;
}
} // namespace vif::cli
