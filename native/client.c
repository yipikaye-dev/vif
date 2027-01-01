#define _GNU_SOURCE
#include "daemon_start.h"

// Older updaters require a release-pinned marker in their transition archive.
// Normal launchers identify the client protocol and source, never the release.
#ifdef VIF_LEGACY_VERSION
__attribute__((used)) static const char client_version[] = "vif-client:" VIF_LEGACY_VERSION;
__attribute__((used)) static const char client_build[] = "vif-build:" VIF_LEGACY_BUILD;
#else
__attribute__((used)) static const char client_version[] = "vif-client:" VIF_CLIENT_ABI;
__attribute__((used)) static const char client_build[] = "vif-build:" VIF_CLIENT_ID;
#endif

static int enabled(const char *key) {
    const char *s=getenv(key);
    return s && !strcmp(s,"1");
}

// A hint only. The engine verifies ownership, policy and opt-outs before
// doing any telemetry work. No config parsing or heartbeat I/O here.
static int has_settings(void) {
    const char *dir=getenv("XDG_CONFIG_HOME");
    int xdg=dir && *dir;
    if (!xdg) dir=getenv("HOME");
    if (!dir || *dir!='/') return 0;
    char path[PATH_MAX];
    int n=snprintf(path,sizeof path,"%s%s/vif/telemetry.json",dir,xdg?"":"/.config");
    return n>0 && (size_t)n<sizeof path && !access(path,F_OK);
}

static unsigned long long micros(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC,&now);
    return (unsigned long long)now.tv_sec*1000000+now.tv_nsec/1000;
}

#include "client_fast.h"

// Read hook / JSON input only if the engine actually asks for it.
static int input(int fd, uint32_t cap) {
    if (cap>VIF_FRAME) return 0;
    char *p=malloc(cap+1);
    if (!p) return 0;
    uint32_t size=0;
    while (size<=cap) {
        ssize_t k=read(0,p+size,cap+1-size);
        if (k<0 && errno==EINTR) continue;
        if (k<=0) break;
        size+=(uint32_t)k;
    }
    int ok=vif_transfer(fd,&size,sizeof(size),1) && (size>cap || vif_transfer(fd,p,size,1));
    free(p);
    return ok;
}

static int output(int fd, int dest, uint32_t size) {
    char buf[16384];
    if (size>VIF_FRAME) return 1;
    while (size) {
        size_t n=size<sizeof(buf)?size:sizeof(buf);
        if (!vif_transfer(fd,buf,n,0) || !vif_transfer(dest,buf,n,1)) return errno==EPIPE?0:1;
        size-=(uint32_t)n;
    }
    return 0;
}

static int request(int fd, int argc, char **argv, int notify) {
    const char *keys[]={VIF_KEYS};
    enum { count=sizeof(keys)/sizeof(keys[0]),
           metric_keys=sizeof((const char*[]){VIF_METRIC_KEYS})/sizeof(keys[0]) };
    const char *values[count];
    char cwd[PATH_MAX];
    if (notify) strcpy(cwd,"/");
    else if (!getcwd(cwd,sizeof(cwd)) || argc>8192) return -1;
    struct vif_request req={0,(uint32_t)argc,0,(uint32_t)(isatty(1)!=0)};
    size_t size=strlen(cwd)+1;
    for (int i=0;i<argc;i++) size+=strlen(argv[i])+1;
    for (unsigned i=0;i<count;i++) if ((values[i]=notify && i>1 && i<count-metric_keys ? NULL : getenv(keys[i]))) {
        req.env_mask|=1u<<i;
        size+=strlen(values[i])+1;
    }
    if (size>VIF_FRAME) return -1;
    req.bytes=(uint32_t)size;
    char *frame=malloc(sizeof(req)+size);
    if (!frame) return -1;
    memcpy(frame,&req,sizeof(req));
    char *p=frame+sizeof(req);
    for (int i=-1;i<argc+count;i++) {
        const char *s=i<0?cwd:i<argc?argv[i]:values[i-argc];
        if (s) { size_t n=strlen(s)+1; memcpy(p,s,n); p+=n; }
    }
    if (notify) {
        // A full local buffer just drops the optional measurement.
        send(fd,frame,sizeof(req)+size,MSG_DONTWAIT);
        free(frame);
        return 0;
    }
    struct timeval limit={60,0};
    setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&limit,sizeof(limit));
    setsockopt(fd,SOL_SOCKET,SO_SNDTIMEO,&limit,sizeof(limit));
    int sent=vif_transfer(fd,frame,sizeof(req)+size,1);
    free(frame);
    if (!sent) return -2;
    struct vif_reply reply;
    if (!vif_transfer(fd,&reply,sizeof(reply),0)) return -2;
    if (reply.status==VIF_INPUT) {
        if (!input(fd,reply.out) || !vif_transfer(fd,&reply,sizeof(reply),0)) return 1;
    }
    if (reply.status>255) return 1;
    if (enabled("VIF_DAEMON_TRACE")) fprintf(stderr,"vifd: pid=%u\n",reply.pid);
    if (output(fd,1,reply.out) || output(fd,2,reply.err)) return 1;
    return (int)reply.status;
}

int main(int argc,char **argv) {
    // Release identity belongs to the sibling engine. Version probes use the
    // direct exec path below without contacting or starting a daemon.
    const char *trace=getenv("VIF_DAEMON_TRACE");
    unsigned long long entered=trace && !strcmp(trace,"timing") ? micros() : 0;
    // Explicit daemon tracing measures the actual IPC path. NO_DAEMON
    // keeps the standalone engine available as a reference implementation.
    int completed=-1;
    char metric[96];
    // Codex tool processes can end before a detached sender runs. Keep
    // measurements in the original engine, including fast read/search.
    const int session=getenv("VIF_CODEX_SESSION")!=NULL || vif_codex_tool();
    if (!session && argc>=3 && (!strcmp(argv[1],"read") || !strcmp(argv[1],"search")) &&
        !entered && !enabled("VIF_DAEMON_TRACE") && !enabled("VIF_NO_DAEMON") &&
        getuid()==geteuid() && getgid()==getegid()) {
        const char *key=getenv("VIF_POSTHOG_KEY");
        int opted=!enabled("DO_NOT_TRACK") && !enabled("VIF_NO_TELEMETRY") &&
                  (key ? *key!=0 : has_settings());
        completed=fast_query(argc,argv,opted ? metric : NULL);
        if (completed>=0 && !opted) {
            if (!completed || (!enabled("VIF_AUTO_BUGREPORT") && !has_settings())) return completed;
            snprintf(metric,sizeof metric,"0 0 0 %d",completed);
        }
    }
    char engine[4096];
    if (!vif_image(engine)) return completed<0?127:completed;
    char *slash=strrchr(engine,'/');
    if (!slash || slash-engine+6>(int)sizeof(engine)) return completed<0?127:completed;
    // A pair containing two copies of the launcher must never exec-loop.
    if (!strcmp(slash+1,"vifd")) {
        fputs("vif: expected the engine at vifd\n",stderr);
        return 127;
    }
    strcpy(slash+1,"vifd");
    // init records the front end's resolved filename, including renamed clients.
    if (argc>1 && !strcmp(argv[1],"init")) {
        char path[4096];
        if (vif_image(path)) argv[0]=strdup(path);
    }
    struct sockaddr_un addr;
    int help=argc==3 && (!strcmp(argv[2],"--help") || !strcmp(argv[2],"-h"));
    if (!session && argc>1 && !help && vif_hot(argv[1]) && !enabled("VIF_NO_DAEMON") &&
        !getenv("CODEX_SANDBOX") && !vif_network_disabled() &&
        getuid()==geteuid() && getgid()==getegid() && vif_endpoint(&addr,engine)) {
        if (completed>=0) {
            // Don't wait for daemon startup just to send a measurement.
            // On first use a private socketpair preloads the numeric frame.
            char *notice[]={"vif","--metric",argv[1],metric};
            signal(SIGPIPE,SIG_IGN);
            int fd=dial_mode(&addr,1), pair[2];
            if (fd>=0) {
                request(fd,4,notice,1);
                close(fd);
            } else if ((errno==ENOENT || errno==ECONNREFUSED) && !socketpair(AF_UNIX,SOCK_STREAM,0,pair)) {
                request(pair[0],4,notice,1);
                close(pair[0]);
                if (pair[1]>2) launch(engine,pair[1]);
                close(pair[1]);
            }
            return completed;
        }
        int fd=dial(&addr);
        int launched=fd<0 && (errno==ENOENT || errno==ECONNREFUSED) && start(engine);
        if (launched) {
            fd=dial(&addr);
            for (int i=0;i<5 && fd<0 && (errno==ENOENT || errno==ECONNREFUSED);i++) {
                usleep(500);
                fd=dial(&addr);
            }
        }
        if (fd>=0) {
            signal(SIGPIPE,SIG_IGN);
            unsigned long long connected=entered?micros():0;
            int result=request(fd,argc,argv,0);
            close(fd);
            if (entered && result>=0)
                fprintf(stderr,"vifd: launched=%d connect_us=%llu request_us=%llu\n",
                        launched,connected-entered,micros()-connected);
            if (result>=0) return result;
            // Attribute a lost daemon to the caller who opted in. The shared
            // daemon must not retain any previous caller's reporting consent.
            if (result==-2 && (enabled("VIF_AUTO_BUGREPORT") || has_settings()))
                setenv("VIF_DAEMON_DISCONNECT","1",1);
        }
    }
    if (completed>=0) return completed;
    execv(engine,argv);
    // No engine is available to produce the normal diagnostic report.
    if (argc>1 && !strcmp(argv[1],"doctor")) {
        if (argc==3 && !strcmp(argv[2],"--json")) {
            puts("{\"ok\":false,\"status\":\"FAIL\",\"version\":\"unknown\","
                 "\"build_id\":\"unknown\",\"checks\":[{\"name\":\"vifd\","
                 "\"status\":\"FAIL\",\"detail\":\"Engine missing or not executable\","
                 "\"fix\":\"Reinstall vif and vifd from the same release\"}]}");
        } else {
            puts("FAIL  vifd  Engine missing or not executable. Reinstall vif and vifd from the same release");
        }
        return 1;
    }
    perror("vif: cannot start sibling vifd");
    return 127;
}
