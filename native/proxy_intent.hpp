#pragma once
#include "tool_output.hpp"
#include "../vif.hpp"
#include <algorithm>

namespace vif::proxy {
// This context exists only for the first decision. Neither the user's words
// nor the arguments enter a cache key, a memo, or the usage log.
class Intent {
    string name, args;
    static string lower(string_view input) {
        string s(input);
        for (auto& c:s) if (c>='A' && c<='Z') c+='a'-'A';
        return s;
    }
    static bool starts(string_view s,string_view cmd) {
        return s.substr(0,cmd.size())==cmd && (s.size()==cmd.size() ||
            string_view(" \t\r\n;|&").find(s[cmd.size()])!=string_view::npos);
    }
    static bool curatedCommand(string_view cmd) {
        if (!starts(cmd,"vif")) return false;
        const auto op=cmd.find_first_not_of(" \t",3);
        if (op==string_view::npos) return false;
        for (auto s:{"pack","locate","web","agg","check","read"})
            if (starts(cmd.substr(op),s)) return true;
        return false;
    }
    static bool readCommand(string_view cmd) {
        for (auto s:{"cat","head","sed","git diff","git show"})
            if (starts(cmd,s)) return true;
        return false;
    }
    static bool logDump(string_view cmd) {
        // A single, explicit log is data. Do not lower protection on a
        // mixed read just because one of its inputs happens to be a log.
        if (!starts(cmd,"cat")) return false;
        auto pos=cmd.find_first_not_of(" \t",3);
        if(pos==string_view::npos) return false;
        auto arg=cmd.substr(pos,cmd.find_first_of("\n;|&",pos)-pos);
        if(arg.find_first_of(" \t")!=string_view::npos) return false;
        if(arg.size()>2 && (arg.front()=='\'' || arg.front()=='"') && arg.back()==arg.front())
            arg=arg.substr(1,arg.size()-2);
        for (string_view ext:{".log",".ndjson",".jsonl"})
            if (arg.size()>ext.size() && arg.substr(arg.size()-ext.size())==ext) return true;
        return false;
    }
    static void extract(std::vector<string>& out,const string& text,size_t cap) {
        constexpr string_view stop=" the and for this that with about what where which when how why are from have "
            "please find show tell does using check latest these there into look would should want help give "
            "list thread threads items result results arguments command cmd input query search name path workdir "
            "yield_time_ms max_output_tokens true false null bash shell exec_command read cat head sed git vif test ";
        std::vector<string> words;
        constexpr string_view allowed="abcdefghijklmnopqrstuvwxyz0123456789_.-";
        for (auto i=text.find_first_of(allowed);i!=string::npos;) {
            auto end=text.find_first_not_of(allowed,i);
            auto word=text.substr(i,end-i);
            i=text.find_first_of(allowed,end);
            auto a=word.find_first_not_of("._-");
            if (a==string::npos) continue;
            word=word.substr(a,word.find_last_not_of("._-")-a+1);
            if (word.size()>=3 && word.size()<=96 && stop.find(" "+word+" ")==string_view::npos)
                words.push_back(std::move(word));
        }
        auto rank=[](const string& s) {
            return (s.find_first_of("-_.0123456789")!=string::npos?100:0)+s.size();
        };
        std::stable_sort(words.begin(),words.end(),[&](auto& a,auto& b){return rank(a)>rank(b);});
        for (auto& w:words) {
            if (out.size()>=cap) break;
            if (std::find(out.begin(),out.end(),w)==out.end()) out.push_back(w);
        }
    }
public:
    explicit Intent(const Invocation* call) {
        if (!call) return;
        name=lower(call->name);
        args=lower(call->arguments);
        // Extract the actual shell command, not a quoted string in a tool
        // description. Code-mode calls can also carry a direct cmd object.
        auto data=Json::parse(args,nullptr,false);
        for (auto key:{"cmd","command","script"}) {
            auto it=data.find(key);
            if (it==data.end()) continue;
            if (it->is_string()) args=it->get<string>();
            if (it->is_array()) {
                args.clear();
                for (auto& v:*it) if (v.is_string()) args+=v.get<string>()+" ";
            }
            break;
        }
    }
    bool mcp() const {
        if (name.rfind("mcp__",0)==0) return true;
        auto tool=string_view(name).substr(name.find_last_of("./")+1);
        return tool=="list_threads" || tool=="read_thread" || tool=="wait_threads";
    }
    size_t threshold() const {
        if (curatedCommand(name) || readCommand(name) || name=="read" || name=="read_file") return 16384;
        if (name.empty()) return 2048;
        string_view line=args;
        bool read=false;
        while (!line.empty()) {
            const auto first=line.find_first_not_of(" \t\r\n;|&");
            if (first==string_view::npos) break;
            line.remove_prefix(first);
            while (true) {
                auto end=line.find_first_of(" \t");
                if (end==string_view::npos || line.substr(0,end).find('=')==string_view::npos) break;
                const auto next=line.find_first_not_of(" \t",end);
                line.remove_prefix(next==string_view::npos?line.size():next);
            }
            auto command=line.substr(0,line.find_first_of(" \t\n;|&"));
            auto slash=command.rfind('/');
            if (slash!=string_view::npos) line.remove_prefix(slash+1);
            // Vif budgets these results itself, including failures from
            // "vif check -- ...". Protect them even through a noisy wrapper.
            if (curatedCommand(line)) return 16384;
            read|=readCommand(line) && !logDump(line);
            auto next=line.find_first_of("\n;|&");
            if (next==string_view::npos) break;
            line.remove_prefix(next+1);
        }
        return read?16384:2048;
    }
    std::vector<string> keywords(string_view prompt) const {
        std::vector<string> out;
        extract(out,lower(prompt),7);
        extract(out,args,11);
        auto pos=name.rfind("__");
        extract(out,pos==string::npos?name:name.substr(pos+2),12);
        return out;
    }
};
} // namespace vif::proxy
