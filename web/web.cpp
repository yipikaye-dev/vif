#include "web.hpp"
#include "../native/request.hpp"
#include "filter.hpp"
#include "sections.hpp"
#include "disk_cache.hpp"
#include <algorithm>
#include <arpa/inet.h>
#include <chrono>
#include <ctime>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include "curl_api.hpp"
#include <map>
#include <memory>
#include <mutex>
#include <netinet/in.h>
#include <optional>
#include <set>
#include <sys/socket.h>

namespace vif::web {
namespace {
using Clock = std::chrono::steady_clock;
constexpr size_t MiB = 1024 * 1024;
constexpr size_t max_body = 8 * MiB;
constexpr size_t max_urls = 16;
constexpr size_t max_pass_bytes = 8 * max_body; // preserve the original eight-response allowance

// The first web session initializes libcurl on its first use. A direct
// cache hit with no URL resolution can finish without loading the TLS backend.
struct CurlRuntime {
    bool initialized = false;
    std::once_flag once;
    void ensure() {
        std::call_once(once,[this] {
            if (curl_api().global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) throw runtime_error("curl initialization failed");
            initialized = true;
        });
    }
    ~CurlRuntime() { if (initialized) curl_api().global_cleanup(); }
};
CurlRuntime runtime;
} // namespace

void ensure_curl() {runtime.ensure();}

namespace {

string lower(View s) {
    string result(s);
    for (char& c : result)
        if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return result;
}

View trim(View s) {
    auto begin = s.find_first_not_of(" \r\n\t");
    if (begin == View::npos) return {};
    return s.substr(begin, s.find_last_not_of(" \r\n\t") + 1 - begin);
}

string url_part(CURLU* url, CURLUPart part) {
    char* raw = nullptr;
    if (curl_api().url_get(url, part, &raw, CURLU_NO_DEFAULT_PORT) != CURLUE_OK) return {};
    std::unique_ptr<char, decltype(&curl_free)> value(raw, curl_api().free);
    return value.get();
}

bool public_ipv4(uint32_t addr, bool local) {
    auto a = addr >> 24, b = (addr >> 16) & 255;
    if (local) return addr == 0x7f000001;
    if (a == 127) return false;
    return a && a != 10 && a < 224 &&
        !(a == 100 && b >= 64 && b <= 127) && !(a == 169 && b == 254) &&
        !(a == 172 && b >= 16 && b <= 31) && !(a == 192 && (b == 0 || b == 168)) &&
        !(a == 198 && (b == 18 || b == 19));
}

// Check the actual socket destination, including redirects and each DNS result.
// No proxy, credentials, cookies or custom TLS code. One policy per pool.
curl_socket_t open_socket(void* context, curlsocktype purpose, curl_sockaddr* address) {
    if (purpose != CURLSOCKTYPE_IPCXN) return CURL_SOCKET_BAD;
    bool local = *static_cast<bool*>(context), allowed = false;
    if (address->family == AF_INET) {
        auto* v4 = reinterpret_cast<const sockaddr_in*>(&address->addr);
        allowed = public_ipv4(ntohl(v4->sin_addr.s_addr), local);
    } else if (address->family == AF_INET6) {
        auto& ip = reinterpret_cast<const sockaddr_in6*>(&address->addr)->sin6_addr;
        auto* b = ip.s6_addr;
        if (IN6_IS_ADDR_LOOPBACK(&ip)) allowed = local;
        else if (IN6_IS_ADDR_V4MAPPED(&ip)) {
            uint32_t mapped;
            std::memcpy(&mapped, b + 12, sizeof(mapped));
            allowed = public_ipv4(ntohl(mapped), local);
        } else {
            // Global unicast, excluding 6to4 and Teredo transition networks.
            allowed = !local && (b[0] & 0xe0) == 0x20 && !(b[0] == 0x20 && b[1] == 2) &&
                !(b[0] == 0x20 && b[1] == 1 && !b[2] && !b[3]);
        }
    }
    return allowed ? socket(address->family, address->socktype, address->protocol) : CURL_SOCKET_BAD;
}
} // namespace

string resolve_url(const string& base, View relative) {
    relative = trim(relative);
    if (relative.empty() || relative.size() > 4096 ||
        relative.find_first_of("\r\n\t\\") != View::npos || relative.find('\0') != View::npos)
        return {};
    runtime.ensure();
    std::unique_ptr<CURLU, decltype(&curl_url_cleanup)> url(curl_api().url(), curl_api().url_cleanup);
    if (!url || (!base.empty() && curl_api().url_set(url.get(), CURLUPART_URL, base.c_str(), CURLU_DISALLOW_USER)))
        return {};
    // A fragment inherits the full document path and query. Some libcurl
    // versions resolve a bare fragment relative to the containing directory.
    if (!base.empty() && relative.front() == '#') {
        if (curl_api().url_set(url.get(), CURLUPART_FRAGMENT, string(relative.substr(1)).c_str(), 0)) return {};
    } else if (curl_api().url_set(url.get(), CURLUPART_URL, string(relative).c_str(), CURLU_DISALLOW_USER))
        return {};
    auto scheme = lower(url_part(url.get(), CURLUPART_SCHEME));
    if ((scheme != "http" && scheme != "https") || url_part(url.get(), CURLUPART_HOST).empty()) return {};
    return url_part(url.get(), CURLUPART_URL);
}

namespace {
// Only operate on URLs already parsed and serialized by resolve_url. libcurl
// has removed default ports, resolved dot segments and rejected credentials.
string origin(View normalized) {
    auto scheme = normalized.find("://");
    if (scheme == View::npos) return {};
    return lower(normalized.substr(0, normalized.find_first_of("/?#", scheme + 3)));
}

string page_key(View normalized) {
    auto host = origin(normalized);
    auto page = normalized.substr(0, normalized.find('#'));
    return host + string(page.substr(host.size()));
}

// The cache stores decoded bodies, never the query-specific projections.
// Keep headers separate so a 304 can refresh policy without copying the body.
struct CacheHeaders {
    static constexpr int max_lifetime = 300;
    static constexpr int heuristic_cap = 60;
    string etag, modified;
    std::time_t date = -1;
    // Absent permits a heuristic. An invalid or repeated Expires means stale.
    std::optional<std::time_t> expires;
    int age = -1, max_age = -1;
    bool control = false, no_store = false, no_cache = false;
    bool vary_accept = false, vary_encoding = false, vary = false;

    // Saturate instead of overflowing on a long delta-seconds value. Responses
    // aged at least five minutes are always stale under our local cap.
    static int seconds(View s) {
        if (s.empty()) return -1;
        int n = 0;
        for (char c : s) {
            if (c < '0' || c > '9') return -1;
            n = std::min(max_lifetime, n * 10 + (c - '0'));
        }
        return n;
    }

    void directives(View value) {
        control = true;
        while (!value.empty()) {
            // Extension values may contain commas, e.g. foo="x,max-age=5".
            size_t end = 0;
            bool quoted = false;
            for (; end < value.size(); ++end) {
                if (quoted && value[end] == '\\' && end + 1 < value.size()) ++end;
                else if (value[end] == '"') quoted = !quoted;
                else if (!quoted && value[end] == ',') break;
            }
            if (quoted) { no_store = true; return; }
            auto part = trim(value.substr(0, end));
            value.remove_prefix(std::min(end + 1, value.size()));
            auto eq = part.find('=');
            auto name = lower(trim(part.substr(0, eq)));
            if (name == "no-store" || name == "private") no_store = true;
            else if (name == "no-cache") no_cache = true;
            else if (name == "max-age") {
                auto arg = eq == View::npos ? View{} : trim(part.substr(eq + 1));
                if (arg.size() >= 2 && arg.front() == '"' && arg.back() == '"')
                    arg = arg.substr(1, arg.size() - 2);
                int n = seconds(arg);
                if (n < 0 || max_age >= 0) no_cache = true;
                max_age = n;
            }
        }
    }

    void parse(View name, View value) {
        if (name == "cache-control") directives(value);
        else if (name == "expires") {
            expires = !expires && value.size() <= 512 && value.find('\0') == View::npos
                ? curl_api().getdate(string(value).c_str(), nullptr) : -1;
        } else if (name == "vary") {
            // Store at most one representation per URL. Unknown variant
            // dimensions are cheaper to bypass than to guess.
            vary = true;
            while (!value.empty()) {
                auto end = value.find(',');
                auto field = lower(trim(value.substr(0, end)));
                if (field == "accept") vary_accept = true;
                else if (field == "accept-encoding") vary_encoding = true;
                else if (field != "user-agent" && field != "host")
                    no_store = true;
                if (end == View::npos) break;
                value.remove_prefix(end + 1);
            }
        } else if (name == "age") {
            int n = seconds(value);
            age = age >= 0 || n < 0 ? max_lifetime : n;
        } else if (value.size() <= 512 && value.find_first_of("\r\n") == View::npos &&
                   value.find('\0') == View::npos) {
            if (name == "etag") etag = value;
            else if (name == "date") date = curl_api().getdate(string(value).c_str(), nullptr);
            else if (name == "last-modified" && curl_api().getdate(string(value).c_str(), nullptr) != -1)
                modified = value;
        }
    }

    void inherit(const CacheHeaders& stored) {
        if (!vary) {
            vary = stored.vary;
            vary_accept = stored.vary_accept;
            vary_encoding = stored.vary_encoding;
        }
        if (etag.empty()) etag = stored.etag;
        if (modified.empty()) modified = stored.modified;
        if (!expires) expires = stored.expires;
        if (!control) {
            control = stored.control;
            max_age = stored.max_age;
            no_cache = stored.no_cache;
        }
    }

    bool validator() const { return !etag.empty() || !modified.empty(); }

    bool conflicts_with(const CacheHeaders& other) const {
        return (!etag.empty() && !other.etag.empty() && etag != other.etag) ||
               (!modified.empty() && !other.modified.empty() && modified != other.modified);
    }

    Clock::time_point expiry(Clock::time_point start, View type) const {
        if (no_store || no_cache) return {};
        const auto received = std::time(nullptr);
        int lifetime = max_age;
        // RFC 9111 §4.2.1: max-age takes precedence, including max-age=0.
        // Compute the lifetime before accounting for Age and response delay.
        if (max_age < 0 && expires) {
            const auto reference = date == -1 ? received : date;
            if (*expires <= reference) return {};
            lifetime = int(std::min<std::time_t>(max_lifetime, *expires - reference));
        } else if (!control && type == "text/html" && date != -1 &&
                   !etag.empty() && !modified.empty()) {
            // RFC 9111 §4.2.2: only stable HTML without an explicit policy.
            const auto changed = curl_api().getdate(modified.c_str(), nullptr);
            if (date > changed)
                lifetime = int(std::min<std::time_t>(heuristic_cap, (date - changed) / 10));
        }
        if (lifetime <= 0) return {};
        // Subtract the greater of apparent age and Age plus transfer time.
        // Even on network failures, never serve stale (must-revalidate).
        auto until = start + std::chrono::seconds(lifetime - std::max(age, 0));
        if (date != -1) {
            auto elapsed = std::max<std::time_t>(0, received - date);
            if (elapsed >= lifetime) return {};
            until = std::min(until, Clock::now() + std::chrono::seconds(lifetime - elapsed));
        }
        return until;
    }
};

struct Response {
    string body, type, encoding;
    curl_off_t wire_length = -1;
    CacheHeaders policy;
    Clock::time_point fresh_until{};
    bool markdown_offer = false;
    uint64_t generation = 0;

    bool compatible(bool offer) const {
        return markdown_offer == offer || (!policy.vary_accept && type != "text/markdown");
    }

    // Some origins attach an encoding-specific ETag after evaluating the
    // precondition. A conditional GET then resends the unchanged document.
    // Limit HEAD validation to compressed static HTML with strong validators.
    bool can_probe() const {
        return type == "text/html" && !encoding.empty() && encoding != "identity" &&
               wire_length >= 0 && !policy.control && !policy.expires &&
               !policy.modified.empty() && policy.etag.size() >= 2 &&
               policy.etag.front() == '"' && policy.etag.back() == '"';
    }

    // RFC 9111 §4.3.5. Compare the original transfer length, not the
    // decompressed body size. Missing metadata falls back to a full GET.
    bool matches_head(const Response& head) const {
        return !head.policy.no_store && policy.etag == head.policy.etag &&
               policy.modified == head.policy.modified && type == head.type &&
               encoding == head.encoding && wire_length == head.wire_length;
    }
};

// Persist the original freshness deadline. An mtime touch only affects
// eviction, never the time a representation can be used without validation.
using Wall = std::chrono::system_clock;
using Millis = std::chrono::milliseconds;
int64_t wall_ms() { return std::chrono::duration_cast<Millis>(Wall::now().time_since_epoch()).count(); }

Json metadata(const Response& r) {
    const auto& h = r.policy;
    auto now = wall_ms();
    auto life = std::max<int64_t>(0, std::chrono::duration_cast<Millis>(r.fresh_until - Clock::now()).count());
    Json m = {{"type",r.type}, {"encoding",r.encoding}, {"length",r.wire_length},
              {"offer",r.markdown_offer}, {"vary",h.vary}, {"vary_accept",h.vary_accept},
              {"etag",h.etag}, {"modified",h.modified}, {"date",h.date}, {"age",h.age},
              {"control",h.control}, {"no_cache",h.no_cache}, {"max_age",h.max_age},
              {"saved",now}, {"until",now+life}};
    if (h.expires) m["expires"] = *h.expires;
    if (h.vary_encoding) {
        const auto* info = curl_api().version_info(CURLVERSION_NOW);
        m["encoding_variant"] = {info->version_num, info->features};
    }
    return m;
}

bool restore(const Json& m, Response& r) {
    auto field = [&](const char* key, size_t limit) {
        const auto& v = m.at(key).get_ref<const string&>();
        if (v.size() > limit || v.find_first_of("\r\n") != View::npos || v.find('\0') != View::npos)
            throw runtime_error("invalid cached header");
        return v;
    };
    auto& h = r.policy;
    r.type = field("type", 512);
    r.encoding = field("encoding", 512);
    r.wire_length = m.at("length").get<curl_off_t>();
    r.markdown_offer = m.at("offer").get<bool>();
    h.vary = m.at("vary").get<bool>();
    h.vary_accept = m.at("vary_accept").get<bool>();
    if (m.contains("encoding_variant")) {
        runtime.ensure();
        const auto* info = curl_api().version_info(CURLVERSION_NOW);
        if (m.at("encoding_variant") != Json::array({info->version_num, info->features})) return false;
        h.vary_encoding = true;
    }
    h.etag = field("etag", 512);
    h.modified = field("modified", 512);
    h.date = m.at("date").get<std::time_t>();
    h.age = m.at("age").get<int>();
    h.control = m.at("control").get<bool>();
    h.no_cache = m.at("no_cache").get<bool>();
    h.max_age = m.at("max_age").get<int>();
    if (m.contains("expires")) h.expires = m.at("expires").get<std::time_t>();
    auto now = wall_ms(), saved = m.at("saved").get<int64_t>(), until = m.at("until").get<int64_t>();
    if (saved <= 0 || saved > now || until < saved || until-saved > 1000 * CacheHeaders::max_lifetime ||
        h.age < -1 || h.age > 300 || h.max_age < -1 || h.max_age > 300) return false;
    if (!h.no_cache && h.max_age != 0 && until > now)
        r.fresh_until = Clock::now() + Millis(until-now);
    return h.validator() || Clock::now() < r.fresh_until;
}

struct Options;
struct Request {
    string source, url, error, allowed_origin;
    std::shared_ptr<Options> projection;
    std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> easy{nullptr, curl_api().easy_cleanup};
    std::unique_ptr<curl_slist, decltype(&curl_slist_free_all)> headers{nullptr, curl_api().slist_free_all};
    std::shared_ptr<Response> response, cached;
    Metrics* metrics = nullptr;
    Clock::time_point started{};
    Clock::time_point deadline = Clock::now() + std::chrono::seconds(15);
    long status = 0;
    int redirects = 0;
    bool hit = false, oversize = false, pass_full = false, probe = false, force_get = false;
    enum Phase { queued, active, done } phase = queued;
    size_t* remaining = nullptr;
    size_t output_limit = 0, next_check = 0;
    bool stopped = false, discover = false;
    bool offer_markdown() const;
    bool can_stop();

    Request(View input, std::shared_ptr<Options> options, bool follow)
        : source(input), projection(std::move(options)) {
        if (follow) normalize(true);
    }

    void normalize(bool follow) {
        url = resolve_url("", source);
        if (url.empty()) {
            source.clear();
            error = "expected HTTP(S) URL without credentials";
        } else if (follow) {
            allowed_origin = origin(url);
            if (allowed_origin.empty()) error = "missing URL origin";
        }
    }

    bool retry_as_get() const {
        if (!cached) return false;
        if (status == 304) return cached->policy.conflicts_with(response->policy);
        return probe && (status != 200 || !cached->matches_head(*response));
    }

    static size_t write(char* p, size_t size, size_t count, void* data) noexcept {
        auto& r = *static_cast<Request*>(data);
        size_t n = size * count;
        // Count decoded chunks on every hop, never the body reused on a 304.
        if (r.metrics) r.metrics->input_bytes += n;
        if (n > max_body - r.response->body.size()) { r.oversize = true; return 0; }
        if (n > *r.remaining) { r.pass_full = true; return 0; }
        *r.remaining -= n;
        try {
            r.response->body.append(p, n);
            if (r.response->body.size() >= r.next_check && r.can_stop()) {
                r.stopped = true;
                return 0;
            }
        } catch (...) { return 0; }
        return n;
    }

    static size_t header(char* p, size_t size, size_t count, void* data) noexcept {
        auto& response = *static_cast<Request*>(data)->response;
        View line(p, size * count);
        try {
            auto colon = line.find(':');
            if (line.substr(0, 5) == "HTTP/") {
                // Ignore provisional headers (e.g. 103 Early Hints).
                response.policy = {};
                response.type.clear();
                response.encoding.clear();
            } else if (colon != View::npos) {
                auto key = lower(trim(line.substr(0, colon)));
                auto value = trim(line.substr(colon+1));
                if (key == "content-type") {
                    response.type = lower(trim(value.substr(0, value.find(';'))));
                } else if (key == "content-encoding") {
                    response.encoding = lower(value);
                } else response.policy.parse(key, value);
            }
        } catch (...) { return 0; }
        return line.size();
    }

    void configure(bool* local, bool multiplex, bool http3, const string& fixture_ca) {
        response = std::make_shared<Response>();
        curl_api().easy_reset(easy.get());
        headers.reset();
        next_check = 0;
        auto header_line = [&](const char* line) {
            auto* list = curl_api().slist_append(headers.get(), line);
            if (!list) throw runtime_error("cannot configure HTTP headers");
            headers.release();
            headers.reset(list);
        };
        response->markdown_offer = offer_markdown();
        if (response->markdown_offer)
            header_line("Accept: text/markdown, text/html;q=0.9, application/json;q=0.8, */*;q=0.5");
        if (cached) {
            const auto& policy = cached->policy;
            string conditional = policy.etag.empty() ? "If-Modified-Since: " + policy.modified
                                                     : "If-None-Match: " + policy.etag;
            header_line(conditional.c_str());
        }
        started = Clock::now();
        auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - started).count();
        auto set = [&](CURLoption option, auto value) {
            if (curl_api().easy_setopt(easy.get(), option, value) != CURLE_OK)
                throw runtime_error("cannot configure HTTP request");
        };
        set(CURLOPT_URL, url.c_str());
        if (probe) set(CURLOPT_NOBODY, 1L);
        set(CURLOPT_PROXY, "");
        set(CURLOPT_DISALLOW_USERNAME_IN_URL, 1L);
        if (!fixture_ca.empty()) set(CURLOPT_CAINFO, fixture_ca.c_str());
        // Wait for an in-flight same-origin TLS handshake before opening a
        // second connection. ALPN can still negotiate HTTP/1.1, in which case
        // libcurl uses independent connections for concurrent transfers.
        const bool https = url.rfind("https://", 0) == 0;
        if (https) {
            // HTTP_VERSION_3 races QUIC with TCP on capable libcurl builds.
            // A rejected preference leaves the existing h2/h1 path intact.
            bool preferred = http3 && curl_api().easy_setopt(easy.get(), CURLOPT_HTTP_VERSION,
                                                       long(CURL_HTTP_VERSION_3)) == CURLE_OK;
            if (!preferred && multiplex) set(CURLOPT_HTTP_VERSION, long(CURL_HTTP_VERSION_2TLS));
            if (preferred || multiplex) set(CURLOPT_PIPEWAIT, 1L);
        }
#if LIBCURL_VERSION_NUM >= 0x075500
        // Some systems ship older runtime libraries than their build SDK.
        if (curl_api().version_info(CURLVERSION_NOW)->version_num >= 0x075500)
            set(CURLOPT_PROTOCOLS_STR, https ? "https" : "http");
        else
#endif
        {
#ifdef CURL_IGNORE_DEPRECATION
            CURL_IGNORE_DEPRECATION(set(CURLOPT_PROTOCOLS, long(CURLPROTO_HTTP | CURLPROTO_HTTPS));)
#else
            set(CURLOPT_PROTOCOLS, long(CURLPROTO_HTTP | CURLPROTO_HTTPS));
#endif
        }
        set(CURLOPT_OPENSOCKETFUNCTION, open_socket);
        set(CURLOPT_OPENSOCKETDATA, local);
        set(CURLOPT_HTTPHEADER, headers.get());
        set(CURLOPT_ACCEPT_ENCODING, "");
        set(CURLOPT_USERAGENT, VIF_USER_AGENT);
        set(CURLOPT_TIMEOUT_MS, std::max(1L, long(ms)));
        set(CURLOPT_CONNECTTIMEOUT_MS, 5000L);
        set(CURLOPT_NOSIGNAL, 1L);
        set(CURLOPT_WRITEFUNCTION, write);
        set(CURLOPT_WRITEDATA, this);
        set(CURLOPT_HEADERFUNCTION, header);
        set(CURLOPT_HEADERDATA, this);
        set(CURLOPT_PRIVATE, this);
    }
};

using Batch = std::vector<std::unique_ptr<Request>>;

// A pool may serve multiple sites. Slow successes are evidence of useful
// overlap. Overload pauses new work for that origin only, never replays it.
struct Window {
    size_t limit = 8, active = 0, samples = 0, waiting = 0;
    Clock::time_point resume{}, recover{}, used{};

    void observe(CURL* easy, long status, CURLcode code, bool single) {
        auto now = Clock::now();
        used = now;
        if (status == 429 || status == 503 || code == CURLE_OPERATION_TIMEDOUT) {
            curl_off_t seconds = 0;
            curl_api().easy_getinfo(easy, CURLINFO_RETRY_AFTER, &seconds);
            // Count concurrent overload responses as a single reduction.
            if (now >= resume) limit = std::max<size_t>(1, limit / 2);
            auto delay = seconds > 0 ? std::chrono::milliseconds(1000 * std::min<curl_off_t>(seconds, 300))
                                     : std::chrono::milliseconds(100);
            resume = std::max(resume, now + delay);
            recover = resume + std::chrono::seconds(10);
            samples = waiting = 0;
        } else if (code != CURLE_OK || status < 200 || status >= 400) {
            samples = waiting = 0;
        } else if (limit < max_urls && now >= recover) {
            curl_off_t ready = 0, first = 0;
            curl_api().easy_getinfo(easy, CURLINFO_PRETRANSFER_TIME_T, &ready);
            curl_api().easy_getinfo(easy, CURLINFO_STARTTRANSFER_TIME_T, &first);
            if (first - ready >= 3000) ++waiting;
            // A successful index can inform the entire discovery pass. For
            // batches sample early enough to overlap the remaining transfers.
            if (++samples >= (single ? 1u : 2u)) {
                if (waiting * 2 >= samples || limit < 8) limit = std::min(max_urls, limit * 2);
                samples = waiting = 0;
            }
        }
    }
};

class Session {
    bool local = false, localhost_only = false, tls = false, multiplex = false, http3 = false;
    std::map<string, Window> windows;
    size_t remaining = 0;

    Window& window(const string& key) {
        auto it = windows.find(key);
        if (it != windows.end()) return it->second;
        if (windows.size() == 128) {
            // At most 16 entries can be active. Prefer idle, unthrottled entries.
            auto victim = windows.end();
            for (auto i = windows.begin(); i != windows.end(); ++i) {
                if (i->second.active) continue;
                auto age = [](const Window& w) { return std::max(w.used, w.resume); };
                if (victim == windows.end() || age(i->second) < age(victim->second)) victim = i;
            }
            windows.erase(victim);
        }
        return windows[key];
    }
    string fixture, fixture_ca;
    CURLM* multi = nullptr;
    detail::DiskCache disk;
    std::map<string, std::shared_ptr<Response>> cache;
    size_t bytes = 0;

    void remember(const string& key, const std::shared_ptr<Response>& response) {
        while (cache.size() >= 32 || bytes + response->body.size() > 16 * MiB) {
            bytes -= cache.begin()->second->body.size();
            cache.erase(cache.begin());
        }
        cache[key] = response;
        bytes += response->body.size();
    }

    std::shared_ptr<Response> lookup(const string& key) {
        auto it = cache.find(key);
        if (it != cache.end()) return it->second;
        if (disk.enabled()) {
            try {
                auto response = std::make_shared<Response>();
                Json m;
                if (disk.get(key, m, response->body, response->generation) && restore(m, *response)) {
                    remember(key, response);
                    return response;
                }
            } catch (const std::exception&) {} // corrupt or incompatible entry is a miss
        }
        return nullptr;
    }

    void update(const Request& r) {
        auto key = page_key(r.url);
        auto previous = cache.find(key);
        // A concurrent full response for this URL supersedes a validation
        // already in flight. Never put the older body back into the cache.
        if (r.hit && (previous == cache.end() || previous->second != r.cached)) return;
        if (previous != cache.end()) {
            bytes -= previous->second->body.size();
            cache.erase(previous);
        }
        auto& response = *r.response;
        response.fresh_until = response.policy.expiry(r.started, response.type);
        bool keep = !r.stopped && (r.status == 200 || r.status == 304) && !response.policy.no_store &&
                    (response.policy.validator() || Clock::now() < response.fresh_until);
        if (disk.enabled()) {
            try {
                disk.put(key, keep ? metadata(response) : Json(nullptr), response.body,
                         response.generation, r.hit);
            } catch (const std::exception&) {} // disk storage is optional
        }
        if (keep) remember(key, r.response);
    }

    static void check(CURLMcode status) {
        if (status != CURLM_OK) throw runtime_error(curl_api().multi_strerror(status));
    }

    void schedule(Request& r, Clock::time_point& wake) {
        r.phase = Request::done;
        if (!r.error.empty()) return;
        if (r.url.empty()) {
            // Only an exact, previously normalized public fetch can create
            // this key. No raw input ever reaches a socket or a redirect.
            // Follow mode has already normalized and confined all seeds.
            if (disk.enabled() && (!local || (!fixture.empty() && r.source.rfind(fixture, 0) == 0)) &&
                (r.source.rfind("http://", 0) == 0 || r.source.rfind("https://", 0) == 0)) {
                auto known = lookup(r.source);
                if (known && known->compatible(r.offer_markdown()) && Clock::now() < known->fresh_until) {
                    r.url = r.source;
                    r.response = std::move(known);
                    r.status = 200;
                    r.hit = true;
                    return;
                }
            }
            r.normalize(false);
            if (!r.error.empty()) return;
        }
        // Lock every hop, not just the final response, before cache lookup,
        // DNS resolution or connection reuse.
        if (!r.allowed_origin.empty() && origin(r.url) != r.allowed_origin) {
            r.error = "redirect outside seed origin";
            return;
        }
        // Local mode is isolated from public networks. Test fixtures pin one
        // origin even when VIF_ALLOW_LOCALHOST is inherited from the caller.
        if (localhost_only) {
            auto authority = origin(r.url);
            authority.erase(0, authority.find("://") + 3);
            auto port = authority.rfind(':');
            if (port != string::npos && authority.back() != ']') authority.resize(port);
            if (authority != "127.0.0.1" && authority != "localhost" && authority != "[::1]") {
                r.error = "URL outside localhost";
                return;
            }
        } else if (local && (fixture.empty() || r.url.rfind(fixture, 0) != 0)) {
            r.error = "URL outside configured fixture";
            return;
        }
        if (!multi) start_pool();
        if (!tls && r.url.rfind("https://", 0) == 0) {
            r.error = "libcurl lacks HTTPS support";
            return;
        }
        r.cached = r.force_get ? nullptr : lookup(page_key(r.url));
        if (r.cached && !r.cached->compatible(r.offer_markdown())) r.cached.reset();
        if (r.cached && Clock::now() < r.cached->fresh_until) {
            r.response = r.cached;
            r.status = 200;
            r.hit = true;
            return;
        }
        auto& gate = window(origin(r.url));
        auto now = Clock::now();
        gate.used = now;
        if (now >= r.deadline || gate.resume >= r.deadline || gate.resume > now + std::chrono::seconds(2)) {
            r.error = now >= r.deadline ? "HTTP queue timed out" : "origin throttled, retry later";
            return;
        }
        if (now < gate.resume || gate.active >= gate.limit) {
            r.phase = Request::queued;
            if (now < gate.resume) wake = std::min(wake, gate.resume);
            wake = std::min(wake, r.deadline);
            return;
        }
        if (r.cached && !r.cached->policy.validator()) r.cached.reset();
        r.probe = r.cached && r.cached->can_probe();
        if (!r.easy) r.easy.reset(curl_api().easy_init());
        if (!r.easy) throw runtime_error("cannot allocate HTTP request");
        r.configure(&local, multiplex, http3, fixture_ca);
        check(curl_api().multi_add_handle(multi, r.easy.get()));
        r.phase = Request::active;
        ++gate.active;
    }

    void complete(Request& r, CURLcode code, bool single) {
        curl_api().easy_getinfo(r.easy.get(), CURLINFO_RESPONSE_CODE, &r.status);
        curl_api().easy_getinfo(r.easy.get(), CURLINFO_CONTENT_LENGTH_DOWNLOAD_T, &r.response->wire_length);
        check(curl_api().multi_remove_handle(multi, r.easy.get()));
        r.phase = Request::done;
        auto& gate = windows.at(origin(r.url));
        --gate.active;
        gate.observe(r.easy.get(), r.status, code, single);
        if (request::env("VIF_WEB_TRACE")) {
            long version = 0;
            curl_api().easy_getinfo(r.easy.get(), CURLINFO_HTTP_VERSION, &version);
            char line[128];
            std::snprintf(line,sizeof(line), "web http=%s status=%ld window=%zu\n",
                         version == CURL_HTTP_VERSION_3 ? "3" : version == CURL_HTTP_VERSION_2_0 ? "2" :
                         version == CURL_HTTP_VERSION_1_1 ? "1.1" : "other", r.status, gate.limit);
            if (request::active) request::active->errors+=line;
            else std::fputs(line,stderr);
        }
        if (r.stopped && code == CURLE_WRITE_ERROR && r.status == 200) {
            // Intentional short write. A partial representation is never reusable.
            update(r);
            return;
        }
        if (code != CURLE_OK) {
            r.error = r.oversize ? "response exceeds 8 MiB" :
                      r.pass_full ? "batch exceeds 64 MiB" : curl_api().easy_strerror(code);
        } else if (r.status == 429 || r.status == 503) {
            // In particular, never turn an overloaded validation HEAD into a GET.
            r.error = "HTTP " + std::to_string(r.status);
        } else if (r.retry_as_get()) {
            // A changed document or unsupported HEAD must not expose a stale
            // body. Retry once with GET under the original request deadline.
            if (Clock::now() < r.deadline) {
                r.phase = Request::queued;
                r.force_get = true;
            }
            else r.error = "HTTP validation timed out";
        } else if (r.cached && (r.status == 304 || r.probe)) {
            r.response->policy.inherit(r.cached->policy);
            r.cached->policy = std::move(r.response->policy);
            if (!r.response->type.empty()) r.cached->type = std::move(r.response->type);
            r.response = r.cached;
            r.hit = true;
            update(r);
        } else if (r.status >= 300 && r.status <= 399) {
            // Do not send a previous origin's validator through a redirect.
            char* target = nullptr;
            curl_api().easy_getinfo(r.easy.get(), CURLINFO_REDIRECT_URL, &target);
            auto next = target ? resolve_url("", target) : string{};
            if (next.empty() || ++r.redirects > 5 || Clock::now() >= r.deadline ||
                (r.url.rfind("https:", 0) == 0 && next.rfind("http:", 0) == 0)) {
                r.error = "unsafe or excessive redirect";
            } else {
                r.url = std::move(next);
                r.force_get = false;
                r.phase = Request::queued;
            }
        } else if (r.status < 200 || r.status >= 300) {
            r.error = "HTTP " + std::to_string(r.status);
        } else update(r);
    }

public:
    Session() {
        if (const char* port = request::env("VIF_FIXTURE_PORT")) {
            local = true;
            // An ephemeral test CA is usable only in single-origin loopback
            // mode. Keep certificate and hostname verification enabled.
            if (const char* ca = request::env("VIF_FIXTURE_CA")) fixture_ca = ca;
            View value(port);
            if (!value.empty() && value.size() <= 5 && value.find_first_not_of("0123456789") == View::npos &&
                std::stoi(port) > 0 && std::stoi(port) <= 65535)
                fixture = (fixture_ca.empty() ? "http://" : "https://") + string("127.0.0.1:") + port + "/";
        } else if (auto allow = request::env("VIF_ALLOW_LOCALHOST"); allow && View(allow) == "1") {
            local = localhost_only = true;
        }
        disk.configure(localhost_only ? "v2 localhost" : "v2 " + fixture + " " + fixture_ca);
    }

    void start_pool() {
        runtime.ensure();
        multi = curl_api().multi_init();
        if (!multi) throw runtime_error("curl pool initialization failed");
        check(curl_api().multi_setopt(multi, CURLMOPT_MAXCONNECTS, 16L));
        const auto* info = curl_api().version_info(CURLVERSION_NOW);
        const auto features = info->features;
        // Before 7.88, HTTP/3 did not provide automatic TCP fallback.
        http3 = info->version_num >= 0x075800 && (features & CURL_VERSION_HTTP3);
        tls = features & CURL_VERSION_SSL;
        multiplex = tls && (features & CURL_VERSION_HTTP2) &&
            curl_api().multi_setopt(multi, CURLMOPT_PIPELINING, long(CURLPIPE_MULTIPLEX)) == CURLM_OK;
    }
    ~Session() {
        if (multi) curl_api().multi_cleanup(multi);
    }

    void fetch(Batch& requests, Budget budget, size_t start = 0) {
        // The multi handle survives the batch and owns libcurl's connection pool.
        remaining = max_pass_bytes;
        try {
            for (;;) {
                auto wake = Clock::time_point::max();
                for (size_t i = start; i < requests.size(); ++i) {
                    auto& r = *requests[i];
                    if (r.phase != Request::queued) continue;
                    r.metrics = budget.metrics;
                    r.output_limit = budget.max_bytes;
                    r.remaining = &remaining;
                    schedule(r, wake);
                }
                if (!multi) break; // All items were fresh or rejected before network setup.
                int running = 0;
                check(curl_api().multi_perform(multi, &running));
                int left = 0;
                bool completed = false;
                while (auto* message = curl_api().multi_info_read(multi, &left)) {
                    if (message->msg != CURLMSG_DONE) continue;
                    Request* r = nullptr;
                    curl_api().easy_getinfo(message->easy_handle, CURLINFO_PRIVATE, &r);
                    complete(*r, message->data.result, requests.size() - start == 1);
                    completed = true;
                }
                if (completed) continue; // A slot, redirect or validation GET may now be ready.
                if (!running && wake == Clock::time_point::max()) break;
                auto wait = std::chrono::ceil<std::chrono::milliseconds>(wake - Clock::now()).count();
                check(curl_api().multi_poll(multi, nullptr, 0, int(std::clamp<decltype(wait)>(wait, 1, 250)), nullptr));
            }
        } catch (...) {
            for (auto& r : requests) if (r->phase == Request::active)
                curl_api().multi_remove_handle(multi, r->easy.get());
            for (auto& entry : windows) entry.second.active = 0;
            throw;
        }
    }
};

string detect(const Request& request) {
    auto& type = request.response->type;
    auto body = trim(request.response->body);
    if (type == "application/pdf") return "pdf";
    if (type.find("json") != string::npos) return "json";
    if (type.find("csv") != string::npos) return "csv";
    if (type == "text/markdown" || type.find("html") != string::npos) return "markdown";
    if (!type.empty() && type != "application/octet-stream") return "text";
    if (body.substr(0, 5) == "%PDF-") return "pdf";
    if (body.substr(0, 1) == "<") return "markdown";
    if (body.substr(0,1) == "{" || body.substr(0,1) == "[") return "json";
    return "text";
}

size_t encoded(const Json& value) {
    return value.dump(-1, ' ', false, Json::error_handler_t::replace).size();
}

// Count the JSON escapes once. This is also the exact byte offset separating
// visible and omitted headings when the document is clipped without a query.
size_t prefix_size(View text, size_t limit) {
    size_t used = 2, n = 0;
    for (; n < text.size(); ++n) {
        auto c = static_cast<unsigned char>(text[n]);
        used += escaped_width(c);
        if (used > limit) break;
    }
    while (n && n < text.size() && (text[n] & 0xc0) == 0x80) --n;
    return n;
}

// Preserve complete JSON values (or a UTF-8 prefix of text) rather than
// cutting through an escape, row, link or object in the serialized response.
void clip(Json& data, size_t limit) {
    if (data.is_string()) {
        auto& text = data.get_ref<string&>();
        text.resize(prefix_size(text, limit));
        // A server may send malformed UTF-8. Replacement can increase size.
        if (encoded(data) <= limit) return;
        size_t low = 0, high = text.size();
        while (low < high) {
            size_t mid = (low + high + 1) / 2;
            if (encoded(text.substr(0, mid)) <= limit) low = mid;
            else high = mid - 1;
        }
        while (low && low < text.size() && (text[low] & 0xc0) == 0x80) --low;
        text.resize(low);
    } else if (data.is_structured()) {
        size_t left = limit - 2;
        for (auto it = data.begin(); it != data.end(); ++it) {
            size_t size = encoded(*it) + (it == data.begin() ? 0 : 1);
            if (data.is_object()) size += encoded(it.key()) + 1;
            if (size > left) { data.erase(it, data.end()); break; }
            left -= size;
        }
    } else data = nullptr;
}

struct Options {
    string format, selector, path, query;
    bool include_chrome, first;
    Json columns;
    std::unique_ptr<LineFilter> filter;
    explicit Options(const Json& args, const Json& defaults) {
        format = args.value("format", "auto");
        query = args.value("query", defaults.value("query", ""));
        first = args.value("first_match", false);
        include_chrome = args.value("include_chrome", defaults.value("include_chrome", false));
        selector = args.value("selector", "");
        path = args.value("path", "");
        columns = args.value("columns", Json::array());
        if (args.contains("filter"))
            filter = std::make_unique<LineFilter>(args["filter"].get_ref<const string&>());
        if (path.size() > 512 || selector.size() > 512 || query.size() > 2048 ||
            selector.find('\0') != string::npos || !columns.is_array() || columns.size() > 128)
            throw runtime_error("invalid or oversized projection");
        for (auto& column : columns)
            if (!column.is_string()) throw runtime_error("expected CSV column names");
        if (format == "auto") {
            if (!path.empty()) format = "json";
            else if (!columns.empty()) format = "csv";
            else if (!selector.empty()) format = "markdown";
        }
        if (first) {
            bool exact_id = selector.size() > 1 && selector.front() == '#' &&
                selector.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-", 1) == View::npos;
            bool exact_path = format == "json" && !path.empty() && path != "$" && path.find("[*]") == string::npos;
            if ((!exact_id && !exact_path) || !query.empty() || filter || format == "links" ||
                defaults.contains("follow_links"))
                throw runtime_error("first_match requires an unranked exact JSON path or #id without link discovery");
        }
        static const Json formats = {"auto","markdown","text","html","links","pdf","json","csv"};
        if (std::find(formats.begin(), formats.end(), format) == formats.end() ||
            (!path.empty() && format != "json") || (!columns.empty() && format != "csv") ||
            (filter && (format == "json" || format == "csv" || format == "links")) ||
            (!selector.empty() && format != "markdown" && format != "html" &&
             format != "text" && format != "links"))
            throw runtime_error("unsupported format or incompatible projection");
    }

    Projection project(const Request& r, const string& mode, size_t limit) const {
        View body = r.response->body;
#ifndef VIF_ENABLE_PDF
        if (mode == "pdf" || detect(r) == "pdf" || body.substr(0, 5) == "%PDF-")
            throw runtime_error("vif was built without PDF support");
#else
        if (mode == "pdf") return pdf(body, limit);
#endif
        if (filter && (mode == "json" || mode == "csv"))
            throw runtime_error("filter requires Markdown or text");
        if (mode == "json") return project_json(body, path, limit, first);
        if (mode == "csv") return csv(body, columns, limit);
        if (r.response->type == "text/markdown") {
            if (!selector.empty() || mode == "links") throw runtime_error("HTML required for CSS or link selection");
            return {string(body)};
        }
        if (selector.empty() && ((mode == "text" && detect(r) != "markdown") ||
            (mode == "markdown" && detect(r) == "text")))
            return {string(body)};
        return html(body, r.url, mode, selector, limit, bool(filter) || !query.empty(), include_chrome, {}, first);
    }

    void select_sections(Projection& p, Json& item, size_t limit) const {
        auto& original = p.data.get_ref<string&>();
        auto base = encoded(item) + View(R"(,"data":)").size();
        if (query.empty() && base + 2 + original.size() <= limit && base + encoded(p.data) <= limit) return;
        auto reserved = base + View(R"(,"truncated":true)").size();
        size_t room = limit > reserved ? limit - reserved : 0;
        Sections sections(original, !query.empty(), room, p.plain_headings);
        string ranked;
        if (!query.empty()) {
            auto available = p.truncated ? room : limit - std::min(limit, base);
            ranked = sections.rank(query, available, p.truncated);
        }
        auto& data = query.empty() ? original : ranked;
        // Keep the heading index small and charge it to the same URL share.
        size_t toc = std::min<size_t>(320, room / 6);
        if (room >= 100) toc = std::max<size_t>(toc, 45);
        constexpr auto field = View(R"(,"omitted_headings":[])").size();
        if (toc > field) {
            auto bytes = data.size() + 2 <= room ? encoded(data) : room + 1;
            if (bytes <= room) toc = std::min(toc, room - bytes);
            else if (!query.empty()) toc = 0;
        }
        if (toc > field) {
            size_t shown = prefix_size(data, room - toc);
            auto titles = sections.omitted(shown, toc - field);
            if (!titles.empty()) {
                size_t actual = field + encoded(titles) - 2;
                auto visible = prefix_size(data, room - actual);
                if (visible > shown) titles = sections.omitted(visible, actual - field + 1);
                if (!titles.empty()) item["omitted_headings"] = std::move(titles);
            }
        }
        if (!query.empty()) original = std::move(ranked);
    }

    Json result(const Request& r, size_t index, size_t limit) const {
        Json item = {{"url", r.source}, {"status", r.status}, {"cache", r.hit ? "hit" : "miss"}};
        // A long query string alone can exceed a URL's entire share. Retain
        // the association by zero-based input index and leave room for data.
        if (encoded(item) + 80 > limit && r.source.size() > 16) {
            item.erase("url");
            item["url_index"] = index;
        }
        if (!r.error.empty()) {
            item["error"] = r.error;
            return item;
        }
        string mode = format == "auto" ? detect(r) : format;
        item["format"] = mode;
        try {
            // Scan the whole document before applying the output budget. Bound
            // expansion from resolved links and decoded PDF text separately.
            bool text = mode == "markdown" || mode == "html" || mode == "text" || mode == "pdf";
            auto projected = project(r, mode, text ? 2 * max_body : limit);
            if (r.stopped) {
                item["early_stop"] = true;
                if (!first) projected.truncated = true;
            }
            if (projected.extracted_from) item["extracted_from"] = projected.extracted_from;
            if (filter) filter->apply(projected, 2 * max_body);
            if (projected.needs_browser) item["needs_browser"] = true;
            if (text) select_sections(projected, item, limit);
            const size_t overhead = encoded(item) + View(R"(,"data":)").size();
            const size_t bytes = text && projected.data.get_ref<const string&>().size() > limit
                ? limit + 1 : encoded(projected.data);
            projected.truncated |= overhead + bytes > limit;
            if (projected.truncated) {
                size_t reserved = overhead + View(R"(,"truncated":true)").size();
                size_t room = limit > reserved + 4 ? limit - reserved : 4;
                if (bytes > room) clip(projected.data, room);
            }
            item["data"] = std::move(projected.data);
            if (projected.truncated) item["truncated"] = true;
        } catch (const std::exception& error) {
            item["error"] = error.what();
            if (r.metrics) r.metrics->error_kind = "web_url";
        }
        return item;
    }
};

bool Request::offer_markdown() const {
    const auto& p = *projection;
    // Discovery and CSS depend on the actual HTML DOM.
    return !discover && p.selector.empty() &&
           (p.format == "auto" || p.format == "html" || p.format == "markdown");
}

bool Request::can_stop() {
    const auto& options = *projection;
    const auto& body = response->body;
    const auto& type = response->type;
    // Probe geometric prefixes so a target late in a document costs O(n).
    next_check = std::max<size_t>(4096, body.size() * 2);
    long code = 0;
    curl_api().easy_getinfo(easy.get(), CURLINFO_RESPONSE_CODE, &code);
    if (code != 200 || cached || discover || !options.query.empty() ||
        options.filter || body.compare(0, 5, "%PDF-") == 0) {
        next_check = max_body + 1;
        return false;
    }
    curl_off_t length = -1;
    curl_api().easy_getinfo(easy.get(), CURLINFO_CONTENT_LENGTH_DOWNLOAD_T, &length);
    if (response->encoding.empty() && length >= 0 && size_t(length) <= body.size()) return false;
    if (options.first) {
        if (!options.path.empty()) {
            try {
                project_json(body, options.path, output_limit, true);
                return true;
            } catch (const runtime_error&) { return false; } // incomplete or invalid
        }
        return type == "text/html" && closed_html_id(body, options.selector);
    }
    if (!options.selector.empty() || (options.format != "auto" && options.format != "text" &&
        options.format != "markdown" && options.format != "html")) return false;
    // Save small, complete responses for cache reuse and heading discovery.
    // Four bytes of slack keep a split UTF-8 character beyond the output.
    if (body.size() <= output_limit + 4) return false;
    if ((type == "text/plain" && options.format != "html") || type == "text/markdown")
        return length >= 65536 || body.size() >= 65536;
    if (type != "text/html" || options.include_chrome ||
        (length < 262144 && body.size() < 262144)) return false;
    // A later <main> can displace an article or the entire body. Require
    // committed text in the selected main landmark before ending a transfer.
    try {
        return stable_html_prefix(body, url, options.format == "text" ? "text" : "markdown", output_limit);
    } catch (const runtime_error&) { return false; }
}

void check_keys(const Json& object, std::initializer_list<View> keys) {
    if (!object.is_object()) throw runtime_error("expected web_query object");
    for (auto it = object.begin(); it != object.end(); ++it)
        if (std::find(keys.begin(), keys.end(), it.key()) == keys.end())
            throw runtime_error("unknown or incompatible web_query argument");
}

Batch parse_batch(const Json& args) {
    bool mixed = args.contains("requests");
    if (mixed) check_keys(args, {"requests", "follow_links", "query", "include_chrome", "max_bytes", "max_tokens"});
    else check_keys(args, {"urls", "format", "selector", "columns", "path", "filter",
                           "query", "include_chrome", "first_match", "follow_links", "max_bytes", "max_tokens"});
    if (!mixed && !args.contains("urls")) throw runtime_error("expected urls or requests");
    auto& inputs = args.at(mixed ? "requests" : "urls");
    if (!inputs.is_array() || inputs.empty() || inputs.size() > max_urls)
        throw runtime_error("expected 1 to 16 URLs or requests");
    Batch requests;
    std::shared_ptr<Options> options;
    if (!mixed) options = std::make_shared<Options>(args, args);
    for (auto& input : inputs) {
        if (mixed) {
            check_keys(input, {"url", "format", "selector", "columns", "path", "filter", "query", "include_chrome", "first_match"});
            if (!input.contains("url")) throw runtime_error("request missing url");
            options = std::make_shared<Options>(input, args);
        }
        auto& url = mixed ? input.at("url") : input;
        if (!url.is_string() || url.get_ref<const string&>().size() > 4096)
            throw runtime_error("expected URL strings up to 4096 bytes");
        requests.push_back(std::make_unique<Request>(
            url.get_ref<const string&>(), options, args.contains("follow_links")));
        requests.back()->discover = args.contains("follow_links");
#ifndef VIF_ENABLE_PDF
        if (options->format == "pdf") requests.back()->error = "vif was built without PDF support";
#endif
    }
    return requests;
}

struct Follow {
    string selector;
    size_t max_pages;
    std::unique_ptr<LineFilter> pattern;

    explicit Follow(const Json& options) {
        check_keys(options, {"selector", "pattern", "max_pages"});
        selector = options.value("selector", "a[href]");
        if (selector.empty() || selector.size() > 512 || selector.find('\0') != string::npos)
            throw runtime_error("expected follow_links selector");
        auto count = options.value("max_pages", Json(4));
        if (!count.is_number_integer() || count < 1 || count > max_urls)
            throw runtime_error("expected max_pages from 1 to 16");
        max_pages = count.get<size_t>();
        if (options.contains("pattern"))
            pattern = std::make_unique<LineFilter>(options["pattern"].get_ref<const string&>());
    }

    // A single discovery pass over the original HTML seeds. Stream hrefs in
    // document order, independent of the projection and tool output budget.
    bool discover(Batch& batch) {
        size_t seeds = batch.size();
        std::set<string> seen;
        for (auto& input : batch) {
            if (!input->source.empty()) seen.insert(page_key(resolve_url("", input->source)));
            seen.insert(page_key(input->url));
        }
        for (size_t i = 0; i < seeds; ++i) {
            auto& seed = *batch[i];
            if (!seed.error.empty() || detect(seed) != "markdown" || seed.response->type == "text/markdown") continue;
            if (pattern) pattern->begin();
            auto visit = [&](const string& link) {
                if (link.size() > 4096 || origin(link) != seed.allowed_origin) return true;
                auto url = page_key(link);
                if (seen.count(url) || (pattern && !pattern->matches(url))) return true;
                if (batch.size() == seeds + max_pages) return false;
                seen.insert(url);
                batch.push_back(std::make_unique<Request>(url, seed.projection, true));
                return true;
            };
            size_t start = batch.size();
            try {
                if (html(seed.response->body, seed.url, "links", selector, max_body, false, true, visit).truncated)
                    return true;
            } catch (const std::exception& error) {
                while (batch.size() > start) {
                    seen.erase(batch.back()->source);
                    batch.pop_back();
                }
                seed.error = error.what();
            }
        }
        return false;
    }
};
} // namespace
} // namespace vif::web

namespace vif {
Json web_schema() {
    return Json::parse(R"({
      "type":"object","properties":{
        "urls":{"type":"array","minItems":1,"maxItems":16,"items":{"type":"string"}},
        "requests":{"type":"array","minItems":1,"maxItems":16,"items":{"type":"object"}},
        "follow_links":{"type":"object","properties":{
          "selector":{"type":"string"},"pattern":{"type":"string"},
          "max_pages":{"type":"integer","minimum":1,"maximum":16,"default":4}
        },"additionalProperties":false},
        "query":{"type":"string"},"include_chrome":{"type":"boolean"},
        "first_match":{"type":"boolean","description":"Stop at the first complete exact JSON path or #id. Unread tail is not validated."},
        "format":{"type":"string"},"filter":{"type":"string"},"selector":{"type":"string"},
        "path":{"type":"string"},"columns":{"type":"array","items":{"type":"string"}},
        "max_bytes":{"type":"integer"},"max_tokens":{"type":"integer"}
      }
    })");
}

Json web_query(const Json& args, Budget budget) {
    using namespace web;
    static std::mutex lock;
    std::unique_lock<std::mutex> guard(lock,std::defer_lock);
    if (!request::active) guard.lock();
    // A CLI request gets its own cache policy and localhost/CA settings.
    // Only MCP retains a pool across calls with a fixed configuration.
    static std::unique_ptr<Session> mcp;
    std::unique_ptr<Session> cli;
    auto& pool=request::active ? cli : mcp;
    if (!pool) pool=std::make_unique<Session>();
    Session& session=*pool;
    auto requests = parse_batch(args);
    std::unique_ptr<Follow> follow;
    if (args.contains("follow_links")) follow = std::make_unique<Follow>(args.at("follow_links"));
    session.fetch(requests, budget);
    auto seeds = requests.size();
    bool truncated = follow && follow->discover(requests);
    if (requests.size() > seeds) session.fetch(requests, budget, seeds);
    Json out = {{"results", Json::array()}, {"truncated", truncated}};
    size_t left = budget.max_bytes - encoded(out);
    size_t remaining = requests.size();
    for (auto& request : requests) {
        size_t index = requests.size() - remaining;
        size_t comma = index > 0 ? 1 : 0;
        if (left <= comma) { out["truncated"] = true; break; }
        auto share = std::min(left, std::max<size_t>(160, left / remaining));
        auto item = request->projection->result(*request, index, share - comma);
        size_t bytes = encoded(item) + comma;
        if (bytes > left) { out["truncated"] = true; break; }
        if (item.value("truncated", false)) out["truncated"] = true;
        out["results"].push_back(std::move(item));
        left -= bytes;
        --remaining;
    }
    if (auto* metrics = budget.metrics) {
        // Include fetched URLs that did not fit the serialized output.
        for (const auto& request : requests) {
            metrics->cache_hit |= request->hit;
            if (!request->error.empty()) metrics->error_kind = "web_url";
        }
    }
    return out;
}
} // namespace vif
