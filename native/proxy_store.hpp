#pragma once
#include <algorithm>
#include <cerrno>
#include <chrono>
#include <ctime>
#include <filesystem>
#include <fcntl.h>
#include <list>
#include <map>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/sha.h>
#endif

namespace vif::proxy {
namespace fs = std::filesystem;
using std::string;
using std::string_view;

inline string digest(string_view bytes) {
    unsigned char data[32];
#ifdef __APPLE__
    CC_SHA256(bytes.data(),static_cast<CC_LONG>(bytes.size()),data);
#else
    SHA256(reinterpret_cast<const unsigned char*>(bytes.data()),bytes.size(),data);
#endif
    string hex;
    hex.reserve(64);
    for (auto c:data) {
        hex+="0123456789abcdef"[c>>4];
        hex+="0123456789abcdef"[c&15];
    }
    return hex;
}

// Serialized by serve_proxy only during request transformation. Paths, call
// IDs and raw content are never used as memo filenames.
class Memo {
    std::list<string> recent;
    struct Entry { string value; std::list<string>::iterator pos; };
    std::map<string,Entry> values;
    size_t bytes=0;
public:
    string get(const string& key) {
        auto it=values.find(key);
        if (it==values.end()) return {};
        recent.splice(recent.begin(),recent,it->second.pos);
        return it->second.value;
    }
    bool reuse(const std::vector<string>& keys) {
        for (const auto& key:keys) {
            auto it=values.find(key);
            if (it==values.end()) return false;
            recent.splice(recent.begin(),recent,it->second.pos);
        }
        return true;
    }
    void put(const string& key,const string& value) {
        recent.push_front(key);
        values.emplace(key,Entry{value,recent.begin()});
        bytes+=value.size();
        while (bytes>8*1024*1024 || recent.size()>1024) {
            auto it=values.find(recent.back());
            bytes-=it->second.value.size();
            values.erase(it);
            recent.pop_back();
        }
    }
};

// Dedicated private directory. Never truncate a supplied file or delete a
// foreign entry. Content blobs and restart memos share one LRU byte budget.
class Store {
    struct File {
        int fd=-1;
        File()=default;
        explicit File(int fd):fd(fd) {}
        File(const File&)=delete;
        ~File() {if (fd>=0) close(fd);}
    } dir,lock;
    static constexpr int flags=O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK;
    static constexpr size_t fileLimit=4096;
    static constexpr auto staging=".vif-proxy.pending";
    std::set<string> excluded;
    struct Meta {size_t bytes; int64_t touched;};
    std::map<string,Meta> files;
    size_t used=0,capacity;
    const std::chrono::seconds ttl;
    string swept;
    int64_t tick=0;
    [[noreturn]] static void fail() {
        throw std::runtime_error("Proxy needs a dedicated, private, writable blob directory (0700), used by only one process");
    }
    static bool regular(const struct stat& st) {
        return S_ISREG(st.st_mode) && st.st_uid==geteuid() && st.st_nlink==1 && (st.st_mode&0777)==0600;
    }
    static bool managed(const string& file) {
        auto n=file.size();
        if (!((n==20 && file.substr(16)==".txt") || (n==69 && file.substr(64)==".memo"))) return false;
        return file.find_first_not_of("0123456789abcdef")==file.find('.');
    }
    void evict(size_t bytes) {
        while (!files.empty() && (used+bytes>capacity || files.size()>=fileLimit)) {
            auto oldest=std::min_element(files.begin(),files.end(),[](auto& a,auto& b){
                return a.second.touched<b.second.touched;
            });
            if (unlinkat(dir.fd,oldest->first.c_str(),0) && errno!=ENOENT) fail();
            used-=oldest->second.bytes;
            files.erase(oldest);
        }
    }
    bool touch(const string& name,bool stamp=true) {
        auto it=files.find(name);
        if (it==files.end()) return false;
        struct stat st{};
        if (fstatat(dir.fd,name.c_str(),&st,AT_SYMLINK_NOFOLLOW)) {
            if (errno!=ENOENT) fail();
            used-=it->second.bytes;
            files.erase(it);
            return false;
        }
        if (!regular(st) || size_t(st.st_size)!=it->second.bytes) fail();
        it->second.touched=++tick;
        if (stamp) utimensat(dir.fd,name.c_str(),nullptr,AT_SYMLINK_NOFOLLOW);
        return true;
    }
    void save(const string& name,string_view data) {
        if (data.size()>capacity) fail();
        evict(data.size());
        File f(openat(dir.fd,staging,flags|O_CREAT|O_EXCL|O_WRONLY,0600));
        if (f.fd<0) fail();
        const size_t size=data.size();
        while (!data.empty()) {
            auto n=write(f.fd,data.data(),data.size());
            if (n<0 && errno==EINTR) continue;
            if (n<=0) {unlinkat(dir.fd,staging,0);fail();}
            data.remove_prefix(size_t(n));
        }
        struct stat st{};
        if (!fstatat(dir.fd,name.c_str(),&st,AT_SYMLINK_NOFOLLOW) || errno!=ENOENT ||
            renameat(dir.fd,staging,dir.fd,name.c_str())) {
            unlinkat(dir.fd,staging,0);
            fail();
        }
        files.emplace(name,Meta{size,++tick});
        used+=size;
    }
    string readFile(const string& name,size_t max,const struct stat* expected=nullptr) {
        if (!expected && !touch(name)) return {};
        const auto size=files.at(name).bytes;
        if (size>max) fail();
        File f(openat(dir.fd,name.c_str(),flags|O_RDONLY));
        struct stat st{};
        if (f.fd<0 || fstat(f.fd,&st) || !regular(st) || size_t(st.st_size)!=size) fail();
        if (expected && (expected->st_dev!=st.st_dev || expected->st_ino!=st.st_ino ||
                         expected->st_mtime!=st.st_mtime)) return {};
        string data(size,'\0');
        for (size_t offset=0;offset<size;) {
            auto n=read(f.fd,data.data()+offset,size-offset);
            if (n<0 && errno==EINTR) continue;
            if (n<=0) fail();
            offset+=size_t(n);
        }
        return data;
    }
public:
    fs::path path;
    Store(const fs::path& base,size_t budget,std::chrono::seconds lifetime,bool disabled)
        :capacity(budget),ttl(lifetime) {
        if (disabled) return;
        std::error_code ec;
        auto absolute=fs::absolute(base,ec).lexically_normal();
        if (ec || base.empty() || absolute==absolute.root_path() || absolute.string().find_first_of("\n\r[]")!=string::npos) fail();
        if (!absolute.has_filename()) absolute=absolute.parent_path();
        fs::create_directories(absolute.parent_path(),ec);
        if (ec || (mkdir(absolute.c_str(),0700) && errno!=EEXIST)) fail();
        dir.fd=open(absolute.c_str(),O_DIRECTORY|O_RDONLY|flags);
        struct stat st{};
        if (dir.fd<0 || fstat(dir.fd,&st) || st.st_uid!=geteuid() || (st.st_mode&077)) fail();
        path=fs::canonical(absolute,ec);
        if (ec || path.string().find_first_of("\n\r[]")!=string::npos) fail();
        bool owned=false,unfinished=false;
        constexpr auto marker=".vif-proxy.lock";
        for (const auto& f:fs::directory_iterator(path)) {
            auto name=f.path().filename().string();
            if (name==marker) {owned=true;continue;}
            if (name==staging) {unfinished=true;continue;}
            if (!managed(name) || fstatat(dir.fd,name.c_str(),&st,AT_SYMLINK_NOFOLLOW) || !regular(st)) fail();
            auto stamp=std::chrono::duration_cast<std::chrono::nanoseconds>(f.last_write_time().time_since_epoch()).count();
            files.emplace(name,Meta{size_t(st.st_size),stamp});
            tick=std::max<int64_t>(tick,stamp);
            used+=size_t(st.st_size);
        }
        if (!owned && (!files.empty() || unfinished)) fail();
        lock.fd=openat(dir.fd,marker,O_RDWR|O_CREAT|flags,0600);
        if (lock.fd<0 || fstat(lock.fd,&st) || !regular(st) || flock(lock.fd,LOCK_EX|LOCK_NB)) fail();
        // Only fingerprints of excluded results survive key rotation. This
        // tiny deny set cannot age out and accidentally expose an old key.
        if (st.st_size<0 || size_t(st.st_size)>fileLimit*64 || size_t(st.st_size)>capacity || st.st_size%64) fail();
        for (off_t offset=0;offset<st.st_size;offset+=64) {
            string token(64,'\0');
            if (read(lock.fd,token.data(),64)!=64 || token.find_first_not_of("0123456789abcdef")!=string::npos) fail();
            excluded.insert(token);
            capacity-=64;
        }
        if (unfinished && (fstatat(dir.fd,staging,&st,AT_SYMLINK_NOFOLLOW) || !regular(st) ||
                           unlinkat(dir.fd,staging,0))) fail();
        // Do not remove anything until the ownership marker and exclusive
        // lock have been verified. Summaries can also contain plaintext.
        expire();
        evict(0);
    }
    // Sweep bounded batches while idle. Only remove digest-verified private
    // cache files. Never follow symlinks or touch the credential deny set.
    void expire(size_t limit=fileLimit) {
        if (!ttl.count() || dir.fd<0) return;
        const auto cutoff=std::time(nullptr)-ttl.count();
        auto it=files.upper_bound(swept);
        for (;it!=files.end() && limit;--limit) {
            swept=it->first;
            const auto& name=swept;
            const auto size=it->second.bytes;
            ++it;
            struct stat st{};
            if (fstatat(dir.fd,name.c_str(),&st,AT_SYMLINK_NOFOLLOW) || !regular(st) ||
                st.st_mtime>cutoff || size_t(st.st_size)!=size || size>32*1024*1024) continue;
            const auto data=readFile(name,size,&st);
            if (data.empty()) continue;
            if (name.size()==20) {
                if (digest(data).compare(0,16,name,0,16)) continue;
            } else if (data.size()<65 || digest(string_view(data).substr(64))!=data.substr(0,64)) continue;
            struct stat now{};
            if (fstatat(dir.fd,name.c_str(),&now,AT_SYMLINK_NOFOLLOW) || !regular(now) ||
                now.st_dev!=st.st_dev || now.st_ino!=st.st_ino || now.st_mtime!=st.st_mtime ||
                now.st_size!=st.st_size) continue;
            if (unlinkat(dir.fd,name.c_str(),0) && errno!=ENOENT) fail();
            files.erase(name);
            used-=size;
            verified.clear();
        }
        if (it==files.end()) swept.clear();
    }
    size_t exclusions() const {return excluded.size();}
    // Only a digest from the current authenticated history is eligible.
    // Do not refresh retention timestamps on speculative reads.
    string recall(const string& hash,size_t& remaining) {
        if (dir.fd<0 || hash.size()!=64 || excluded.count(hash)) return {};
        const auto name=hash.substr(0,16)+".txt";
        auto it=files.find(name);
        if (it==files.end() || it->second.bytes>remaining) return {};
        struct stat st{};
        if (fstatat(dir.fd,name.c_str(),&st,AT_SYMLINK_NOFOLLOW) || !regular(st) ||
            (ttl.count() && st.st_mtime<=std::time(nullptr)-ttl.count())) return {};
        remaining-=it->second.bytes;
        auto data=readFile(name,it->second.bytes,&st);
        return digest(data)==hash?std::move(data):string{};
    }
    // Only the original blobs are linked from the frozen wire. Revalidate
    // each of those. A restart memo's decision is already in this checkpoint:
    // promote it in memory, retaining full ownership and digest checks on
    // every actual disk access. An eviction still invalidates the checkpoint.
    bool reuse(const std::vector<string>& names) {
        for (const auto& name:names) {
            if (name.size()==69 && name.compare(64,5,".memo")==0) {
                auto it=files.find(name);
                if (it==files.end()) return false;
                it->second.touched=++tick;
            } else if (!touch(name,false)) return false;
        }
        return true;
    }
    bool blocked(const string& hash,bool echo) {
        if (excluded.count(hash)) return true;
        if (!echo) return false;
        if (excluded.size()>=fileLimit) fail();
        if (lock.fd<0) {excluded.insert(hash);return true;}
        if (capacity<64 || write(lock.fd,hash.data(),64)!=64) fail();
        excluded.insert(hash);
        capacity-=64;
        evict(0);
        return true;
    }
    string memo(const string& key,size_t max) {
        auto data=readFile(key+".memo",max+64);
        if (data.empty()) return {};
        if (data.size()<65 || digest(string_view(data).substr(64))!=data.substr(0,64)) fail();
        return data.substr(64);
    }
    void remember(const string& key,const string& value) {
        if (value.size()+64<=capacity && !touch(key+".memo")) save(key+".memo",digest(value)+value);
    }
    void spill(const string& name,const string& hash,string_view raw,const string& key,const string& value) {
        // Keep the full blob newer than its optional memo. Recreate an
        // evicted blob from the next request, even on an in-memory hit.
        if (!key.empty() && value.size()+64+raw.size()<=capacity && !touch(key+".memo"))
            save(key+".memo",digest(value)+value);
        if (!touch(name)) save(name,raw);
        else if (files.at(name).bytes!=raw.size() || (!verified.count(hash) && digest(readFile(name,raw.size()))!=hash)) fail();
        if (verified.size()>=fileLimit) verified.clear();
        verified.emplace(hash,true);
    }
private:
    std::map<string,bool> verified;
};
} // namespace vif::proxy
