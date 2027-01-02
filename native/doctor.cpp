#include "doctor.hpp"
#include "auto_update.hpp"
#include "request.hpp"
#include "blob.hpp"
#include "ipc.h"
#include "resident.hpp"
#include "route.hpp"
#include "usage.hpp"
#include "wrap.hpp"
#include <charconv>
#include <cmath>
#include <iostream>
#include <sys/time.h>
#ifdef __APPLE__
#include <mach-o/loader.h>
#else
#include <elf.h>
#endif

namespace vif {
namespace {
namespace fs = std::filesystem;
using std::string;
using std::to_string;
using local::Descriptor;
constexpr int read_flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC | O_NOCTTY;

enum Level { Pass, Info, Warn, Fail };

struct Report {
    Json checks = Json::array();
    bool failed = false, warned = false;
    void add(Level level, const string& name, const string& detail, const string& action = "", Json fields = Json::object()) {
        static constexpr const char* labels[] = {"PASS","INFO","WARN","FAIL"};
        failed |= level == Fail;
        warned |= level == Warn;
        fields["name"] = name;
        fields["status"] = labels[level];
        fields["detail"] = detail;
        if (!action.empty()) fields[level==Info ? "hint" : "fix"] = action;
        checks.push_back(std::move(fields));
    }
    Json json() const {
        return {{"ok",!failed},{"status",failed ? "FAIL" : warned ? "WARN" : "PASS"},
                {"version",VIF_VERSION},{"build_id",VIF_BUILD_ID},{"checks",checks}};
    }
    int print(bool as_json) const {
        if (as_json) {
            std::cout << json().dump() << '\n';
            return failed ? 1 : 0;
        }
        const bool color = isatty(STDOUT_FILENO) && !request::env("NO_COLOR");
        size_t width = 0;
        for (const auto& c : checks) width = std::max(width,c["name"].get_ref<const string&>().size());
        for (const auto& c : checks) {
            const auto& status = c["status"].get_ref<const string&>();
            const auto& name = c["name"].get_ref<const string&>();
            using usage::Frame;
            if (color) std::cout << (status=="PASS" ? Frame::green : status=="INFO" ? Frame::cyan :
                                     status=="WARN" ? Frame::yellow : Frame::red);
            std::cout << status << (color ? "\033[0m" : "") << "  " << name << string(width-name.size()+2,' ')
                      << c["detail"].get_ref<const string&>();
            if (c.contains("fix")) std::cout << "  → " << c["fix"].get<string>();
            if (c.contains("hint")) std::cout << "  · " << c["hint"].get<string>();
            std::cout << '\n';
        }
        return failed ? 1 : 0;
    }
};

string env(const char* key) {
    const char* value = request::env(key);
    return value ? value : "";
}

// Read load commands directly. No ldd/otool subprocess, shell, or execution
// of another binary. Never echo arbitrary strings from a malformed image.
struct Binary {
    Descriptor file;
    struct stat info{};
    string arch;
    std::vector<string> libs;
    static void require(bool valid) {
        if (!valid) throw std::runtime_error("Invalid executable");
    }
    void read_at(size_t pos, void* buf, size_t size) const {
        require(pos <= size_t(info.st_size) && size <= size_t(info.st_size)-pos &&
                pread(file.get(),buf,size,pos) == ssize_t(size));
    }
    template<class T> T field(size_t pos) const {
        T t{};
        read_at(pos,&t,sizeof(t));
        return t;
    }
    void library(size_t pos, size_t limit) {
        char bytes[1024];
        auto n = std::min(sizeof(bytes),limit);
        read_at(pos,bytes,n);
        auto len = strnlen(bytes,n);
        require(len && len < n && libs.size()<128);
        string name = fs::path(string(bytes,len)).filename().string();
        require(!name.empty() && name.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.+_-") == string::npos);
        libs.push_back(name);
    }
    explicit Binary(const fs::path& path) : file(open(path.c_str(),read_flags)) {
        require(!fstat(file.get(),&info) && S_ISREG(info.st_mode) && !access(path.c_str(),X_OK));
#ifdef __APPLE__
        auto h = field<mach_header_64>(0);
        require(h.magic==MH_MAGIC_64 && h.filetype==MH_EXECUTE && h.ncmds<=4096);
        if (h.cputype==CPU_TYPE_ARM64) arch="arm64";
        if (h.cputype==CPU_TYPE_X86_64) arch="x86_64";
        size_t pos=sizeof(h);
        for (unsigned i=0;i<h.ncmds;++i) {
            auto cmd=field<load_command>(pos);
            require(cmd.cmdsize>=sizeof(cmd) && pos+cmd.cmdsize<=sizeof(h)+h.sizeofcmds);
            if (cmd.cmd==LC_LOAD_DYLIB || cmd.cmd==LC_LOAD_WEAK_DYLIB || cmd.cmd==LC_REEXPORT_DYLIB) {
                auto offset=field<dylib_command>(pos).dylib.name.offset;
                require(offset<cmd.cmdsize);
                library(pos+offset,cmd.cmdsize-offset);
            }
            pos+=cmd.cmdsize;
        }
#else
        auto h=field<Elf64_Ehdr>(0);
        require(!memcmp(h.e_ident,ELFMAG,SELFMAG) && h.e_ident[EI_CLASS]==ELFCLASS64 &&
                h.e_shentsize==sizeof(Elf64_Shdr) && h.e_shnum && h.e_shnum<=4096 &&
                h.e_shoff<=size_t(info.st_size));
        if (h.e_machine==EM_AARCH64) arch="arm64";
        if (h.e_machine==EM_X86_64) arch="x86_64";
        auto section=[&](size_t i) { return field<Elf64_Shdr>(h.e_shoff+i*sizeof(Elf64_Shdr)); };
        for (size_t i=0;i<h.e_shnum;++i) {
            auto s=section(i);
            if (s.sh_type!=SHT_DYNAMIC) continue;
            require(s.sh_link<h.e_shnum && s.sh_offset<=size_t(info.st_size) && s.sh_size<=65536);
            auto strings=section(s.sh_link);
            require(strings.sh_offset<=size_t(info.st_size) && strings.sh_size<=size_t(info.st_size)-strings.sh_offset);
            for (size_t n=0;n<s.sh_size;n+=sizeof(Elf64_Dyn)) {
                auto entry=field<Elf64_Dyn>(s.sh_offset+n);
                if (entry.d_tag==DT_NEEDED) {
                    auto offset=entry.d_un.d_val;
                    require(offset<strings.sh_size);
                    library(strings.sh_offset+offset,strings.sh_size-offset);
                }
            }
        }
#endif
        require(!arch.empty());
    }
    bool accepts(const string& version,const string& build) const {
        const string marker="vif-listener-v1:"+version+"@"+build+'\0';
        char block[65536];
        for (size_t pos=0; pos<size_t(info.st_size) && pos<(64u<<20);) {
            const size_t size=std::min(sizeof(block),size_t(info.st_size)-pos);
            read_at(pos,block,size);
            if (std::string_view(block,size).find(marker)!=string::npos) return true;
            if (size<=marker.size()) break;
            pos+=size-marker.size()+1;
        }
        return false;
    }
    void client_metadata(string& version, string& build) const {
        string data(std::min<size_t>(info.st_size,4u<<20),'\0');
        read_at(0,data.data(),data.size());
        auto read_marker=[&](std::string_view marker, std::string_view alphabet) -> string {
            auto pos=data.find(marker);
            if (pos==string::npos) return "missing";
            pos+=marker.size();
            if (marker=="vif-build:" && data.compare(pos,8,"unknown\0",8)==0) return "unknown";
            auto end=data.find_first_not_of(alphabet,pos);
            if (end==string::npos || data[end] || end==pos || end-pos>40) return "invalid";
            return data.substr(pos,end-pos);
        };
        version=read_marker("vif-client:","0123456789.-beta");
        build=read_marker("vif-build:","0123456789abcdef");
    }
};

void image(Report& report, const fs::path& path, bool client) {
    const string label = client ? "vif" : "vifd";
    const string repair = "Reinstall vif and vifd from the same release";
    try {
        Binary bin(path);
        string version = VIF_VERSION, build = VIF_BUILD_ID;
        if (client) {
            bin.client_metadata(version,build);
            // A stable launcher reports its sibling's release. Check the
            // source ID independently, without executing a candidate client.
            if (version==VIF_CLIENT_ABI && build==VIF_CLIENT_ID) {
                version=VIF_VERSION;
                build=VIF_BUILD_ID;
            }
        }
        string libs;
        for (const auto& name : bin.libs) libs += (libs.empty() ? "" : ", ") + name;
        if (libs.empty()) libs="static";
#ifdef __APPLE__
        bool heavy = client && (bin.libs.size()!=1 || bin.libs[0]!="libSystem.B.dylib");
#ifdef VIF_INSTRUMENTED
        if (client) {
            auto system=std::count(bin.libs.begin(),bin.libs.end(),"libSystem.B.dylib");
            heavy=system!=1 || std::any_of(bin.libs.begin(),bin.libs.end(),[](const auto& name) {
                return name!="libSystem.B.dylib" && name!="libclang_rt.asan_osx_dynamic.dylib" &&
                       name!="libclang_rt.tsan_osx_dynamic.dylib" && name!="libclang_rt.ubsan_osx_dynamic.dylib";
            });
        }
#endif
#ifdef VIF_STANDALONE
        if (!client) heavy = bin.libs.size()!=2 ||
            std::count(bin.libs.begin(),bin.libs.end(),"libSystem.B.dylib")!=1 ||
            std::count(bin.libs.begin(),bin.libs.end(),"libc++.1.dylib")!=1;
#endif
#elif defined(VIF_STANDALONE)
        bool heavy = !bin.libs.empty();
#else
        bool heavy = client && std::any_of(bin.libs.begin(),bin.libs.end(),[](const auto& lib){
#ifdef VIF_INSTRUMENTED
            if (lib.find("libasan.")==0 || lib.find("libtsan.")==0 || lib.find("libubsan.")==0 ||
                lib.find("libm.")==0 || lib.find("libgcc_s.")==0) return false;
#endif
            return lib.find("libc.")!=0 && lib.find("ld-linux-")!=0;});
#endif
#if defined(__aarch64__)
        const bool wrong_arch = bin.arch!="arm64";
#else
        const bool wrong_arch = bin.arch!="x86_64";
#endif
        const bool bad = version!=VIF_VERSION || build!=VIF_BUILD_ID || wrong_arch;
        string detail=version+" ("+build+") · "+bin.arch+" · "+to_string(bin.info.st_size)+" B · "+libs;
        if (bad) detail+=wrong_arch ? " · architecture mismatch" : " · version or build mismatch";
        else if (heavy) detail+=" · unexpected library dependencies";
        report.add(bad ? Fail : heavy ? Warn : Pass,label,detail,
                   bad || heavy ? repair : "",{{"version",version},{"build_id",build},{"arch",bin.arch},
                                               {"bytes",bin.info.st_size},{"libraries",bin.libs}});
    } catch (const std::runtime_error&) {
        report.add(Fail,label,"Executable missing or unreadable",repair);
    }
}

// A benign plain route request exercises a real worker without launching a
// daemon, dispatching a shell, opening project files, or writing telemetry.
void ping(Report& r, const fs::path& image) {
    if (env("VIF_NO_DAEMON")=="1" || std::getenv("CODEX_SANDBOX")) {
        r.add(Info,"socket","Direct execution enabled");
        return;
    }
    string dir=env("VIF_DAEMON_DIR");
    if (dir.empty()) dir="/tmp/vif-"+to_string(geteuid());
    const auto idle=[&] {r.add(Info,"socket","Daemon idle · starts on demand");};
    sockaddr_un addr{};
    struct stat st{};
    if (lstat(dir.c_str(),&st) && errno==ENOENT) return idle();
    if (!vif_endpoint(&addr,image.c_str())) {
        r.add(Warn,"socket","Unavailable daemon directory","Set VIF_DAEMON_DIR to a short absolute directory with mode 0700");
        return;
    }
    if (lstat(addr.sun_path,&st) && errno==ENOENT) return idle();
    int fd=socket(AF_UNIX,SOCK_STREAM,0);
    if (fd<0) {r.add(Warn,"socket","Cannot open socket","Check file descriptor limits"); return;}
    Descriptor socket_fd(fd);
    timeval limit{0,250000};
    setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&limit,sizeof(limit));
    setsockopt(fd,SOL_SOCKET,SO_SNDTIMEO,&limit,sizeof(limit));
    char data[]="/\0vif\0route\0true";
    vif_request req{sizeof(data),3,0,0};
    vif_reply reply{};
    char output[5]{};
    auto start=std::chrono::steady_clock::now();
    if (connect(fd,reinterpret_cast<sockaddr*>(&addr),sizeof(addr)) || !vif_peer(fd) ||
        !vif_transfer(fd,&req,sizeof(req),1) || !vif_transfer(fd,data,sizeof(data),1) ||
        !vif_transfer(fd,&reply,sizeof(reply),0) || reply.status || reply.err || reply.out!=sizeof(output) ||
        !vif_transfer(fd,output,sizeof(output),0) || memcmp(output,"true\n",sizeof(output))) {
        r.add(Warn,"socket","No authenticated reply","Retry vif doctor or use VIF_NO_DAEMON=1");
        return;
    }
    auto us=std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now()-start).count();
    r.add(Pass,"socket","vifd ping "+to_string(us)+" µs","",{{"ping_us",us},{"pid",reply.pid}});
}

string config(const fs::path& path, int parent=AT_FDCWD) {
    int fd=openat(parent,path.c_str(),read_flags);
    if (fd<0 && errno==ENOENT) return {};
    Descriptor file(fd);
    struct stat st{};
    if (fstat(fd,&st) || !S_ISREG(st.st_mode) || !(st.st_mode&0444) ||
        st.st_size>4*1024*1024 || (!st.st_size && path.extension()==".json"))
        throw std::runtime_error("Unreadable config");
    string data(st.st_size,'\0');
    if (read(fd,data.data(),data.size())!=st.st_size) throw std::runtime_error("Incomplete config");
    return data;
}

Json settings(const string& data) {
    auto doc=Json::parse(data,[](int depth,auto,auto&) {
        if (depth>128) throw std::runtime_error("Invalid config");
        return true;
    });
    if (!doc.is_object()) throw std::runtime_error("Invalid config");
    return doc;
}

bool has_hook(const Json& doc,const char* event,const string& expected,const string& relative) {
    if (!doc.contains("hooks")) return false;
    if (!doc["hooks"].is_object()) throw std::runtime_error("Invalid config");
    if (!doc["hooks"].contains(event)) return false;
    const auto& groups=doc["hooks"][event];
    if (!groups.is_array()) throw std::runtime_error("Invalid config");
    bool found=false;
    for (const auto& g : groups) {
        auto m=g.value("matcher","");
        if (m!="^Bash$" && m!="Bash" && !m.empty()) continue;
        if (!g.contains("hooks") || !g["hooks"].is_array()) throw std::runtime_error("Invalid config");
        for (const auto& h : g["hooks"]) {
            if (h.at("type")!="command") continue;
            auto command=h.value("command","");
            if (command.empty()) throw std::runtime_error("Invalid config");
            if (command==expected || command==relative) found=true;
        }
    }
    return found;
}

bool hook(const string& data, const string& agent, const string& client) {
    return !data.empty() && has_hook(settings(data),"PreToolUse",route_hook_command(client,agent),
                                      route_hook_command("vif",agent));
}

void integration(Report& r, const fs::path& home, bool codex) {
    const string agent=codex ? "codex" : "claude";
    const string filename=codex ? "AGENTS.md" : "CLAUDE.md";
    const string init="vif init --"+agent;
    const fs::path dir="."+agent;
    bool marked=false, installed=false, invalid=false;
    const auto here=request::active ? request::active->cwd : fs::path{};
    for (const auto& file : {here/filename,home/dir/filename}) {
        try {
            auto data=config(file);
            auto start=data.find("<!-- BEGIN vif -->"),end=data.find("<!-- END vif -->");
            if (start==string::npos && end==string::npos) continue;
            if (start<end && end!=string::npos && data.find("<!-- BEGIN vif -->",start+1)==string::npos &&
                data.find("<!-- END vif -->",end+1)==string::npos) marked=true;
            else invalid=true;
        } catch (const std::exception&) { invalid=true; }
    }
    r.add(invalid ? Warn : marked ? Pass : Info,agent+".instructions",
          filename+(invalid ? " unreadable or malformed" : marked ? " · vif block installed" : " · no vif block"),
          invalid ? "Check "+filename+" permissions and vif markers" : marked ? "" : init);
    invalid=false;
    auto path=dir/(codex?"hooks.json":"settings.json");
    try { installed=route_hook_installed(codex); }
    catch (const std::exception&) { invalid=true; }
    r.add(invalid ? Warn : installed ? Pass : Info,agent+".hook",invalid ? "Invalid PreToolUse configuration" :
          installed ? "PreToolUse · vif route installed" : "PreToolUse · no vif hook",
          invalid ? "Check "+path.string()+" syntax and permissions" : installed ? "" : init+" --with-hook");
}

// Auto-discovery is limited to private user configuration. Project files,
// arbitrary provider names and URLs never become probe data or output.
string user_config(const fs::path& home, const char* folder, const char* name) {
    if (!home.is_absolute()) return {};
    int fd=open((home/folder).c_str(),read_flags|O_DIRECTORY);
    if (fd<0 && errno==ENOENT) return {};
    Descriptor dir(fd);
    return config(name,fd);
}

using View = std::string_view;
View trim(View s) {
    auto a=s.find_first_not_of(" \t\r");
    return a==View::npos ? View{} : s.substr(a,s.find_last_not_of(" \t\r")-a+1);
}

View quoted(View s) {
    if (s.size()<2 || (s.front()!='"' && s.front()!='\'') ||
        s.find(s.front(),1)!=s.size()-1 || s.find('\\')!=View::npos) return {};
    return s.substr(1,s.size()-2);
}

bool provider_table(View s) {
    if (s.size()<3 || s.front()!='[' || s.back()!=']') return false;
    s=trim(s.substr(1,s.size()-2));
    auto dot=s.find('.');
    if (dot==View::npos || trim(s.substr(0,dot))!="model_providers") return false;
    auto key=trim(s.substr(dot+1));
    return !quoted(key).empty() || (!key.empty() &&
           key.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789-")==View::npos);
}

// Read only single-line, quoted base_url values in [model_providers.NAME].
// Track strings, comments and arrays so examples inside other settings
// cannot masquerade as providers. Skip unsupported TOML forms.
template<class Add>
void codex_urls(View data, Add add) {
    if (!local::text_file(data)) throw std::runtime_error("Invalid config");
    bool provider=false;
    char multiline=0;
    unsigned depth=0;
    while (!data.empty()) {
        auto end=data.find('\n');
        auto line=data.substr(0,end);
        data.remove_prefix(end==View::npos ? data.size() : end+1);
        bool top=!depth && !multiline;
        char quote=multiline;
        for (size_t i=0;i<line.size();++i) {
            char ch=line[i];
            if (quote=='"' && ch=='\\') {++i; continue;}
            if (quote && ch!=quote) continue;
            if (ch=='"' || ch=='\'') {
                if ((!quote || multiline) && i+2<line.size() && line[i+1]==ch && line[i+2]==ch) {
                    multiline=quote=multiline ? 0 : ch;
                    i+=2;
                } else if (!multiline) quote=quote ? 0 : ch;
            } else if (ch=='#') {line=line.substr(0,i); break;}
            else if (ch=='[' || ch=='{') ++depth;
            else if (ch==']' || ch=='}') {if (!depth) throw std::runtime_error("Invalid config"); --depth;}
        }
        if (quote && !multiline) throw std::runtime_error("Invalid config");
        if (!top || depth || quote) continue;
        line=trim(line);
        if (line.empty()) continue;
        if (line.front()=='[') {
            if (line.size()<3 || line.back()!=']') throw std::runtime_error("Invalid config");
            provider=provider_table(line);
            continue;
        }
        auto eq=line.find('=');
        if (!eq || eq==View::npos || eq+1==line.size()) throw std::runtime_error("Invalid config");
        if (provider && trim(line.substr(0,eq))=="base_url") {
            auto value=trim(line.substr(eq+1));
            if (value.front()!='"' && value.front()!='\'') throw std::runtime_error("Invalid config");
            add(quoted(value));
        }
    }
    if (multiline || depth) throw std::runtime_error("Invalid config");
}

// Normalize only the local provider paths served by vif. Never pass an
// arbitrary host, request path, query string or credentials to the probe.
unsigned local_endpoint(View url) {
    constexpr View ip="http://127.0.0.1:", host="http://localhost:";
    if (url.substr(0,ip.size())==ip) url.remove_prefix(ip.size());
    else if (url.substr(0,host.size())==host) url.remove_prefix(host.size());
    else return 0;
    if (!url.empty() && url.back()=='/') url.remove_suffix(1);
    auto slash=url.find('/');
    if (slash!=View::npos && url.substr(slash)!="/api/v1" && url.substr(slash)!="/v1") return 0;
    auto port=url.substr(0,slash);
    if (port.empty() || port.size()>5) return 0;
    unsigned n{};
    auto [ptr,ec]=std::from_chars(port.data(),port.data()+port.size(),n);
    return ec==std::errc{} && ptr==port.data()+port.size() && n<=65535 ? n : 0;
}

void proxy_check(Report& r, const fs::path& home) {
    const auto explicit_url=env("VIF_PROXY_URL");
    auto healthy=[&](unsigned port, const string& source) {
        const auto health=proxy_health(port);
        if (health.empty()) return false;
        string detail="Healthy local vif proxy · "+source;
        if (health.contains("version")) {
            const auto& version=health["version"].get_ref<const string&>();
            try {
                const bool older=version!=VIF_VERSION && !update::newer_than_current(version);
                detail+=" · "+version;
                if (older) detail+=" (installed " VIF_VERSION " · restart when idle)";
            } catch (const std::runtime_error&) {
                // A loopback service may return a malformed release marker.
                detail+=" · version unknown";
            }
        }
        if (health.contains("active_streams") && health.contains("requests"))
            detail+=" · "+health["active_streams"].dump()+" active · "+health["requests"].dump()+" requests";
        r.add(Pass,"proxy",detail,"",{{"source",source},{"health",health}});
        return true;
    };
    if (!explicit_url.empty()) {
        if (!healthy(local_endpoint(explicit_url),"VIF_PROXY_URL"))
            r.add(Fail,"proxy","No local vif proxy response","Start vif proxy and check VIF_PROXY_URL");
        return;
    }

    // Bound both the number of candidate ports and the time spent starting
    // probes. The existing health check has its own socket timeouts.
    std::vector<std::pair<unsigned,string>> probes;
    auto add=[&](View url, const char* source) {
        auto port=local_endpoint(url);
        if (port && std::none_of(probes.begin(),probes.end(),[&](const auto& p){return p.first==port;}))
            probes.emplace_back(port,source);
    };
    bool invalid=false;
    try {
        auto data=user_config(home,".codex","config.toml");
        codex_urls(data,[&](View url) {
            if (probes.size()<3) add(url,"~/.codex/config.toml");
        });
    } catch (const std::exception&) { invalid=true; probes.clear(); }
    try {
        auto data=user_config(home,".claude","settings.json");
        if (!data.empty()) {
            auto doc=settings(data);
            if (doc.contains("env") && !doc["env"].is_object()) throw std::runtime_error("Invalid config");
            const auto& obj=doc.contains("env") && doc["env"].contains("ANTHROPIC_BASE_URL") ? doc["env"] : doc;
            auto it=obj.find("ANTHROPIC_BASE_URL");
            if (it!=obj.end()) add(it->get_ref<const string&>(),"~/.claude/settings.json");
        }
    } catch (const std::exception&) { invalid=true; }
    if (invalid && !probes.empty())
        r.add(Warn,"provider.config","Cannot read provider settings","Check provider settings syntax and permissions");
    auto until=std::chrono::steady_clock::now()+std::chrono::milliseconds(450);
    for (const auto& [port,source] : probes) {
        if (std::chrono::steady_clock::now()>=until) break;
        if (healthy(port,source)) return;
    }
    if (!probes.empty()) r.add(Warn,"proxy","No local vif proxy detected","Check the configured provider or set VIF_PROXY_URL");
    else if (invalid) r.add(Warn,"proxy","Cannot read provider settings","Check user configuration or set VIF_PROXY_URL");
    else r.add(Info,"proxy","Optional proxy not configured","Set VIF_PROXY_URL=http://127.0.0.1:8787 if using vif proxy");
}

void usage_summary(const fs::path& log, string& detail, Json& fields) {
    using usage::Stats;
    usage::Tail<Stats> history;
    Stats::Options opts;
    opts.keep=0;
    if (!history.refresh(log,false,4096,[&](Stats& s,const string& line){s.add(line,opts);},
                         nullptr,64u<<20)) return;
    const auto& s=history.state;
    if (!s.calls && !s.proxy.calls) return;
    const auto savings=s.savings();
    const auto tokens=savings.combined();
    fields["estimated_tokens_saved"]=tokens;
    fields["proxy_turns"]=s.proxy.calls;
    auto count=Stats::number(std::abs(tokens),0);
    for (size_t pos=count.size(); pos>3; pos-=3) count.insert(pos-3,",");
    detail="Est. "+count+(tokens<0 ? " extra tokens" : " tokens saved");
    // Only measured byte layers have a raw denominator. The shaper compares
    // provider-reported output tokens against a holdout, separately.
    const double raw=double(s.input)+s.proxy.input+s.proxy.tools_raw;
    if (raw) {
        const double sent=double(s.output)+s.proxy.output+s.proxy.tools_sent;
        const double pct=100.*(raw-sent)/raw;
        fields["byte_reduction_pct"]=pct;
        detail+=" · "+Stats::number(std::abs(pct),1)+(pct<0 ? "% more bytes" : "% fewer bytes");
    }
    detail+=" · "+to_string(s.proxy.calls)+(s.proxy.calls==1 ? " proxy turn" : " proxy turns");
}

void storage(Report& r, const fs::path& home, bool include_history) {
    uint64_t bytes=0;
    size_t files=0,dirs=0;
    bool unsafe=false;
    std::set<std::pair<dev_t,ino_t>> seen;
    for (const auto& path : blob_directories()) {
        struct stat st{};
        if (lstat(path.c_str(),&st) && errno==ENOENT) continue;
        if (!S_ISDIR(st.st_mode) || st.st_uid!=geteuid() || (st.st_mode&077) ||
            access(path.c_str(),R_OK|X_OK)) { unsafe=true; continue; }
        if (!seen.emplace(st.st_dev,st.st_ino).second) continue;
        ++dirs;
        std::error_code ec;
        fs::directory_iterator it(path,ec);
        for (; !ec && it!=fs::directory_iterator(); it.increment(ec)) {
            if (lstat(it->path().c_str(),&st) || !S_ISREG(st.st_mode)) continue;
            if (st.st_uid!=geteuid() || st.st_nlink!=1 || (st.st_mode&077) || !(st.st_mode&0400)) unsafe=true;
            ++files;
            bytes+=st.st_size;
        }
        unsafe |= bool(ec);
    }
    r.add(unsafe ? Warn : dirs ? Pass : Info,"blobs",
          unsafe ? "Unsafe or unreadable blob storage" : dirs ?
          to_string(dirs)+(dirs==1 ? " directory · " : " directories · ")+
          to_string(files)+(files==1 ? " file · " : " files · ")+to_string(bytes)+" B" : "No local blob directory yet",
          unsafe ? "Use private blob directories (0700) and files (0600)" : "",
          {{"bytes",bytes},{"files",files},{"directories",dirs}});
    fs::path log=env("VIF_LOG");
    if (log.empty()) log=home/".local/state/vif/usage.jsonl";
    int fd=open(log.c_str(),read_flags);
    if (fd<0 && errno==ENOENT) {
        r.add(Info,"usage","No usage log yet","Set VIF_LOG=$HOME/.local/state/vif/usage.jsonl for queries");
        return;
    }
    struct stat st{};
    bool readable=fd>=0 && !fstat(fd,&st) && S_ISREG(st.st_mode) && (st.st_mode&0444);
    if (fd>=0) close(fd);
    if (!readable) r.add(Fail,"usage","Cannot read usage log","Set VIF_LOG to a readable regular file");
    else if (st.st_uid!=geteuid() || st.st_nlink!=1 || (st.st_mode&077))
        r.add(Warn,"usage","Unsafe usage log permissions","Use a private usage file you own (0600)");
    else {
        string detail="Readable usage log · "+to_string(st.st_size)+" B";
        Json fields={{"bytes",st.st_size}};
        if (include_history && st.st_size) usage_summary(log,detail,fields);
        r.add(Pass,"usage",detail,"",std::move(fields));
    }
}

Report inspect(bool include_history) {
    Report r;
    char path[4096];
    if (!vif_image(path)) throw std::runtime_error("Cannot locate vifd");
    const fs::path engine=path,client=engine.parent_path()/"vif",home=env("HOME");
    image(r,client,true);
    image(r,engine,false);
    try {
        const auto updates=update::automatic::status();
        string detail=updates.at("effective_auto").get<bool>() ? "Enabled, once per 24 hours" : "Disabled";
        const auto& latest=updates.at("latest_version");
        if (latest.is_string() && update::newer_than_current(latest.get<string>()))
            detail+=" · newer release seen: "+latest.get<string>();
        r.add(Info,"auto_update",detail,"vif update --status");
    } catch (...) {
        r.add(Warn,"auto_update","Unreadable update settings or state","Check permissions and run vif update --status");
    }
    ping(r,engine);
    integration(r,home,true);
    integration(r,home,false);
    proxy_check(r,home);
    storage(r,home,include_history);
    return r;
}
} // namespace

std::string codex_telemetry_hooks() try {
    char image[4096];
    const fs::path home=env("HOME");
    if (!vif_image(image) || !home.is_absolute()) return "unknown";
    const auto data=user_config(home,".codex","hooks.json");
    const auto doc=data.empty()?Json::object():settings(data);
    const auto client=(fs::path(image).parent_path()/"vif").string();
    auto status=[&](const char* event) {
        return has_hook(doc,event,telemetry_hook_command(client),telemetry_hook_command("vif"))
            ? "configured":"missing";
    };
    return string("PreToolUse ")+status("PreToolUse")+", PostToolUse "+status("PostToolUse");
} catch (...) { return "unknown"; }

bool route_hook_installed(bool codex) {
    char image[4096];
    if (!vif_image(image)) throw std::runtime_error("Cannot locate vifd");
    const auto client=(fs::path(image).parent_path()/"vif").string();
    const string agent=codex ? "codex" : "claude";
    const fs::path dir="."+agent, path=dir/(codex?"hooks.json":"settings.json");
    const auto here=request::active ? request::active->cwd : fs::path{};
    std::set<fs::path> files{here/path,fs::path(env("HOME"))/path};
    if (!codex) files.insert(here/dir/"settings.local.json");
    bool installed=false;
    for (const auto& file : files)
        if (hook(config(file),agent,client)) installed=true;
    return installed;
}

string executable_arch(const fs::path& binary) { return Binary(binary).arch; }

bool release_pair_matches(const fs::path& directory, const string& version, const string& build) {
    Binary client(directory/"vif"), engine(directory/"vifd");
    string abi,id,other,revision;
    client.client_metadata(abi,id);
    engine.client_metadata(other,revision);
    if (client.arch!=engine.arch || (abi==other && id==revision)) return false;
    // Old releases carried the exact target release in the launcher.
    if (abi==version && id==build) return true;
    // For a stable launcher the staged engine must attest to BOTH identities.
    // Compare against the incoming launcher, which may itself have changed.
    return !abi.empty() && abi.find_first_not_of("0123456789")==string::npos && id.size()==12 &&
           engine.accepts(abi,id) && engine.accepts(version,build);
}

// Only re-exec an engine that understands the inherited listener. Check
// both sides of the installed pair without running either as a probe.
bool supports_proxy_handover(const fs::path& directory) {
    Binary client(directory/"vif"), engine(directory/"vifd");
    if (client.arch!=engine.arch) return false;
    for (const auto* file : {&client,&engine})
        if (file->info.st_uid!=geteuid() || (file->info.st_mode & 0022)) return false;
    string version,build;
    client.client_metadata(version,build);
    return engine.accepts(version,build);
}

// Bug reports aggregate their own date-bounded log snapshot.
Json doctor_report() { return inspect(false).json(); }

int doctor_cli(int argc, char** argv) {
    if (argc==3 && (string(argv[2])=="--help" || string(argv[2])=="-h")) {
        std::cout << "vif doctor [--json]\nCheck installation, local daemon, agent setup, proxy, blobs and usage log.\n";
        return 0;
    }
    if (argc>3 || (argc==3 && string(argv[2])!="--json")) throw std::invalid_argument("Expected doctor [--json]");
    return inspect(true).print(argc==3);
}
} // namespace vif
