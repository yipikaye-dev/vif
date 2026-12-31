// The CTest corpus and coverage-guided fuzzer share this entry point. All
// sockets are local pairs. No request is dispatched or forwarded.
#include "native/daemon_wire.hpp"
#include "native/prune.hpp"
#include "native/service_discovery.hpp"
#include "native/tool_output.hpp"
#include "web/proxy_request.hpp"
#include "web/proxy_usage.hpp"
#include <nlohmann/json.hpp>
#include <csignal>
#include <random>

extern "C" void client_property(const char*,size_t,unsigned,unsigned);
extern "C" void client_links();
namespace {
using namespace vif;
using std::string;
using View=std::string_view;
using Json=nlohmann::json;
void require(bool ok) { if (!ok) std::abort(); }

struct Pair {
    int fd[2];
    explicit Pair(View data) {
        require(socketpair(AF_UNIX,SOCK_STREAM,0,fd)==0);
        // Truncate rather than block if a platform provides a tiny send buffer.
        auto n=send(fd[0],data.data(),data.size(),MSG_DONTWAIT);
        require(n>=0 && shutdown(fd[0],SHUT_WR)==0);
    }
    ~Pair(){ close(fd[0]); close(fd[1]); }
};
struct Headers { void add(View){} };

void http(View bytes,bool valid=false) {
    Pair pair(bytes);
    proxy::http::Request<Headers> req;
    try {
        req.receive(pair.fd[1],"127.0.0.1:42","42");
        require(req.body.size()<=bytes.size());
        if (valid) require(req.body=="{}");
    } catch (int code) { require(!valid && code>=400 && code<600); }
}
void frame(View raw,bool valid=false) {
    Pair pair(raw);
    request::wire::Frame f{};
    f.fd=pair.fd[1];
    if (f.receive()!=request::wire::Frame::ready) { require(!valid); return; }
    require(f.req.bytes>0 && f.req.bytes<=VIF_FRAME && f.body.size()==f.req.bytes);
    request::Context ctx{};
    std::vector<char*> args;
    try {
        bool ok=f.text ? f.text_args(ctx,args) : f.binary_args(ctx,args);
        require(!valid || ok);
        if (ok) require(args.size()>=2 && args.size()<=8192);
    } catch (const std::invalid_argument&) { require(!valid); }
}
void scan(View data,View route,bool complete=false) {
    proxy::History h;
    proxy::Scanner parser(route,data,h);
    try {
        size_t last=0;
        for (const auto& item:parser.scan({})) {
            require(item.begin>=last && item.begin<item.end && item.end<=data.size());
            last=item.end;
            if (complete) require(Json::parse(data.substr(item.begin,item.end-item.begin))==item.raw);
        }
        if (complete) require(parser.complete() && last);
    } catch (int code) { require(!complete && code==413); }
}
auto observe(View data,size_t width) {
    proxy::UsageTap tap;
    tap.sse=true;
    const auto now=request::Clock::now();
    tap.begin(now);
    while (!data.empty()) {
        auto part=data.substr(0,width);
        tap.observe(part,now);
        data.remove_prefix(part.size());
    }
    return tap.finish(now);
}
void exercise(View input) {
    string raw(input.substr(0,4096));
    unsigned n=raw.empty()?0:static_cast<unsigned char>(raw.front());
    client_property(raw.c_str(),raw.size(),1+n%8,8+n%50);
    const size_t budget=32+n;
    const auto result=prune_output(raw,budget,{"failed"});
    require(result.size()<=budget && result==prune_output(raw,budget,{"failed"}));
    // Both arbitrary wire input and valid envelopes with arbitrary leaves.
    const auto quoted=Json(raw).dump(-1,' ',false,Json::error_handler_t::replace);
    const auto object=R"({"input":[{"type":"function_call_output","call_id":"x","output":)"+quoted+"}]}";
    scan(object,"/v1/responses",true);
    scan(raw,n%2?"/v1/messages":"/v1/chat/completions");
    auto envelope=string("VIF1")+std::to_string(100000000+raw.size()).substr(1)+raw;
    frame(envelope);
    frame(raw);
    http(raw);
    http("POST /v1/responses HTTP/1.1\r\nHost: localhost:42\r\nTransfer-Encoding: chunked\r\n\r\n"+raw);
    auto stream="data: "+raw+"\r\n\r\n";
    auto a=observe(stream,stream.size()), b=observe(stream,n%17+1);
    require(a.input_tokens==b.input_tokens && a.cached_tokens==b.cached_tokens &&
            a.output_tokens==b.output_tokens && a.cost==b.cost && a.ok==b.ok);
}
} // namespace

extern "C" int LLVMFuzzerTestOneInput(const uint8_t* data,size_t n) {
    exercise({reinterpret_cast<const char*>(data),n});
    return 0;
}
#ifndef VIF_LIBFUZZER
void proxy_upgrade() {
    using vif::service::Decision;
    struct Job {
        unsigned port = 1234;
        bool verified = true, success = true;
        mutable unsigned restarts = 0;
        bool loaded() const {return verified;}
        bool restart() const {++restarts; return success;}
    } job;
    Json idle={{"build_id","111111111111"},{"active_streams",0}};
    Json busy={{"build_id","111111111111"},{"active_streams",1}};
    auto run=[&](Json first, Json second, Decision expected, unsigned checks, unsigned restarts) {
        job.restarts=0;
        unsigned calls=0;
        auto decision=vif::service::notify(job,"222222222222",[&](unsigned port) {
            require(port==job.port);
            return ++calls==1 ? first : second;
        });
        require(calls==checks && job.restarts==restarts && decision==expected);
    };
    run({}, {}, Decision::unverified,1,0);
    run(busy, idle, Decision::deferred_active,1,0);
    run(idle, busy, Decision::deferred_active,2,0);
    run(idle, {}, Decision::unverified,2,0);
    run(idle, idle, Decision::restarted,2,1);
    auto marked=idle;
    marked["managed"]=true;
    run(marked, {}, Decision::handover,1,0);
    run(idle, marked, Decision::unverified,2,0);
    marked["managed"]=false;
    run(marked, {}, Decision::unverified,1,0);
    marked["build_id"]="222222222222";
    run(marked, {}, Decision::current,1,0);
    job.verified=false;
    run(idle, idle, Decision::unverified,1,0);
    job.verified=true;
    job.success=false;
    run(idle, idle, Decision::failed,2,1);
}
int main() {
    proxy_upgrade();
    client_links();
    const string fields="/tmp\n0\n\n\n\n\n\n\nread\na:1-2";
    auto wire="VIF1"+std::to_string(100000000+fields.size()).substr(1)+fields;
    frame(wire,true);
    const string chunks="POST /v1/responses HTTP/1.1\r\nHost: localhost:42\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n";
    http(chunks,true);
    const string usage=R"({"usage":{"input_tokens":100,"output_tokens":2}})";
    const string bin("/tmp\0vif\0read\0x\0",16);
    vif_request header{uint32_t(bin.size()),3,0,0};
    string legacy=string(reinterpret_cast<const char*>(&header),sizeof header)+bin;
    frame(legacy,true);
    std::vector<string> cases={"",wire,legacy,chunks,usage,"../a:0-5","a:2147483648","a:1-2",
        "ok 1\nnot ok 2\n# pass 1\n# fail 1","\xc0\x80","\xf0\x9f\x99\x82",
        R"({"messages":[{"role":"tool","tool_call_id":"id","content":"failed"}]})",
        R"({"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"id","content":"data"}]}]})",
        R"([{"level":"error","x":-1},{"level":"ok","x":0}])","VIF199999999","1000000000000\r\n"};
    std::mt19937 rand(0x766966);
    for (auto& seed:cases) {
        exercise(seed);
        for (int i=0;i<32;++i) {
            auto s=seed;
            if (!s.empty()) s[rand()%s.size()]=char(rand());
            if (i%3==0) s.resize(rand()%(s.size()+1));
            if (i%3==1) s.insert(rand()%(s.size()+1),rand()%42,char(rand()));
            exercise(s);
        }
    }
}
#endif
