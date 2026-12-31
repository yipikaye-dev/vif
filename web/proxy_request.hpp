#pragma once
#include <algorithm>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <map>
#include <string>
#include <string_view>
#include <sys/socket.h>
#include <vector>

// Parsing is independent of libcurl and decompression. The same bounded
// receiver is exercised with private socket pairs in the property tests.
namespace vif::proxy::http {
using std::string;
using View = std::string_view;
using Clock = std::chrono::steady_clock;
constexpr size_t max_headers = 64 * 1024;
constexpr size_t max_body = 32 * 1024 * 1024;

inline bool send_all(int fd, View data) {
    while (!data.empty()) {
        const auto n = send(fd, data.data(), data.size(), 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        data.remove_prefix(size_t(n));
    }
    return true;
}

inline string lower(View v) {
    string s(v);
    for (auto& c : s) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return s;
}

inline bool printable(View s) {
    return std::all_of(s.begin(), s.end(), [](unsigned char c) { return c >= 32 && c != 127; });
}

template<class T>
bool number(View text, T& value, int base = 10) {
    auto end = text.data() + text.size();
    auto result = std::from_chars(text.data(), end, value, base);
    return result.ec == std::errc{} && result.ptr == end;
}

// A connection services exactly one POST. Never use client headers to pick
// the destination, and never pass inbound framing to the upstream provider.
struct Reader {
    int fd;
    Clock::time_point deadline = Clock::now() + std::chrono::seconds(30);
    string data;
    size_t pos = 0, framing_left = max_headers;

    explicit Reader(int socket) : fd(socket) {}

    void more() {
        if (Clock::now() > deadline) throw 408;
        if (pos) { data.erase(0, pos); pos = 0; }
        char chunk[16384];
        ssize_t n;
        do n = recv(fd, chunk, sizeof(chunk), 0); while (n < 0 && errno == EINTR);
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) throw 408;
        if (n <= 0) throw 400;
        data.append(chunk, size_t(n));
    }
    string line() {
        size_t end;
        while ((end = data.find('\n', pos)) == string::npos) {
            if (data.size() - pos > max_headers) throw 431;
            more();
        }
        if (end == pos || data[end-1] != '\r') throw 400;
        if (end + 1 - pos > std::min(max_headers, framing_left)) throw 431;
        framing_left -= end + 1 - pos;
        string s = data.substr(pos, end - 1 - pos);
        pos = end + 1;
        if (!printable(s)) throw 400;
        return s;
    }
    void append(string& body, size_t length) {
        if (length > max_body - body.size()) throw 413;
        while (length) {
            if (pos == data.size()) more();
            auto n = std::min(length, data.size() - pos);
            body.append(data, pos, n);
            pos += n;
            length -= n;
        }
    }
};

template<class Headers>
struct Request {
    string route, query, body, session, encoding;
    Headers headers;
    bool continued = false;
    std::vector<string> auth_values;

    void receive(int fd, const string& authority, const string& port) {
        Reader reader{fd};
        const string start = reader.line();
        const bool health=start=="GET /_vif/health HTTP/1.1";
        if (!health && start.rfind("POST ", 0)) throw 405;
        auto end = start.find(' ', 5);
        if (end == string::npos || start.substr(end) != " HTTP/1.1") throw 400;
        auto target = start.substr(5, end-5);
        const auto q = target.find('?');
        route = target.substr(0, q);
        if (q != string::npos) query = target.substr(q);
        if (!health && route != "/v1/responses" && route != "/api/v1/responses" && route != "/v1/chat/completions" &&
            route != "/api/v1/chat/completions" && route != "/v1/messages") throw 404;
        if (target.size() > 8192 || query.find_first_of("#\\") != string::npos) throw 400;
        std::map<string, string> fields;
        for (;;) {
            string line = reader.line();
            if (line.empty()) break;
            auto colon = line.find(':');
            if (!colon || colon == string::npos) throw 400;
            auto name = lower(View(line).substr(0, colon));
            if (name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789!#$%&'*+-.^_~|") != string::npos)
                throw 400;
            auto from = line.find_first_not_of(' ', colon + 1);
            auto value = from == string::npos ? "" : line.substr(from, line.find_last_not_of(' ') - from + 1);
            if (!fields.emplace(name, value).second) throw 400;
        }
        // Reject cross-site requests and DNS rebinding against the local listener.
        const auto host = lower(fields["host"]);
        if ((host != authority && host != "localhost:" + port) || fields.count("origin") ||
            fields.count("sec-fetch-site")) throw 403;
        if (health) {route="/_vif/health"; return;}
        if (fields.count("session_id")) session=fields.at("session_id");
        encoding = fields.count("content-encoding") ? lower(fields.at("content-encoding")) : "identity";
        if (encoding != "identity" && encoding != "gzip" && encoding != "deflate"
#ifdef VIF_PROXY_ZSTD
            && encoding != "zstd"
#endif
        ) throw 415;
        if (fields.count("content-type")) {
            const auto type = lower(fields.at("content-type"));
            if (type != "application/json" && type.rfind("application/json;", 0)) throw 415;
        }
        const bool chunked = fields.count("transfer-encoding");
        size_t length = 0;
        if (chunked) {
            if (fields.count("content-length") || lower(fields.at("transfer-encoding")) != "chunked") throw 400;
        } else if (!number(fields["content-length"], length)) throw 400;
        if (length > max_body) throw 413;
        if (fields.count("expect") && (lower(fields.at("expect")) != "100-continue" ||
            !send_all(fd, "HTTP/1.1 100 Continue\r\n\r\n"))) throw 417;
        continued = fields.count("expect");
        // Do not forward cookies, proxies, redirects or arbitrary hop-by-hop headers.
        headers.add("Content-Type: application/json");
        headers.add("Accept-Encoding: identity"); // stream SSE keepalives without a compression buffer
        headers.add("Expect:");
        for (auto name : {"authorization", "x-api-key", "api-key", "accept", "user-agent",
                          "anthropic-version", "anthropic-beta", "openai-organization", "openai-project",
                          "openai-beta", "idempotency-key", "x-client-request-id", "session_id",
                          "chatgpt-account-id", "x-codex-turn-state", "x-codex-turn-metadata",
                          "originator", "http-referer", "x-title"}) {
            auto it = fields.find(name);
            if (it != fields.end()) headers.add(it->first + ": " + it->second);
        }
        for (auto name : {"authorization", "api-key", "x-api-key"})
            if (fields.count(name) && !fields.at(name).empty()) auth_values.push_back(fields.at(name));
        if (!chunked) {
            body.reserve(length);
            reader.append(body, length);
        } else {
            // Chunk framing is separate from request headers. A large history
            // can have thousands of small chunks, even on trusted clients.
            reader.framing_left = 1024 * 1024;
            for (;;) {
                const string chunk = reader.line();
                if (!number(View(chunk).substr(0, chunk.find(';')), length, 16)) throw 400;
                if (!length) break;
                reader.append(body, length);
                if (!reader.line().empty()) throw 400;
            }
            // Never allow trailers to override authentication or framing.
            while (!reader.line().empty()) {}
        }
    }
};
} // namespace vif::proxy::http
