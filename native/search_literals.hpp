#pragma once
#include <algorithm>
#include <array>
#include <cstring>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#if defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)
#include <arm_neon.h>
#elif defined(__SSE2__)
#include <emmintrin.h>
#endif

namespace vif {

// A conservative subset of case-sensitive PCRE2. Only simple literals and
// their line anchors can answer a search directly. Everything else needs
// PCRE2 verification, including all syntax the prefilter cannot prove safe.
struct SearchLiterals {
    // Compare the first byte and the last common offset of each literal
    // at 16 positions per load. OR the candidate masks, then verify complete
    // strings in ascending offset order. No load crosses the end of data.
    template<size_t N>
    static size_t find_any(std::string_view data, const std::array<std::string_view,N>& words) {
        auto width = words[0].size();
        for (size_t i=1; i<N; ++i) width = std::min(width, words[i].size());
        if (!width) return 0;
        if (N == 1 && width == 1) return data.find(words[0]);
        size_t pos = 0;
#if (defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)) || defined(__SSE2__)
        auto matches = [&](size_t at) {
            for (auto text : words) {
                if constexpr (N > 1) {
                    if (data[at] != text.front() || data.size()-at < text.size()) continue;
                }
                if (!std::memcmp(data.data()+at, text.data(), text.size())) return true;
            }
            return false;
        };
#if defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)
        auto bytes = reinterpret_cast<const uint8_t*>(data.data());
        uint8x16_t first[N], last[N];
        for (size_t i=0; i<N; ++i) {
            first[i] = vdupq_n_u8(static_cast<uint8_t>(words[i][0]));
            last[i] = vdupq_n_u8(static_cast<uint8_t>(words[i][width-1]));
        }
        auto candidates = [&](size_t start) {
            auto a = vld1q_u8(bytes+start), b = vld1q_u8(bytes+start+width-1);
            auto mask = vdupq_n_u8(0);
            for (size_t i=0; i<N; ++i)
                mask = vorrq_u8(mask,vandq_u8(vceqq_u8(a,first[i]),vceqq_u8(b,last[i])));
            return mask;
        };
        if constexpr (N == 1) {
            // Pack four masks into one bit per offset before crossing from
            // NEON to scalar registers. Each byte sums disjoint powers of 2.
            const uint8x16_t bits = {1,2,4,8,16,32,64,128,1,2,4,8,16,32,64,128};
            for (; pos+width+63<=data.size(); pos+=64) {
                auto lo = vpaddq_u8(vandq_u8(candidates(pos),bits),vandq_u8(candidates(pos+16),bits));
                auto hi = vpaddq_u8(vandq_u8(candidates(pos+32),bits),vandq_u8(candidates(pos+48),bits));
                auto sums = vpaddq_u8(lo,hi);
                auto lanes = vpadd_u8(vget_low_u8(sums),vget_high_u8(sums));
                auto mask = vget_lane_u64(vreinterpret_u64_u8(lanes),0);
                for (; mask; mask &= mask-1) {
                    auto at = pos + static_cast<size_t>(__builtin_ctzll(mask));
                    if (matches(at)) return at;
                }
            }
        }
        for (; pos+width+15<=data.size(); pos+=16) {
            auto mask = candidates(pos);
            auto bits = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(mask),4)),0)
                        & 0x1111111111111111ULL;
            for (; bits; bits &= bits-1) {
                auto at = pos + static_cast<size_t>(__builtin_ctzll(bits))/4;
                if (matches(at)) return at;
            }
        }
#else
        __m128i first[N], last[N];
        for (size_t i=0; i<N; ++i) {
            first[i] = _mm_set1_epi8(words[i][0]);
            last[i] = _mm_set1_epi8(words[i][width-1]);
        }
        for (; pos+width+15<=data.size(); pos+=16) {
            auto a = _mm_loadu_si128(reinterpret_cast<const __m128i*>(data.data()+pos));
            auto b = _mm_loadu_si128(reinterpret_cast<const __m128i*>(data.data()+pos+width-1));
            auto mask = _mm_setzero_si128();
            for (size_t i=0; i<N; ++i)
                mask = _mm_or_si128(mask,_mm_and_si128(_mm_cmpeq_epi8(a,first[i]),_mm_cmpeq_epi8(b,last[i])));
            auto bits = static_cast<unsigned>(_mm_movemask_epi8(mask));
            for (; bits; bits &= bits-1) {
                auto at = pos + static_cast<size_t>(__builtin_ctz(bits));
                if (matches(at)) return at;
            }
        }
#endif
#endif
        auto tail = data.substr(pos);
        auto best = tail.npos;
        for (auto text : words) best = std::min(best,tail.find(text));
        return best == tail.npos ? best : pos+best;
    }

    static size_t find(std::string_view data, std::string_view text) {
        return find_any<1>(data,{text});
    }

    struct Needle {
        std::string text;
        bool prefix = false, suffix = false;

        bool matches(std::string_view row) const {
            if (prefix && suffix) return row == text;
            if (prefix) return row.substr(0, text.size()) == text;
            if (suffix) return row.size() >= text.size() && row.substr(row.size() - text.size()) == text;
            return find(row, text) != row.npos;
        }
    };
    std::vector<Needle> needles;
    bool exact = false;

    static constexpr size_t max_needles = 8;

    // A branch carries only its current contiguous literal and the longest
    // completed run it must contain. Expand small groups, never the full
    // regex language. On ambiguity or too many paths defer to PCRE2.
    struct Branch {
        Needle run, best;
        bool contiguous = true;
        void split() {
            if (run.text.size() > best.text.size()) best = std::move(run);
            run = {};
            contiguous = false;
        }
    };

    static SearchLiterals fixed(std::string_view pattern) {
        SearchLiterals result;
        result.exact = true;
        // An empty fixed pattern selects every row in the line-by-line path.
        if (!pattern.empty()) result.needles.push_back({std::string(pattern)});
        return result;
    }

    // Decode an entirely literal expression once, even for long UTF-8 needles.
    // Leave classes, alternation, anchors and alphabetic escapes to the parser.
    static SearchLiterals parse(std::string_view pattern) {
        constexpr std::string_view meta = R"(\.^$|?*+()[]{})";
        if (pattern.find_first_of(meta) == pattern.npos) return fixed(pattern);
        if (pattern.find('\\') != pattern.npos) {
            std::string decoded;
            decoded.reserve(pattern.size());
            bool plain = true;
            for (size_t k=0; k<pattern.size(); ++k) {
                if (pattern[k]=='\\') {
                    if (++k==pattern.size() || std::string_view(R"(\.^$|?*+()[]{}/-)").find(pattern[k])==pattern.npos) {
                        plain=false;
                        break;
                    }
                } else if (meta.find(pattern[k])!=meta.npos) {
                    plain=false;
                    break;
                }
                decoded+=pattern[k];
            }
            if (plain) return fixed(decoded);
        }
        SearchLiterals result;
        result.exact = true;
        size_t i = 0;
        using Paths = std::vector<Branch>;
        auto expression = [&](auto& self, unsigned depth, Paths& out) -> bool {
            if (depth > 16) return false;
            Paths paths(1);
            size_t branch = i;
            for (;;) {
                const bool end = i == pattern.size();
                const char c = end ? 0 : pattern[i++];
                if (end || c == ')' || c == '|') {
                    if (out.size() + paths.size() > max_needles) return false;
                    for (auto& path : paths) out.push_back(std::move(path));
                    if (c != '|') return end == (depth == 0);
                    paths.assign(1, {});
                    branch = i;
                    continue;
                }
                if (c == '^' && i == branch + 1) {
                    paths.front().run.prefix = true;
                    continue;
                }
                if (c == '$' && (i == pattern.size() || pattern[i] == '|' || pattern[i] == ')')) {
                    for (auto& path : paths) path.run.suffix = true;
                    continue;
                }

                Paths group;
                bool literal = false;
                char atom = c;
                if (c == '(') {
                    if (pattern.substr(i, 2) == "?:") i += 2;
                    else if (i < pattern.size() && (pattern[i] == '?' || pattern[i] == '*')) return false;
                    if (!self(self, depth + 1, group)) return false;
                } else if (c == '\\') {
                    if (i == pattern.size()) return false;
                    atom = pattern[i++];
                    literal = meta.find(atom) != meta.npos;
                    if (!literal && std::string_view("dDsSwWbB").find(atom) == pattern.npos) return false;
                } else if (c == '[') {
                    // Skip only unambiguous ASCII classes.
                    auto close = pattern.find_first_not_of(
                        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- ", i);
                    if (close == pattern.npos || close == i || pattern[close] != ']') return false;
                    i = close + 1;
                } else if (c != '.') {
                    if (static_cast<unsigned char>(c) >= 128 || meta.find(c) != meta.npos) return false;
                    literal = true;
                }

                // The atom is mandatory only for a positive lower bound.
                // A mandatory repetition can extend either adjacent run,
                // but never connect both sides across an unknown count.
                bool required = true, repeat = false;
                if (i < pattern.size() && pattern[i] == '{') {
                    auto close = pattern.find_first_not_of("0123456789,", i+1);
                    if (close == pattern.npos || pattern[close] != '}') return false;
                    auto bounds = pattern.substr(i+1, close-i-1);
                    auto comma = bounds.find(',');
                    if (comma == 0 || bounds.empty() ||
                        (comma != bounds.npos && bounds.find(',', comma + 1) != bounds.npos)) return false;
                    auto lower = bounds.substr(0, comma);
                    required = lower.find_first_not_of('0') != lower.npos;
                    repeat = true;
                    i = close + 1;
                } else if (i < pattern.size() && (pattern[i] == '?' || pattern[i] == '*' || pattern[i] == '+')) {
                    required = pattern[i++] == '+';
                    repeat = true;
                }
                if (repeat && i < pattern.size() && (pattern[i] == '?' || pattern[i] == '+')) ++i;
                if ((!literal && group.empty()) || repeat) result.exact = false;
                if (required && !group.empty()) {
                    if (paths.size() * group.size() > max_needles) return false;
                    Paths combined;
                    for (auto& path : paths) for (auto& child : group) {
                        auto& next = combined.emplace_back(path);
                        // In (abc|def)+ the first and last iterations may
                        // use different alternatives. Never join both sides.
                        if ((!repeat || group.size() == 1) && child.contiguous &&
                            !child.run.prefix && !child.run.suffix) {
                            next.run.text += child.run.text;
                            if (repeat) {
                                next.split();
                                next.run.text = child.run.text;
                            }
                        } else {
                            result.exact = false;
                            next.split();
                            for (auto* run : {&child.best, &child.run})
                                if (run->text.size() > next.best.text.size()) next.best = *run;
                        }
                    }
                    paths = std::move(combined);
                } else for (auto& path : paths) {
                    if (required && literal) path.run.text += atom;
                    if (!literal || repeat) path.split();
                    if (required && literal && repeat) path.run.text += atom;
                }
            }
        };
        Paths paths;
        if (!expression(expression, 0, paths)) return {};
        for (auto& path : paths) {
            path.split();
            if (path.best.text.empty() || path.best.text.size() > 128) return {};
            // Different inner paths may share the same mandatory run, e.g.
            // latency.*(42|12). Scan it just once.
            bool seen = false;
            for (const auto& needle : result.needles)
                if (needle.text == path.best.text && needle.prefix == path.best.prefix &&
                    needle.suffix == path.best.suffix) seen = true;
            if (!seen) result.needles.push_back(std::move(path.best));
        }
        return result;
    }

    bool candidate(std::string_view row) const {
        for (auto& needle : needles) if (needle.matches(row)) return true;
        return needles.empty();
    }
};
} // namespace vif
