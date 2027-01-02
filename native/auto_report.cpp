#include "auto_report.hpp"
#include "bugreport.hpp"
#include "daemon_start.h"
#include "error_class.hpp"
#include "report_store.hpp"
#include "telemetry.hpp"
#include <algorithm>
#include <charconv>
#include <csignal>
#include <iostream>

namespace vif::reports {
namespace {
using std::string;
using View=std::string_view;
const char* name(Component which) {
    return which==Component::proxy?"proxy":which==Component::daemon?"daemon":"cli";
}

// A standalone CLI has no worker that survives command exit. A detached
// helper receives only the trigger and the settings it actually needs.
bool spawn(Failure f,int source) {
    char image[4096];
    if (!vif_image(image)) return false;
    std::vector<char*> env;
    std::vector<string> values={"VIF_REPORT_WORKER=1"};
    for (auto key:{"HOME","VIF_LOG","VIF_DAEMON_DIR","VIF_NO_DAEMON","VIF_PROXY_URL",VIF_METRIC_KEYS}) {
        if (auto value=std::getenv(key)) values.emplace_back(string(key)+"="+value);
    }
    for (auto& value:values) env.push_back(value.data());
    env.push_back(nullptr);
    string code=std::to_string(f.code);
    char* args[]={image,const_cast<char*>("--auto-report"),const_cast<char*>(name(f.component)),
                  const_cast<char*>(f.error),code.data(),nullptr};
    return launch_child(image,source,args,env.data());
}

constexpr int fatal_signals[]={SIGABRT,SIGILL,SIGSEGV,SIGFPE,SIGBUS,SIGTRAP,SIGQUIT};
volatile sig_atomic_t crash_fd=-1;
void signal_notice(int sig) {
    // Only async-signal-safe calls. Preserve the normal signal termination.
    unsigned char code=sig;
    (void)write(crash_fd,&code,1);
    kill(getpid(),sig); // SA_RESETHAND restored the default disposition.
}

bool no_match(int argc,char** argv,int code,View cmd) {
    if (code!=1) return false;
    if (cmd=="search") return true; // exceptions are classified separately
    if (cmd!="check" && cmd!="run" && cmd!="bypass") return false;
    for(int i=2;i+1<argc;++i) if(View(argv[i])=="--") {
        View tool=argv[i+1];
        tool.remove_prefix(tool.rfind('/')+1);
        return tool=="grep" || tool=="rg" || tool=="egrep" || tool=="fgrep";
    }
    return false;
}
} // namespace

Result prepare(Failure f,bool dry) {
    Result result;
    Ticket ticket;
    if (!dry) {
        auto signature=string(name(f.component))+":"+f.error+":"+std::to_string(f.code)+":"+std::to_string(f.http);
        ticket=reserve(signature);
        if (!ticket.accepted) {
            result.reason=ticket.reason;
            return result;
        }
        result.accepted=true;
    }
    Json trigger={{"component",name(f.component)},{"error_class",f.error},{"exit_code",f.code},
                  {"http_status",f.http},{"suppressed_duplicates",ticket.duplicates}};
    auto snapshot=auto_snapshot(trigger);
    if (!dry) {
        result.saved=save(snapshot.body);
        if (!result.saved) return result;
        result.reason="local_only";
    }
    result.properties=std::move(snapshot.summary);
    result.properties.update(trigger);
    result.properties["build_id"]=VIF_BUILD_ID;
    return result;
}

void failed(Failure f) noexcept try {
    if (!enabled() || getuid()!=geteuid() || getgid()!=getegid()) return;
    if (request::active || (f.component==Component::proxy && !f.code)) {
        telemetry::enqueue_report(f);
    } else {
        int fd=open("/dev/null",O_RDWR|O_CLOEXEC);
        if (fd>2) spawn(f,fd);
        if (fd>=0) close(fd);
    }
} catch (...) {}

void command_error(int argc,char** argv,int code,const char* error) noexcept {
    if (!code || argc<2 || !enabled()) return;
    View cmd=argv[1];
    if (cmd=="telemetry" || cmd=="debug" || cmd=="bugreport" || cmd=="--auto-report" || cmd=="--metric") return;
    if (!error && no_match(argc,argv,code,cmd)) return;
    auto part=cmd=="proxy"?Component::proxy:
        request::active || cmd=="--daemon" || cmd=="daemon"?Component::daemon:Component::cli;
    if (!error) {
        if (cmd=="check" && code==124) error="timeout";
        else if (cmd=="run" || cmd=="bypass" || cmd=="filter") error="command";
        else if (code==3 && (cmd=="read" || cmd=="search")) error="truncated";
        else error="exit";
    }
    failed({part,error_class(error),code});
}

void watch_fatal_signals(Component component) noexcept try {
    if (!enabled() || getuid()!=geteuid() || getgid()!=getegid()) return;
    // Prepare the observer before accepting any connections. Its read end
    // is the sole inherited descriptor. EOF means graceful shutdown.
    int p[2];
    if (pipe(p)) return;
    bool ready=false;
    try {
        ready=p[0]>2 && !fcntl(p[1],F_SETFL,O_NONBLOCK) && !fcntl(p[1],F_SETFD,FD_CLOEXEC) &&
              spawn({component,"signal",0},p[0]);
    } catch (...) {}
    close(p[0]);
    if (!ready) { close(p[1]); return; }
    crash_fd=p[1];
    struct sigaction act{};
    act.sa_handler=signal_notice;
    act.sa_flags=SA_RESETHAND;
    sigemptyset(&act.sa_mask);
    for (int sig:fatal_signals) {
        struct sigaction old{};
        if (!sigaction(sig,nullptr,&old) && old.sa_handler==SIG_DFL) sigaction(sig,&act,nullptr);
    }
} catch (...) {}

int worker(int argc,char** argv) {
    if (argc!=5 || !enabled() || !std::getenv("VIF_REPORT_WORKER")) return 1;
    View component=argv[2],kind=argv[3],number=argv[4];
    Failure f{component=="proxy"?Component::proxy:component=="daemon"?Component::daemon:Component::cli,
              error_class(kind),0};
    if (kind=="signal") {
        unsigned char sig;
        ssize_t n;
        do n=read(STDOUT_FILENO,&sig,1); while(n<0 && errno==EINTR);
        if (n!=1) return 0;
        if (std::find(std::begin(fatal_signals),std::end(fatal_signals),sig)==std::end(fatal_signals)) return 1;
        f.code=128+sig;
        f.error="signal";
    } else {
        auto [end,ec]=std::from_chars(number.data(),number.data()+number.size(),f.code);
        if (ec!=std::errc{} || end!=number.data()+number.size() || f.code<1 || f.code>255) return 1;
    }
    telemetry::deliver_report(f);
    return 0;
}

int test_auto(int argc,char** argv) {
    bool dry=argc==4 && View(argv[3])=="--dry-run";
    if (argc!=3 && !dry) throw std::invalid_argument("Expected vif bugreport --test-auto [--dry-run]");
    if (!dry && !enabled()) throw std::invalid_argument("Set VIF_AUTO_BUGREPORT=1 or use --dry-run");
    Failure f{Component::cli,"test",1};
    if (dry) std::cout<<telemetry::preview_report(f).dump(2)<<'\n';
    else {
        unsetenv("SSLKEYLOGFILE");
        const auto r=telemetry::deliver_report(f);
        std::cout<<Json{{"accepted",r.accepted},{"saved",r.saved},{"sent",r.sent},{"reason",r.reason}}.dump()<<'\n';
        if (View(r.reason)=="storage_unavailable" || View(r.reason)=="delivery_failed") return 1;
    }
    return 0;
}
} // namespace vif::reports
