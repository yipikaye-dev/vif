#include "report_store.hpp"
#include "resident.hpp"
#include "request.hpp"
#include <charconv>
#include <ctime>
#include <sys/file.h>

namespace vif::reports {
namespace {
using local::Descriptor;
using std::string;
using View = std::string_view;
namespace fs = std::filesystem;
constexpr auto limits = ".limits";
constexpr unsigned capacity = 10;
constexpr uint64_t hour = 3600, cooldown = 900;

void require(bool ok) {
    if (!ok) throw std::runtime_error("Unavailable bug report storage");
}

// Open every component without following symlinks. A directory lock survives
// replacement of .limits and serializes the short read/modify/write operations
// across the daemon, proxy and standalone helpers. Never hold it over HTTP.
Descriptor lock_store(bool writing) {
    string path = directory();
    require(!path.empty() && geteuid() == getuid() && getegid() == getgid());
#ifdef __APPLE__
    // System aliases for temporary homes on macOS.
    if (path.rfind("/tmp/",0) == 0 || path.rfind("/var/",0) == 0) path.insert(0,"/private");
#endif
    constexpr int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    int fd = open("/",flags);
    for (const auto& part : fs::path(path).relative_path()) {
        Descriptor parent(fd);
        fd = openat(parent.get(),part.c_str(),flags);
        if (fd < 0 && writing && errno == ENOENT) {
            require(!mkdirat(parent.get(),part.c_str(),0700) || errno == EEXIST);
            fd = openat(parent.get(),part.c_str(),flags);
        }
        Descriptor next(fd);
        struct stat st{};
        require(!fstat(fd,&st) && (st.st_uid == geteuid() || st.st_uid == 0));
        require(!(st.st_mode & 0022) || (st.st_uid == 0 && (st.st_mode & S_ISVTX)));
        next.release();
    }
    Descriptor dir(fd);
    struct stat st{};
    require(!fstat(fd,&st) && st.st_uid == geteuid() && (st.st_mode & 07777) == 0700);
    for (unsigned retry=0; flock(fd, (writing ? LOCK_EX : LOCK_SH) | LOCK_NB); ++retry) {
        require(retry < 200 && (errno == EWOULDBLOCK || errno == EINTR));
        usleep(1000);
    }
    return dir;
}

bool private_file(const struct stat& st) {
    return S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_uid == geteuid() && (st.st_mode & 07777) == 0600;
}

// One reserved temporary name bounds debris even after a killed helper.
void publish(int dir, const char* name, View data) {
    constexpr auto temp = ".vif-report.pending";
    struct stat st{};
    if (!fstatat(dir,temp,&st,AT_SYMLINK_NOFOLLOW))
        require(private_file(st) && !unlinkat(dir,temp,0));
    else require(errno == ENOENT);
    Descriptor out(openat(dir,temp,O_WRONLY|O_CLOEXEC|O_CREAT|O_EXCL|O_NOFOLLOW,0600));
    try {
        require(!fchmod(out.get(),0600));
        while (!data.empty()) {
            auto n = write(out.get(),data.data(),data.size());
            if (n < 0 && errno == EINTR) continue;
            require(n > 0);
            data.remove_prefix(size_t(n));
        }
        require(!fsync(out.get()) && !close(out.release()));
        require(!renameat(dir,temp,dir,name));
        fsync(dir);
    } catch (...) {
        unlinkat(dir,temp,0);
        throw;
    }
}

bool valid(View key) {
    return !key.empty() && key.size() <= 96 &&
        key.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:|,-") == View::npos;
}

// A malformed ledger cannot silently reset the limits. Only ten accepted
// timestamps are needed for a rolling hour, including repeated signatures.
Json read_limits(int dir) {
    int fd = openat(dir,limits,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC);
    if (fd < 0 && errno == ENOENT)
        return {{"sent",0u},{"suppressed",0u},{"entries",Json::array()}};
    Descriptor file(fd);
    struct stat st{};
    require(!fstat(fd,&st) && private_file(st) && st.st_size > 0 && st.st_size <= 4096);
    string bytes(st.st_size,'\0');
    require(read(fd,bytes.data(),bytes.size()) == st.st_size);
    Json state = Json::parse(bytes);
    auto& entries = state.at("entries");
    require(state.size() == 3 && state.at("sent").is_number_unsigned() &&
        state.at("suppressed").is_number_unsigned() && entries.is_array() && entries.size() <= capacity);
    for (const auto& e : entries) {
        require(e.size() == 3 && valid(e.at("signature").get_ref<const string&>()) &&
            e.at("ts").is_number_unsigned() && e.at("duplicates").is_number_unsigned());
    }
    return state;
}

void increment(Json& n) {
    auto& value = n.get_ref<Json::number_unsigned_t&>();
    if (value < UINT64_MAX) ++value;
}

string filename(uint64_t sequence) {
    auto digits = std::to_string(sequence);
    return "report-" + string(20-digits.size(),'0') + digits + ".json";
}
} // namespace

string directory() noexcept try {
    const char* state = request::env("XDG_STATE_HOME");
    bool xdg = state && *state;
    const char* base = xdg ? state : request::env("HOME");
    if (!base || base[0] != '/') return {};
    fs::path root(base);
    for (const auto& part : root) if (part == "..") return {};
    root = root.lexically_normal();
    if (root == "/") return {};
    return (root / (xdg ? "vif/bugreports" : ".local/state/vif/bugreports")).string();
} catch (...) { return {}; }

State status() noexcept try {
    auto state = read_limits(lock_store(false).get());
    return {state.at("sent").get<uint64_t>(),state.at("suppressed").get<uint64_t>()};
} catch (...) { return {}; }

Ticket reserve(View key) noexcept try {
    require(valid(key));
    auto dir = lock_store(true);
    auto state = read_limits(dir.get());
    auto& entries = state.at("entries");
    auto now = std::time(nullptr);
    require(now > 0);
    unsigned active = 0;
    Json* previous = nullptr;
    bool cooling = false;
    for (auto& entry : entries) {
        auto ts = entry.at("ts").get<uint64_t>();
        auto age = uint64_t(now) > ts ? uint64_t(now)-ts : 0;
        if (age < hour) ++active;
        if (entry.at("signature") == key) {
            previous = &entry;
            cooling |= age < cooldown;
        }
    }
    Ticket result;
    if (cooling || active == capacity) {
        result.reason=cooling?"cooldown":"hourly_limit";
        increment(state.at("suppressed"));
        if (previous) increment(previous->at("duplicates"));
    } else {
        result.accepted = true;
        if (previous) result.duplicates = previous->at("duplicates").get<uint64_t>();
        if (entries.size() == capacity) {
            auto oldest = std::min_element(entries.begin(),entries.end(),
                [](const auto& a,const auto& b){ return a.at("ts") < b.at("ts"); });
            entries.erase(oldest);
        }
        entries.push_back({{"signature",key},{"ts",now},{"duplicates",0u}});
    }
    publish(dir.get(),limits,state.dump());
    return result;
} catch (...) { return {}; }

void delivered() noexcept try {
    auto dir = lock_store(true);
    auto state = read_limits(dir.get());
    increment(state.at("sent"));
    publish(dir.get(),limits,state.dump());
} catch (...) {}

bool save(View json) noexcept try {
    auto dir = lock_store(true);
    int fd = dir.get();
    Descriptor scan(dup(fd));
    std::unique_ptr<DIR,decltype(&closedir)> files(fdopendir(scan.get()),closedir);
    require(bool(files));
    scan.release();
    std::set<uint64_t> names;
    for (;;) {
        errno = 0;
        auto ent = readdir(files.get());
        if (!ent) { require(!errno); break; }
        View name(ent->d_name);
        if (name.size() != 32 || name.substr(0,7) != "report-" || name.substr(27) != ".json") continue;
        uint64_t n;
        auto [end,ec] = std::from_chars(name.data()+7,name.data()+27,n);
        if (ec != std::errc{} || end != name.data()+27) continue;
        struct stat st{};
        require(!fstatat(fd,ent->d_name,&st,AT_SYMLINK_NOFOLLOW) && private_file(st));
        names.insert(n);
    }
    auto next = names.empty() ? 1 : *names.rbegin()+1;
    require(next);
    publish(fd,filename(next).c_str(),json);
    while (names.size() >= capacity) {
        require(!unlinkat(fd,filename(*names.begin()).c_str(),0));
        names.erase(names.begin());
    }
    return true;
} catch (...) { return false; }
} // namespace vif::reports
