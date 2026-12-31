#pragma once
#include "ipc.h"
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/time.h>
#include <time.h>
#ifdef __APPLE__
#include <spawn.h>
#else
#include <sys/syscall.h>
#include <dirent.h>
#endif

// The daemon must not inherit the shell's secrets, pipes or controlling tty.
static int launch_child(char *engine,int notify,char **args,char **env);

static int launch(char *engine,int notify) {
    char *args[]={engine,(char*)"--daemon",NULL};
    char directory[160],timeout[64];
    const char *dir=getenv("VIF_DAEMON_DIR"), *idle=getenv("VIF_DAEMON_IDLE");
    snprintf(directory,sizeof(directory),"VIF_DAEMON_DIR=%s",dir?dir:"");
    snprintf(timeout,sizeof(timeout),"VIF_DAEMON_IDLE=%s",idle?idle:"");
    char *env[]={directory,timeout,(char*)"VIF_DAEMON_STARTING=1",NULL};
    return launch_child(engine,notify,args,env);
}

// Reuse the same isolated file-descriptor/session setup for one-shot metrics.
static int launch_child(char *engine,int notify,char **args,char **env) {
#ifdef __APPLE__
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t files;
    pid_t pid;
    if (posix_spawnattr_init(&attr) || posix_spawn_file_actions_init(&files)) return 0;
    int ok=!posix_spawnattr_setflags(&attr,POSIX_SPAWN_CLOEXEC_DEFAULT|POSIX_SPAWN_SETSID);
    for (int i=0;i<3 && ok;i+=2)
        ok=!posix_spawn_file_actions_addopen(&files,i,"/dev/null",O_RDWR,0);
    ok=ok && !posix_spawn_file_actions_adddup2(&files,notify,STDOUT_FILENO);
    ok=ok && !posix_spawn(&pid,engine,&files,&attr,args,env);
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attr);
    return ok;
#else
    pid_t pid=fork();
    if (pid) return pid>0;
    if (setsid()<0) _exit(1);
    int fd=open("/dev/null",O_RDWR);
    for (int i=0;i<3;i++) if (dup2(i==STDOUT_FILENO?notify:fd,i)<0) _exit(1);
#ifdef SYS_close_range
    if (syscall(SYS_close_range,3,~0u,0))
#endif
    {
        // An older kernel or emulation layer may lack close_range. Walking
        // RLIMIT_NOFILE (often 1M) can outlast the entire startup window.
        DIR *open_files=opendir("/proc/self/fd");
        int complete=0;
        if (open_files) {
            for (;;) {
                errno=0;
                struct dirent *entry=readdir(open_files);
                if (!entry) { complete=!errno; break; }
                char *end;
                long n=strtol(entry->d_name,&end,10);
                if (!*end && n>=3 && n<=INT_MAX && n!=dirfd(open_files)) close((int)n);
            }
            closedir(open_files);
        }
        if (!complete) {
            long end=sysconf(_SC_OPEN_MAX);
            if (end<0) _exit(1);
            for (long i=3;i<end && i<=INT_MAX;i++) close((int)i);
        }
    }
    execve(engine,args,env);
    _exit(1);
#endif
}

// The new daemon closes its private startup pipe as soon as listen() succeeds.
// Exit before that also closes it. A racing launcher may have won the lock,
// so always authenticate the socket itself before sending a request.
static int start(char *engine) {
    int p[2];
    if (pipe(p)) return 0;
    int ok=p[0]>2 && launch(engine,p[1]);
    close(p[1]);
    if (ok) {
        struct pollfd ready={p[0],POLLIN,0};
        // This is a readiness notification, not a fixed sleep. Dynamic
        // instrumentation and emulation can take longer to load the engine.
        poll(&ready,1,500);
    }
    close(p[0]);
    return ok;
}

static int dial_mode(const struct sockaddr_un *addr, int immediate) {
    int fd=socket(AF_UNIX,SOCK_STREAM,0);
    if (fd<0) return -1;
    if ((!immediate || !fcntl(fd,F_SETFL,O_NONBLOCK)) &&
        !connect(fd,(const struct sockaddr *)addr,sizeof(*addr)) && vif_peer(fd)) return fd;
    int error=errno;
    close(fd);
    errno=error;
    return -1;
}

static int dial(const struct sockaddr_un *addr) { return dial_mode(addr,0); }
