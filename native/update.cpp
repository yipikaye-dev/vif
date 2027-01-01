#include "update.hpp"
#include "telemetry.hpp"
#include "auto_update.hpp"
#include "update_archive.hpp"
#include "check.hpp"
#include "doctor.hpp"
#include "ipc.h"
#include "proxy_store.hpp"
#include "resident.hpp"
#include "../web/curl_api.hpp"
#include <array>
#include <csignal>
#include <iostream>
#include <memory>
#include <optional>
#include <pthread.h>
#include <set>

namespace vif::update {
namespace {
namespace fs = std::filesystem;
using std::string;
using View = std::string_view;
using std::runtime_error;

#if defined(__APPLE__) && defined(__aarch64__)
constexpr char platform[]="darwin-arm64", target[]="macos-arm64", arch[]="arm64";
#elif defined(__linux__) && defined(__aarch64__)
constexpr char platform[]="linux-arm64", target[]="linux-arm64", arch[]="arm64";
#elif defined(__linux__) && defined(__x86_64__)
constexpr char platform[]="linux-x86_64", target[]="linux-x86_64", arch[]="x86_64";
#else
constexpr char platform[]="", target[]="", arch[]="";
#endif
constexpr size_t archive_limit=64u<<20;
constexpr char help[] =
    "vif update [--check] [--version X.Y.Z] [--manifest-url URL] [--dry-run] [--json]\n"
    "vif update --auto on [--manifest-url URL] | --auto off | --status [--json]\n"
    "  --auto     Enable or disable verified background updates (default off, once per 24 h).\n"
    "  --status   Show settings and last background check without contacting the feed.\n"
    "  --check    Fetch only the release manifest and compare version and build ID.\n"
    "  --dry-run  Download and verify both executables without replacing them.\n"
    "  --version  Pin an exact release, including X.Y.Z-beta.N or an older release.\n"
    "  Use only a trusted manifest URL. VIF_UPDATE_URL overrides the default feed.\n";

bool digits(View part) {
    return !part.empty() && part.find_first_not_of("0123456789")==View::npos;
}

// Compare decimal components without converting untrusted numbers to machine integers.
struct Version {
    std::array<View,4> parts{};
    explicit Version(View text) {
        auto beta=text.find("-beta.");
        if (beta!=View::npos) {parts[3]=text.substr(beta+6); text=text.substr(0,beta);}
        for (size_t i=0;i<3;++i) {
            auto dot=text.find('.');
            parts[i]=text.substr(0,dot);
            if ((i==2)!=(dot==View::npos)) throw runtime_error("Invalid release version");
            if (dot!=View::npos) text.remove_prefix(dot+1);
        }
        for (size_t i=0;i<(beta==View::npos ? 3u : 4u);++i)
            if (!digits(parts[i]) || (parts[i].size()>1 && parts[i].front()=='0'))
                throw runtime_error("Invalid release version");
    }
    bool operator<(const Version& other) const {
        for (size_t i=0;i<4;++i) {
            auto a=parts[i], b=other.parts[i];
            if (a==b) continue;
            if (i==3 && (a.empty() || b.empty())) return !a.empty(); // stable follows beta
            return a.size()!=b.size() ? a.size()<b.size() : a<b;
        }
        return false;
    }
};

// Accept a deliberately narrow authority syntax. Reject userinfo, encoded
// hosts and alternate IPv4 spellings before curl can normalize the URL.
string origin(View url) {
    bool https=url.substr(0,8)=="https://";
    if (!https && url.substr(0,7)!="http://")
        throw runtime_error("Update URL requires HTTPS or HTTP on loopback");
    if (url.size()>4096 || url.find_first_of("\\#")!=View::npos ||
        std::any_of(url.begin(),url.end(),[](unsigned char c){return c<=32 || c>=127;}))
        throw runtime_error("Invalid update URL");
    url.remove_prefix(https?8:7);
    auto authority=url.substr(0,url.find_first_of("/?"));
    auto colon=authority.find(':');
    string host(authority.substr(0,colon));
    if (host.empty() || host.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-")!=string::npos)
        throw runtime_error("Invalid update URL host");
    for (auto& c:host) if (c>='A' && c<='Z') c+=32;
    if (!https && host!="127.0.0.1" && host!="localhost")
        throw runtime_error("Update URL requires HTTPS except on loopback");
    unsigned port=https?443:80;
    if (colon!=View::npos) {
        auto p=authority.substr(colon+1);
        if (!digits(p) || p.size()>5 || (port=std::stoul(string(p)))==0 || port>65535)
            throw runtime_error("Invalid update URL port");
    }
    return (https?"https://":"http://")+host+":"+std::to_string(port);
}

struct Download {
    size_t limit;
    string data;
    static size_t write(char* src,size_t size,size_t count,void* context) noexcept {
        auto& d=*static_cast<Download*>(context);
        if (!size || count>(d.limit-d.data.size())/size) return 0;
        try { d.data.append(src,size*count); } catch (...) { return 0; }
        return size*count;
    }
};

string fetch(const string& url,size_t limit) {
    auto base=origin(url);
    web::ensure_curl();
    const auto& api=web::curl_api();
    std::unique_ptr<CURL,decltype(&curl_easy_cleanup)> client(api.easy_init(),api.easy_cleanup);
    auto h=client.get();
    Download body{limit,{}};
    // Pin localhost to the loopback interface even with a custom resolver.
    auto resolve=base.find("http://localhost:")==0 ? base.substr(7)+":127.0.0.1" : "";
    std::unique_ptr<curl_slist,decltype(&curl_slist_free_all)> hosts(
        resolve.empty()?nullptr:api.slist_append(nullptr,resolve.c_str()),api.slist_free_all);
    if (!h || (!resolve.empty() && (!hosts || api.easy_setopt(h,CURLOPT_RESOLVE,hosts.get()))) ||
        api.easy_setopt(h,CURLOPT_URL,url.c_str()) || api.easy_setopt(h,CURLOPT_PROXY,"") ||
        api.easy_setopt(h,CURLOPT_FOLLOWLOCATION,0L) || api.easy_setopt(h,CURLOPT_NOSIGNAL,1L) ||
        api.easy_setopt(h,CURLOPT_CONNECTTIMEOUT,8L) || api.easy_setopt(h,CURLOPT_TIMEOUT,60L) ||
        api.easy_setopt(h,CURLOPT_USERAGENT,VIF_USER_AGENT) ||
        api.easy_setopt(h,CURLOPT_WRITEFUNCTION,Download::write) ||
        api.easy_setopt(h,CURLOPT_WRITEDATA,&body))
        throw runtime_error("Cannot initialize update download");
    auto result=api.easy_perform(h);
    long code=0;
    if (api.easy_getinfo(h,CURLINFO_RESPONSE_CODE,&code)!=CURLE_OK || result!=CURLE_OK)
        throw runtime_error("Update download failed or exceeded size limit");
    if (code>=300 && code<400) throw runtime_error("Update redirects are not allowed");
    if (code!=200) throw runtime_error("Update server returned HTTP "+std::to_string(code));
    return std::move(body.data);
}

struct Release {
    string version, build, package, url, sha;
    size_t bytes;
};

Release manifest(const string& url,const string& pin) {
    if (!*platform) throw runtime_error("Unsupported release platform");
    auto body=fetch(url,256u<<10);
    try {
        std::vector<std::set<string>> keys;
        auto doc=Json::parse(body,[&](int depth,Json::parse_event_t event,Json& value){
            if (depth>16) throw runtime_error("Release manifest nesting too deep");
            using Event=Json::parse_event_t;
            if (event==Event::object_start) keys.emplace_back();
            if (event==Event::object_end) keys.pop_back();
            if (event==Event::key && !keys.back().insert(value.get<string>()).second)
                throw runtime_error("Duplicate key in release manifest");
            return true;
        });
        auto& platforms=doc.at("platforms");
        if (!platforms.contains(platform)) throw runtime_error("Release unavailable for " + string(platform));
        auto& p=platforms.at(platform);
        auto& size=p.at("bytes");
        if (!size.is_number_unsigned() || size==0 || size>archive_limit) throw runtime_error("Invalid release byte size");
        Release r{doc.at("version").get<string>(),doc.at("build_id").get<string>(),p.at("package").get<string>(),
                  p.at("url").get<string>(),p.at("sha256").get<string>(),size.get<size_t>()};
        (void)Version(r.version);
        if (!pin.empty() && r.version!=pin) throw runtime_error("Manifest version does not match --version");
        if (r.package!="vif-"+r.version+"-"+target) throw runtime_error("Unexpected release package name");
        if (r.build.size()!=12 || r.build.find_first_not_of("0123456789abcdef")!=string::npos)
            throw runtime_error("Invalid release build ID");
        if (r.sha.size()!=64 || r.sha.find_first_not_of("0123456789abcdefABCDEF")!=string::npos)
            throw runtime_error("Invalid release SHA-256");
        for(auto& c:r.sha) if (c>='A' && c<='F') c+=32;
        if (origin(url)!=origin(r.url)) throw runtime_error("Archive URL must have the same origin as the manifest");
        return r;
    } catch (const Json::exception&) { throw runtime_error("Invalid release manifest"); }
}

struct Stage {
    fs::path dir;
    bool preserve=false;
    explicit Stage(const fs::path& parent) {
        string tmp=(parent/".vif-update-XXXXXX").string();
        if (!mkdtemp(tmp.data())) throw runtime_error("Cannot stage update in this directory");
        dir=tmp;
    }
    ~Stage() {
        if (!preserve) {std::error_code ec; fs::remove_all(dir,ec);}
    }
    void download(const Release& release) {
        auto bytes=fetch(release.url,release.bytes);
        if (bytes.size()!=release.bytes) throw runtime_error("Release byte size mismatch");
        if (proxy::digest(bytes)!=release.sha) throw runtime_error("Release SHA-256 mismatch");
        auto path=dir/"package.tar.gz";
        local::Descriptor fd(open(path.c_str(),O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600));
        View pending=bytes;
        while (!pending.empty()) {
            auto n=write(fd.get(),pending.data(),pending.size());
            if (n<0 && errno==EINTR) continue;
            if (n<=0) throw runtime_error("Cannot write release archive");
            pending.remove_prefix(size_t(n));
        }
        if (close(fd.release())) throw runtime_error("Cannot finalize release archive");
    }
    void verify(const Release& release) {
        download(release);
        extract(dir/"package.tar.gz",dir,release.package);
        for (auto name:{"vif","vifd"})
            if (executable_arch(dir/name)!=arch) throw runtime_error("Incorrect executable architecture");
        // Both programs report the same version. Reject swapped or duplicate
        // executables before invoking either of them.
        if (!release_pair_matches(dir,release.version,release.build))
            throw runtime_error("Release launcher identity or build ID mismatch");
        auto expected="vif "+release.version+" ("+release.build+")\n";
        for (auto name:{"vifd","vif"}) verify_release_binary(dir/name,expected);
    }
};

// Delay ordinary cancellation only for the two renames and rollback.
struct CriticalSection {
    sigset_t previous{};
    CriticalSection() {
        sigset_t blocked;
        sigemptyset(&blocked);
        for (int sig:{SIGHUP,SIGINT,SIGTERM,SIGQUIT}) sigaddset(&blocked,sig);
        if (pthread_sigmask(SIG_BLOCK,&blocked,&previous)) throw runtime_error("Cannot protect installation");
    }
    ~CriticalSection() {pthread_sigmask(SIG_SETMASK,&previous,nullptr);}
};

fs::path installation() {
    char image[4096];
    if (!vif_image(image) || fs::path(image).filename()!="vifd")
        throw runtime_error("Cannot locate installed vifd");
    return fs::path(image).parent_path();
}

void check_pair(const fs::path& parent) {
    if (!release_pair_matches(parent,VIF_VERSION,VIF_BUILD_ID))
        throw runtime_error("Installed vif and vifd do not match. Reinstall the pair together");
}

// Compare the actual signed bytes, not just the launcher source ID. Even
// creating a rollback hard link would change the existing launcher's ctime.
bool identical_launcher(int installed,int staged,off_t size) {
    constexpr int flags=O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK;
    local::Descriptor a(openat(installed,"vif",flags)), b(openat(staged,"vif",flags));
    struct stat st{};
    if (a.get()<0 || fstat(b.get(),&st)) throw runtime_error("Cannot compare launchers");
    if (st.st_size!=size) return false;
    char left[16384],right[16384];
    for (off_t pos=0; pos<size;) {
        auto n=std::min<off_t>(size-pos,sizeof(left));
        if (pread(a.get(),left,n,pos)!=n || pread(b.get(),right,n,pos)!=n)
            throw runtime_error("Cannot read launcher for comparison");
        if (memcmp(left,right,n)) return false;
        pos+=n;
    }
    return true;
}

void swap_pair(const fs::path& parent,const Release& release,Outcome& outcome,const std::function<bool()>& authorized) {
    local::Descriptor root(open(parent.c_str(),O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW));
    int fd=root.get();
    struct stat st{};
    if (getuid()!=geteuid() || getgid()!=getegid() || fstat(fd,&st) ||
        st.st_uid!=geteuid() || (st.st_mode&0022))
        throw runtime_error("Update requires a user-owned installation directory without group or public write access");
    if (flock(fd,LOCK_EX|LOCK_NB)) throw runtime_error("Cannot lock installation directory for update");
    auto inspect=[fd](const char* file) {
        struct stat st{};
        if (fstatat(fd,file,&st,AT_SYMLINK_NOFOLLOW) || !S_ISREG(st.st_mode) ||
            st.st_uid!=geteuid() || (st.st_mode&0022) || !(st.st_mode&S_IXUSR))
            throw runtime_error("Expected regular, user-owned vif and vifd executables");
        return st;
    };
    const auto launcher=inspect("vif"), engine=inspect("vifd");
    // Do not replace an unrelated neighbour when invoked through a renamed client.
    check_pair(parent);
    std::optional<CriticalSection> guard; // unblock signals after staging cleanup
    Stage stage(parent);
    outcome.result="verification_failed";
    stage.verify(release);
    outcome.result="install_failed";
    if (authorized && !authorized()) { outcome.result="cancelled"; return; }
    local::Descriptor staged(open(stage.dir.c_str(),O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW));
    int src=staged.get();
    const bool keep=identical_launcher(fd,src,launcher.st_size);
    const auto client_now=inspect("vif"), engine_now=inspect("vifd");
    if (!vif_same_revision(&launcher,&client_now) || !vif_same_revision(&engine,&engine_now))
        throw runtime_error("Installation changed while verifying the update");
    // Same-filesystem renames keep each pathname valid. Retain the old engine
    // until the launcher is committed. The daemon's revision check drains its
    // current frame then retires, and new clients use a revision-scoped socket.
    guard.emplace();
    if (linkat(fd,"vifd",src,"previous-vifd",0) ||
        (!keep && linkat(fd,"vif",src,"previous-vif",0)) ||
        renameat(src,"vifd",fd,"vifd"))
        throw runtime_error("Cannot replace installed vifd");
    const bool replaced=!keep && renameat(src,"vif",fd,"vif")==0;
    if ((keep || replaced) && (!fsync(fd) || errno==EINVAL || errno==ENOTSUP)) {
        outcome.result="updated";
        return;
    }
    bool restored=renameat(src,"previous-vifd",fd,"vifd")==0;
    if (replaced && renameat(src,"previous-vif",fd,"vif")) restored=false;
    if (!restored) {
        stage.preserve=true;
        throw runtime_error("Incomplete rollback. Recovery files retained in "+stage.dir.string());
    }
    throw runtime_error("Cannot complete update. Restored previous binaries");
}

// Release the installation lock before probing proxies. A managed listener
// takes a shared lock before exec, so it never sees a half-installed pair.
void install(const Release& release,Outcome& outcome,const string& home,bool replace,
             const std::function<bool()>& authorized={}) {
    const auto parent=installation();
    if (replace) {
        swap_pair(parent,release,outcome,authorized);
        if (View(outcome.result)!="updated") return;
    } else check_pair(parent);
    outcome.proxy_build=release.build;
    outcome.proxy=restart_updated_proxies(parent,release.build,home);
}

bool available(const Release& r, bool pinned) {
    if (r.version==VIF_VERSION) return r.build!=VIF_BUILD_ID;
    return pinned || newer_than_current(r.version);
}

Json run(int argc,char** argv) {
    bool dry=false,check=false;
    string pin,url,mode;
    std::set<View> seen;
    for (int i=2;i<argc;++i) {
        View flag=argv[i];
        if (!seen.insert(flag).second) throw runtime_error("Duplicate update option");
        if (flag=="--json" || flag=="--status") continue;
        if (flag=="--dry-run") dry=true;
        else if (flag=="--check") check=true;
        else if (flag=="--manifest-url" || flag=="--version" || flag=="--auto") {
            if (++i>=argc || !*argv[i]) throw runtime_error("Missing update option value");
            (flag=="--version" ? pin : flag=="--auto" ? mode : url)=argv[i];
        } else throw runtime_error("Unknown update option. See vif update --help");
    }
    if (!mode.empty() || seen.count("--status")) {
        if (dry || check || !pin.empty() || (seen.count("--status") && (!mode.empty() || !url.empty())) ||
            (!mode.empty() && mode!="on" && (mode!="off" || !url.empty())))
            throw runtime_error("Expected --auto on [--manifest-url URL], --auto off or --status");
        if (!mode.empty()) automatic::configure(mode=="on",url);
        return automatic::status();
    }
    if (!pin.empty()) (void)Version(pin);
    if (url.empty()) if (auto env=std::getenv("VIF_UPDATE_URL")) url=env;
    if (url.empty()) url=pin.empty()?automatic::default_url:"https://vif.yipikaye.dev/releases/v"+pin+"/manifest.json";
    const auto revision=dry || check ? string{} : telemetry::update_revision();
    auto r=manifest(url,pin);
    bool offered=available(r,!pin.empty());
    if (!offered) check_pair(installation());
    bool verified=offered && !check;
    Outcome outcome;
    if (verified && dry) Stage(fs::canonical(fs::temp_directory_path())).verify(r);
    if (!dry && !check && (offered || (r.build==VIF_BUILD_ID && r.version==VIF_VERSION))) {
        bool retry=false;
        if (!offered) try {
            retry=automatic::needs_proxy_check(automatic::status());
        } catch (...) {} // A status read cannot change the result of a feed check.
        if (offered || retry) {
            const char* home=std::getenv("HOME");
            install(r,outcome,home?home:"",offered);
            automatic::remember_proxy(outcome);
            if (View(outcome.result)=="updated") telemetry::updated(revision,r.version,r.build,false);
        }
    }
    return {{"ok",true},{"platform",platform},{"current_version",VIF_VERSION},{"current_build_id",VIF_BUILD_ID},
            {"version",r.version},{"build_id",r.build},{"update_available",offered},{"dry_run",dry},
            {"verified",verified},{"updated",verified && !dry},{"sha256",r.sha},{"bytes",r.bytes},
            {"proxy_restart",outcome.proxy_build.empty()?Json(nullptr):Json(outcome.proxy.result)},
            {"proxy_restart_build_id",outcome.proxy_build.empty()?Json(nullptr):Json(outcome.proxy_build)},
            {"proxy_services",outcome.proxy.matched},{"proxy_deferred",outcome.proxy.deferred}};
}
} // namespace

void validate_url(const string& url) { (void)origin(url); }
bool newer_than_current(const string& version) { return Version(VIF_VERSION)<Version(version); }

void apply_background(const string& url,Outcome& outcome,const std::function<bool()>& authorized,
                      const string& home,bool retry_deferred) {
    auto release=manifest(url,{});
    outcome.latest=release.version;
    const bool offered=available(release,false);
    if (!offered) {
        outcome.result="up_to_date";
        if (!retry_deferred || release.build!=VIF_BUILD_ID || release.version!=VIF_VERSION) return;
    }
    if (!authorized()) { outcome.result="cancelled"; return; }
    if (offered) outcome.result="install_failed";
    install(release,outcome,home,offered,authorized);
}

int command(int argc,char** argv) {
    bool json=std::find(argv+2,argv+argc,View("--json"))!=argv+argc;
    if (argc==3 && (View(argv[2])=="--help" || View(argv[2])=="-h")) { std::cout<<help; return 0; }
    try {
        auto status=run(argc,argv);
        if (json) std::cout<<status.dump()<<'\n';
        else if (status.contains("effective_auto")) {
            std::cout<<"Automatic updates "<<(status.at("effective_auto").get<bool>()?"on":"off")
                     <<" ("<<status.at("reason").get<string>()<<")\n"
                     <<"Settings  "<<status.at("config_path").get<string>()<<"\n"
                     <<"Feed      "<<status.at("manifest_url").get<string>()<<"\n"
                     <<"Current   " VIF_VERSION " (" VIF_BUILD_ID ")\n";
            if (!status["last_check_utc"].is_null()) {
                std::cout<<"Last UTC  "<<status["last_check_utc"].get<string>()<<"  "<<status["last_result"].get<string>();
                if (!status["latest_version"].is_null()) std::cout<<"  "<<status["latest_version"].get<string>();
                std::cout<<'\n';
            }
        }
        else if (!status.at("update_available").get<bool>())
            std::cout<<"Vif " VIF_VERSION " (" VIF_BUILD_ID ") is up to date\n";
        else {
            const char* action=status.at("updated").get<bool>() ? "Updated Vif" :
                status.at("verified").get<bool>() ? "Verified update for Vif (dry run)" : "Update available for Vif";
            std::cout<<action<<" " VIF_VERSION " (" VIF_BUILD_ID ") -> "<<status.at("version").get<string>()
                     <<" ("<<status.at("build_id").get<string>()<<")\n";
        }
        if (!json && status["proxy_restart"].is_string()) {
            const auto action=status["proxy_restart"].get<string>();
            std::cout<<"Proxy     "<<action;
            if (action=="handover") std::cout<<" (reloads when idle)";
            if (action=="deferred_active") std::cout<<" (legacy proxy busy, retry vif update when idle)";
            if (action=="restarted") std::cout<<" (restart requested from service manager)";
            if (action=="none") std::cout<<" (no matching services)";
            if (action=="unverified" || action=="failed") std::cout<<" (check vif service status)";
            std::cout<<'\n';
        }
        return 0;
    } catch (const std::exception& e) {
        if (json) std::cout<<Json{{"ok",false},{"error",e.what()}}.dump()<<'\n';
        else std::cerr<<"vif update: "<<e.what()<<'\n';
        return 1;
    }
}
} // namespace vif::update
