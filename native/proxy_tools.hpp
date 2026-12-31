#pragma once
#include "../vif.hpp"
#include <algorithm>
#include <list>
#include <memory>
#include <string_view>

namespace vif::proxy {
using std::string;
using std::string_view;

// Walk an already validated array. Copy scalar tokens verbatim, including
// large numeric enum values that wouldn't round-trip through a JSON DOM.
class ToolSchema {
    enum class Kind { tool, schema, properties, other };
    string_view input;
    bool compact,stabilize;
    struct Entry {
        string name,type,wire;
        bool boundary=false;
        const string& key() const {return name.empty()?type:name;}
    };
    size_t pos=0;
    struct Invalid {};

    char next() {
        pos=input.find_first_not_of(" \t\r\n",pos);
        if(pos>=input.size()) throw Invalid{};
        return input[pos];
    }
    string_view quoted() {
        const auto start=pos++;
        while(pos<input.size()) {
            auto c=input[pos++];
            if(c=='"') return input.substr(start,pos-start);
            if(c=='\\') ++pos;
        }
        throw Invalid{};
    }
    static string decode(string_view token) {
        if(token.find('\\')==string_view::npos) return string(token.substr(1,token.size()-2));
        auto value=Json::parse(token,nullptr,false);
        if(!value.is_string()) throw Invalid{};
        return value.get<string>();
    }
    static string shorten(string_view text,bool tool) {
        const size_t limit=tool?140:80;
        string out;
        size_t chars=0,last_space=0,sentences=0;
        bool space=false;
        for(size_t i=0;i<text.size();) {
            if(text[i]==' ' || text[i]=='\t' || text[i]=='\n' || text[i]=='\r') {
                space=!out.empty();
                ++i;
                continue;
            }
            if(space) {
                const auto rest=text.substr(i);
                if(rest.substr(0,8)=="Example:" || rest.substr(0,9)=="Examples:" ||
                   rest.substr(0,3)=="```") break;
                if(string_view(".!?").find(out.back())!=string_view::npos && ++sentences==(tool?2u:1u)) break;
                if(chars+1>=limit) break;
                last_space=out.size();
                out+=' ';
                ++chars;
                space=false;
            }
            if(chars==limit) {
                if(last_space>out.size()/2) out.resize(last_space);
                break;
            }
            ++chars;
            do {out+=text[i++];} while(i<text.size() && (text[i]&0xc0)==0x80);
        }
        return out;
    }
    static Kind child(Kind parent,string_view key) {
        if(parent==Kind::tool) {
            if(key=="function") return Kind::tool;
            if(key=="parameters" || key=="input_schema") return Kind::schema;
        }
        if(parent==Kind::properties) return Kind::schema;
        if(parent==Kind::schema) {
            for(auto name:{"properties","patternProperties","$defs","definitions","dependentSchemas"})
                if(key==name) return Kind::properties;
            for(auto name:{"anyOf","allOf","oneOf","items","prefixItems","additionalItems","additionalProperties",
                           "contains","if","then","else","not","unevaluatedProperties","unevaluatedItems","propertyNames"})
                if(key==name) return Kind::schema;
        }
        // enum, const and default contain data, never schema prose.
        return Kind::other;
    }
    void value(Entry& tool,Kind kind,unsigned depth,string_view parameter={}) {
        auto& result=tool.wire;
        const char c=next();
        if(depth>96) throw Invalid{};
        if(c=='"') {result+=quoted();return;}
        if(c!='{' && c!='[') {
            auto end=input.find_first_of(",]} \t\r\n",pos);
            if(end==string_view::npos || end==pos) throw Invalid{};
            result+=input.substr(pos,end-pos);
            pos=end;
            return;
        }
        result+=c;
        ++pos;
        const auto close=c=='{'?'}':']';
        const auto start=result.size();
        while(next()!=close) {
            const auto before=result.size();
            if(before!=start) result+=',';
            auto nested=kind;
            string key;
            if(c=='{') {
                if(input[pos]!='"') throw Invalid{};
                const auto token=quoted();
                result+=token;
                if(kind!=Kind::other) key=decode(token);
                if(next()!=':') throw Invalid{};
                result+=':';
                ++pos;
                nested=child(kind,key);
            }
            if(kind==Kind::tool && key=="cache_control") tool.boundary=true;
            const auto tokenType=next();
            // Only strip annotations on a schema node. The same names in
            // properties, literal values and provider extensions are data.
            if(compact && kind==Kind::schema && key=="title" && !parameter.empty() && tokenType=='"') {
                const auto token=quoted();
                if(decode(token)==parameter) result.resize(before);
                else result+=token;
            } else if(compact && kind==Kind::schema &&
                      ((key=="$comment" && tokenType=='"') || (key=="examples" && tokenType=='['))) {
                value(tool,Kind::other,depth+1);
                result.resize(before);
            } else if(tokenType=='[' && kind==Kind::tool && key=="tools") {
                // Responses namespaces contain ordinary function tools.
                // Parameter names such as "tools" never enter this branch.
                result+=list(depth+1);
            } else if(tokenType=='"' && kind==Kind::tool && (key=="name" || key=="type")) {
                const auto token=quoted();
                (key=="name"?tool.name:tool.type)=decode(token);
                result+=token;
            } else if(compact && (kind==Kind::tool || kind==Kind::schema) && key=="description" && tokenType=='"') {
                auto token=quoted();
                auto brief=Json(shorten(decode(token),kind==Kind::tool)).dump();
                result+=brief.size()<=token.size()?string_view(brief):token;
            } else value(tool,nested,depth+1,kind==Kind::properties?string_view(key):string_view{});
            if(next()!=',') break;
            ++pos;
        }
        if(next()!=close) throw Invalid{};
        ++pos;
        result+=close;
    }
    string list(unsigned depth) {
        if(depth>96 || next()!='[') throw Invalid{};
        ++pos;
        std::vector<Entry> tools;
        while(next()!=']') {
            if(tools.size()>=32768 || input[pos]!='{') throw Invalid{};
            value(tools.emplace_back(),Kind::tool,depth+1);
            if(next()!=',') break;
            ++pos;
        }
        if(next()!=']') throw Invalid{};
        ++pos;
        if(stabilize) {
            // Explicit provider cache breakpoints must stay at their original
            // position. Sort only inside each independent cache segment.
            auto first=tools.begin();
            for(auto it=first;;++it) {
                if(it!=tools.end() && !it->boundary) continue;
                std::stable_sort(first,it,[](auto& a,auto& b){return a.key()<b.key();});
                if(it==tools.end()) break;
                first=it+1;
            }
        }
        string result="[";
        for(auto& entry:tools) {
            if(result.size()>1) result+=',';
            result+=entry.wire;
        }
        result+=']';
        return result;
    }
public:
    ToolSchema(string_view wire,bool trim,bool sort):input(wire),compact(trim),stabilize(sort){}
    string rewrite() {
        try {
            auto out=list(0);
            if(pos!=input.size()) throw Invalid{};
            return out;
        } catch(const Invalid&) {return string(input);}
    }
};

// Keys are the exact shielded wire bytes. Never store unmasked input in a
// second cache. The caller can bypass even this lookup on a verified append.
class ToolCache {
public:
    using Bytes=std::shared_ptr<const string>;
private:
    struct Entry {string raw; Bytes sent;};
    std::list<Entry> recent;
public:
    Bytes transform(string_view wire,bool sort,bool compact) {
        for(auto it=recent.begin();it!=recent.end();++it) {
            if(it->raw!=wire) continue;
            recent.splice(recent.begin(),recent,it);
            return recent.front().sent;
        }
        auto sent=std::make_shared<const string>(ToolSchema(wire,compact,sort).rewrite());
        if(wire.size()<=2*1024*1024) {
            recent.push_front({string(wire),sent});
            if(recent.size()>4) recent.pop_back();
        }
        return sent;
    }
};
} // namespace vif::proxy
