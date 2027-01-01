#pragma once
// Local, same-build protocol. Only fixed environment keys can cross this
// boundary. argv and env are NUL-delimited (no shell parsing or expansion).
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#endif

// Increment when the local wire protocol changes incompatibly.
#define VIF_CLIENT_ABI "1"
#define VIF_FRAME (2u << 20)
#define VIF_INPUT 256u
#define VIF_UPDATE_KEYS "VIF_AUTO_UPDATE","VIF_NO_AUTO_UPDATE","VIF_UPDATE_URL","VIF_UPDATE_INTERVAL_SECONDS"
#define VIF_METRIC_KEYS "VIF_POSTHOG_KEY","VIF_POSTHOG_HOST","VIF_TELEMETRY_ID","VIF_AUTO_BUGREPORT","XDG_STATE_HOME", \
                        "XDG_CONFIG_HOME","VIF_TELEMETRY_MODE","DO_NOT_TRACK","VIF_NO_TELEMETRY","VIF_HEARTBEAT_INTERVAL_SECONDS"
#define VIF_KEYS "HOME","VIF_LOG","VIF_REQUIRE_COMPLETE","VIF_ROUTE_BYPASS","VIF_WEB_CACHE", \
                 "VIF_ALLOW_LOCALHOST","VIF_FIXTURE_PORT","VIF_FIXTURE_CA","VIF_JSON_ENGINE","VIF_WEB_TRACE","VIF_LOG_MAX_BYTES", \
                 VIF_UPDATE_KEYS,VIF_METRIC_KEYS
struct vif_request { uint32_t bytes, argc, env_mask, tty; };
struct vif_reply { uint32_t pid, status, out, err; };

// These hints select a local execution path. Never put Codex identifiers in
// a daemon frame, metric, log or child argument.
static inline int vif_codex_tool(void) {
    const char *id=getenv("CODEX_TOOL_CALL_ID"), *session=getenv("CODEX_SESSION_ID");
    if (!session || !*session) session=getenv("CODEX_THREAD_ID");
    return id && *id && session && *session;
}

static inline int vif_network_disabled(void) {
    const char *disabled=getenv("CODEX_SANDBOX_NETWORK_DISABLED");
    return disabled && !strcmp(disabled,"1");
}

static inline int vif_hot(const char *s) {
    return !strcmp(s,"read") || !strcmp(s,"search") || !strcmp(s,"agg") ||
           !strcmp(s,"pack") || !strcmp(s,"locate") || !strcmp(s,"route") ||
           !strcmp(s,"web") || !strcmp(s,"code_query") || !strcmp(s,"web_query");
}

static inline int vif_image(char *path) {
#ifdef __APPLE__
    int n = proc_pidpath(getpid(), path, PROC_PIDPATHINFO_MAXSIZE);
    return n > 0 && n < PROC_PIDPATHINFO_MAXSIZE;
#else
    ssize_t n = readlink("/proc/self/exe", path, PATH_MAX);
    if (n <= 0 || n >= PATH_MAX) return 0;
    path[n] = 0;
    return 1;
#endif
}

static inline int vif_peer_is(int fd, uid_t expected) {
#ifdef __APPLE__
    uid_t uid; gid_t gid;
    return getpeereid(fd,&uid,&gid)==0 && uid==expected;
#else
    struct ucred peer;
    socklen_t n=sizeof(peer);
    return !getsockopt(fd,SOL_SOCKET,SO_PEERCRED,&peer,&n) && n==sizeof(peer) && peer.uid==expected;
#endif
}

static inline int vif_peer(int fd) { return vif_peer_is(fd,geteuid()); }

// Pin the endpoint to this installation and revision. A replaced binary
// immediately gets a fresh server, even before the old one has gone idle.
static inline int vif_endpoint(struct sockaddr_un *addr, const char *engine) {
    char dir[sizeof(addr->sun_path)];
    const char *custom=getenv("VIF_DAEMON_DIR");
    if (custom && *custom) {
        if (*custom!='/' || strlen(custom)>=sizeof(dir)) return 0;
        strcpy(dir,custom);
    } else snprintf(dir,sizeof(dir),"/tmp/vif-%u",(unsigned)geteuid());
    struct stat st;
    if (lstat(dir,&st)) {
        if (errno!=ENOENT || (mkdir(dir,0700) && errno!=EEXIST) || lstat(dir,&st)) return 0;
    }
    if (!S_ISDIR(st.st_mode) || st.st_uid!=geteuid() || (st.st_mode & 0777)!=0700) return 0;
    if (stat(engine,&st) || !S_ISREG(st.st_mode)) return 0;
#ifdef __APPLE__
    struct timespec changed=st.st_ctimespec;
#else
    struct timespec changed=st.st_ctim;
#endif
    memset(addr,0,sizeof(*addr));
    addr->sun_family=AF_UNIX;
#ifdef __APPLE__
    addr->sun_len=sizeof(*addr);
#endif
    // Separate wire versions. The engine inode and change time identify the install.
    // Keep room for the private directory under Darwin's 104-byte limit.
    unsigned long long rev=((unsigned long long)changed.tv_sec<<32) |
                           (unsigned long long)changed.tv_nsec;
    rev^=(unsigned long long)st.st_dev*0x9e3779b97f4a7c15ULL;
    int len=snprintf(addr->sun_path,sizeof(addr->sun_path),"%s/%s-%llx-%llx.sock",dir,
        VIF_CLIENT_ABI,(unsigned long long)st.st_ino,rev);
    return len>0 && len<(int)sizeof(addr->sun_path);
}

static inline int vif_transfer(int fd, void *p, size_t n, int sending) {
    char *s=(char *)p;
    while (n) {
        ssize_t k=sending ? write(fd,s,n) : read(fd,s,n);
        if (k<0 && errno==EINTR) continue;
        if (k<=0) return 0;
        s+=k;
        n-=(size_t)k;
    }
    return 1;
}
