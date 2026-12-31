#pragma once
#include <cmath>
#include <cstddef>
#include <string_view>

namespace vif {
// BM25 with k1=1.2, b=0.75 and positive IDF even for small corpora.
inline double bm25(std::size_t tf, std::size_t df, std::size_t docs, std::size_t length, double avg_length) {
    if (!tf || !df || docs < df || avg_length <= 0) return 0;
    const auto idf = std::log1p((docs - df + 0.5) / (df + 0.5));
    return idf * (2.2 * tf) / (tf + 1.2 * (0.25 + 0.75 * length / avg_length));
}

// Split identifiers and natural language alike. A token view is only valid
// during its callback. Drop unbounded base64-like runs instead of indexing them.
template <class Fn> void for_terms(std::string_view text, Fn emit) {
    const auto upper = [](unsigned char c) { return c >= 'A' && c <= 'Z'; };
    const auto lower = [](unsigned char c) { return c >= 'a' && c <= 'z'; };
    char token[128];
    std::size_t n = 0;
    auto flush = [&] {
        if (n && n <= sizeof(token)) emit(std::string_view(token, n));
        n = 0;
    };
    for (std::size_t i = 0; i < text.size(); ++i) {
        const unsigned char c = text[i];
        if (upper(c)) {
            if (n &&
                (lower(text[i - 1]) || (upper(text[i - 1]) && i + 1 < text.size() && lower(text[i + 1]))))
                flush();
        } else if (!lower(c) && !(c >= '0' && c <= '9') && c < 128) {
            flush();
            continue;
        }
        if (n < sizeof(token)) token[n] = char(upper(c) ? c + ('a' - 'A') : c);
        ++n;
    }
    flush();
}
} // namespace vif
