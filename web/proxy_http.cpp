#include "proxy_http.hpp"
#include "../native/auto_report.hpp"
#include "../native/doctor.hpp"
#include "../native/ipc.h"
#include "../native/service.hpp"
#include "proxy_usage.hpp"
#include "proxy_request.hpp"
#include "curl_api.hpp"
#include "web.hpp"

#include <algorithm>
#include <arpa/inet.h>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <csignal>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <netinet/tcp.h>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <sys/socket.h>
#include <sys/file.h>
#include <thread>
#include <unistd.h>
#include <vector>
#include <zlib.h>
#ifdef __APPLE__
#include <dlfcn.h>
#endif
#ifdef VIF_PROXY_ZSTD
#include <zstd.h>
#endif

extern char** environ;

namespace vif {
namespace {
using std::string;
using View = std::string_view;
using web::curl_api;
using Clock = std::chrono::steady_clock;
using proxy::http::max_body;
using proxy::http::max_headers;
using proxy::http::printable;
using proxy::http::send_all;
using proxy::http::number;
using proxy::http::lower;

// Decode only the request entity. libcurl calculates fresh framing after
// transformation, so we never forward Content-Encoding or Content-Length.
// Bound both wire and decoded sizes, even for streams with no declared size.
void emit(string& out, const char* data, size_t n) {
    if (n > max_body - out.size()) throw 413;
    out.append(data, n);
}

#ifdef VIF_PROXY_ZSTD
string unzstd(View raw) {
    const auto size = ZSTD_getFrameContentSize(raw.data(), raw.size());
    if (size == ZSTD_CONTENTSIZE_ERROR) throw 400;
    if (size != ZSTD_CONTENTSIZE_UNKNOWN && size > max_body) throw 413;
    string out;
    if (size != ZSTD_CONTENTSIZE_UNKNOWN) out.reserve(size_t(size));
    using Stream = std::unique_ptr<ZSTD_DStream, decltype(&ZSTD_freeDStream)>;
    Stream stream(ZSTD_createDStream(), ZSTD_freeDStream);
    if (!stream || ZSTD_isError(ZSTD_initDStream(stream.get())) ||
        ZSTD_isError(ZSTD_DCtx_setParameter(stream.get(), ZSTD_d_windowLogMax, 25))) throw 502;
    ZSTD_inBuffer in{raw.data(), raw.size(), 0};
    char block[32768];
    for (;;) {
        ZSTD_outBuffer next{block, sizeof(block), 0};
        const auto pos = in.pos;
        auto remaining = ZSTD_decompressStream(stream.get(), &next, &in);
        if (ZSTD_isError(remaining) || (!next.pos && in.pos == pos)) throw 400;
        emit(out, block, next.pos);
        if (!remaining && in.pos == in.size) return out;
    }
}
#endif

struct Zlib {
#ifdef __APPLE__
    // Keep zlib off the CLI startup path, just like the system libcurl.
    static void* symbol(const char* name) {
        static void* const handle = dlopen("/usr/lib/libz.1.dylib", RTLD_NOW | RTLD_LOCAL | RTLD_FIRST);
        auto* fn = handle ? dlsym(handle, name) : nullptr;
        if (!fn) throw 415;
        return fn;
    }
    decltype(&inflateInit2_) init = reinterpret_cast<decltype(init)>(symbol("inflateInit2_"));
    decltype(&inflate) step = reinterpret_cast<decltype(step)>(symbol("inflate"));
    decltype(&inflateEnd) finish = reinterpret_cast<decltype(finish)>(symbol("inflateEnd"));
#else
    decltype(&inflateInit2_) init = inflateInit2_;
    decltype(&inflate) step = inflate;
    decltype(&inflateEnd) finish = inflateEnd;
#endif
};

string unzlib(View raw, bool gzip) {
    static const Zlib z;
    z_stream stream{};
    stream.next_in = reinterpret_cast<Bytef*>(const_cast<char*>(raw.data()));
    stream.avail_in = uInt(raw.size());
    if (z.init(&stream, gzip ? 31 : 15, ZLIB_VERSION, sizeof(stream)) != Z_OK) throw 502;
    std::unique_ptr<z_stream, decltype(z.finish)> guard(&stream, z.finish);
    string out;
    char block[32768];
    for (;;) {
        stream.next_out = reinterpret_cast<Bytef*>(block);
        stream.avail_out = sizeof(block);
        auto status = z.step(&stream, Z_NO_FLUSH);
        emit(out, block, sizeof(block) - stream.avail_out);
        if (status == Z_STREAM_END && !stream.avail_in) return out;
        if (status != Z_OK) throw 400;
    }
}

struct Socket {
    int fd;
    void reset() { if (fd >= 0) close(fd); fd=-1; }
    ~Socket() { reset(); }
};

struct Headers {
    curl_slist* head = nullptr;
    ~Headers() { if (head) curl_api().slist_free_all(head); }
    void add(const string& s) {
        auto* next = curl_api().slist_append(head, s.c_str());
        if (!next) throw 502;
        head = next;
    }
};

using Request = proxy::http::Request<Headers>;

struct Reply {
    int fd;
    int status = 0;
    bool started = false, no_body = false;
    string headers;
    Clock::time_point activity = Clock::now();
    bool idle = false;
    const char* client_error = nullptr;
    bool upstream_bytes = false;
    CURLcode transfer = CURLE_OK, retried = CURLE_OK;
    size_t post_bytes = 0;
    ProxyFinish finish;
    proxy::UsageTap tap;

    explicit Reply(int socket) : fd(socket) {}

    bool deliver(View bytes) {
        if (send_all(fd, bytes)) return true;
        client_error = (errno == EAGAIN || errno == EWOULDBLOCK) ? "client_timeout" : "client_abort";
        return false;
    }

    // A provider can reject a request at HTTP level, fail inside a 200
    // event stream, or disconnect without sending any status at all.
    void report(int failure) {
        auto m = tap.finish(Clock::now());
        m.post_bytes = post_bytes;
        m.curl_code = int(transfer == CURLE_OK ? retried : transfer);
        m.retry_curl_code = int(retried);
        if (status >= 200 && status <= 599) m.http_status = status;
        if (client_error) m.error_kind = client_error;
        else if (m.http_status >= 500) m.error_kind = "upstream_5xx";
        else if (m.http_status >= 400) m.error_kind = "upstream_4xx";
        else if (m.http_status >= 300) m.error_kind = "upstream_3xx";
        else if (idle || transfer == CURLE_OPERATION_TIMEDOUT) m.error_kind = "upstream_timeout";
        else if (transfer == CURLE_GOT_NOTHING || transfer == CURLE_PARTIAL_FILE ||
                 transfer == CURLE_RECV_ERROR || transfer == CURLE_SEND_ERROR ||
                 transfer == CURLE_HTTP2_STREAM) m.error_kind = "upstream_disconnect";
        else if (transfer != CURLE_OK && transfer != CURLE_WRITE_ERROR) m.error_kind = "upstream_network";
        else if (failure || !m.http_status) m.error_kind = "proxy";
        else if (!m.ok) m.error_kind = "upstream_error";
        m.ok = !m.error_kind;
        finish(m);
    }

    // A long-running Responses stream may stay healthy for more than ten
    // minutes. Reset the idle timer on every byte, including SSE comments.
    static int progress(void* opaque, curl_off_t, curl_off_t, curl_off_t, curl_off_t) noexcept {
        auto& r = *static_cast<Reply*>(opaque);
        r.idle = Clock::now() - r.activity > std::chrono::minutes(10);
        return r.idle;
    }

    static size_t header(char* ptr, size_t size, size_t n, void* opaque) noexcept {
        auto& r = *static_cast<Reply*>(opaque);
        r.activity = Clock::now();
        r.upstream_bytes = true;
        const size_t bytes = size * n;
        try {
            if (r.started) return bytes; // ignore trailers
            View line(ptr, bytes);
            if (line.size() < 2 || line.substr(line.size()-2) != "\r\n") return 0;
            line.remove_suffix(2);
            if (!printable(line)) return 0;
            if (line.substr(0, 5) == "HTTP/") {
                auto pos = line.find(' ');
                if (pos == View::npos || !number(line.substr(pos+1, 3), r.status) ||
                    r.status < 100 || r.status > 599 || r.status == 101) return 0;
                r.headers = "HTTP/1.1 " + std::to_string(r.status) + " \r\nConnection: close\r\n";
            } else if (r.status >= 200 && line.empty()) {
                r.no_body = r.status == 204 || r.status == 304;
                if (!r.no_body) r.headers += "Transfer-Encoding: chunked\r\n";
                r.headers += "\r\n";
                r.started = true;
                if (!r.deliver(r.headers)) return 0;
            } else if (r.status >= 200) {
                const auto colon = line.find(':');
                const auto key = lower(line.substr(0, colon));
                if (r.finish && key == "content-type" && colon != View::npos) {
                    auto value = line.substr(colon + 1);
                    const auto start = value.find_first_not_of(" \t");
                    if (start != View::npos) {
                        value.remove_prefix(start);
                        const auto type = lower(value.substr(0,value.find_first_of("; \t")));
                        r.tap.sse = type == "text/event-stream";
                        r.tap.json = type == "application/json";
                    }
                }
                if (key == "content-type" || key == "content-encoding" || key == "cache-control" ||
                    key == "retry-after" || key == "request-id" || key == "x-request-id" ||
                    key == "x-codex-turn-state" || key.rfind("x-ratelimit-", 0) == 0 ||
                    key.rfind("anthropic-ratelimit-", 0) == 0) {
                    if (line.size() + r.headers.size() > max_headers) return 0;
                    r.headers.append(line).append("\r\n");
                }
            }
            return bytes;
        } catch (...) { return 0; }
    }
    static size_t write(char* ptr, size_t size, size_t n, void* opaque) noexcept {
        auto& r = *static_cast<Reply*>(opaque);
        r.activity = Clock::now();
        r.upstream_bytes = true;
        const auto bytes = size * n;
        if (!r.started || r.no_body || !bytes) return 0;
        char prefix[2*sizeof(size_t)+2];
        char* end = std::to_chars(prefix, prefix+sizeof(prefix)-2, bytes, 16).ptr;
        *end++ = '\r';
        *end++ = '\n';
        if (!r.deliver(View(prefix, end-prefix)) || !r.deliver(View(ptr, bytes)) ||
            !r.deliver("\r\n")) return 0;
        if (r.finish) r.tap.observe(View(ptr,bytes),r.activity);
        return bytes;
    }
};

string upstream_url(const string& prefix, const Request& request) {
    // Accept an origin or an API base URL without repeating /api or /v1.
    const auto& route = request.route;
    auto path = prefix.find('/', prefix.find("://")+3);
    if (path != string::npos) {
        for (auto n = route.rfind('/'); n; n = route.rfind('/', n-1))
            if (prefix.size() - path >= n && prefix.compare(prefix.size()-n, n, route, 0, n) == 0)
                return prefix + route.substr(n) + request.query;
    }
    return prefix + route + request.query;
}

void forward(CURL* handle, const string& target, const Request& request, Reply& reply) {
    auto set = [&](CURLoption option, auto value) {
        if (curl_api().easy_setopt(handle, option, value) != CURLE_OK) throw 502;
    };
    set(CURLOPT_URL, target.c_str());
    set(CURLOPT_DISALLOW_USERNAME_IN_URL, 1L);
    set(CURLOPT_FOLLOWLOCATION, 0L);
    set(CURLOPT_PROXY, "");
    set(CURLOPT_NOSIGNAL, 1L);
    set(CURLOPT_CONNECTTIMEOUT, 10L);
    // Each worker has its own pool. Retire sockets left idle between turns.
    set(CURLOPT_MAXAGE_CONN, 30L);
    set(CURLOPT_TCP_KEEPALIVE, 1L);
    set(CURLOPT_XFERINFOFUNCTION, &Reply::progress);
    set(CURLOPT_XFERINFODATA, &reply);
    set(CURLOPT_NOPROGRESS, 0L);
    set(CURLOPT_HTTPHEADER, request.headers.head);
    set(CURLOPT_POSTFIELDSIZE_LARGE, curl_off_t(request.body.size()));
    set(CURLOPT_POSTFIELDS, request.body.c_str());
    set(CURLOPT_HEADERFUNCTION, &Reply::header);
    set(CURLOPT_HEADERDATA, &reply);
    set(CURLOPT_WRITEFUNCTION, &Reply::write);
    set(CURLOPT_WRITEDATA, &reply);
    reply.post_bytes = request.body.size();
    reply.activity = Clock::now();
    if (reply.finish) reply.tap.begin(reply.activity);
    reply.transfer = curl_api().easy_perform(handle);
    // Reuse the exact transformed body and any supplied idempotency key.
    // No replay after even a provisional status, a partial header callback,
    // a downstream 100 Continue, or an SSE byte. A lost reply cannot prove
    // that the provider did not process the first POST.
    const auto code = reply.transfer;
    const bool dropped = code == CURLE_SEND_ERROR || code == CURLE_RECV_ERROR ||
                         code == CURLE_GOT_NOTHING || code == CURLE_HTTP2_STREAM;
    long status = -1;
    if (dropped && !request.continued && !reply.upstream_bytes && !reply.status &&
        !reply.started && !reply.client_error && !reply.idle &&
        curl_api().easy_getinfo(handle,CURLINFO_RESPONSE_CODE,&status)==CURLE_OK && status==0) {
        set(CURLOPT_FRESH_CONNECT, 1L);
        if (code == CURLE_HTTP2_STREAM) set(CURLOPT_HTTP_VERSION, long(CURL_HTTP_VERSION_1_1));
        reply.retried = code;
        reply.activity = Clock::now();
        reply.transfer = curl_api().easy_perform(handle);
    }
    if (reply.transfer == CURLE_OPERATION_TIMEDOUT || reply.idle) throw 504;
    if (reply.transfer != CURLE_OK || !reply.started) throw 502;
}

string provider(const string& upstream) {
    if (upstream.find_first_of("?#@") != string::npos || !printable(upstream) ||
        (upstream.rfind("https://", 0) && upstream.rfind("http://", 0)))
        throw std::invalid_argument("Expected an HTTPS upstream without credentials or query");
    auto url = web::resolve_url({}, upstream);
    if (url.empty()) throw std::invalid_argument("Invalid proxy upstream");
    if (url.rfind("http://", 0) == 0) {
        // Never rely on DNS to keep plaintext credentials on loopback.
        auto host = lower(View(url).substr(7, url.find_first_of(":/", 7) - 7));
        if (host == "localhost") url.replace(7, 9, "127.0.0.1");
        else if (host != "127.0.0.1" && url.compare(7, 5, "[::1]") != 0)
            throw std::invalid_argument("Plain HTTP upstream must use loopback");
    }
    while (url.back() == '/') url.pop_back();
    return url;
}

// A service can retain its listening socket and launchd/systemd PID across
// exec. A foreground proxy never polls its executable or consumes this fd.
struct Upgrade {
    static constexpr auto variable="VIF_INHERITED_PROXY_FD";
    string engine;
    struct stat running{};
    bool managed=false;
    explicit Upgrade(const string& listen) {
        const auto mode=std::getenv("VIF_MANAGED_PROXY");
        if (mode && View(mode)!="1") return;
        char path[4096];
        if (!vif_image(path) || lstat(path,&running) || !S_ISREG(running.st_mode)) {
            if (!mode) return;
            throw std::runtime_error("Cannot identify managed proxy executable");
        }
        if (!mode) {
            unsigned short port=0;
            if (listen.rfind("127.0.0.1:",0)!=0 || !number(View(listen).substr(10),port) || !port ||
                !managed_proxy_service(std::filesystem::path(path).parent_path(),port) ||
                setenv("VIF_MANAGED_PROXY","1",1)) return;
        }
        engine=path;
        managed=true;
    }
    bool pending() const {
        struct stat st{};
        return managed && !lstat(engine.c_str(),&st) && S_ISREG(st.st_mode) &&
               (st.st_dev!=running.st_dev || st.st_ino!=running.st_ino);
    }
    // Run on the main thread under the accept gate with zero clients. The
    // updater holds the exclusive directory lock until commit or rollback.
    // Failure leaves the current process listening and able to retry.
    void replace(int listener,char** argv) const noexcept try {
        const auto parent=std::filesystem::path(engine).parent_path();
        Socket dir{open(parent.c_str(),O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW)};
        struct stat st{};
        if (dir.fd<0 || flock(dir.fd,LOCK_SH|LOCK_NB) || fstat(dir.fd,&st) ||
            st.st_uid!=geteuid() || (st.st_mode&0022) || !pending() ||
            !supports_proxy_handover(parent)) return;
        // Keep the inherited fd out of the process-wide environment used
        // by any concurrent background work. Only the new proxy receives it.
        auto descriptor=string(variable)+"="+std::to_string(listener);
        std::vector<char*> env;
        for (auto p=environ; p && *p; ++p) env.push_back(*p);
        env.push_back(descriptor.data());
        env.push_back(nullptr);
        if (!fcntl(listener,F_SETFD,0)) {
            execve(engine.c_str(),argv,env.data());
            fcntl(listener,F_SETFD,FD_CLOEXEC);
        }
    } catch (...) {} // Invalid or partially installed image. Keep serving.
};

string bind_local(Socket& listener, const string& address, bool managed) {
    const auto split = address.rfind(':');
    string host = address.substr(0, split);
    if (host == "localhost") host = "127.0.0.1";
    const bool v6 = host == "[::1]";
    unsigned short port;
    if (split == string::npos || (!v6 && host != "127.0.0.1") ||
        !number(View(address).substr(split+1), port))
        throw std::invalid_argument("Expected a loopback listener 127.0.0.1:PORT or [::1]:PORT");

    sockaddr_in ip{};
    ip.sin_family = AF_INET;
    ip.sin_port = htons(port);
    ip.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    sockaddr_in6 ip6{};
    ip6.sin6_family = AF_INET6;
    ip6.sin6_port = htons(port);
    ip6.sin6_addr = in6addr_loopback;
    auto* addr = v6 ? reinterpret_cast<sockaddr*>(&ip6) : reinterpret_cast<sockaddr*>(&ip);
    socklen_t length = v6 ? sizeof(ip6) : sizeof(ip);
    const auto inherited=managed?std::getenv(Upgrade::variable):nullptr;
    if (inherited) {
        int fd=-1, type=0;
        socklen_t size=sizeof(type);
        const auto end=inherited+strlen(inherited);
        const auto parsed=std::from_chars(inherited,end,fd);
        if (parsed.ec!=std::errc{} || parsed.ptr!=end || fd<3 ||
            getsockopt(fd,SOL_SOCKET,SO_TYPE,&type,&size) || type!=SOCK_STREAM ||
            getsockname(fd,addr,&length) ||
            (v6 ? (length!=sizeof(ip6) || ip6.sin6_family!=AF_INET6 || !IN6_IS_ADDR_LOOPBACK(&ip6.sin6_addr))
                : (length!=sizeof(ip) || ip.sin_family!=AF_INET || ip.sin_addr.s_addr!=htonl(INADDR_LOOPBACK))) ||
            (port && (v6?ip6.sin6_port:ip.sin_port)!=htons(port)) ||
            !(v6?ip6.sin6_port:ip.sin_port) || listen(fd,64))
            throw std::runtime_error("Invalid inherited proxy listener");
        listener.fd=fd;
        unsetenv(Upgrade::variable);
    } else {
        listener.fd = socket(v6 ? AF_INET6 : AF_INET, SOCK_STREAM, 0);
        int yes = 1;
        if (listener.fd < 0 ||
            setsockopt(listener.fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes)) ||
            bind(listener.fd, addr, length) || getsockname(listener.fd, addr, &length) ||
            listen(listener.fd, 64))
            throw std::runtime_error("Cannot bind local proxy socket");
    }
    if (fcntl(listener.fd,F_SETFD,FD_CLOEXEC) || fcntl(listener.fd,F_SETFL,O_NONBLOCK))
        throw std::runtime_error("Cannot bind local proxy socket");
    return host + ":" + std::to_string(ntohs(v6 ? ip6.sin6_port : ip.sin_port));
}

} // namespace

int serve_proxy(const string& listen, const string& upstream, const ProxyTransform& transform,
                const Json& health, unsigned drain_ms, const std::function<void()>& maintenance, char** argv) {
    const Upgrade upgrade(listen);
    const auto owner=pthread_self();
    // All workers (and any resolver threads) inherit this mask. Receive
    // shutdown synchronously in the main thread, with no async signal handler.
    sigset_t signals;
    sigemptyset(&signals);
    sigaddset(&signals,SIGTERM);
    sigaddset(&signals,SIGINT);
    if (upgrade.managed) sigaddset(&signals,SIGUSR1);
    if (pthread_sigmask(SIG_BLOCK,&signals,nullptr))
        throw std::runtime_error("Cannot set proxy signal mask");
    unsetenv("SSLKEYLOGFILE");
    const auto prefix = provider(upstream); // initialize curl before starting workers
    Socket listener{-1};
    const auto authority = bind_local(listener, listen, upgrade.managed);
    const auto port = authority.substr(authority.rfind(':')+1);
    const auto host = prefix.find("://") + 3;
    if (prefix.substr(host, prefix.find('/', host) - host) == authority)
        throw std::invalid_argument("Proxy cannot forward to itself");
    constexpr int capacity=4;
    int wake[2];
    if (pipe(wake)) throw std::runtime_error("Cannot create proxy wakeup pipe");
    Socket wake_read{wake[0]}, wake_write{wake[1]};
    if (fcntl(wake[0],F_SETFD,FD_CLOEXEC) || fcntl(wake[1],F_SETFD,FD_CLOEXEC))
        throw std::runtime_error("Cannot secure proxy wakeup pipe");
    std::mutex state, gate, accepting;
    std::condition_variable changed;
    const auto started=Clock::now();
    bool stopping=false;
    int readers[capacity]={-1,-1,-1,-1};
    uint64_t active=0, requests=0;
    size_t finished=0;
    // Serialize only waiting for a client. Closing the pipe releases poll
    // even on platforms where closing another thread's listener does not.
    auto next = [&](int slot) {
        std::lock_guard<std::mutex> accept_lock(accepting);
        pollfd wait[]={{listener.fd,POLLIN,0},{wake_read.fd,POLLIN,0}};
        for (;;) {
            int n=poll(wait,2,-1);
            if (n<0 && errno==EINTR) continue;
            if (n<=0 || wait[1].revents) return -1;
            std::lock_guard<std::mutex> lock(gate);
            if (stopping) return -1;
            int fd=accept(listener.fd,nullptr,nullptr);
            if (fd<0) {
                if (errno==EAGAIN || errno==EWOULDBLOCK || errno==EINTR || errno==ECONNABORTED) continue;
                return -1;
            }
            readers[slot]=fd;
            return fd;
        }
    };
    auto worker = [&](int slot) {
        std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> easy(curl_api().easy_init(), curl_api().easy_cleanup);
        if (!easy) return;
        for (;;) {
            Socket client{next(slot)};
            if (client.fd<0) return;
            int yes = 1;
            timeval timeout{10, 0};
            setsockopt(client.fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes));
            Reply reply{client.fd};
            Request request;
            int failure = 0;
            bool counted=false, rewriting=false;
            try {
                // macOS inherits O_NONBLOCK from the listener on accept.
                if (fcntl(client.fd,F_SETFL,0) ||
                    setsockopt(client.fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) ||
                    setsockopt(client.fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout))) throw 500;
                request.receive(client.fd, authority, port);
                if (request.route=="/_vif/health") {
                    Json report=health;
                    {
                        std::lock_guard<std::mutex> lock(gate);
                        report["active_streams"]=active;
                        report["requests"]=requests;
                        report["managed"]=upgrade.managed;
                        report["upgrade_pending"]=upgrade.pending();
                    }
                    report["uptime_s"]=std::chrono::duration_cast<std::chrono::seconds>(Clock::now()-started).count();
                    const string body=report.dump();
                    send_all(client.fd, "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\n"
                             "Cache-Control: no-store\r\nContent-Length: "+std::to_string(body.size())+"\r\n\r\n"+body);
                    std::lock_guard<std::mutex> lock(gate);
                    client.reset();
                    readers[slot]=-1;
                    if (upgrade.managed) changed.notify_one();
                    continue;
                }
                {
                    std::lock_guard<std::mutex> lock(gate);
                    readers[slot]=-1;
                    ++requests;
                    ++active;
                    counted=true;
                }
                if (request.encoding=="gzip" || request.encoding=="deflate")
                    request.body=unzlib(request.body,request.encoding=="gzip");
#ifdef VIF_PROXY_ZSTD
                if (request.encoding=="zstd") request.body=unzstd(request.body);
#endif
                {
                    std::lock_guard<std::mutex> lock(state);
                    rewriting=true;
                    request.body = transform(request.route, request.body, request.auth_values, request.session, reply.finish);
                }
                forward(easy.get(), upstream_url(prefix, request), request, reply);
            } catch (int code) { failure = code; }
              catch (...) { failure = 502; }
            // Count a downstream disconnect even on the final chunk. Avoid
            // sending a second response after the stream has started.
            if (!failure && !reply.no_body) reply.deliver("0\r\n\r\n");
            if (reply.finish) {
                try { reply.report(failure); }
                catch (...) {} // Telemetry must never break forwarding.
            } else if (!rewriting && (failure>=500 || (counted && failure==400))) {
                // An accepted request can fail during entity decoding before
                // the transformer installs its ordinary completion callback.
                reports::failed({reports::Component::proxy,failure==400?"proxy_parse":"proxy",0});
            }
            // Discard per-request pointers before destroying their storage.
            // Reset retains the connection pool for the next exchange.
            curl_api().easy_reset(easy.get());
            if (failure && !reply.started)
                send_all(client.fd, "HTTP/1.1 " + std::to_string(failure) +
                    " Request failed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            std::lock_guard<std::mutex> lock(gate);
            client.reset();
            readers[slot]=-1;
            if (counted) --active;
            if (upgrade.managed && !active) changed.notify_one();
        }
    };
    auto clean = [&] {
        std::unique_lock<std::mutex> lock(gate);
        auto sweep=Clock::now()+std::chrono::seconds(1);
        while (!stopping) {
            auto next_check=upgrade.managed?std::min(sweep,Clock::now()+std::chrono::milliseconds(200)):sweep;
            changed.wait_until(lock,next_check);
            if (stopping) break;
            if (!active && upgrade.pending()) pthread_kill(owner,SIGUSR1);
            if (Clock::now()<sweep) continue;
            sweep=Clock::now()+std::chrono::seconds(1);
            if (!maintenance) continue;
            lock.unlock();
            try { std::lock_guard<std::mutex> guard(state); maintenance(); }
            catch (...) { std::cerr << "vif proxy: cache maintenance failed\n"; }
            lock.lock();
        }
    };
    std::vector<std::thread> workers;
    workers.reserve(capacity+1);
    auto launch = [&](auto task) {
        workers.emplace_back([&,task] {
            task();
            std::lock_guard<std::mutex> lock(gate);
            ++finished;
            changed.notify_all();
        });
    };
    try {
        for (int i=0;i<capacity;++i) launch([&,i]{worker(i);});
        if (maintenance || upgrade.managed) launch(clean);
    } catch (const std::system_error&) { /* run with the available workers */ }
    if (workers.empty()) throw std::runtime_error("Cannot start proxy workers");
    std::cout << "http://" << authority << std::endl;
    int signal=0;
    for (;;) {
        while (sigwait(&signals,&signal)==EINTR) {}
        if (signal!=SIGUSR1) break;
        // Protect partially read requests and the complete SSE response,
        // including its final chunk. The kernel queues new clients on the
        // inherited socket while exec loads the new code.
        std::lock_guard<std::mutex> lock(gate);
        if (!active && std::all_of(std::begin(readers),std::end(readers),[](int fd){return fd<0;}))
            upgrade.replace(listener.fd,argv);
    }
    auto deadline=Clock::now()+std::chrono::milliseconds(drain_ms);
    {
        std::lock_guard<std::mutex> lock(gate);
        stopping=true;
        // Do not spend the drain window waiting for idle/partial requests.
        for (int fd:readers) if (fd>=0) shutdown(fd,SHUT_RD);
        changed.notify_all();
    }
    wake_write.reset();
    { std::lock_guard<std::mutex> owner(accepting); listener.reset(); }
    {
        std::unique_lock<std::mutex> lock(gate);
        // At the hard deadline a worker can be blocked inside DNS or TLS.
        // Do not unwind shared state or run destructors under a live worker.
        if (!changed.wait_until(lock,deadline,[&]{return finished==workers.size();})) {
            // Release finished workers' pthread resources even if one transfer
            // exceeded the deadline. No worker outlives this process.
            for (auto& w:workers) w.detach();
            std::_Exit(0);
        }
    }
    for (auto& w:workers) w.join();
    return 0;
}
} // namespace vif
