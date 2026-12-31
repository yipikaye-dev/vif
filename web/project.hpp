#pragma once
#include "web.hpp"
#include <algorithm>
#include <cstdint>
#include <string>
#if !defined(VIF_JSON_SCALAR) && defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)
#include <arm_neon.h>
#elif !defined(VIF_JSON_SCALAR) && defined(__SSE2__)
#include <emmintrin.h>
#endif

namespace vif::web::detail {
// Speculative projection on a single input chunk. A failure never consumes
// input or emits rows. YAJL then handles the original bytes, including errors.
#if !defined(VIF_JSON_SCALAR) && defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)
inline uint8x16_t special_bytes(uint8x16_t v) {
    auto stop = vorrq_u8(vceqq_u8(v, vdupq_n_u8('"')), vceqq_u8(v, vdupq_n_u8('\\')));
    return vorrq_u8(stop, vcltq_s8(vreinterpretq_s8_u8(v), vdupq_n_s8(32)));
}
#elif !defined(VIF_JSON_SCALAR) && defined(__SSE2__)
inline __m128i special_bytes(__m128i v) {
    auto stop = _mm_or_si128(_mm_cmpeq_epi8(v, _mm_set1_epi8('"')),
                             _mm_cmpeq_epi8(v, _mm_set1_epi8('\\')));
    return _mm_or_si128(stop, _mm_cmplt_epi8(v, _mm_set1_epi8(32)));
}
#endif

class ValidatedCursor {
    const char* p;
    const char* end;
    int budget;
    View key;
    bool select;
    bool found = false;
    View result;

    // Only accept complete, shortest-form Unicode scalar values. Anything
    // else (including a split sequence) goes back to the streaming parser.
    bool utf8(unsigned char lead) {
        if (lead < 0xc2 || lead > 0xf4) return false;
        int n = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
        if (end - p < n) return false;
        unsigned char second = p[1];
        if ((lead == 0xe0 && second < 0xa0) || (lead == 0xed && second >= 0xa0) ||
            (lead == 0xf0 && second < 0x90) || (lead == 0xf4 && second >= 0x90)) return false;
        for (int i = 1; i < n; ++i)
            if ((p[i] & 0xc0) != 0x80) return false;
        p += n;
        return true;
    }

    // SIMD handles the common ASCII prefix.
    bool string(View* out) {
        const char* start = ++p; // caller checked the opening quote
#if !defined(VIF_JSON_SCALAR) && defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)
        while (end - p >= 16) {
            auto v = vld1q_u8(reinterpret_cast<const uint8_t*>(p));
            auto stop = special_bytes(v);
            auto bits = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(stop), 4)), 0);
            if (bits) {
                p += __builtin_ctzll(bits) / 4;
                break;
            }
            p += 16;
        }
#elif !defined(VIF_JSON_SCALAR) && defined(__SSE2__)
        while (end - p >= 16) {
            auto v = _mm_loadu_si128(reinterpret_cast<const __m128i*>(p));
            int bits = _mm_movemask_epi8(special_bytes(v));
            if (bits) {
                p += __builtin_ctz(bits);
                break;
            }
            p += 16;
        }
#endif
        while (p != end && *p != '"') {
            auto c = static_cast<unsigned char>(*p);
            if (c < 32 || c == '\\') return false;
            if (c < 128) ++p;
            else if (!utf8(c)) return false;
        }
        if (p == end) return false;
        if (out) *out = View(start, p - start);
        ++p;
        return true;
    }

    char peek() {
        while (p != end && (*p == ' ' || *p == '\r' || *p == '\n' || *p == '\t')) {
            ++p;
            // Indented documents often spend most of their bytes on spaces.
            // Skip only actual spaces. The outer loop handles CR, LF and TAB.
#if !defined(VIF_JSON_SCALAR) && defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)
            while (end - p >= 16 && *p == ' ') {
                auto v = vld1q_u8(reinterpret_cast<const uint8_t*>(p));
                auto stop = vmvnq_u8(vceqq_u8(v, vdupq_n_u8(' ')));
                auto bits = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(stop), 4)), 0);
                if (bits) {
                    p += __builtin_ctzll(bits) / 4;
                    break;
                }
                p += 16;
            }
#elif !defined(VIF_JSON_SCALAR) && defined(__SSE2__)
            while (end - p >= 16 && *p == ' ') {
                auto v = _mm_loadu_si128(reinterpret_cast<const __m128i*>(p));
                auto bits = 65535 ^ _mm_movemask_epi8(_mm_cmpeq_epi8(v, _mm_set1_epi8(' ')));
                if (bits) {
                    p += __builtin_ctz(bits);
                    break;
                }
                p += 16;
            }
#endif
        }
        return p == end ? 0 : *p;
    }
    bool take(char c) {
        if (p == end || *p != c) return false;
        ++p;
        return true;
    }
    bool digits() {
        auto start = p;
        while (p != end && *p >= '0' && *p <= '9') ++p;
        return start != p;
    }
    bool atom(char c) {
        if (c == 'n' || c == 't' || c == 'f') {
            View word = c == 'n' ? "null" : c == 't' ? "true" : "false";
            if (View(p, end - p).substr(0, word.size()) != word) return false;
            p += word.size();
            return true;
        }
        take('-');
        if (!take('0') && !digits()) return false;
        if (take('.') && !digits()) return false;
        if (take('e') || take('E')) {
            if (!take('+')) take('-');
            if (!digits()) return false;
        }
        return true;
    }

    // Only the outer object can yield a match. A selected container, repeated
    // matching key or unsupported token needs the full event stream.
    bool contents(bool array, int depth, bool project) {
        const char close = array ? ']' : '}';
        if (peek() == close) return true;
        for (;;) {
            bool wanted = false;
            if (!array) {
                View name;
                if (peek() != '"' || !string(project ? &name : nullptr) || peek() != ':') return false;
                ++p;
                wanted = project && name == key;
                if (wanted && found) return false;
            }
            char c = peek();
            if (c == '"') {
                if (!string(wanted ? &result : nullptr)) return false;
            } else if (c == '{' || c == '[') {
                if (wanted || depth >= budget) return false;
                ++p;
                if (!contents(c == '[', depth + 1, false)) return false;
                ++p;
            } else {
                auto start = p;
                if (!atom(c)) return false;
                if (wanted) result = View(start, p - start);
            }
            found |= wanted;
            char next = peek();
            if (next == close) return true;
            if (!take(',')) return false;
        }
    }

public:
    ValidatedCursor(View input, int depth_left, const View* target)
        : p(input.data()), end(p + input.size()), budget(depth_left),
          key(target ? *target : View{}), select(target != nullptr) {}

    static bool read_string(View bytes, View& value) {
        if (bytes.empty() || bytes.front() != '"') return false;
        ValidatedCursor cursor(bytes, 0, nullptr);
        return cursor.string(&value);
    }

    // On success p points to the closing delimiter, still owned by YAJL.
    const char* scan(bool array) { return contents(array, 0, select) ? p : nullptr; }
    // A default view (null data) represents an absent key, distinct from "".
    View value() const { return result; }
};

// A successful scan proves one bounded layout at a given nesting depth.
// Guard all structure and keys exactly. These three markers cannot occur
// in validated UTF-8. Non-ASCII sequences stay literal, so ASCII wildcards
// cannot split a code point or introduce an unvalidated sequence.
class LayoutMask {
    static constexpr unsigned char payload = 0xff, digit = 0xfe, nonzero = 0xfd;
    bool numbers = false;
    std::string pattern;
    size_t offset = View::npos, length = 0;
    size_t level = 0;

    template<bool Numbers>
    static bool accepts(View pattern, const char* bytes) {
        size_t i = 0;
        const size_t n = pattern.size();
#if !defined(VIF_JSON_SCALAR) && defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)
        auto bad = vdupq_n_u8(0);
        // Overlap the final block to avoid a scalar tail on short fields.
        for (; n >= 16 && i < n; i += 16) {
            if (i > n - 16) i = n - 16;
            auto v = vld1q_u8(reinterpret_cast<const uint8_t*>(bytes + i));
            auto want = vld1q_u8(reinterpret_cast<const uint8_t*>(pattern.data() + i));
            auto special = special_bytes(v);
            auto wild = vceqq_u8(want, vdupq_n_u8(payload));
            auto mismatch = vbslq_u8(wild, special, veorq_u8(v, want));
            if constexpr (Numbers) {
                auto nz = vceqq_u8(want, vdupq_n_u8(nonzero));
                auto numeric = vorrq_u8(nz, vceqq_u8(want, vdupq_n_u8(digit)));
                auto lower = vbslq_u8(nz, vdupq_n_u8('1'), vdupq_n_u8('0'));
                auto invalid = vorrq_u8(vcltq_u8(v, lower), vcgtq_u8(v, vdupq_n_u8('9')));
                mismatch = vbslq_u8(numeric, invalid, mismatch);
            }
            bad = vorrq_u8(bad, mismatch);
        }
        if (vmaxvq_u8(bad)) return false;
#elif !defined(VIF_JSON_SCALAR) && defined(__SSE2__)
        // Overlap the final block to avoid a scalar tail on short fields.
        for (; n >= 16 && i < n; i += 16) {
            if (i > n - 16) i = n - 16;
            auto v = _mm_loadu_si128(reinterpret_cast<const __m128i*>(bytes + i));
            auto want = _mm_loadu_si128(reinterpret_cast<const __m128i*>(pattern.data() + i));
            auto special = special_bytes(v);
            auto wild = _mm_cmpeq_epi8(want, _mm_set1_epi8(-1));
            auto ok = _mm_andnot_si128(wild, _mm_cmpeq_epi8(v, want));
            ok = _mm_or_si128(ok, _mm_andnot_si128(special, wild));
            if constexpr (Numbers) {
                auto nz = _mm_cmpeq_epi8(want, _mm_set1_epi8(-3));
                auto numeric = _mm_or_si128(nz, _mm_cmpeq_epi8(want, _mm_set1_epi8(-2)));
                auto lower = _mm_sub_epi8(_mm_set1_epi8('0'), nz);
                auto invalid = _mm_or_si128(_mm_cmplt_epi8(v, lower), _mm_cmpgt_epi8(v, _mm_set1_epi8('9')));
                ok = _mm_or_si128(_mm_andnot_si128(numeric, ok), _mm_andnot_si128(invalid, numeric));
            }
            if (_mm_movemask_epi8(ok) != 65535) return false;
        }
#endif
        for (; i < n; ++i) {
            unsigned char c = bytes[i], expected = pattern[i];
            if (Numbers && (expected == digit || expected == nonzero)) {
                if (c < (expected == digit ? '0' : '1') || c > '9') return false;
            } else if (expected == payload ? (c < 32 || c >= 128 || c == '"' || c == '\\') : c != expected)
                return false;
        }
        return true;
    }

    bool check(View mask, View input) const {
        return input.size() >= mask.size() &&
            (numbers ? accepts<true>(mask, input.data()) : accepts<false>(mask, input.data()));
    }

public:
    size_t match(View input, size_t depth, View& result) const {
        const size_t n = pattern.size();
        if (!n || level != depth || !check(pattern, input)) return 0;
        if (offset != View::npos) result = input.substr(offset, length);
        return n;
    }

    // A string can vary in both width and encoding. Validate it directly,
    // then anchor the trailing structure to its actual closing quote.
    size_t variable(View input, size_t depth, View& result) const {
        if (level != depth || offset == View::npos || !offset || pattern.empty() ||
            pattern[offset - 1] != '"') return 0;
        View mask(pattern), value;
        if (!check(mask.substr(0, offset), input) ||
            !ValidatedCursor::read_string(input.substr(offset - 1, 2048), value)) return 0;
        auto tail = mask.substr(offset + length);
        auto end = offset + value.size();
        if (!check(tail, input.substr(end))) return 0;
        result = value;
        return end + tail.size();
    }

    void learn(View body, size_t depth, View result) {
        level = depth;
        offset = result.data() ? size_t(result.data() - body.data()) : View::npos;
        length = result.size();
        pattern.assign(body);
        numbers = false;
        for (size_t i = 0; i < body.size();) {
            if (body[i] == '"') {
                size_t start = i + 1;
                i = body.find('"', start); // scan already excluded escapes
                if (i == View::npos) { pattern.clear(); return; }
                auto after = body.find_first_not_of(" \t\n\r", i + 1);
                if (after == View::npos || body[after] != ':') {
                    for (auto j = start; j < i; ++j)
                        if (static_cast<unsigned char>(body[j]) < 128) pattern[j] = char(payload);
                }
                ++i;
            } else if (body[i] >= '0' && body[i] <= '9') {
                numbers = true;
                auto start = i;
                do { pattern[i++] = char(digit); }
                while (i < body.size() && body[i] >= '0' && body[i] <= '9');
                // Never allow a leading zero on a multi-digit integer.
                // Conservatively apply the same guard to other nonzero runs.
                if (i - start > 1 && body[start] != '0') pattern[start] = char(nonzero);
            } else ++i;
        }
    }
};

// Keep two possible field orders. On irregular data, stop trying after
// eight misses and sample a new pair once per 64 eligible containers.
class LayoutCache {
    LayoutMask slots[2];
    unsigned learned = 0, misses = 0, failures = 0, pause = 0;

public:
    size_t match(View input, size_t depth, View& result) {
        if (misses >= 8) return 0;
        for (unsigned i = 0; i < learned; ++i) {
            if (auto n = slots[i].match(input, depth, result)) {
                misses = 0;
                return n;
            }
        }
        for (unsigned i = 0; i < learned; ++i) {
            if (auto n = slots[i].variable(input, depth, result)) {
                misses = 0;
                return n;
            }
        }
        if (learned == 2) ++misses;
        return 0;
    }

    void learn(View body, size_t depth, View result) {
        if (body.size() < 48 || body.size() > 2048) return;
        if (learned == 2) {
            if (misses < 8 || ++misses < 64) return;
            learned = misses = 0;
        }
        slots[learned++].learn(body, depth, result);
    }

    // The caller has consumed the opening delimiter. Include the validated
    // closing delimiter in the length, leaving following bytes to the caller.
    size_t scan(View bytes, size_t depth, int budget, bool array, const View* target,
                View& value) {
        // Avoid repeatedly rescanning escape-heavy or irregular records.
        if (pause) { --pause; return 0; }
        if (auto n = match(bytes, depth, value)) {
            failures = 0;
            return n;
        }
        ValidatedCursor cursor(bytes, budget, target);
        auto close = cursor.scan(array);
        if (!close) {
            if (++failures >= 4) { failures = 0; pause = 63; }
            return 0;
        }
        failures = 0;
        auto n = size_t(close - bytes.data()) + 1;
        value = cursor.value();
        learn(bytes.substr(0, n), depth, value);
        return n;
    }
};
} // namespace vif::web::detail
