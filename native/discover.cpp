#include "discover.hpp"
#include "discover_json.hpp"
#include "filter.hpp"
#include "usage.hpp"

#include <atomic>
#include <functional>
#include <future>
#include <thread>
#include <unordered_map>
#include <unordered_set>

namespace vif {
namespace {
using std::string;
using View = std::string_view;
namespace fs = std::filesystem;
using usage::Stats;
constexpr size_t noisy = 8192;

const Json& field(const Json& obj, const char* key) {
    static const Json missing;
    auto it=obj.find(key);
    return it==obj.end() ? missing : *it;
}

View text(const Json& obj, const char* key) {
    const auto& v=field(obj,key);
    return v.is_string() ? View(v.get_ref<const string&>()) : View{};
}

// Limit nesting as well as the size of each JSONL record. A log may contain
// arbitrary tool output. Never pass its commands to a shell or open its files.
Json parse(View raw) {
    struct TooDeep {};
    try {
        return Json::parse(raw,[](int depth,Json::parse_event_t,Json&){
            if (depth>48) throw TooDeep{};
            return true;
        },false);
    } catch (TooDeep&) { return {}; }
}

uint64_t day_of(const Json& row, uint64_t fallback) {
    auto& ms=field(row,"ts_ms");
    if (ms.is_number_unsigned()) return ms.get<uint64_t>()/Stats::day_ms;
    auto& t=field(row,"timestamp");
    if (t.is_number_unsigned()) return t.get<uint64_t>()/(t<100000000000ULL ? 86400 : Stats::day_ms);
    if (!t.is_string()) return fallback;
    // Adjacent ISO UTC timestamps nearly always land on the same day.
    // Avoid strptime/timegm's process-wide locale/TZ locks on every row.
    const auto& stamp=t.get_ref<const string&>();
    const auto digits=[&](size_t i,int max) {
        return stamp[i]>='0' && stamp[i]<='9' && stamp[i+1]>='0' && stamp[i+1]<='9' &&
               (stamp[i]-'0')*10+stamp[i+1]-'0'<=max;
    };
    const bool utc_iso=stamp.size()>=20 && stamp.back()=='Z' &&
        stamp[4]=='-' && stamp[7]=='-' && stamp[10]=='T' && stamp[13]==':' && stamp[16]==':' &&
        digits(0,99) && digits(2,99) && digits(5,12) && digits(8,31) &&
        digits(11,23) && digits(14,59) && digits(17,59) &&
        (stamp.size()==20 || (stamp[19]=='.' && stamp.find_first_not_of("0123456789",20)==stamp.size()-1));
    static thread_local string last_date;
    static thread_local uint64_t last_day;
    if (utc_iso && View(stamp).substr(0,10)==last_date) return last_day;
    std::tm utc{};
    auto end=strptime(stamp.c_str(),"%Y-%m-%dT%H:%M:%S",&utc);
    if (!end) return UINT64_MAX;
    if (*end=='.') { ++end; while (*end>='0' && *end<='9') ++end; }
    auto seconds=timegm(&utc);
    if (*end=='+' || *end=='-') {
        int hours,minutes;
        if (sscanf(end+1,"%2d:%2d",&hours,&minutes)!=2) return UINT64_MAX;
        seconds-=(*end=='+'?1:-1)*(hours*3600+minutes*60);
    }
    const auto day=seconds<0 ? UINT64_MAX : uint64_t(seconds)/86400;
    if (utc_iso) { last_date.assign(stamp,0,10); last_day=day; }
    return day;
}

struct Bucket {
    size_t count=0,bytes=0;
    void add(size_t n) { ++count; bytes+=n; }
    void merge(const Bucket& b) { count+=b.count; bytes+=b.bytes; }
    Json json() const { return {{"count",count},{"output_bytes",bytes}}; }
};
struct Day {
    size_t codex=0,claude=0,cli=0,proxy=0;
};
struct Report {
    uint64_t today=uint64_t(time(nullptr))/86400,days=7;
    fs::path project,canonical;
    size_t skipped=0,sessions=0,outputs=0,cli=0,failed=0,retries=0,chains=0;
    Bucket duplicates,runners,filters,large,abandoned;
    std::map<uint64_t,Day> daily;
    usage::Summary::Proxy provider;
    void merge_sessions(const Report& r) {
        skipped+=r.skipped; sessions+=r.sessions; outputs+=r.outputs;
        failed+=r.failed; retries+=r.retries; chains+=r.chains;
        duplicates.merge(r.duplicates); runners.merge(r.runners);
        filters.merge(r.filters); large.merge(r.large); abandoned.merge(r.abandoned);
        for (const auto& [day,d]:r.daily) {
            daily[day].codex+=d.codex;
            daily[day].claude+=d.claude;
        }
    }
    bool included(uint64_t day) const { return day<=today && today-day<days; }
    bool matches(const fs::path& cwd) const {
        if (project.empty()) return true;
        if (!cwd.is_absolute()) return false;
        auto inside=[](const fs::path& dir,const fs::path& base) {
            const auto rel=dir.lexically_relative(base);
            return !rel.empty() && *rel.begin()!="..";
        };
        if (inside(cwd,project) || inside(cwd,canonical)) return true;
#ifdef __APPLE__
        // getcwd resolves the system /tmp and /var aliases. Match the
        // equivalent recorded name without dereferencing arbitrary log paths.
        if (inside(cwd,"/tmp") || inside(cwd,"/var"))
            return inside("/private"/cwd.relative_path(),canonical);
#endif
        return false;
    }
    // Usage records deliberately contain no project, session or command IDs.
    // Join by UTC day only. Never allocate provider costs to individual tools.
    void usage_row(const Json& j) {
        const auto day=day_of(j,UINT64_MAX);
        if (!included(day)) return;
        if (text(j,"tool")=="proxy" || text(j,"kind")=="proxy") {
            ++daily[day].proxy;
            ++provider.calls;
            provider.billing(j,false); // no output-shaper histograms needed
        } else if (View(usage::tool(field(j,"tool")))!="unknown") {
            ++daily[day].cli;
            ++cli;
        }
    }
    Json json() const {
        auto rows=Json::array();
        for (auto& [day,d]:daily)
            rows.push_back({{"date",Stats::date(day)},{"codex_outputs",d.codex},{"claude_outputs",d.claude},
                            {"vif_calls",d.cli},{"proxy_requests",d.proxy}});
        auto p=provider.json();
        Json billing={{"scope","all_projects"},{"vif_calls",cli}};
        for (auto key:{"requests","input_tokens","cached_tokens","output_tokens","kv_hit_pct",
                      "cost","reported","prefix_drift"}) billing[key]=p.at(key);
        return {{"days",days},{"project_filter",!project.empty()},{"sessions",sessions},
                {"tool_outputs",outputs},{"skipped_records",skipped},{"daily",rows},
                {"provider",billing},{"opportunities",{
                    {"repeated_reads",duplicates.json()},{"search_then_read",chains},
                    {"failed_commands",failed},{"retries",retries},{"noisy_runners",runners.json()},
                    {"noisy_filters",filters.json()},{"large_outputs",large.json()},
                    {"aborted_outputs",abandoned.json()},{"large_threshold_bytes",noisy},
                    {"estimated_repeat_tokens",duplicates.bytes/4.}}}};
    }
    void print() const {
        auto& out=request::out();
        out<<"vif discover · "<<days<<" UTC days"<<(project.empty()?"":" · project sessions")<<'\n'
           <<sessions<<" sessions, "<<outputs<<" completed tool outputs\n"
           <<"Opportunities (counts overlap)\n"
           <<"  "<<duplicates.count<<" repeated reads with identical output · ~"<<duplicates.bytes/4
           <<" tokens at 4 B/token\n"
           <<"  "<<chains<<" search → read chains · try vif pack\n"
           <<"  "<<failed<<" failed commands, "<<retries<<" recent retries\n"
           <<"  "<<runners.count<<" noisy runners ("<<runners.bytes<<" B) · try vif check --\n"
           <<"  "<<filters.count<<" noisy filter candidates ("<<filters.bytes<<" B) · try vif run --\n"
           <<"  "<<large.count<<" outputs ≥8 KiB, "<<abandoned.count<<" outputs before an abort with no observed follow-up\n"
           <<"Provider-reported usage · all projects in this window · "<<provider.calls<<" proxy requests\n"
           <<"  Input "<<(provider.input_samples ? std::to_string(provider.tokens) : "unknown")
           <<" · cached "<<(provider.cache_samples ? std::to_string(provider.cached) : "unknown")
           <<" · output "<<(provider.output_samples ? std::to_string(provider.generated) : "unknown")
           <<" · cost "<<(provider.cost_samples ? Stats::usd(provider.cost) : "unknown")
           <<" ("<<provider.cost_samples<<"/"<<provider.calls<<" reported)\n"
           <<"  "<<cli<<" logged vif calls · prefix drift";
        if (provider.drift.empty()) out<<" none reported";
        for (const auto& [key,n]:provider.drift) out<<" "<<key<<" "<<n;
        out<<"\nEstimates use observed bytes. Provider costs cannot be attributed to a project or tool.\n";
        if (skipped) out<<skipped<<" malformed, oversized or unreadable records skipped\n";
    }
};

enum class Kind { other,read,search,runner,filter };
struct Call {
    Kind kind=Kind::other;
    size_t key=0,cwd=0;
    bool command=false;
};

size_t fingerprint(View value) { return std::hash<View>{}(value); }

string command(const Json& cmd) {
    if (cmd.is_string()) return cmd.get<string>();
    string s;
    if (cmd.is_array()) {
        if (cmd.size()==3 && (cmd[1]=="-lc" || cmd[1]=="-c") && cmd[2].is_string()) return cmd[2].get<string>();
        for (const auto& arg:cmd) {
            if (!arg.is_string()) return {};
            if (!s.empty()) s+=' ';
            s+=arg.get_ref<const string&>();
        }
    }
    return s;
}

// Classification only. Recognize quoted arguments and a single literal
// "cd DIR &&" prefix. Never expand shell syntax, touch the recorded path,
// or treat a pipeline's combined output as a simple read.
Kind classify(string& cmd,fs::path& root) {
    if (cmd.size()>16384) return Kind::other;
    std::vector<string> args;
    string word;
    char quote=0;
    size_t start=0;
    auto finish=[&] {
        if (!word.empty() && (!args.empty() || word.find('=')==string::npos))
            args.push_back(std::move(word));
        word.clear();
    };
    for (size_t i=0;i<cmd.size();++i) {
        char c=cmd[i];
        if (c=='\n' || c=='\r' || !c || args.size()>=128) return Kind::other;
        if (quote==c) { quote=0; continue; }
        if (!quote && (c=='\'' || c=='"')) { quote=c; continue; }
        if (quote!='\'' && c=='\\') {
            if (++i==cmd.size()) return Kind::other;
            word+=cmd[i];
        } else if (quote!='\'' && (c=='`' || c=='$')) return Kind::other;
        else if (quote) word+=c;
        else if (c==' ' || c=='\t') finish();
        else if (!start && c=='&' && cmd[i+1]=='&') {
            finish();
            if ((args.size()!=2 && !(args.size()==3 && args[1]=="--")) || args[0]!="cd") return Kind::other;
            auto& dir=args.back();
            if (dir.front()=='-' || dir.find_first_of("~*?[]{}")!=string::npos) return Kind::other;
            root=(root/dir).lexically_normal();
            args.clear();
            start=cmd.find_first_not_of(" \t",i+2);
            if (start==string::npos) return Kind::other;
            i=start-1;
        } else if (View(";&|<>()").find(c)!=View::npos) return Kind::other;
        else word+=c;
    }
    if (quote) return Kind::other;
    finish();
    if (start) cmd.erase(0,start);
    if (args.empty()) return Kind::other;
    auto& name=args.front();
    name=fs::path(name).filename().string();
    const string sub=args.size()>1 ? args[1] : "";
    if (name=="rg" || name=="grep" || (name=="vif" && sub=="search")) return Kind::search;
    if (name=="cat" || name=="head" || name=="tail" || (name=="sed" && sub=="-n") ||
        (name=="vif" && sub=="read")) return Kind::read;
    for (auto exe:{"ctest","pytest","make","ninja","tsc","eslint","mypy","ruff","vitest","jest","playwright"})
        if (name==exe) return Kind::runner;
    if ((name=="node" && sub=="--test") || (name=="cmake" && sub=="--build") ||
        ((name=="python" || name=="python3") && sub=="-m" && args.size()>2 && args[2]=="pytest") ||
        ((name=="npm" || name=="pnpm" || name=="yarn" || name=="go" || name=="cargo" || name=="swift") &&
         (sub=="test" || sub=="build" || sub=="check" || sub=="clippy" ||
          (sub=="run" && args.size()>2 && (args[2]=="test" || args[2]=="build"))))) return Kind::runner;
    return filter_kind(args).empty() ? Kind::other : Kind::filter;
}

string content(const Json& value) {
    if (value.is_string()) return value.get<string>();
    string result;
    if (value.is_array()) for (const auto& part:value) result+=text(part,"text");
    return result;
}

bool failed(const Json& j) {
    for (auto key:{"exit_code","exitCode"})
        if (field(j,key).is_number_integer() && field(j,key)!=0) return true;
    return field(j,"is_error")==true || field(j,"isError")==true || text(j,"status")=="failed";
}

struct Session {
    Report& report;
    bool claude;
    fs::path cwd;
    uint64_t day=0;
    bool searched=false,ignore=false;
    size_t seq=0,anonymous=0,last_dir=0;
    Bucket unanswered;
    std::unordered_map<size_t,Call> pending;
    std::unordered_set<size_t> seen;
    std::unordered_map<size_t,size_t> reads,failures;

    Session(Report& report,bool claude):report(report),claude(claude) {}
    void begin(size_t id,View name,const Json& input) {
        auto dir=text(input,"workdir");
        if (dir.empty()) dir=text(input,"cwd");
        auto root=(dir.empty() ? cwd : cwd/dir).lexically_normal();
        string cmd=command(field(input,"cmd"));
        if (cmd.empty()) cmd=command(field(input,"command"));
        auto kind=classify(cmd,root);
        if (root.has_relative_path() && root.filename().empty()) root=root.parent_path();
        if (!report.matches(root)) { pending.erase(id); return; }
        if (name=="Read" && !text(input,"file_path").empty()) kind=Kind::read;
        if (name=="Grep" || name=="Glob") kind=Kind::search;
        if (name=="mcp__vif__code_query") {
            if (text(input,"op")=="read") kind=Kind::read;
            if (text(input,"op")=="search") kind=Kind::search;
        }
        if (pending.size()>=512) pending.clear();
        if (cmd.empty() && kind==Kind::read) cmd=string(name)+input.dump();
        pending[id]={kind,fingerprint(root.string()+'\0'+cmd),
                     fingerprint(root.native()),input.contains("cmd") || input.contains("command")};
    }
    void finish(size_t id,bool error,string output,bool wrapped=false) {
        auto entry=pending.find(id);
        if (entry==pending.end()) return;
        auto call=entry->second;
        pending.erase(entry);
        if (seen.size()>=8192) seen.clear();
        if (!report.included(day) || seen.count(id)) return;
        if (wrapped && call.command) {
            // Remove variable wall times from Codex's shell transport envelopes.
            if (!output.empty() && output.front()=='{') {
                auto j=parse(output);
                if (j.contains("session_id") && field(j,"exit_code").is_null()) return;
                if (field(j,"output").is_string() && (j.contains("exit_code") || j.contains("metadata"))) {
                    error|=failed(j) || failed(field(j,"metadata"));
                    output=text(j,"output");
                }
            } else if (auto pos=output.find("Output:\n"); pos<512) {
                View meta=View(output).substr(0,pos);
                if (meta.find("Process running with session ID")!=View::npos) return;
                bool wrapped=meta.find("Wall time:")!=View::npos;
                for (View marker:{"Process exited with code ","Exit code: "}) {
                    auto n=meta.find(marker);
                    if (n==View::npos) continue;
                    error|=meta.substr(n+marker.size(),1)!="0";
                    wrapped=true;
                }
                if (wrapped) output.erase(0,pos+8);
            }
        }
        seen.insert(id);
        const size_t n=output.size();
        if (!seq++) ++report.sessions;
        ++report.outputs;
        auto& d=report.daily[day];
        ++(claude ? d.claude : d.codex);
        if (n) unanswered.add(n);
        if (n>=noisy) {
            report.large.add(n);
            if (call.kind==Kind::runner) report.runners.add(n);
            if (call.kind==Kind::filter) report.filters.add(n);
        }
        if (call.command) {
            if (auto f=failures.find(call.key); f!=failures.end()) {
                if (seq-f->second<=8) ++report.retries;
                failures.erase(f);
            }
            if (error) {
                ++report.failed;
                if (failures.size()>=1024) failures.clear();
                failures[call.key]=seq;
            }
        }
        if (!error && call.kind==Kind::read && n) {
            if (searched && last_dir==call.cwd) ++report.chains;
            if (reads.size()>=4096) reads.clear();
            const auto hash=fingerprint(output);
            if (auto it=reads.find(call.key); it!=reads.end() && it->second==hash) report.duplicates.add(n);
            reads[call.key]=hash;
        }
        searched=!error && call.kind==Kind::search;
        last_dir=call.cwd;
    }
    void accept(const Json& row) {
        const auto& p=field(row,"payload");
        auto type=text(row,"type");
        auto event=text(p,"type");
        if (type=="session_meta" && text(p,"originator")=="vif_eval") ignore=true;
        if (ignore) return;
        if (type=="session_meta" || type=="turn_context" || claude) {
            auto dir=text(claude ? row : p,"cwd");
            if (!dir.empty()) cwd=fs::path(dir).lexically_normal();
        }
        day=day_of(row,day);
        if (claude) {
            auto& parts=field(field(row,"message"),"content");
            if (type=="assistant") unanswered={};
            if (type=="user" && (!parts.is_array() ||
                std::none_of(parts.begin(),parts.end(),[](const Json& item){ return text(item,"type")=="tool_result"; })))
                searched=false;
            if (!parts.is_array()) return;
            for (const auto& part:parts) {
                if (text(part,"type")=="tool_use" && !text(part,"id").empty())
                    begin(fingerprint(text(part,"id")),text(part,"name"),field(part,"input"));
                if (text(part,"type")=="tool_result")
                    finish(fingerprint(text(part,"tool_use_id")),failed(part),content(field(part,"content")));
            }
            return;
        }
        if (type=="event_msg" && (event=="turn_aborted" || event=="task_failed")) {
            if (report.included(day)) {
                report.abandoned.merge(unanswered);
            }
            unanswered={};
            searched=false;
        }
        if (type=="event_msg" && (event=="task_started" || event=="task_complete")) {
            unanswered={};
            searched=false;
            pending.clear();
            if (event=="task_started") seen.clear(); // some tool IDs are turn-local
        }
        if (type=="event_msg" && event=="agent_message") unanswered={};
        if (type=="event_msg" && (event=="exec_command_end" || event=="item_completed")) {
            const auto& item=event=="item_completed"?field(p,"item"):p;
            const auto name=text(item,"type");
            if (text(item,"status")=="running" || text(item,"status")=="inProgress") return;
            auto key=text(item,"call_id");
            if (key.empty()) key=text(item,"callId");
            if (key.empty()) key=text(p,"call_id");
            if (key.empty()) key=text(item,"id");
            size_t id=key.empty() ? ++anonymous : fingerprint(key);
            if (name=="McpToolCall" || name=="mcpToolCall" || name=="mcp_tool_call") {
                const bool vif=text(item,"server")=="vif" && text(item,"tool")=="code_query";
                begin(id,vif?"mcp__vif__code_query":"mcp",field(item,"arguments"));
                auto& result=field(item,"result");
                finish(id,failed(item) || failed(result),content(field(result,"content")));
                return;
            }
            if (name!="exec_command_end" && name!="commandExecution" && name!="command_execution" && name!="CommandExecution") return;
            if (item.contains("command")) begin(id,"shell",item);
            auto out=text(item,"aggregated_output");
            if (out.empty()) out=text(item,"aggregatedOutput");
            finish(id,failed(item),out.empty()?string(text(item,"stdout")).append(text(item,"stderr")):string(out));
        }
        if (type!="response_item") return;
        if (text(p,"role")=="assistant" || event=="function_call" || event=="custom_tool_call")
            unanswered={};
        auto key=text(p,"call_id");
        if (key.empty()) return;
        if (event=="function_call") {
            const auto& args=field(p,"arguments");
            begin(fingerprint(key),text(p,"name"),args.is_string()?parse(text(p,"arguments")):args);
        } else if (event=="function_call_output") {
            finish(fingerprint(key),failed(p),content(field(p,"output")),true);
        }
    }
};

template<class F>
void scan(Report& report,const fs::path& path,size_t limit,F accept) {
    usage::Tail<int> reader;
    if (!reader.refresh(path.string(),false,limit,[&](int&,const string& line){
        auto item=parse(line);
        if (item.is_object()) accept(item);
        else ++report.skipped;
    },&report.skipped)) ++report.skipped;
}

struct LogFile {
    fs::path path;
    uint64_t modified;
    off_t size;
    bool claude;
};
constexpr size_t block_size=256*1024;

// Read to the initial EOF. Session files can be truncated during a scan,
// so avoid mmap. Parse complete rows in place; copy only a split record.
void scan_session(Report& report,const LogFile& file,char* buffer) {
    struct File {
        int fd;
        ~File() { if (fd>=0) close(fd); }
    } input{open(file.path.c_str(),O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY)};
    if (input.fd<0) { if (errno!=ENOENT) ++report.skipped; return; }
    struct stat st{};
    if (fstat(input.fd,&st) || !S_ISREG(st.st_mode)) { ++report.skipped; return; }
    Session session(report,file.claude);
    session.day=file.modified;
    constexpr size_t limit=1024*1024;
    string carry;
    bool dropping=false;
    auto accept=[&](View line){
        if (line.empty()) return;
        discover::SessionJson parser;
        auto row=parser.read(line);
        if (!row.is_object()) row=parse(line);
        if (row.is_object()) session.accept(row);
        else ++report.skipped;
    };
    for (off_t offset=0;offset<st.st_size;) {
        auto n=pread(input.fd,buffer,std::min<off_t>(block_size,st.st_size-offset),offset);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) { if (n<0) ++report.skipped; return; }
        offset+=n;
        View bytes(buffer,size_t(n));
        while (!bytes.empty()) {
            const auto end=bytes.find('\n');
            const auto part=bytes.substr(0,end);
            if (!dropping) {
                if (carry.size()+part.size()>limit) { ++report.skipped; dropping=true; }
                else if (end==View::npos || !carry.empty()) carry+=part;
                if (end!=View::npos && !dropping) accept(carry.empty()?part:View(carry));
            }
            if (end==View::npos) break;
            bytes.remove_prefix(end+1);
            dropping=false;
            carry.clear();
        }
    }
    if (!dropping) accept(carry);
}

void collect(Report& report,std::vector<LogFile>& files,const fs::path& root,bool claude) {
    std::error_code ec;
    if (!fs::is_directory(fs::symlink_status(root,ec))) return;
    fs::recursive_directory_iterator it(root,fs::directory_options::skip_permission_denied,ec),end;
    for (;it!=end && !ec;it.increment(ec)) {
        if (it.depth()>=12) it.disable_recursion_pending();
        if (it->path().extension()!=".jsonl") continue;
        struct stat st{};
        if (lstat(it->path().c_str(),&st) || !S_ISREG(st.st_mode) || st.st_mtime<0) continue;
        const auto modified=uint64_t(st.st_mtime)/86400;
        if (modified<=report.today && !report.included(modified)) continue;
        files.push_back({it->path(),modified,st.st_size,claude});
    }
    if (ec) ++report.skipped;
}

// Each file is an independent, ordered stream. Start the longest streams
// first, keeping all call pairing and duplicate detection on one worker.
void scan_sessions(Report& report,std::vector<LogFile>& files) {
    if (files.empty()) return;
    std::sort(files.begin(),files.end(),[](auto& a,auto& b){ return a.size>b.size; });
    std::atomic<size_t> next{0};
    auto worker=[&] {
        Report local;
        local.today=report.today; local.days=report.days;
        local.project=report.project; local.canonical=report.canonical;
        std::unique_ptr<char[]> buffer(new char[block_size]);
        for (;;) {
            auto i=next.fetch_add(1,std::memory_order_relaxed);
            if (i>=files.size()) break;
            scan_session(local,files[i],buffer.get());
        }
        return local;
    };
    const size_t max_workers=std::min<size_t>(files.size(),std::min(12u,std::thread::hardware_concurrency()));
    size_t bytes=0;
    for (const auto& file:files) {
        bytes+=size_t(file.size);
        if (bytes>=max_workers*block_size) break;
    }
    const auto n=std::min(max_workers,1+bytes/block_size);
    std::vector<std::future<Report>> tasks;
    for (size_t i=1;i<n;++i) {
        try { tasks.push_back(std::async(std::launch::async,worker)); }
        catch (const std::system_error&) { break; } // Continue on the available workers.
    }
    report.merge_sessions(worker());
    for (auto& task:tasks) report.merge_sessions(task.get());
}

fs::path configured(const char* key,const fs::path& fallback) {
    auto v=request::env(key);
    return v && *v ? request::absolute(v) : fallback;
}
} // namespace

int discover_cli(int argc,char** argv) {
    constexpr auto help="vif discover [--days N] [--project DIR] [--json]";
    bool json=false;
    Report report;
    for (int i=2;i<argc;++i) {
        View arg=argv[i];
        if (arg=="--json") json=true;
        else if (arg=="--help" || arg=="-h") {
            request::out()<<help<<"\nRead local Codex and Claude sessions for the last 7 UTC days by default.\n"
                "Commands are never replayed. --project filters session working directories only.\n";
            return 0;
        } else if (arg=="--days" && ++i<argc) {
            View n=argv[i];
            auto [p,ec]=std::from_chars(n.data(),n.data()+n.size(),report.days);
            if (ec!=std::errc{} || p!=n.data()+n.size() || !report.days) throw std::invalid_argument("Invalid --days");
        } else if (arg=="--project" && ++i<argc) {
            std::error_code ec;
            report.project=request::absolute(argv[i]).lexically_normal();
            report.canonical=fs::canonical(report.project,ec);
            if (!*argv[i] || ec || !fs::is_directory(report.canonical,ec))
                throw std::invalid_argument("Expected --project DIRECTORY");
        } else throw std::invalid_argument(help);
    }
    auto home=request::env("HOME");
    if (!home || !*home) throw std::invalid_argument("Set HOME to read local sessions");
    std::vector<LogFile> files;
    collect(report,files,configured("CODEX_HOME",fs::path(home)/".codex")/"sessions",false);
    collect(report,files,configured("CLAUDE_CONFIG_DIR",configured("CLAUDE_HOME",fs::path(home)/".claude"))/"projects",true);
    scan_sessions(report,files);
    scan(report,configured("VIF_LOG",fs::path(home)/".local/state/vif/usage.jsonl"),4096,
         [&](const Json& j){ report.usage_row(j); });
    if (json) request::out()<<report.json().dump()<<'\n';
    else report.print();
    return 0;
}
} // namespace vif
