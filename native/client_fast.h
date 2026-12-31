#pragma once
#include "file_checks.h"
#include "log_file.h"
#include <strings.h>

// Plain, explicit small-file requests only. A negative result hands the
// original argv to the engine. Nothing is printed or logged until the
// entire response is ready, so a late fallback cannot duplicate a prefix.
enum { fast_files=16, fast_bytes=1024*1024, fast_branches=8, window_bytes=64*1024 };
struct operand {
    char *name, *data;
    size_t size;
    unsigned first, last;
};
struct query {
    int search, fold, headers, cut;
    unsigned count, context, limit, matches, branches;
    struct operand files[fast_files];
    const char *needle[fast_branches];
    size_t length[fast_branches];
    unsigned char initial[256];
    char *output, *heap, *names;
    size_t name_bytes;
    size_t capacity, used, input;
};

static unsigned decimal(const char *s, unsigned max) {
    unsigned value=0;
    if (!*s) return UINT_MAX;
    for (; *s; s++) {
        if (*s<'0' || *s>'9') return UINT_MAX;
        unsigned digit=(unsigned)(*s-'0');
        if (value>(max-digit)/10) return UINT_MAX;
        value=value*10+digit;
    }
    return value;
}

static int operand(struct query *q, const char *spec) {
    size_t n=strlen(spec)+1;
    if (q->count==fast_files || !*spec || *spec=='/' || n>4097-q->name_bytes) return 0;
    struct operand *f=&q->files[q->count++];
    f->name=memcpy(q->names+q->name_bytes,spec,n);
    q->name_bytes+=n;
    f->first=1;
    f->last=INT32_MAX;
    char *range=q->search ? NULL : strrchr(f->name,':');
    if (range) {
        *range++=0;
        char *dash=strchr(range,'-');
        if (dash) *dash++=0;
        f->first=decimal(range,INT32_MAX);
        if (!dash) f->last=f->first;
        else if (*dash) f->last=decimal(dash,INT32_MAX);
        if (!f->first || f->first>f->last || f->last>INT32_MAX) return 0;
    }
    if (!vif_valid_text(f->name,strlen(f->name),0)) return 0;
    // Non-canonical paths including ./ and hidden names are left to vifd.
    const char *part=f->name;
    for (int depth=1;;depth++) {
        if (!*part || *part=='.' || *part=='/' || depth>64) return 0;
        part=strchr(part,'/');
        if (!part) break;
        part++;
    }
    return 1;
}

static unsigned char lower_byte(unsigned char c) {
    return c>='A' && c<='Z' ? c+('a'-'A') : c;
}

static int literals(struct query *q, const char *pattern, int fixed) {
    if (!pattern) return 0;
    size_t len=strlen(pattern);
    if (!len || len>2048 || !vif_valid_text(pattern,len,q->fold) || strpbrk(pattern,"\r\n")) return 0;
    // Decoded branches cannot grow. Keep them after the parsed filenames
    // so fallback can still pass the original, unmodified argv to vifd.
    if (!fixed && len>4097-q->name_bytes) return 0;
    char *out=q->names+q->name_bytes;
    do {
        const char *word=fixed ? pattern : out;
        size_t n=len;
        if (!fixed) {
            while (*pattern && *pattern!='|') {
                char c=*pattern++;
                if (c=='\\') {
                    // Only literal punctuation. PCRE2 owns \d, \b, \xNN, etc.
                    c=*pattern++;
                    if (!c || !strchr("\\.^$*+?()[]{}|/-",c)) return 0;
                } else if (strchr(".^$*+?()[]{}",c)) return 0;
                *out++=c;
            }
            n=(size_t)(out-word);
            if (!n || n>128) return 0;
        }
        if (q->branches==fast_branches) return 0;
        unsigned k=q->branches++;
        q->needle[k]=word;
        q->length[k]=n;
        unsigned char c=(unsigned char)*word;
        q->initial[q->fold ? lower_byte(c) : c]|=(unsigned char)(1u<<k);
        if (fixed || !*pattern) return 1;
        pattern++;
    } while (1);
}

static int parse_query(struct query *q, int argc, char **argv) {
    unsigned bytes=32768, tokens=8192, seen=0;
    int positional=0, fixed=0;
    const char *pattern=NULL;
    q->search=!strcmp(argv[1],"search");
    q->headers=1;
    q->limit=100;
    for (int i=2;i<argc;i++) {
        const char *arg=argv[i];
        if (positional || *arg!='-') {
            if (q->search && !pattern) pattern=arg;
            else if (!operand(q,arg)) return 0;
        } else if (!strcmp(arg,"--")) positional=1;
        else if (q->search && !strcmp(arg,"-n")) continue;
        else if (q->search && !fixed && (!strcmp(arg,"-F") || !strcmp(arg,"--fixed-strings"))) fixed=1;
        else if (q->search && !q->fold && (!strcmp(arg,"-i") || !strcmp(arg,"--ignore-case"))) q->fold=1;
        else if (!q->search && q->headers && !strcmp(arg,"--no-headers")) q->headers=0;
        else {
            unsigned bit;
            const char *value=NULL;
            if (!strcmp(arg,"--max-bytes")) bit=1;
            else if (!strcmp(arg,"--max-tokens")) bit=2;
            else if (q->search && !strcmp(arg,"--limit")) bit=4;
            else if (q->search && !strcmp(arg,"--context")) bit=8;
            else if (q->search && !strncmp(arg,"-C",2)) {
                bit=8;
                if (arg[2]) value=arg+2;
            } else return 0;
            if (seen&bit) return 0;
            seen|=bit;
            if (!value) {
                if (++i>=argc) return 0;
                value=argv[i];
            }
            unsigned n=decimal(value,131072);
            if (n==UINT_MAX) return 0;
            if (bit==1) bytes=n;
            else if (bit==2) tokens=n;
            else if (bit==4) q->limit=n;
            else q->context=n;
        }
    }
    q->capacity=bytes<tokens*4 ? bytes : tokens*4;
    q->headers=q->headers && q->count>1;
    return q->count && q->capacity>=256 && q->context<=10 && q->limit && q->limit<=10000 &&
           (!q->search || literals(q,pattern,fixed));
}

// The launcher never changes cwd. AT_FDCWD pins the starting point without
// reopening it. Darwin can reject links along the entire path atomically.
// Elsewhere open each parent as a non-followed directory, then use its fd.
static int open_input(char *name, struct stat *st, size_t budget) {
    int dir=AT_FDCWD, fd=-1;
    const int flags=O_RDONLY|O_CLOEXEC;
#if defined(__APPLE__) && defined(O_NOFOLLOW_ANY) && defined(AT_SYMLINK_NOFOLLOW_ANY)
    const int probe=AT_SYMLINK_NOFOLLOW_ANY, links=O_NOFOLLOW_ANY;
#else
    const int probe=AT_SYMLINK_NOFOLLOW, links=O_NOFOLLOW;
    char *slash;
    while ((slash=strchr(name,'/'))) {
        *slash=0;
        int next=openat(dir,name,flags|O_NOFOLLOW|O_DIRECTORY);
        *slash='/';
        if (dir!=AT_FDCWD) close(dir);
        if (next<0) return -1;
        dir=next;
        name=slash+1;
    }
#endif
    // Even a nonblocking open can activate a FIFO or device. Keep one
    // leaf preflight, then check the descriptor itself before reading.
    struct stat before;
    if (!fstatat(dir,name,&before,probe) && S_ISREG(before.st_mode) && before.st_nlink==1)
        fd=openat(dir,name,flags|links|O_NONBLOCK|O_NOCTTY);
    if (dir!=AT_FDCWD) close(dir);
    if (fd<0) return -1;
    if (fstat(fd,st) || !S_ISREG(st->st_mode) || st->st_nlink!=1 ||
        !vif_same_revision(&before,st) || st->st_size<0 || (uint64_t)st->st_size>budget) {
        close(fd);
        return -1;
    }
    return fd;
}

static int read_bytes(int fd, char *data, size_t size) {
    for (size_t pos=0;pos<size;) {
        ssize_t n=read(fd,data+pos,size-pos);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) return 0;
        pos+=(size_t)n;
    }
    return 1;
}

static void append(struct query *q, const char *s, size_t n) {
    if (n>q->capacity-q->used) {
        n=q->capacity-q->used;
        q->cut=1;
    }
    memcpy(q->output+q->used,s,n);
    q->used+=n;
}

static const char *next_line(const char *s, const char *end) {
    const char *p=memchr(s,'\n',(size_t)(end-s));
    return p ? p+1 : end;
}

// A single range normally borrows its bytes directly from the read buffer.
// Only ranges spanning blocks need a separate output allocation. Once the
// requested end is reached, stop line parsing and retain no further data.
// Binary or invalid UTF-8 anywhere (even beyond the range) must still fail.
static int read_window(int fd, struct query *q, const struct operand *f, char *block) {
    char *tail=block+window_bytes;
    size_t left=f->size, carry=0;
    unsigned line=1;
    q->output=block;
    while (left) {
        size_t take=left<window_bytes-carry ? left : window_bytes-carry;
        if (!read_bytes(fd,block+carry,take)) return 0;
        left-=take;
        size_t size=carry+take;
        size_t valid=left ? vif_text_prefix(block,size) : size;
        if (!vif_valid_text(block,valid,0)) return 0;
        char *next=block;
        if (!q->cut && line<=f->last) {
            char *end=block+valid, *start=block;
            while (line<f->first && start<end) {
                char *nl=memchr(start,'\n',(size_t)(end-start));
                if (!nl) {start=end;break;}
                start=nl+1;
                line++;
            }
            char *stop=start;
            if (f->last==INT32_MAX) stop=end;
            else while (line<=f->last && stop<end && (size_t)(stop-start)<=q->capacity-q->used) {
                char *nl=memchr(stop,'\n',(size_t)(end-stop));
                if (!nl) {stop=end;break;}
                stop=nl+1;
                line++;
            }
            size_t len=(size_t)(stop-start);
            if (len && !q->heap && (!left || line>f->last || len>q->capacity)) {
                q->output=start;
                q->cut=len>q->capacity;
                q->used=q->cut ? q->capacity : len;
                next=tail;
            } else if (len) {
                if (!q->heap) {
                    q->heap=q->output=malloc(q->capacity);
                    if (!q->output) return 0;
                }
                append(q,start,len);
            }
        }
        carry=size-valid;
        if (carry) memmove(next,block+valid,carry);
        block=next;
    }
    return 1;
}

static int load_file(struct operand *f, struct query *q, char *scratch) {
    struct stat st, after;
    int fd=open_input(f->name,&st,fast_bytes-q->input);
    if (fd<0) return 0;
    f->size=(size_t)st.st_size;
    int ok;
    if (!q->search && q->count==1) ok=read_window(fd,q,f,scratch);
    else {
        f->data=malloc(f->size+1);
        ok=f->data && read_bytes(fd,f->data,f->size) && vif_valid_text(f->data,f->size,q->fold);
    }
    // Reject changes, truncation and hard links introduced mid-read.
    ok=ok && !fstat(fd,&after) && after.st_nlink==1 && vif_same_revision(&st,&after);
    close(fd);
    if (ok) q->input+=f->size;
    return ok;
}

static void read_range(struct query *q, const struct operand *f) {
    const char *start=f->data, *end=start+f->size;
    if (!q->headers && f->first==1 && f->last==INT32_MAX) {
        append(q,start,f->size);
        return;
    }
    unsigned line=1;
    for (;line<f->first && start<end;line++) start=next_line(start,end);
    const char *stop=start;
    while (line<=f->last && stop<end && (size_t)(stop-start)<=q->capacity-q->used) {
        stop=next_line(stop,end);
        line++;
    }
    if (q->headers) {
        if (q->used && q->output[q->used-1]!='\n') append(q,"\n",1);
        append(q,"==> ",4);
        append(q,f->name,strlen(f->name));
        char range[40];
        int len=snprintf(range,sizeof range,":%u-%u <==\n",f->first,line>f->first ? line-1 : f->first);
        append(q,range,(size_t)len);
    }
    append(q,start,(size_t)(stop-start));
}

static int matches(const struct query *q, const char *p, size_t len) {
    if (q->branches==1 && !q->fold)
        return memmem(p,len,q->needle[0],q->length[0])!=NULL;
    for (;len;len--,p++) {
        unsigned char c=(unsigned char)*p;
        unsigned bits=q->initial[q->fold ? lower_byte(c) : c];
        for (;bits;bits&=bits-1) {
            unsigned i=(unsigned)__builtin_ctz(bits);
            if (q->length[i]<=len && (q->fold ? !strncasecmp(p,q->needle[i],q->length[i]) :
                                                 !memcmp(p,q->needle[i],q->length[i]))) return 1;
        }
    }
    return 0;
}

static void emit(struct query *q, const struct operand *f, unsigned line, const char *s, size_t len, char sep) {
    if (q->count>1) {
        append(q,f->name,strlen(f->name));
        append(q,&sep,1);
    }
    char number[16];
    int n=snprintf(number,sizeof number,"%u%c",line,sep);
    append(q,number,(size_t)n);
    append(q,s,len);
    append(q,"\n",1);
}

// On a plain search a candidate-free 16-byte window can be skipped
// without scanning the individual lines. Count newlines in those windows
// and resume the normal exact matcher at the start of the candidate row.
#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>
#define VIF_VECTOR 1
typedef uint8x16_t lanes;
static inline lanes load16(const char *p) {return vld1q_u8((const unsigned char *)p);}
static inline lanes repeat16(char c) {return vdupq_n_u8((unsigned char)c);}
static inline int any16(lanes b) {return vmaxvq_u8(b);}
static inline unsigned newlines(lanes b) {return -vaddvq_s8(vreinterpretq_s8_u8(vceqq_u8(b,repeat16('\n'))));}
#elif defined(__SSE2__)
#include <emmintrin.h>
#define VIF_VECTOR 1
typedef char lanes __attribute__((vector_size(16)));
static inline lanes load16(const char *p) {return (lanes)_mm_loadu_si128((const __m128i *)p);}
static inline lanes repeat16(char c) {return (lanes)_mm_set1_epi8(c);}
static inline int any16(lanes b) {return _mm_movemask_epi8((__m128i)b);}
static inline unsigned newlines(lanes b) {return __builtin_popcount(any16(b==repeat16('\n')));}
#endif

// Hold offsets only. The preceding context window is at most ten rows.
// Check each line for a match before deciding whether it is trailing context.
static void search_file(struct query *q, const struct operand *f) {
    const char *p=f->data,*end=p+f->size;
    struct {const char *s; size_t len;} rows[11];
#ifdef VIF_VECTOR
    int seek=!q->context && !q->fold && q->branches<=4;
    lanes first[4], last[4];
    size_t width=q->length[0];
    if (seek) {
        for (unsigned i=1;i<q->branches;i++) if (width>q->length[i]) width=q->length[i];
        for (unsigned i=0;i<q->branches;i++) {
            first[i]=repeat16(q->needle[i][0]);
            last[i]=repeat16(q->needle[i][width-1]);
        }
    }
#endif
    unsigned printed=0,through=0;
    for (unsigned line=1;p<end && !q->cut;line++) {
#ifdef VIF_VECTOR
        if (seek) {
            const char *at=p;
            unsigned skipped=0;
            while ((size_t)(end-at)>=width+15) {
                lanes a=load16(at),b=load16(at+width-1);
                lanes mask=(a==first[0]) & (b==last[0]);
                for (unsigned i=1;i<q->branches;i++) mask|=(a==first[i]) & (b==last[i]);
                if (any16(mask)) break;
                skipped+=newlines(a);
                at+=16;
            }
            if ((size_t)(end-at)<width) break;
            if (skipped) {
                line+=skipped;
                while (at[-1]!='\n') --at;
                p=at;
            }
        }
#endif
        const char *next=next_line(p,end);
        size_t len=(size_t)(next-p);
        if (len && p[len-1]=='\n') len--;
        if (len && p[len-1]=='\r') len--;
        rows[line%11].s=p;
        rows[line%11].len=len;
        int hit=matches(q,p,len);
        if (hit) {
            if (++q->matches>q->limit) {q->cut=1;break;}
            unsigned first=line>q->context ? line-q->context : 1;
            if (q->context && printed && first>printed+1) append(q,"--\n",3);
            if (first<=printed) first=printed+1;
            for (unsigned i=first;i<line;i++) emit(q,f,i,rows[i%11].s,rows[i%11].len,'-');
            through=line+q->context;
        }
        if (line<=through) {
            emit(q,f,line,p,len,hit ? ':' : '-');
            printed=line;
        }
        p=next;
    }
}

static void finish_text(struct query *q) {
    if (q->cut) {
        static const char marker[]="[truncated]\n";
        if (q->used>q->capacity-sizeof marker) {
            q->used=q->capacity-sizeof marker;
            while (q->used && (q->output[q->used]&0xc0)==0x80) q->used--;
        }
        if (q->used && q->output[q->used-1]!='\n') q->output[q->used++]='\n';
        append(q,marker,sizeof marker-1);
    }
    if (isatty(STDOUT_FILENO)) vif_sanitize_terminal(q->output,q->used);
}

// Same fixed metadata vocabulary as usage::Log. Leave creation of missing
// parent directories and permission repairs to the normal engine path.
static void fast_log(int fd, const char *dest, const struct query *q, unsigned long long start) {
    char buf[320];
    struct timeval now;
    if (gettimeofday(&now,NULL)) { close(fd); return; }
    int n=snprintf(buf,sizeof buf,
        "{\"ts_ms\":%lld,\"tool\":\"code_query\",\"op\":\"%s\",\"elapsed_us\":%llu,"
        "\"input_bytes\":%zu,\"output_bytes\":%zu,\"truncated\":%s,"
        "\"cache_hit\":false,\"ok\":true,\"error_kind\":null}\n",
        (long long)now.tv_sec*1000+now.tv_usec/1000,q->search ? "search" : "read",
        micros()-start,q->input,q->used,q->cut ? "true" : "false");
    if (n<=0 || (size_t)n>=sizeof buf) { close(fd); return; }
    signal(SIGXFSZ,SIG_IGN);
    vif_log_row(fd, dest, vif_log_limit(getenv("VIF_LOG_MAX_BYTES")), buf, (size_t)n);
    close(fd);
}

static int fast_query(int argc, char **argv, char *metric) {
    struct query q={0};
    // These two windows double as the bounded output for searches and
    // batches. Only the occupied pages are touched on small reads.
    char names[4097], scratch[2*window_bytes];
    q.names=names;
    int log=-1,result=-1;
    struct stat cwd,top;
    unsigned long long start=0;
    if (!parse_query(&q,argc,argv)) goto done;
    const char *dest=getenv("VIF_LOG");
    if (dest && *dest) {
        const char *slash=strrchr(dest,'/');
        char parent[PATH_MAX];
        if (slash) {
            size_t n=(size_t)(slash-dest)+1;
            if (n>=sizeof parent || !slash[1]) goto done;
            memcpy(parent,dest,n);
            parent[n]=0;
            dest=slash+1;
        }
        log=open(slash ? parent : ".",O_DIRECTORY|O_RDONLY|O_CLOEXEC);
        if (log<0) goto done;
        start=micros();
    }
    if (metric) start=micros();
    // Compare identities rather than trusting PWD or assuming a root inode.
    if (stat(".",&cwd) || stat("/",&top) ||
        (cwd.st_ino==top.st_ino && cwd.st_dev==top.st_dev)) goto done;
    if (q.capacity>sizeof scratch) goto done;
    q.output=scratch;
    for (unsigned i=0;i<q.count;i++) {
        struct operand *f=&q.files[i];
        unsigned j=0;
        while (j<i && strcmp(q.files[j].name,f->name)) j++;
        if (j<i) {
            if (q.search) continue;
            struct operand range=*f;
            range.data=q.files[j].data;
            range.size=q.files[j].size;
            read_range(&q,&range);
        } else {
            if (!load_file(f,&q,scratch)) goto done;
            if (q.search) search_file(&q,f);
            else if (q.count>1) read_range(&q,f);
        }
        if (q.cut && !q.search) break;
    }
    finish_text(&q);
    if (log>=0) { fast_log(log,dest,&q,start); log=-1; }
    signal(SIGPIPE,SIG_IGN);
    if (!vif_transfer(STDOUT_FILENO,q.output,q.used,1)) result=errno==EPIPE ? 0 : 1;
    else result=q.cut && enabled("VIF_REQUIRE_COMPLETE") ? 3 : 0;
    if (metric) snprintf(metric,96,"%llu %zu %zu %d",micros()-start,q.input,q.used,result);
done:
    if (log>=0) close(log);
    free(q.heap);
    for (unsigned i=0;i<q.count;i++) free(q.files[i].data);
    return result;
}
