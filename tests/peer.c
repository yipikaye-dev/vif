#define _GNU_SOURCE
#include "../native/ipc.h"

// A connected socket identifies its peer through the OS, never a UID
// advertised by a message. Exercise both decisions without root privileges.
int main(void) {
    int fd[2];
    if (socketpair(AF_UNIX,SOCK_STREAM,0,fd)) return 1;
    if (!vif_peer(fd[0]) || !vif_peer(fd[1])) return 2;
    if (vif_peer_is(fd[0],geteuid() ^ 1) || vif_peer(-1)) return 3;
    return 0;
}
