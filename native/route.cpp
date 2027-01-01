#include "route.hpp"
#include "filter.hpp"
#include "filter_registry.hpp"
#include "workflows.hpp"
#include "request.hpp"
#include "cli_paths.hpp"
#include "resident.hpp"

#include <charconv>
#include <cstdlib>
#include <iostream>
#include <vector>

namespace vif {
namespace {
using std::string;
using View = std::string_view;
using Args = std::vector<string>;
namespace fs = std::filesystem;
using local::Workspace;

// Recognize one literal command. Never invoke a shell, expand variables,
// interpret control operators or copy fragments of shell syntax into output.
Args words(View command) {
    if (command.empty() || command.size() > 16384 || !local::text_file(command) ||
        command.find_first_of("<>`") != View::npos || command.find("$(") != View::npos) return {};
    Args args;
    char quote = 0;
    bool started = false;
    string word;
    for (size_t i = 0; i < command.size(); ++i) {
        const char ch = command[i];
        if (!quote && (ch == ' ' || ch == '\t')) {
            if (started) {
                args.push_back(std::move(word));
                word.clear();
                if (args.size() > 128) return {};
                started = false;
            }
            continue;
        }
        if (static_cast<unsigned char>(ch) < 32 || ch == 127) return {};
        started = true;
        if (quote == ch) { quote = 0; continue; }
        if (!quote && (ch == '\'' || ch == '"')) { quote = ch; continue; }
        if (quote != '\'' && (ch == '$' || ch == '!')) return {};
        if (!quote && View("|;&(){}*?[]~#").find(ch) != View::npos) return {};
        if (ch == '\\' && quote != '\'') {
            if (++i == command.size()) return {};
            if (quote && View("\\\"$").find(command[i]) == View::npos) {
                word += ch;
                --i;
                continue;
            }
            if (!quote && View(" \\'\"").find(command[i]) == View::npos) return {};
            word += command[i];
        } else word += ch;
    }
    if (quote) return {};
    if (started) args.push_back(std::move(word));
    return args;
}

string render(const Args& argv) {
    string out;
    for (const auto& word : argv) {
        if (!out.empty()) out += ' ';
        if (!word.empty() && word.find_first_not_of(
                "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./:_-+=") == string::npos) {
            out += word;
            continue;
        }
        out += '\'';
        for (char c : word) {
            if (c == '\'') out += "'\\''";
            else out += c;
        }
        out += '\'';
    }
    return out;
}

int number(View s) {
    int n = 0;
    auto end = s.data()+s.size();
    const auto result = std::from_chars(s.data(),end,n);
    return result.ec == std::errc{} && result.ptr == end && n > 0 ? n : 0;
}

enum class Target { file, directory, either };

// Match vif's actual reader. Inspect metadata only and leave the final open
// to the command, which checks all components again at execution time.
struct Project {
    fs::path root;
    local::ScanBudget budget;
    Workspace workspace;
    explicit Project(const fs::path& dir) : root(dir), workspace(root,budget) {}

    string path(string arg, Target target = Target::file) {
        if (arg.empty() || arg[0]=='-' || arg.find(':')!=string::npos) return {};
        const bool directory=arg.back()=='/' || fs::path(arg).filename()==".";
        if (arg[0]=='/') {
            Json q={{"paths",Json::array({arg})}};
            cli::normalize_paths(q,fs::canonical(root),root);
            arg=q["paths"][0].get<string>();
        }
        const auto rel=Workspace::relative(arg);
        if (rel.empty()) return target==Target::file ? "" : ".";
        if (rel.front()=='-') return {};
        const bool ok=workspace.at_file(rel,workspace.root.get(),[&](int dir,const string& name) {
            const auto st=Workspace::metadata(dir,name);
            if (S_ISDIR(st.st_mode)) return target!=Target::file;
            return target!=Target::directory && !directory && S_ISREG(st.st_mode) &&
                st.st_nlink==1 && st.st_size>=0 && uint64_t(st.st_size)<=Workspace::max_file;
        });
        return ok ? rel : "";
    }
};

Args read_command(const Args& a, Project& project) {
    size_t i=1;
    string range;
    if (a[0]=="head") {
        int count=10;
        if (a[i]=="-n" || a[i]=="--lines") {
            if (++i==a.size()) return {};
            count=number(a[i++]);
        } else if (a[i].size()>1 && a[i][0]=='-' && a[i]!="--") {
            View arg=a[i++];
            count=number(arg.substr(arg[1]=='n'?2:1));
        }
        if (!count) return {};
        range=":1-"+std::to_string(count);
    } else if (a[0]=="sed") {
        if (a.size()<4 || a[1]!="-n" || a[2].empty() || a[2].back()!='p') return {};
        i=3;
        View expr=a[2];
        expr.remove_suffix(1);
        const auto comma=expr.find(',');
        const int first=number(expr.substr(0,comma));
        if (!first) return {};
        range=":"+std::to_string(first);
        if (comma!=View::npos) {
            range+='-';
            const auto end=expr.substr(comma+1);
            if (end!="$") {
                if (number(end)<first) return {};
                range+=end;
            }
        }
    }
    if (i<a.size() && a[i]=="--") ++i;
    // Single-file utility launches are cheaper on the common fast path.
    // Leave those calls (and their exact output semantics) untouched.
    if (a.size()-i<2 || a.size()-i>128) return {};
    Args out={"vif","read"};
    if (a[0]=="cat" && i+1<a.size()) out.push_back("--no-headers");
    for (;i<a.size();++i) {
        const auto file=project.path(a[i]);
        if (file.empty()) return {};
        out.push_back(file+range);
    }
    return out;
}

// Keep this subset in sync with basicPattern in eval/step_plan.mjs.
// Decline BRE groups, intervals, backreferences and ambiguous escapes.
string basic_pattern(View pattern) {
    string out;
    for (size_t i=0;i<pattern.size();++i) {
        const auto c=pattern[i];
        if (c=='\\') {
            if (++i==pattern.size() || View("\\.^$*[]").find(pattern[i])==View::npos) return {};
            out+='\\';
            out+=pattern[i];
        } else if (c=='[') {
            auto j=i+1;
            if (j<pattern.size() && pattern[j]=='^') ++j;
            if (j<pattern.size() && pattern[j]==']') ++j;
            for (;j<pattern.size() && pattern[j]!=']';++j) {
                if (pattern[j]=='\\') return {};
                if (pattern[j]!='[') continue;
                if (pattern.substr(j,2)!="[:") return {};
                j=pattern.find(":]",j+2);
                if (j==View::npos) return {};
                ++j;
            }
            if (j==pattern.size()) return {};
            out+=pattern.substr(i,j-i+1);
            i=j;
        } else {
            if (View("()+?|{}").find(c)!=View::npos || (c=='^' && i) ||
                (c=='$' && i+1!=pattern.size()) || (c=='*' && (!i || (i==1 && pattern[0]=='^'))))
                out+='\\';
            out+=c;
        }
    }
    return out;
}

Args search_command(const Args& a, Project& project) {
    const bool rg=a[0]=="rg";
    bool literal=false,extended=rg,fold=false,recursive=rg,options=true;
    int context=0;
    Args paths,globs;
    string pattern;
    for (size_t i=1;i<a.size();++i) {
        const auto& arg=a[i];
        if (arg.empty()) return {};
        if (!options || arg[0]!='-') {
            if (pattern.empty()) pattern=arg;
            else paths.push_back(arg);
        } else if (arg=="--") options=false;
        else if (arg=="-C" || arg=="--context" || arg.rfind("-C",0)==0) {
            if (arg.size()!=2 && arg!="--context") context=number(View(arg).substr(2));
            else if (++i<a.size()) context=number(a[i]);
            else return {};
            if (!context || context>10) return {};
        } else if (rg && (arg=="--glob" || arg=="-g")) {
            if (++i==a.size() || a[i].empty() || a[i][0]=='-' || a[i].size()>256 ||
                a[i].find("..")!=string::npos || a[i].find('/')==0) return {};
            globs.push_back(a[i]);
        } else if (!rg && arg=="--extended-regexp") extended=true;
        else if (arg=="--ignore-case") fold=true;
        else if (arg=="--fixed-strings") literal=true;
        else if (arg=="--line-number") continue;
        else if (arg.size()>1 && arg.find_first_not_of(rg?"niF":"niFrE",1)==string::npos) {
            fold |= arg.find('i')!=string::npos;
            recursive |= arg.find('r')!=string::npos;
            extended |= arg.find('E')!=string::npos;
            literal |= arg.find('F')!=string::npos;
        } else return {};
    }
    if (pattern.empty() || pattern.front()=='-' || (!recursive && paths.empty()) ||
        (!rg && extended && literal)) return {};
    if (!literal && !extended) pattern=basic_pattern(pattern);
    if (pattern.empty() || pattern.size()>2048) return {};
    Args out={"vif","search"};
    if (literal) out.push_back("-F");
    out.push_back(pattern);
    for (const auto& p:paths) {
        auto file=project.path(p,recursive ? Target::either : Target::file);
        if (file.empty()) return {};
        out.push_back(file);
    }
    if (fold) out.push_back("-i");
    if (context) out.insert(out.end(),{"-C",std::to_string(context)});
    for (const auto& glob:globs) out.insert(out.end(),{"--globs",glob});
    return out;
}

// The web client checks actual socket addresses. Here restrict the literal
// request to a DNS hostname and a small set of public query parameters.
// In particular, never parse or re-emit curl headers, auth, data or config.
bool public_url(string url) {
    if (url.size()>4096 || url.find_first_not_of(
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~:/?=&+,")!=string::npos) return false;
    for (auto& c:url) if (c>='A' && c<='Z') c+='a'-'A';
    View u=url;
    if (u.substr(0,8)=="https://") u.remove_prefix(8);
    else if (u.substr(0,7)=="http://") u.remove_prefix(7);
    else return false;
    auto host=u.substr(0,u.find_first_of("/?"));
    if (host.size()>253 || host.find('.')==View::npos || u.find("/.")!=View::npos) return false;
    while (true) {
        const auto dot=host.find('.');
        auto part=host.substr(0,dot);
        if (part.empty() || part.size()>63 || part.front()=='-' || part.back()=='-' ||
            part.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-")!=View::npos) return false;
        if (dot==View::npos) break;
        host.remove_prefix(dot+1);
    }
    if (host.size()<2 || host.find_first_not_of("abcdefghijklmnopqrstuvwxyz")!=View::npos) return false;
    for (auto suffix:{"localhost","local","internal","lan","home","intranet","corp","onion","arpa","invalid"})
        if (host==suffix) return false;
    auto query=u.find('?');
    if (query==View::npos) return true;
    auto params=u.substr(query+1);
    while (true) {
        auto amp=params.find('&');
        auto field=params.substr(0,amp);
        auto eq=field.find('=');
        if (eq==View::npos) return false;
        const auto key=field.substr(0,eq), value=field.substr(eq+1);
        if (key!="q" && key!="page" && key!="limit" && key!="offset" && key!="lang" &&
            key!="format" && key!="version" && key!="sort") return false;
        if (value.empty() || value.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789+_.,-")!=View::npos)
            return false;
        if (amp==View::npos) return true;
        params.remove_prefix(amp+1);
    }
}

Args curl_command(const Args& a) {
    const auto local=request::env("VIF_ALLOW_LOCALHOST");
    if ((local && View(local)=="1") || request::env("VIF_FIXTURE_PORT")) return {};
    size_t i=1;
    for (;i<a.size() && a[i].size()>1 && a[i][0]=='-';++i) {
        if (a[i]=="--") { ++i; break; }
        if (a[i]=="-X" || a[i]=="--request") {
            if (++i>=a.size() || a[i]!="GET") return {};
            continue;
        }
        if (a[i].find_first_not_of("fsSqg",1)!=string::npos && a[i]!="--fail" &&
            a[i]!="--silent" && a[i]!="--show-error" && a[i]!="--compressed") return {};
    }
    if (i+1!=a.size() || !public_url(a[i])) return {};
    return {"vif","web",a[i]};
}

Args check_command(const Args& a, Project& project) {
    // Test runners may execute project code. Only wrap an explicit test
    // invocation, preserving argv verbatim after check's option terminator.
    const auto& exe=a[0];
    const bool ctest=exe=="ctest", pytest=exe=="pytest", node=exe=="node";
    if (!ctest && !pytest && !node && exe!="go" && exe!="cargo" && exe!="npm") return {};
    if (!ctest && !pytest && (a.size()<2 || a[1]!=(node?"--test":"test"))) return {};
    for (size_t i=(ctest||pytest)?1:2;i<a.size();++i) {
        const auto& opt=a[i];
        if (opt.empty() || opt.front()=='@') return {};
        if (ctest) {
            if (opt=="--output-on-failure" || opt=="--verbose" || opt=="-V" || opt=="--no-tests=error") continue;
            if (opt=="--test-dir" && ++i<a.size() && !project.path(a[i],Target::directory).empty()) continue;
            if ((opt=="-R" || opt=="--tests-regex") && ++i<a.size() && !a[i].empty() && a[i][0]!='-') continue;
            if (opt=="-j" && ++i<a.size() && number(a[i])) continue;
            if (opt.substr(0,2)=="-j" && number(View(opt).substr(2))) continue;
        } else if (pytest || node) {
            if (pytest && (opt=="-q" || opt=="-v" || opt=="-x" || opt=="--quiet")) continue;
            if (!project.path(opt,Target::either).empty()) continue;
        } else if (exe=="go" && (opt=="./..." || opt=="." || opt=="-v")) continue;
        else if (exe=="cargo" && (opt=="--workspace" || opt=="--locked" || opt=="--offline" || opt=="-q")) continue;
        return {};
    }
    Args out={"vif","check","--"};
    out.insert(out.end(),a.begin(),a.end());
    return out;
}

string rewrite(const string& command, const fs::path& cwd) {
    auto a=words(command);
    if (a.empty() || !cwd.is_absolute() || cwd.lexically_normal()==cwd.root_path() ||
        std::find(cwd.begin(),cwd.end(),"..")!=cwd.end() || fs::is_symlink(cwd)) return {};
    Project project(cwd);
    if (a[0]=="cat" || a[0]=="head" || a[0]=="sed") return a.size()>1 ? render(read_command(a,project)) : "";
    if (a[0]=="rg" || a[0]=="grep") return render(search_command(a,project));
    if (a[0]=="curl") return render(curl_command(a));
    if (!filter_kind(a).empty() || !workflow::classify(a,true).empty()) return "vif run -- "+render(a);
    if (declarative::routable(a)) return "vif run --routed -- "+render(a);
    return render(check_command(a,project));
}

} // namespace

std::string route_hook_command(const std::string& executable, const std::string& format) {
    return render({executable, "route", "--format", format});
}

std::string telemetry_hook_command(const std::string& executable) {
    return render({executable, "telemetry", "codex-hook"});
}

int route_cli(int argc, char** argv) {
    std::ostream& out=request::out();
    bool dry=false;
    View format;
    const char* input=nullptr;
    for (int i=2;i<argc;++i) {
        const View arg=argv[i];
        if (arg=="--help" || arg=="-h") {
            out << "vif route [--dry-run] [--format codex|claude|plain] [COMMAND]\n"
                "Without COMMAND, read one Bash PreToolUse JSON event from stdin (default codex).\n"
                "With COMMAND, print the proposal or original command (default plain).\n"
                "Hook formats emit nothing for pass-through. --dry-run only adds context.\n"
                "Selected finite queries, builds and diagnostics use vif run. See vif filter --help.\n"
                "Opt in via a Bash PreToolUse command hook: vif route --format codex (or claude).\n"
                "Use VIF_ROUTE_BYPASS=1 to disable. No command is executed by the hook.\n";
            return 0;
        }
        if (arg=="--dry-run") dry=true;
        else if (arg=="--format" && i+1<argc) format=argv[++i];
        else if (arg.substr(0,9)=="--format=") format=arg.substr(9);
        else if (!input && arg.substr(0,2)!="--") input=argv[i];
        else return 2;
    }
    if (format.empty()) format=input ? "plain":"codex";
    if (format!="plain" && format!="codex" && format!="claude") return 2;
    try {
        fs::path cwd=request::cwd();
        Json tool=Json::object();
        if (!input) {
            string payload=request::input(1024*1024);
            const auto hook=Json::parse(payload,[](int depth,Json::parse_event_t,Json&) {
                if (depth>32) throw std::invalid_argument("hook nesting");
                return true;
            });
            if (hook.value("hook_event_name","PreToolUse")!="PreToolUse" || hook.at("tool_name")!="Bash") return 0;
            tool=hook.at("tool_input");
            if (!tool.at("command").is_string() || tool.value("dangerouslyDisableSandbox",false) ||
                tool.value("sandbox_permissions","use_default")!="use_default" || tool.contains("env")) return 0;
            if (hook.contains("cwd")) cwd=hook.at("cwd").get<string>();
            if (cwd.native().find('\0')!=string::npos) return 0;
            for (auto field:{"cwd","workdir"}) if (tool.contains(field) && tool.at(field)!=cwd.native()) return 0;
        }
        const string command=input ? input : tool.at("command").get<string>();
        string next;
        const auto bypass=request::env("VIF_ROUTE_BYPASS");
        if (!bypass || View(bypass)!="1") {
            try { next=rewrite(command,cwd); } catch (const std::exception&) {}
        }
        if (format=="plain") out << (next.empty()?command:next) << '\n';
        else if (!next.empty()) {
            Json decision={{"hookEventName","PreToolUse"}};
            if (dry) decision["additionalContext"]="Vif would use "+next;
            else {
                tool["command"]=next;
                decision["updatedInput"]=tool;
                // Codex requires allow for replacement. Leave Claude's
                // permission checks in charge of the modified input.
                if (format=="codex") decision["permissionDecision"]="allow";
            }
            out << Json{{"hookSpecificOutput",decision}}.dump() << '\n';
        }
    } catch (const std::exception&) {
        // Invalid input is never a reason to grant or deny permission.
    }
    return 0;
}
} // namespace vif
