#include "wrap.hpp"
#include <chrono>
#include "ipc.h"
#include "proxy_store.hpp"
#include "../vif.hpp"
#include <arpa/inet.h>
#include <charconv>
#include <csignal>
#include <iostream>
#include <poll.h>
#include <sys/wait.h>

namespace vif {
namespace {
using std::string;
using std::string_view;
constexpr string_view loopback="http://127.0.0.1:";
unsigned port_number(string_view value,bool zero=false){
    unsigned n=0;
    auto [end,ec]=std::from_chars(value.data(),value.data()+value.size(),n);
    if(ec!=std::errc{} || end!=value.data()+value.size() || n>65535 || (!zero&&!n))
        throw std::invalid_argument("Expected a loopback port");
    return n;
}
unsigned local_port(string url){
    if(url.rfind("http://localhost:",0)==0) url.replace(7,9,"127.0.0.1");
    if(url.rfind(loopback,0)!=0) throw std::invalid_argument("Expected http://127.0.0.1:PORT");
    const auto pos=url.find('/',loopback.size());
    if(pos!=string::npos && url.substr(pos)!="/" && url.substr(pos)!="/v1" && url.substr(pos)!="/api/v1")
        throw std::invalid_argument("Invalid proxy URL");
    return port_number(url.substr(loopback.size(),pos-loopback.size()));
}
struct Socket { int fd; ~Socket(){if(fd>=0) close(fd);} };
Json health(unsigned port,bool* vacant=nullptr) {
    Socket sock{socket(AF_INET,SOCK_STREAM,0)};
    int fd=sock.fd;
    if(fd<0) return {};
    sockaddr_in ip{};
    ip.sin_family=AF_INET;
    ip.sin_addr.s_addr=htonl(INADDR_LOOPBACK);
    ip.sin_port=htons(port);
    if(fcntl(fd,F_SETFL,O_NONBLOCK)) return {};
    if(connect(fd,(sockaddr*)&ip,sizeof(ip)) && errno!=EINPROGRESS) {
        if(vacant) *vacant=errno==ECONNREFUSED;
        return {};
    }
    pollfd wait{fd,POLLOUT,0};
    if(poll(&wait,1,400)<=0) return {};
    int error=0;
    socklen_t len=sizeof(error);
    if(getsockopt(fd,SOL_SOCKET,SO_ERROR,&error,&len)) return {};
    if(error){
        if(vacant) *vacant=error==ECONNREFUSED;
        return {};
    }
    string request="GET /_vif/health HTTP/1.1\r\nHost: 127.0.0.1:"+std::to_string(port)+"\r\nConnection: close\r\n\r\n";
    if(write(fd,request.data(),request.size())!=ssize_t(request.size())) return {};
    wait.events=POLLIN;
    string reply;
    // A busy loopback peer may take a moment to schedule. Bound the
    // whole response instead of imposing a short timeout on each chunk.
    const auto deadline=std::chrono::steady_clock::now()+std::chrono::milliseconds(800);
    for(int i=0;i<8 && reply.size()<4096;++i) {
        auto left=std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline-std::chrono::steady_clock::now()).count();
        if(left<=0 || poll(&wait,1,static_cast<int>(left))<=0) return {};
        char buf[1024];
        auto n=read(fd,buf,sizeof(buf));
        if(n<=0) break;
        reply.append(buf,n);
    }
    auto start=reply.find("\r\n\r\n");
    if(start==string::npos || reply.rfind("HTTP/1.1 200 ",0)!=0) return {};
    auto data=Json::parse(reply.substr(start+4),nullptr,false);
    if(!data.is_object() || data.find("service")==data.end() || data["service"]!="vif-proxy" ||
       (data.contains("ok") && data["ok"]!=true)) return {};
    return data;
}
volatile sig_atomic_t child_pid=0;
volatile sig_atomic_t interrupted=0;
void forward_signal(int sig) {
    interrupted=sig;
    if(child_pid>0) kill(child_pid,sig);
}
void reset_signals() {
    for(int sig:{SIGTERM,SIGHUP,SIGINT,SIGQUIT,SIGPIPE}) std::signal(sig,SIG_DFL);
}
struct OwnedProxy {
    pid_t pid=-1;
    ~OwnedProxy(){
        if(pid<=0) return;
        kill(pid,SIGTERM);
        while(waitpid(pid,nullptr,0)<0 && errno==EINTR) {}
    }
    unsigned start(unsigned port,const string& upstream,const string& mode) {
        char engine[4096];
        if(!vif_image(engine)) throw std::runtime_error("Cannot resolve vifd");
        string addr="127.0.0.1:"+std::to_string(port);
        int pipes[2];
        if(pipe(pipes)) throw std::runtime_error("Cannot create startup pipe");
        pid=fork();
        if(pid==0){
            reset_signals();
            close(pipes[0]);
            if(dup2(pipes[1],STDOUT_FILENO)<0) _exit(126);
            close(pipes[1]);
            int input=open("/dev/null",O_RDONLY);
            if(input<0 || dup2(input,STDIN_FILENO)<0) _exit(126);
            if(input>2) close(input);
            execl(engine,engine,"proxy","--listen",addr.c_str(),"--upstream",upstream.c_str(),
                  "--output-shaper",mode.c_str(),(char*)nullptr);
            _exit(127);
        }
        close(pipes[1]);
        Socket ready{pipes[0]};
        pollfd wait{ready.fd,POLLIN,0};
        if(pid>0 && poll(&wait,1,5000)>0){
            char url[96];
            ssize_t n=read(ready.fd,url,sizeof(url));
            if(n>1 && url[n-1]=='\n') return local_port(string(url,n-1));
        }
        throw std::runtime_error("Could not start a private Vif proxy");
    }
};
}

Json proxy_health(unsigned port) {
    if (!port || port>65535) return {};
    const auto h=health(port);
    if (h.empty()) return {};
    // A different process might own the port. Never print arbitrary response
    // text, terminal escapes or paths in doctor/service diagnostics.
    Json out={{"ok",true}};
    for (const char* key:{"uptime_s","active_streams","requests","blob_ttl_hours"})
        if (h.contains(key) && h[key].is_number_unsigned()) out[key]=h[key];
    for (const char* key:{"mask_secrets","no_blobs","recall","stabilize_tools","compact_tools","managed","upgrade_pending"})
        if (h.contains(key) && h[key].is_boolean()) out[key]=h[key];
    if (h.contains("output_holdout") && h["output_holdout"].is_number() &&
        h["output_holdout"]>=0 && h["output_holdout"]<=1) out["output_holdout"]=h["output_holdout"];
    if (h.contains("output_shaper"))
        for (const char* mode:{"off","concise","terse"})
            if (h["output_shaper"]==mode) out["output_shaper"]=mode;
    for (const char* key:{"version","build_id"}) {
        if (!h.contains(key) || !h[key].is_string()) continue;
        const auto& s=h[key].get_ref<const string&>();
        if ((!s.empty() && s.size()<=20 && s.find_first_not_of(
            string_view(key)=="version"?"0123456789.-beta":"0123456789abcdef")==string::npos) ||
            (string_view(key)=="build_id" && s=="unknown")) out[key]=s;
    }
    return out;
}

int wrap_cli(int argc,char** argv) {
    string preset,command,upstream,url,shaper;
    unsigned port=0;
    bool dry=false,explicitPort=false;
    int pos=2;
    for(;pos<argc;++pos){
        string arg=argv[pos];
        if(arg=="--"){++pos;break;}
        auto value=[&]()->string{
            if(++pos>=argc || !*argv[pos]) throw std::invalid_argument("Missing wrap option value");
            return argv[pos];
        };
        if(arg=="--cmd") command=value();
        else if(arg=="--upstream") upstream=value();
        else if(arg=="--port"){port=port_number(value(),true);explicitPort=true;}
        else if(arg=="--proxy-url") url=value();
        else if(arg=="--output-shaper") shaper=value();
        else if(arg=="--dry-run") dry=true;
        else if(arg=="--help"||arg=="-h"){
            std::cout<<"vif wrap {codex|claude|cursor|aider|opencode|cline|goose|--cmd PROGRAM}\n"
                       "  [--upstream URL] [--proxy-url URL|--port N] [--output-shaper off|terse|concise] [--dry-run] [-- ARGS...]\n";
            return 0;
        }
        else if(preset.empty() && arg[0]!='-') preset=arg;
        else throw std::invalid_argument("Use -- before agent arguments");
    }
    const std::set<string> presets{"codex","claude","cursor","aider","opencode","cline","goose"};
    if(!preset.empty() && !presets.count(preset)) throw std::invalid_argument("Unknown agent preset. Use --cmd PROGRAM");
    if(command.empty()) command=preset=="cursor"?"cursor-agent":preset;
    if(command.empty()) throw std::invalid_argument("Expected an agent or --cmd PROGRAM");
    if(url.empty() && !explicitPort && getenv("VIF_PROXY_URL")) url=getenv("VIF_PROXY_URL");
    if(!url.empty()){
        if(explicitPort) throw std::invalid_argument("Choose --proxy-url or --port");
        port=local_port(url);
    }
    const bool configured=!upstream.empty();
    if(!configured) upstream=preset=="claude"?"https://api.anthropic.com":"https://api.openai.com";
    while(!upstream.empty() && upstream.back()=='/') upstream.pop_back();
    if((upstream.rfind("https://",0)!=0 && upstream.rfind("http://127.0.0.1:",0)!=0 &&
        upstream.rfind("http://localhost:",0)!=0) || upstream.find_first_of("?#@\r\n\t ")!=string::npos)
        throw std::invalid_argument("Expected HTTPS or loopback upstream without credentials");
    if(shaper.empty() && getenv("VIF_OUTPUT_SHAPER")) shaper=getenv("VIF_OUTPUT_SHAPER");
    if(!shaper.empty() && shaper!="off" && shaper!="terse" && shaper!="concise")
        throw std::invalid_argument("Expected off, terse or concise");
    const bool anthropic=preset=="claude" || upstream=="https://api.anthropic.com" || upstream.rfind("https://api.anthropic.com/",0)==0;
    OwnedProxy owned;
    bool router=url.find("/api/v1")!=string::npos || upstream=="https://openrouter.ai";
    if(!dry){
        for(int sig:{SIGTERM,SIGHUP,SIGINT,SIGQUIT}) std::signal(sig,forward_signal);
        bool vacant=!port;
        auto server=port?health(port,&vacant):Json();
        if(server.empty()){
            if(!vacant) throw std::runtime_error("No healthy Vif proxy at requested address");
            if(!configured && router) upstream="https://openrouter.ai";
            port=owned.start(port,upstream,shaper.empty()?"off":shaper);
            server=health(port);
            if(server.empty()) throw std::runtime_error("Proxy did not become ready");
        }
        if((configured || url.empty()) && server.value("upstream_sha256","")!=proxy::digest(upstream))
            throw std::runtime_error("Listener targets a different upstream. Supply the matching --upstream");
        if(server.value("upstream_sha256","")==proxy::digest("https://openrouter.ai")) router=true;
        if(!shaper.empty() && server.value("output_shaper","")!=shaper)
            throw std::runtime_error("Listener uses a different output shaper");
    }
    string base=string(loopback)+(port?std::to_string(port):"<auto>");
    const string api=base+(router?"/api/v1":"/v1");
    std::map<string,string> env{{"VIF_PROXY_URL",base}};
    if(anthropic) env["ANTHROPIC_BASE_URL"]=base;
    else {
        env["OPENAI_BASE_URL"]=api;
        env["OPENAI_API_BASE"]=api;
        if(preset=="goose") env["OPENAI_HOST"]=base;
        if(preset=="cline") env["OPENAI_API_BASE_URL"]=api;
    }
    if(dry){
        std::cout<<"Agent "<<command<<" · start or reuse "<<base<<'\n';
        for(auto& [key,val]:env) std::cout<<key<<'='<<val<<'\n';
        std::cout<<"Output shaper "<<(shaper.empty()?"off":shaper)<<'\n';
        return 0;
    }
    return launch_agent(command,argv+pos,env);
}

int launch_agent(string command,char** tail,const std::map<string,string>& env) {
    for(int sig:{SIGTERM,SIGHUP,SIGINT,SIGQUIT}) std::signal(sig,forward_signal);
    if(interrupted) return 128+interrupted;
    std::vector<char*> args{command.data()};
    for(;*tail;++tail) args.push_back(*tail);
    args.push_back(nullptr);
    auto pid=fork();
    if(pid<0) throw std::runtime_error("Cannot launch agent");
    if(!pid){
        reset_signals();
        for(auto& [key,val]:env) if(setenv(key.c_str(),val.c_str(),1)) _exit(126);
        execvp(args[0],args.data());
        int err=errno;
        perror("vif: cannot start agent");
        _exit(err==ENOENT?127:126);
    }
    child_pid=pid;
    if(interrupted) kill(pid,interrupted);
    int status;
    while(waitpid(pid,&status,0)<0) if(errno!=EINTR) throw std::runtime_error("Cannot wait for agent");
    child_pid=0;
    return WIFEXITED(status)?WEXITSTATUS(status):128+WTERMSIG(status);
}
}
