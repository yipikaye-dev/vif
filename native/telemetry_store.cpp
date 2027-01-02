#include "telemetry_store.hpp"
#include "request.hpp"
#include "resident.hpp"
#include <sys/file.h>

namespace vif::telemetry {
namespace {
using local::Descriptor;
using std::string;
namespace fs = std::filesystem;
constexpr auto config_file = "telemetry.json";
constexpr size_t config_limit = 16 * 1024;

void require(bool ok) {
    if (!ok) throw std::invalid_argument("Invalid or unsafe telemetry storage");
}

bool private_file(int dir, const char* name, struct stat& st) {
    std::string_view leaf(name);
    require(!leaf.empty() && leaf != "." && leaf != ".." && leaf.find('/') == leaf.npos);
    if (fstatat(dir,name,&st,AT_SYMLINK_NOFOLLOW)) {
        require(errno == ENOENT);
        return false;
    }
    require(S_ISREG(st.st_mode) && st.st_uid == geteuid() && st.st_nlink == 1 && (st.st_mode & 07777) == 0600);
    return true;
}

void check_fields(const Json& obj) {
    require(obj.is_object());
    for (auto it=obj.begin(); it!=obj.end(); ++it) {
        const auto& k=it.key();
        if (k=="enabled" || k=="auto_bugreport") require(it->is_boolean());
        else require((k=="mode" || k=="posthog_key" || k=="posthog_host" || k=="telemetry_id") &&
                     it->is_string() && local::text_file(it->get_ref<const string&>()));
    }
}

Json load(int dir) {
    auto bytes=read_private(dir,config_file,config_limit);
    if (bytes.empty()) return Json::object();
    // Reject duplicate choices (especially "enabled") and nested structures.
    std::set<string> seen;
    auto flat=[&](int depth,Json::parse_event_t event,Json& value) {
        require(depth<=1);
        if (event==Json::parse_event_t::key) require(seen.insert(value.get<string>()).second);
        return true;
    };
    auto obj=Json::parse(bytes,flat,false);
    check_fields(obj);
    return obj;
}
} // namespace

string config_path() {
    const char* xdg=request::env("XDG_CONFIG_HOME");
    const char* base=xdg && *xdg ? xdg : request::env("HOME");
    if (!base || *base!='/' || !local::text_file(base) || strpbrk(base,"\n\r\t")) return {};
    fs::path path(base);
    for (const auto& part : path) if (part=="..") return {};
    path=path.lexically_normal();
    if (path=="/") return {};
    if (!xdg || !*xdg) path/=".config";
    path/="vif";
    path/=config_file;
    return path.native().size()<PATH_MAX ? path.string() : string{};
}

int open_store(string path, bool create) {
    require(!path.empty() && path[0]=='/' && path.size()<PATH_MAX && path.find('\0')==string::npos &&
            geteuid()==getuid() && getegid()==getgid());
#ifdef __APPLE__
    // macOS provides these aliases for temporary homes and configuration dirs.
    if (path.rfind("/tmp/",0)==0 || path.rfind("/var/",0)==0) path.insert(0,"/private");
#endif
    constexpr int flags=O_DIRECTORY|O_RDONLY|O_NOFOLLOW|O_CLOEXEC;
    fs::path parts=fs::path(path).relative_path();
    require(!parts.empty());
    for (const auto& part : parts) require(part!=".." && part!="." && !part.empty());
    // A sandbox may permit traversal to an approved store without allowing
    // directory listings of its ancestors. Keep every ownership and link
    // check, and still require a readable handle for the store itself.
    auto open_dir=[](int parent,const char* name,bool ancestor) {
        int fd=openat(parent,name,flags);
#if defined(O_SEARCH) || defined(O_PATH)
        if (ancestor && fd<0 && (errno==EACCES || errno==EPERM)) {
#ifdef O_SEARCH
            fd=openat(parent,name,flags|O_SEARCH);
#else
            fd=openat(parent,name,flags|O_PATH);
#endif
        }
#endif
        return fd;
    };
    int fd=open_dir(AT_FDCWD,"/",true);
    require(fd>=0);
    struct stat st{};
    for (auto it=parts.begin();it!=parts.end();++it) {
        const auto& part=*it;
        Descriptor parent(fd);
        fd=open_dir(parent.get(),part.c_str(),std::next(it)!=parts.end());
        if (fd<0 && errno==ENOENT) {
            if (!create) return -1;
            require(!mkdirat(parent.get(),part.c_str(),0700) || errno==EEXIST);
            fd=openat(parent.get(),part.c_str(),flags);
        }
        require(fd>=0);
        Descriptor next(fd);
        require(!fstat(fd,&st) && S_ISDIR(st.st_mode) && (st.st_uid==geteuid() || st.st_uid==0));
        require(!(st.st_mode&0022) || (st.st_uid==0 && (st.st_mode&S_ISVTX)));
        next.release();
    }
    Descriptor dir(fd);
    require(st.st_uid==geteuid() && !(st.st_mode&0022));
    return dir.release();
}

void lock_store(int fd, bool writing, unsigned retries) {
    for (unsigned i=0; flock(fd,(writing ? LOCK_EX : LOCK_SH)|LOCK_NB); ++i) {
        require(i<retries && (errno==EWOULDBLOCK || errno==EINTR));
        usleep(1000);
    }
}

string read_private(int dir, const char* filename, size_t max_size) try {
    struct stat st{};
    if (!private_file(dir,filename,st)) return {};
    require(st.st_size>0 && uint64_t(st.st_size)<=max_size);
    auto file=local::Workspace::open_entry(dir,filename,st);
    auto bytes=local::OpenInput{file.get(),st}.read_all();
    require(local::text_file(bytes));
    return bytes;
} catch (...) { throw std::invalid_argument("Invalid or unsafe telemetry file"); }

void publish_private(int dir, const char* filename, std::string_view bytes,Durability durability) {
    struct stat st{};
    private_file(dir,filename,st);
    string temp=string(".")+filename+".pending";
    if (private_file(dir,temp.c_str(),st)) require(!unlinkat(dir,temp.c_str(),0));
    int fd=openat(dir,temp.c_str(),O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
    require(fd>=0);
    Descriptor out(fd);
    try {
        require(!fchmod(fd,0600));
        while (!bytes.empty()) {
            auto n=write(fd,bytes.data(),bytes.size());
            if (n<0 && errno==EINTR) continue;
            require(n>0);
            bytes.remove_prefix(size_t(n));
        }
        if (durability==Durability::persistent) require(!fsync(fd));
        require(!close(out.release()));
        require(!renameat(dir,temp.c_str(),dir,filename));
        if (durability==Durability::persistent) fsync(dir);
    } catch (...) {
        unlinkat(dir,temp.c_str(),0);
        throw;
    }
}

Json read_config() {
    int fd=open_store(fs::path(config_path()).parent_path().string(),false);
    if (fd<0) return Json::object();
    Descriptor dir(fd);
    return load(fd);
}

void update_config(const Json& changes, void (*validate)(const Json&)) {
    check_fields(changes);
    Descriptor dir(open_store(fs::path(config_path()).parent_path().string(),true));
    // An active timer holds a shared lock during its one-second HTTP request.
    // Let an explicit opt-out finish even with a slow collector.
    lock_store(dir.get(),true,5000);
    auto config=load(dir.get());
    config.update(changes);
    validate(config);
    auto bytes=config.dump(2)+"\n";
    require(bytes.size()<=config_limit);
    publish_private(dir.get(),config_file,bytes);
}
} // namespace vif::telemetry
