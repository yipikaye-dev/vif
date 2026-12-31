#include "shield.hpp"
#include "proxy_store.hpp"
#include <array>
#include <fstream>
#include <iostream>
#include <memory>
#define PCRE2_CODE_UNIT_WIDTH 8
#include <pcre2.h>

namespace vif::shield {
namespace {
using std::string;
using std::string_view;
enum Kind { AWS,GITHUB,OPENAI,ANTHROPIC,STRIPE,SLACK,PEM,BEARER,DATABASE,ASSIGNMENT,CREDENTIAL };
static_assert(sizeof(categories)/sizeof(*categories)==CREDENTIAL+1);

// Only the captured value is replaced. Keep punctuation, URL hosts, assignment
// names, and auth schemes so diagnostics remain useful. No user-supplied regex.
constexpr auto patterns=R"shield((?x)
    (?<![A-Za-z0-9]) ((?:AKIA|ASIA)[A-Z0-9]{16}) (?![A-Z0-9])
  | (?<!\w) ((?:gh[po]_|github_pat_)[A-Za-z0-9_]{12,})
  | (?<!\w) (sk-(?!ant-)[A-Za-z0-9_-]{16,})
  | (?<!\w) (sk-ant-[A-Za-z0-9_-]{12,})
  | (?<!\w) ([sr]k_live_[A-Za-z0-9]{12,})
  | (?<!\w) (xox[baprs]-[A-Za-z0-9-]{12,})
  | (-----BEGIN[ ](?:[A-Z0-9-]+[ ]){0,3}PRIVATE[ ]KEY-----[\s\S]*?
        (?:-----END[ ](?:[A-Z0-9-]+[ ]){0,3}PRIVATE[ ]KEY-----|\z))
  | (?i:\bBearer) [\t ]+ ([A-Za-z0-9_.+/~-]{4,}={0,2})
  | (?i:\b(?:postgres(?:ql)?|mysql|mariadb|redis[s]?|mongodb(?:\+srv)?|amqp[s]?)(?:\+[a-z0-9_]+)?://)
        [^\s/:@]{0,512}: ([^\s/@?#]+) @
  | (?i:\b(?:[a-z0-9]+_){0,4}(?:api[_-]?key|secret|token|password))
        ["']? [\t ]* [=:] [\t ]* (?!["']?-----BEGIN)
        (?| "((?:[^\r\n"\\]|\\.)+)" | '((?:[^\r\n'\\]|\\.)+)' | ([^\s"'\x60,;{}()<>\\]+) )
)shield";

struct Matcher {
    std::unique_ptr<pcre2_code,decltype(&pcre2_code_free)> code{nullptr,pcre2_code_free};
    std::unique_ptr<pcre2_match_data,decltype(&pcre2_match_data_free)> data{nullptr,pcre2_match_data_free};
    Matcher() {
        int error;
        PCRE2_SIZE pos;
        code.reset(pcre2_compile(reinterpret_cast<PCRE2_SPTR>(patterns),PCRE2_ZERO_TERMINATED,0,&error,&pos,nullptr));
        if(!code) throw std::logic_error("Invalid shield pattern");
        (void)pcre2_jit_compile(code.get(),PCRE2_JIT_COMPLETE);
        data.reset(pcre2_match_data_create_from_pattern(code.get(),nullptr));
        if(!data) throw std::bad_alloc();
    }
};

string lowercase(string_view v) {
    string s(v);
    for(auto& c:s) if(c>='A' && c<='Z') c+='a'-'A';
    return s;
}

bool assignment(string_view key) {
    if(key.size()<5 || key.size()>96) return false;
    auto k=lowercase(key);
    for(string_view name:{"api_key","api-key","apikey","token","secret","password"})
        if(k==name || (k.size()>name.size() && k[k.size()-name.size()-1]=='_' &&
                       k.compare(k.size()-name.size(),name.size(),name)==0)) return true;
    return false;
}

// Classify credential-shaped values consistently even inside a quoted
// assignment or bearer header. Preserve familiar documentation stand-ins.
Kind category(Kind k,string_view v) {
    if(k<BEARER) return k;
    if(v.size()==20 && (!v.compare(0,4,"AKIA") || !v.compare(0,4,"ASIA"))) return AWS;
    if(!v.compare(0,4,"ghp_") || !v.compare(0,4,"gho_") || !v.compare(0,11,"github_pat_")) return GITHUB;
    if(!v.compare(0,7,"sk-ant-")) return ANTHROPIC;
    if(!v.compare(0,3,"sk-")) return OPENAI;
    if(!v.compare(0,8,"sk_live_") || !v.compare(0,8,"rk_live_")) return STRIPE;
    if(!v.compare(0,3,"xox") && v.size()>4 && v[4]=='-') return SLACK;
    return k;
}

bool example(Kind k,string_view v,bool quoted,bool shell=false) {
    if(k==PEM || k==CREDENTIAL || v.size()>512) return false;
    if(v.empty() || v.front()=='$' || v.front()=='<' || v.front()=='{' || v.front()=='[' ||
       v.front()=='*' || (k==AWS && v.substr(4)=="IOSFODNN7EXAMPLE")) return true;
    auto s=lowercase(v);
    auto marker=string_view(s);
    if(k<PEM) {
        auto p=marker.find_first_of("_-");
        if(p!=string_view::npos) marker.remove_prefix(p+1);
        if(marker.substr(0,5)=="proj-") marker.remove_prefix(5);
        if(marker.substr(0,4)=="ant-" || marker.substr(0,4)=="pat_") marker.remove_prefix(4);
        if(marker.substr(0,5)=="live_") marker.remove_prefix(5);
    }
    for(string_view token:{"example","placeholder","replace_me","replace-me","your_","your-","changeme","redacted"})
        if(marker.substr(0,token.size())==token) return true;
    if(!marker.empty() && marker.find_first_not_of("x*.-_")==string_view::npos) return true;
    if(k==BEARER && (s=="token" || s=="secret" || s=="credentials")) return true;
    if(k!=ASSIGNMENT) return false;
    if(s=="none" || s=="null" || s=="false" || s=="true" || s=="undefined" || s=="token" ||
       s=="secret" || s=="password" || s=="api_key") return true;
    if(!quoted && (v.size()<5 || v.substr(0,4)=="env." || v.substr(0,12)=="process.env." ||
       v.substr(0,3)=="os." || v.find("::")!=string_view::npos ||
       (!shell && v.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_")==string_view::npos)))
        return true;
    return false;
}
} // namespace

void Session::rewind(size_t checkpoint) {
    if(checkpoint>=placeholders.size()) return;
    for(auto it=placeholders.begin();it!=placeholders.end();) {
        if(it->second.order<=checkpoint) {++it;continue;}
        --next[it->second.category];
        it=placeholders.erase(it);
    }
}

string Session::mask(string_view text,string_view field,Counts& counts,const std::vector<string>& auth) {
    if(text.empty()) return {};
    string out;
    size_t last=0;
    auto alias=[&](Kind type,string_view v)->const string& {
        auto [it,added]=placeholders.try_emplace(proxy::digest(v));
        if(added) {
            if(placeholders.size()>16384) throw std::length_error("Too many distinct credentials");
            auto name=categories[type];
            it->second={name,string("[VIF_REDACTED_")+name+"_"+std::to_string(++next[name])+"]",placeholders.size()};
        }
        if(++counts[it->second.category]>65536) throw std::length_error("Too many credential matches");
        return it->second.token;
    };
    auto replace=[&](Kind k,size_t start,size_t end,bool quoted=false,bool shell=false) {
        if(start>=end || start<last) return;
        auto v=text.substr(start,end-start);
        auto type=category(k,v);
        if(example(type,v,quoted,shell)) return;
        out.append(text.substr(last,start-last));
        out+=alias(type,v);
        last=end;
    };
    if(assignment(field)) replace(ASSIGNMENT,0,text.size(),true);
    if(!last && text.size()>=8) {
        thread_local Matcher re;
        size_t offset=0;
        while(offset<text.size()) {
            const auto rc=pcre2_match(re.code.get(),reinterpret_cast<PCRE2_SPTR>(text.data()),text.size(),
                                      offset,0,re.data.get(),nullptr);
            if(rc==PCRE2_ERROR_NOMATCH) break;
            if(rc<2 || rc>ASSIGNMENT+2) throw std::runtime_error("Shield scan failed");
            const auto spans=pcre2_get_ovector_pointer(re.data.get());
            auto start=spans[(rc-1)*2],end=spans[(rc-1)*2+1];
            offset=spans[1];
            const bool quoted=start && (text[start-1]=='\'' || text[start-1]=='"');
            const bool shell=start && text[start-1]=='=';
            if(rc==ASSIGNMENT+2 && !quoted) {
                // Function calls, variable references and type annotations
                // such as "token: Uint32" are not credential declarations.
                auto prefix=text.substr(spans[0],start-spans[0]);
                if(end<text.size() && text[end]=='(') continue;
                if(prefix.find(':')!=string_view::npos &&
                   text.substr(start,end-start).find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789")==string_view::npos &&
                   category(ASSIGNMENT,text.substr(start,end-start))==ASSIGNMENT) continue;
            }
            replace(Kind(rc-2),start,end,quoted,shell);
        }
    }
    if(last) out.append(text.substr(last));
    // The HTTP headers themselves stay untouched. Even an opaque provider
    // credential echoed as ordinary text must not reach a tool blob.
    for(const auto& header:auth) {
        string_view secret=header;
        auto space=header.find_last_of(" \t");
        if(space!=string::npos) secret.remove_prefix(space+1);
        if(secret.empty()) continue;
        auto input=out.empty()?text:string_view(out);
        auto pos=input.find(secret);
        if(pos==string_view::npos) continue;
        string clean;
        last=0;
        while(pos!=string_view::npos) {
            clean.append(input.substr(last,pos-last));
            clean+=alias(CREDENTIAL,secret);
            last=pos+secret.size();
            pos=input.find(secret,last);
        }
        clean.append(input.substr(last));
        out=std::move(clean);
    }
    return out;
}
} // namespace vif::shield

int vif::shield_cli(int argc,char** argv) {
    if(argc==3 && std::string_view(argv[2])=="--help") {
        std::cout<<"vif shield test [FILE]\nMask credentials locally. Reads stdin when FILE is omitted.\n";
        return 0;
    }
    if((argc!=3 && argc!=4) || std::string_view(argv[2])!="test")
        throw std::invalid_argument("Expected vif shield test [FILE]");
    std::ifstream file;
    if(argc==4 && std::string_view(argv[3])!="-") {
        file.open(argv[3],std::ios::binary);
        if(!file) throw std::runtime_error("Cannot open shield input");
    }
    auto& input=file.is_open()?static_cast<std::istream&>(file):std::cin;
    std::string text;
    std::array<char,16384> buffer;
    while(input.read(buffer.data(),buffer.size()) || input.gcount()) {
        text.append(buffer.data(),input.gcount());
        if(text.size()>(32u<<20)) throw std::length_error("Shield input exceeds 32 MiB");
    }
    if(input.bad()) throw std::runtime_error("Cannot read shield input");
    shield::Counts counts;
    auto masked=shield::Session{}.mask(text,{},counts);
    std::cout<<(masked.empty()?text:masked);
    size_t n=0;
    for(const auto& [name,count]:counts) n+=count;
    std::cerr<<"Masked "<<n;
    for(const auto& [name,count]:counts) std::cerr<<" "<<name<<"="<<count;
    std::cerr<<"\n";
    return 0;
}
