#pragma once
#include <stdint.h>
#include <time.h>
#include <string.h>
#include <sys/stat.h>
#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>
#elif defined(__SSE2__)
#include <emmintrin.h>
#endif

// Shared by the C launcher and the engine. Call only for complete words.
static inline int vif_ascii(const unsigned char *p, size_t bytes) {
    uint64_t flags = 0;
    for (size_t i = 0; i < bytes; i += sizeof(uint64_t)) {
        uint64_t word;
        memcpy(&word, p + i, sizeof word);
        flags |= word | (word - 0x0101010101010101ULL);
    }
    return !(flags & 0x8080808080808080ULL);
}

// Nonzero ASCII bytes are exactly the positive signed bytes. Check a full
// cache line at a time, leaving mixed blocks to the UTF-8 decoder below.
static inline int vif_ascii64(const unsigned char *p) {
#if defined(__aarch64__) && defined(__ARM_NEON)
    int8x16_t a = vminq_s8(vreinterpretq_s8_u8(vld1q_u8(p)), vreinterpretq_s8_u8(vld1q_u8(p+16)));
    int8x16_t b = vminq_s8(vreinterpretq_s8_u8(vld1q_u8(p+32)), vreinterpretq_s8_u8(vld1q_u8(p+48)));
    return vminvq_s8(vminq_s8(a,b)) > 0;
#elif defined(__SSE2__)
    __m128i valid = _mm_set1_epi8(-1);
    for (size_t i=0; i<64; i+=16) {
        __m128i bytes = _mm_loadu_si128((const __m128i *)(p+i));
        valid = _mm_and_si128(valid, _mm_cmpgt_epi8(bytes, _mm_setzero_si128()));
    }
    return _mm_movemask_epi8(valid) == 0xffff;
#else
    return vif_ascii(p,64);
#endif
}

// At a non-final chunk boundary, carry a possible split code point into
// the next chunk. The decoder still validates every byte, including carry.
static inline size_t vif_text_prefix(const char *data, size_t n) {
    size_t end=n;
    if (end && (unsigned char)data[end-1]>=0x80) {
        --end;
        while (end && n-end<4 && (data[end]&0xc0)==0x80) --end;
    }
    return end;
}

// Reject NULs, malformed UTF-8 and, for bytewise case folding, all non-ASCII.
static inline int vif_valid_text(const char *data, size_t size, int ascii_only) {
    const unsigned char *p = (const unsigned char *)data;
    if (!size) return 1;
    const unsigned char *end = p + size;
    while (p < end) {
        if (end - p >= 8 && vif_ascii(p, 8)) {
            p += 8;
            while (end - p >= 64 && vif_ascii64(p)) p += 64;
            while (end - p >= 8 && vif_ascii(p, 8)) p += 8;
            continue;
        }
        unsigned char c = *p++;
        if (!c) return 0;
        if (c < 0x80) continue;
        if (ascii_only || c < 0xc2 || c > 0xf4) return 0;
        int n = c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
        if (end - p < n || (c == 0xe0 && *p < 0xa0) || (c == 0xed && *p > 0x9f) ||
            (c == 0xf0 && *p < 0x90) || (c == 0xf4 && *p > 0x8f)) return 0;
        while (n--) if ((*p++ & 0xc0) != 0x80) return 0;
    }
    return 1;
}

static inline void vif_sanitize_terminal(char *out, size_t size) {
    for (size_t i = 0; i < size; ++i) {
        unsigned char c = (unsigned char)out[i];
        if ((c < 32 && c != '\n' && c != '\t') || c == 127) out[i] = ' ';
        if (c == 0xc2 && i+1 < size && (out[i+1] & 0xe0) == 0x80)
            out[i] = out[i+1] = ' ';
    }
}

static inline int vif_same_time(struct timespec a, struct timespec b) {
    return a.tv_sec == b.tv_sec && a.tv_nsec == b.tv_nsec;
}

static inline int vif_same_revision(const struct stat *a, const struct stat *b) {
    if (a->st_dev != b->st_dev || a->st_ino != b->st_ino || a->st_size != b->st_size) return 0;
#ifdef __APPLE__
    return vif_same_time(a->st_mtimespec, b->st_mtimespec) && vif_same_time(a->st_ctimespec, b->st_ctimespec);
#else
    return vif_same_time(a->st_mtim, b->st_mtim) && vif_same_time(a->st_ctim, b->st_ctim);
#endif
}
