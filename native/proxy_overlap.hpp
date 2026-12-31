#pragma once
#include "tool_output.hpp"
#include "../vif.hpp"
#include <charconv>

namespace vif::proxy {

// Kept evidence only. The owner is an authenticated, prefix-matched history.
// Never open a path, evaluate shell syntax or persist an overlap decision
// under a call ID that could reappear in another (possibly trimmed) history.
struct Overlap {
private:
    static constexpr unsigned max_line=1000000000;
    static constexpr size_t max_bytes=1024*1024,max_lines=16384;
    using Lines=std::map<unsigned,string>;
    std::map<string,Lines> files;
    size_t bytes=0,count=0;
    struct Read {
        string key;
        unsigned first=1,last=max_line;
        bool numbered=false;
    };
    static unsigned number(string_view v) {
        unsigned n=0;
        if(v.empty()) return 0;
        auto end=v.data()+v.size();
        auto [p,err]=std::from_chars(v.data(),end,n);
        return p==end && err==std::errc{} && n<=max_line?n:0;
    }
    static bool range(Read& r,string_view v,char sep) {
        auto split=v.find(sep);
        r.first=number(v.substr(0,split));
        if(split==string_view::npos) r.last=r.first;
        else {
            auto tail=v.substr(split+1);
            if(tail!=(sep==','?"$":"")) r.last=number(tail);
        }
        return r.first && r.first<=r.last;
    }
    // Intentionally narrower than the command parser. No pipelines, globs,
    // substitutions, command lists, extra files or ambiguous shell escapes.
    static bool words(string_view s,std::vector<string>& out) {
        if(s.find_first_of("$&|;<>*?`#[]{}!~\\\r\n")!=string_view::npos) return false;
        while(!s.empty()) {
            auto first=s.find_first_not_of(" \t");
            if(first==string_view::npos) break;
            s.remove_prefix(first);
            if(s.front()=='\'' || s.front()=='"') {
                auto end=s.find(s.front(),1);
                if(end==string_view::npos) return false;
                out.emplace_back(s.substr(1,end-1));
                s.remove_prefix(end+1);
                if(!s.empty() && s.front()!=' ' && s.front()!='\t') return false;
            } else {
                auto end=s.find_first_of(" \t");
                if(s.find_first_of("'\"")<end) return false;
                out.emplace_back(s.substr(0,end));
                s.remove_prefix(out.back().size());
            }
            if(out.size()>8) return false;
        }
        return true;
    }
    static bool command(const std::vector<string>& a,Read& r,string& path) {
        size_t i=0;
        while(i<a.size() && (a[i]=="VIF_LOG=" || a[i]=="LC_ALL=C" ||
                             a[i]=="LANG=C" || a[i]=="NO_COLOR=1")) ++i;
        if(a.size()<i+2) return false;
        auto prog=string_view(a[i++]);
        prog.remove_prefix(prog.rfind('/')+1);
        if(prog=="sed") {
            if(i+2>=a.size() || a[i++]!="-n") return false;
            auto expr=string_view(a[i++]);
            if(expr.empty() || expr.back()!='p' || !range(r,expr.substr(0,expr.size()-1),',')) return false;
        } else if(prog=="head") {
            r.last=10;
            if(a[i]=="-n" || a[i]=="--lines") {
                if(++i>=a.size()) return false;
                r.last=number(a[i++]);
            } else if(a[i].size()>1 && a[i][0]=='-' && a[i]!="--") {
                auto flag=string_view(a[i++]);
                r.last=number(flag.substr(flag[1]=='n'?2:1));
            }
            if(!r.last) return false;
        } else if(prog=="cat" || prog=="nl") {
            if(a[i]==(prog=="cat"?"-n":"-ba")) {r.numbered=true;++i;}
            else if(prog=="nl") return false;
        } else if(prog=="vif") {
            if(a[i++]!="read") return false;
            if(i<a.size() && a[i]=="--no-headers") ++i;
        } else return false;
        if(i<a.size() && a[i]=="--") ++i;
        if(i+1!=a.size()) return false;
        path=a[i];
        auto colon=path.find(':');
        if(prog=="vif" && colon!=string::npos) {
            if(!range(r,string_view(path).substr(colon+1),'-')) return false;
            path.resize(colon);
        }
        return true;
    }
    static bool parse(const Invocation& call,Read& r) {
        string_view name=call.name;
        name.remove_prefix(name.find_last_of("./")+1);
        const bool numbered=name=="Read" || name=="read_file";
        if(!numbered && name!="exec_command" && name!="Bash" && name!="shell" && name!="shell_command") return false;
        auto args=Json::parse(call.arguments,nullptr,false);
        if(!args.is_object()) return false;
        string path;
        if(numbered) {
            auto it=args.find(name=="Read"?"file_path":"path");
            if(it==args.end() || !it->is_string()) return false;
            path=it->get<string>();
            r.numbered=true;
            r.first=0; // The line labels are authoritative for numbered tools.
        } else {
            auto cmd=args.find("cmd");
            if(cmd==args.end()) cmd=args.find("command");
            else if(args.contains("command")) return false;
            if(cmd==args.end()) return false;
            std::vector<string> argv;
            if(cmd->is_string()) {
                if(!words(cmd->get_ref<const string&>(),argv)) return false;
            } else if(cmd->is_array() && cmd->size()<=8) {
                for(const auto& word:*cmd) {
                    if(!word.is_string()) return false;
                    argv.push_back(word.get<string>());
                }
            } else return false;
            if(!command(argv,r,path)) return false;
        }
        if(path.compare(0,2,"./")==0) path.erase(0,2);
        if(path.empty() || path.size()>1024 || path.front()=='-' ||
           path.find_first_of(":\n\r")!=string::npos || path.find('\0')!=string::npos ||
           ("/"+path+"/").find("/../")!=string::npos) return false;
        for(auto key:{"cwd","workdir"}) if(auto it=args.find(key);it!=args.end()) {
            if(!r.key.empty() || !it->is_string()) return false;
            const auto& cwd=it->get_ref<const string&>();
            if(cwd.empty() || cwd.size()>1024 || cwd.find('\0')!=string::npos) return false;
            r.key=cwd;
        }
        r.key+='\0';
        r.key+=path;
        return true;
    }
    // Keep the Codex process envelope verbatim. Never number text from an
    // unsuccessful or visibly clipped command as if it came from a file.
    static string_view content(string_view raw) {
        if(raw.find("[truncated]")!=string_view::npos || raw.find("tokens truncated")!=string_view::npos ||
           raw.find('\0')!=string_view::npos) return {};
        for(string_view p:{"Chunk ID: ","Wall time: ","Process exited with code ","Exit code: ","Output:"}) {
            if(raw.substr(0,p.size())!=p) continue;
            const auto end=raw.substr(0,512).find("Output:\n");
            if(end==string_view::npos) return {};
            auto prefix=raw.substr(0,end);
            if(end && prefix.back()!='\n') return {};
            for(string_view label:{"Process exited with code ","Exit code: "}) {
                auto at=prefix.find(label);
                if(at!=string_view::npos && prefix.substr(at+label.size(),2)!="0\n") return {};
            }
            return raw.substr(end+8);
        }
        return raw;
    }
    struct Row {size_t offset;string_view value;};
    static bool rows(string_view input,Read& r,std::vector<Row>& out) {
        for(size_t at=0;at<input.size();) {
            if(out.size()>=max_lines) return false;
            auto end=input.find('\n',at);
            if(end==string_view::npos) end=input.size(); else ++end;
            auto line=input.substr(at,end-at);
            if(r.numbered) {
                const auto a=line.find_first_not_of(' ');
                const auto b=line.find_first_not_of("0123456789",a);
                if(a==string_view::npos || b==string_view::npos) return false;
                auto n=number(line.substr(a,b-a));
                if(!n) return false;
                if(!r.first) r.first=n;
                if(n!=r.first+out.size()) return false;
                if(line[b]=='\t') line.remove_prefix(b+1);
                else if(line.substr(b,3)=="→") line.remove_prefix(b+3);
                else return false;
            }
            if(r.first+out.size()>r.last) return false;
            out.push_back({at,line});
            at=end;
        }
        return !out.empty();
    }

public:
    string apply(const Invocation* call,string_view raw,bool may_replace,bool record=true,
                 const std::function<bool()>& safe={}) {
        if(!call || raw.empty() || raw.size()>max_bytes || (!may_replace && !record)) return {};
        Read read;
        if(!parse(*call,read) || (safe && !safe())) return {};
        auto data=content(raw);
        std::vector<Row> lines;
        if(!rows(data,read,lines)) return {};
        auto it=files.find(read.key);
        string result;
        size_t copied=0;
        if(may_replace && it!=files.end()) {
            auto unchanged=[&](size_t i) {
                auto line=it->second.find(read.first+unsigned(i));
                return line!=it->second.end() && line->second==lines[i].value;
            };
            for(size_t i=0;i<lines.size();) {
                if(!unchanged(i)) {++i;continue;}
                auto begin=i++;
                while(i<lines.size() && unchanged(i)) ++i;
                const auto a=lines[begin].offset,b=i==lines.size()?data.size():lines[i].offset;
                auto marker="[vif proxy: lines "+std::to_string(read.first+begin)+"-"+
                    std::to_string(read.first+i-1)+" unchanged from earlier read]";
                if(data[b-1]=='\n') marker+='\n';
                if(marker.size()>=b-a) continue;
                if(result.empty()) result=raw.substr(0,raw.size()-data.size());
                result+=data.substr(copied,a-copied);
                result+=marker;
                copied=b;
            }
            if(copied) result+=data.substr(copied);
        }
        if(record) {
            if(bytes+data.size()>max_bytes || count+lines.size()>max_lines ||
               (it==files.end() && files.size()>=64)) {files.clear();bytes=count=0;}
            auto& file=files[read.key];
            unsigned n=read.first;
            for(const auto& line:lines) {
                auto [entry,added]=file.try_emplace(n++);
                if(!added && entry->second==line.value) continue;
                count+=added;
                bytes-=entry->second.size();
                // Release large previous capacities when a line shrinks.
                entry->second=string(line.value);
                bytes+=line.value.size();
            }
        }
        return result;
    }
};
} // namespace vif::proxy
