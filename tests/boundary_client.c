// Exercise the C launcher directly, without sending untrusted file names
// to the filesystem or opening a daemon connection.
#define _GNU_SOURCE
#include "native/daemon_start.h"
static int enabled(const char *key) { (void)key; return 0; }
static unsigned long long micros(void) { return 0; }
#include "native/client_fast.h"

#define REQUIRE(x) do { if (!(x)) abort(); } while (0)

void client_property(const char *bytes, size_t len, unsigned first, unsigned last) {
    char output[4096], names[4097];
    struct query q={0};
    q.names=names;
    if (operand(&q,bytes)) {
        const char *p=q.files[0].name;
        REQUIRE(*p && *p!='/' && *p!='.' && !strstr(p,"/.") && !strstr(p,"//"));
        REQUIRE(q.files[0].first && q.files[0].first<=q.files[0].last);
    }
    q=(struct query){0};
    q.output=output;
    q.capacity=sizeof output;
    const struct operand f={NULL,(char *)bytes,len,first,last};
    read_range(&q,&f);
    size_t expected=0;
    unsigned line=1;
    for (size_t i=0;i<len;i++) {
        if (line>=first && line<=last) {
            if (expected<sizeof output) REQUIRE(output[expected]==bytes[i]);
            ++expected;
        }
        if (bytes[i]=='\n') ++line;
    }
    REQUIRE(q.used==(expected>sizeof output ? sizeof output : expected));
    REQUIRE(q.cut==(expected>sizeof output));
    if (memchr(bytes,0,len)) REQUIRE(!vif_valid_text(bytes,len,0));
    if (vif_valid_text(bytes,len,1)) REQUIRE(vif_valid_text(bytes,len,0));
}

void client_links(void) {
    char dir[]="/tmp/vif-path-XXXXXX";
    int save=open(".",O_RDONLY|O_DIRECTORY);
    REQUIRE(save>=0 && mkdtemp(dir) && !chdir(dir));
    REQUIRE(mkdir("src",0700)==0);
    int fd=open("src/a",O_CREAT|O_WRONLY|O_EXCL,0600);
    REQUIRE(fd>=0 && !close(fd));
    REQUIRE(!symlink("src/a","leaf") && !symlink("src","parent"));
    struct stat st;
    char leaf[]="leaf",parent[]="parent/a",file[]="src/a";
    REQUIRE(open_input(leaf,&st,100)<0 && open_input(parent,&st,100)<0);
    fd=open_input(file,&st,100);
    REQUIRE(fd>=0 && !close(fd));
    REQUIRE(!unlink(leaf) && !unlink("parent") && !unlink(file) && !rmdir("src"));
    REQUIRE(!fchdir(save) && !close(save) && !rmdir(dir));
    REQUIRE(!vif_valid_text("\xc0\xaf",2,0) && !vif_valid_text("\xed\xa0\x80",3,0));
}
