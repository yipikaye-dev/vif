#pragma once
#include "request.hpp"
#include "ipc.h"
#include <algorithm>
#include <charconv>
#include <chrono>
#include <poll.h>
#include <stdexcept>

namespace vif::request {
using Clock = std::chrono::steady_clock;
using Dispatch = int (*)(int, char**);

namespace wire {
// VIF1 is distinct from any legal legacy frame length in either byte order.
// Lengths are bytes, including for UTF-8. No line-oriented reads of output.
constexpr size_t header_size=12, reply_size=23;
constexpr unsigned max_requests=4096;
constexpr auto transfer_limit=std::chrono::seconds(10);

inline bool transfer(int fd,void* data,size_t n,bool send_data,Clock::time_point end) {
    auto p=static_cast<char*>(data);
    while (n) {
        ssize_t k=send_data ? send(fd,p,n,MSG_DONTWAIT) : recv(fd,p,n,MSG_DONTWAIT);
        if (k>0) { p+=k; n-=size_t(k); continue; }
        if (!k || (errno!=EINTR && errno!=EAGAIN && errno!=EWOULDBLOCK)) return false;
        auto ms=std::chrono::duration_cast<std::chrono::milliseconds>(end-Clock::now()).count();
        pollfd poll_fd{fd,short(send_data?POLLOUT:POLLIN),0};
        if (ms<=0) return false;
        int ready=poll(&poll_fd,1,int(ms));
        if (!ready || (ready<0 && errno!=EINTR)) return false;
    }
    return true;
}

inline bool decimal(const char* p,size_t len,unsigned& value) {
    auto result=std::from_chars(p,p+len,value);
    return result.ec==std::errc{} && result.ptr==p+len;
}

struct Frame {
    int fd=-1;
    unsigned count=0;
    char header[sizeof(vif_request)];
    size_t used=0;
    bool text=false;
    vif_request req{};
    std::string body;
    Clock::time_point deadline;

    enum State { incomplete, ready, invalid };
    // Only the poll loop reads frames. A partial write never ties up a worker.
    State receive() {
        for (;;) {
            size_t header_bytes=(used<header_size || text) ? header_size : sizeof(header);
            bool prefix=used<header_bytes;
            size_t remaining=prefix ? header_bytes-used : req.bytes+header_bytes-used;
            if (!remaining) return ready;
            char* dest=prefix ? header+used : body.data()+(used-header_bytes);
            auto n=recv(fd,dest,remaining,MSG_DONTWAIT);
            if (n<0 && errno==EINTR) continue;
            if (n<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) return incomplete;
            if (n<=0) return invalid;
            if (!used) deadline=Clock::now()+transfer_limit;
            used+=size_t(n);
            if (!prefix || used<header_bytes) continue;
            if (used==header_size) {
                text=!memcmp(header,"VIF1",4);
                if (!text) {
                    if (count) return invalid; // no switching to stdin negotiation
                    continue;
                }
                if (!decimal(header+4,8,req.bytes)) return invalid;
            } else {
                memcpy(&req,header,sizeof(req));
                if (req.argc<2 || req.argc>8192 || req.tty>1) return invalid;
            }
            if (!req.bytes || req.bytes>VIF_FRAME) return invalid;
            body.resize(req.bytes);
        }
    }

    bool binary_args(Context& ctx,std::vector<char*>& args) {
        static constexpr const char* keys[]={VIF_KEYS};
        if (req.env_mask>>std::size(keys)) return false;
        size_t offset=0;
        auto next=[&] {
            auto end=body.find('\0',offset);
            if (end==std::string::npos) throw std::invalid_argument("Invalid frame");
            char* word=body.data()+offset;
            offset=end+1;
            return word;
        };
        ctx.tty=req.tty;
        ctx.cwd=next();
        args.reserve(req.argc+1);
        for (unsigned i=0;i<req.argc;++i) args.push_back(next());
        if (!vif_hot(args[1]) && strcmp(args[1],"--metric")) return false;
        for (unsigned i=0;i<std::size(keys);++i)
            if (req.env_mask & (1u<<i)) ctx.env.emplace_back(keys[i],next());
        return offset==body.size();
    }

    bool text_args(Context& ctx,std::vector<char*>& args) {
        using View=std::string_view;
        static constexpr const char* keys[]={"HOME","VIF_LOG","VIF_REQUIRE_COMPLETE","VIF_BLOB_DIR","VIF_AB_LOG","NO_COLOR"};
        // Decode only the three reserved characters. Splitting first preserves
        // empty values and makes a literal "%0A" distinct from a newline.
        size_t pos=0;
        auto next=[&]() -> char* {
            if (pos>body.size()) throw std::invalid_argument("Missing field");
            char* begin=body.data()+pos;
            char* out=begin;
            for (;pos<body.size() && body[pos]!='\n';++pos) {
                char c=body[pos];
                if (!c || c=='\r') throw std::invalid_argument("Invalid byte");
                if (c=='%') {
                    auto esc=View(body).substr(pos,3);
                    if (esc=="%25") c='%';
                    else if (esc=="%0A") c='\n';
                    else if (esc=="%0D") c='\r';
                    else throw std::invalid_argument("Invalid escape");
                    pos+=2;
                }
                *out++=c;
            }
            *out=0;
            ++pos;
            return begin;
        };
        ctx.cwd=next();
        char* tty=next();
        if ((*tty!='0' && *tty!='1') || (tty[1] && tty[1]!=':')) return false;
        ctx.tty=*tty=='1';
        if (tty[1]) ctx.env.emplace_back("COLUMNS",tty+2);
        for (auto key:keys) {
            char* value=next();
            if (*value) ctx.env.emplace_back(key,value);
        }
        char* op=next();
        View name(op);
        if (name!="read" && name!="search" && name!="pack" && name!="locate" &&
            name!="agg" && name!="code_query" && name!="blob" && name!="stats") return false;
        static char program[]="vif";
        args={program,op};
        while (pos<=body.size()) {
            char* arg=next();
            if (args.size()>=8192 || (name=="blob" && View(arg)=="--gc") ||
                (name=="stats" && View(arg)=="--watch")) return false;
            args.push_back(arg);
        }
        return true;
    }

    bool run(Dispatch dispatch) {
        Context ctx{};
        ctx.socket=text ? -1 : fd;
        std::vector<char*> args;
        if (!(text ? text_args(ctx,args) : binary_args(ctx,args))) return false;
        if (!ctx.cwd.is_absolute() || ctx.cwd.lexically_normal()!=ctx.cwd) return false;
        args.push_back(nullptr);
        active=&ctx;
        struct Reset { ~Reset() { active=nullptr; } } reset;
        int status=1;
        try {
            status=dispatch(int(args.size()-1),args.data());
        } catch (const std::exception& e) {
            ctx.errors+="vif: "+std::string(e.what())+"\n";
        }
        if (ctx.output.size()+ctx.errors.size()>VIF_FRAME || status<0 || status>255) return false;
        auto end=Clock::now()+transfer_limit;
        vif_reply reply{uint32_t(getpid()),uint32_t(status),uint32_t(ctx.output.size()),uint32_t(ctx.errors.size())};
        if (text) {
            char line[reply_size+1];
            if (snprintf(line,sizeof(line),"VIF1%03u%08u%08u",reply.status,reply.out,reply.err)!=reply_size ||
                !transfer(fd,line,reply_size,true,end)) return false;
        } else if (!transfer(fd,&reply,sizeof(reply),true,end)) return false;
        return transfer(fd,ctx.output.data(),ctx.output.size(),true,end) &&
               transfer(fd,ctx.errors.data(),ctx.errors.size(),true,end) &&
               text && ++count<max_requests;
    }
};
} // namespace wire
} // namespace vif::request
