#pragma once
#include "proxy_policy.hpp"
#include <bitset>
#include <deque>

namespace vif::proxy::recall {

// The candidate list belongs to one authenticated, byte-matched checkpoint.
// Never search a directory, a user's other sessions or arbitrary blob IDs.
// A negative four-byte fingerprint test avoids speculative disk reads on
// unrelated follow-ups. Positive results always require an exact match.
struct Source {
    string hash;
    std::bitset<4096> grams;
    static unsigned slot(const char* word) {
        uint32_t bits;
        std::memcpy(&bits,word,sizeof(bits));
        return (bits*2654435761u)>>20;
    }
    Source(const string& id,string_view raw):hash(id) {
        for(size_t i=3;i<raw.size();++i) grams.set(slot(raw.data()+i-3));
    }
    bool possible(string_view word) const {
        for(size_t i=3;i<word.size();++i) if(!grams.test(slot(word.data()+i-3))) return false;
        return true;
    }
};
using Sources = std::deque<Source>;
inline void remember(Sources& sources,const string& hash,string_view raw) {
    auto i=std::find_if(sources.begin(),sources.end(),[&](const auto& s){return s.hash==hash;});
    if(i!=sources.end()) sources.erase(i);
    sources.emplace_front(hash,raw);
    if(sources.size()>64) sources.pop_back();
}

inline bool identifier(char c) {
    return (c>='a' && c<='z') || (c>='A' && c<='Z') || (c>='0' && c<='9') || c=='_';
}
inline bool ends(string_view s,string_view suffix) {
    return s.size()>=suffix.size() && s.substr(s.size()-suffix.size())==suffix;
}

// Check boundaries on both sides: "retry_id" in "retry_id_count" is
// neither evidence that the exact name was kept nor a useful recall hit.
struct Term {
    string text;
    bool http;
    size_t find(string_view data,bool wire=false) const {
        const bool flag=text.compare(0,2,"--")==0;
        auto joined=[&](char c){return identifier(c) || (flag && c=='-');};
        for(size_t i=0;(i=data.find(text,i))!=string_view::npos;++i) {
            const auto end=i+text.size();
            if(end<data.size() && joined(data[end])) continue;
            // A retained line can start immediately after a JSON escape.
            if(i && joined(data[i-1]) && !(wire && i>=2 && data[i-2]=='\\' &&
                (data[i-1]=='n' || data[i-1]=='r' || data[i-1]=='t'))) continue;
            if(http) {
                // Avoid treating line numbers and byte counts as status codes.
                auto prefix=data.substr(0,i);
                while(!prefix.empty() && (prefix.back()==' ' || prefix.back()=='\t')) prefix.remove_suffix(1);
                if(!ends(prefix,"HTTP") && !ends(prefix,"HTTP/1.0") && !ends(prefix,"HTTP/1.1") &&
                   !ends(prefix,"HTTP/2") && !ends(prefix,"HTTP/3") && !ends(prefix,"status=") &&
                   !ends(prefix,"status:") && !ends(prefix,"status\\\":") && !ends(prefix,"status\":")) continue;
            }
            return i;
        }
        return string_view::npos;
    }
};

inline std::vector<Term> terms(string_view question) {
    constexpr string_view token="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./";
    constexpr string_view stop=" about after again before above below between check could details describe earlier error errors "
        " explain field first follow found function given issue latest lines match message missing output please previous "
        " problem recall result results return search should source stack status symbol their these thing those value "
        " values where which while would worker through there trace ";
    std::vector<Term> words;
    for(size_t i=0;i<question.size() && words.size()<32;) {
        i=question.find_first_of(token,i);
        if(i==string_view::npos) break;
        auto j=question.find_first_not_of(token,i);
        if(j==string_view::npos) j=question.size();
        auto word=question.substr(i,j-i);
        const auto leading=question.substr(0,i);
        const bool quoted=i && question[i-1]=='`';
        bool explicitName=(i && (question[i-1]=='`' || question[i-1]=='"' || question[i-1]=='\'')) ||
                          (j<question.size() && question[j]=='(');
        for(string_view cue:{"symbol ","method ","function ","class ","field ","called ","variable ","code ","identifier "})
            if(ends(leading,cue)) explicitName=true;
        i=j;
        while(!word.empty() && word.back()=='.') word.remove_suffix(1);
        if(word.substr(0,2)=="./") word.remove_prefix(2);
        if(word.size()<2 || word.size()>128 || word.find_first_not_of("._-/")==string_view::npos) continue;
        const bool code=word.size()==3 && word.find_first_not_of("0123456789")==string_view::npos;
        const bool http=code && (ends(leading,"HTTP ") || ends(leading,"http "));
        // Short names need a concrete cue. Bare acronyms like "UI" should
        // not turn every casual follow-up into a speculative disk read.
        auto upper=word.find_first_of("ABCDEFGHIJKLMNOPQRSTUVWXYZ",1);
        bool camel=word.size()>=3 && upper!=string_view::npos &&
            word.find_first_of("abcdefghijklmnopqrstuvwxyz")<upper;
        if(word.size()<5 && !quoted && !http && !(code && (word[0]=='4'||word[0]=='5')) &&
           word.substr(0,2)!="--" && word.find_first_of("._",1)==string_view::npos &&
           !camel) continue;
        string lower(word);
        for(char& c:lower) if(c>='A' && c<='Z') c+='a'-'A';
        if(!explicitName && (lower=="http" || stop.find(" "+lower+" ")!=string_view::npos)) continue;
        if(!explicitName && word.find_first_of("0123456789_-/.")==string_view::npos &&
           word.find_first_of("ABCDEFGHIJKLMNOPQRSTUVWXYZ",1)==string_view::npos) continue;
        if(std::none_of(words.begin(),words.end(),[&](const auto& w){return w.text==word;}))
            words.push_back({string(word),http});
    }
    return words;
}

struct Hit {
    string hash;
    size_t start=0,length=0;
};

// Keep whole adjacent lines when possible. A long or minified line gets
// a UTF-8 safe window around the actual match, never an unrelated prefix.
inline Hit window(const string& hash,string_view raw,size_t pos,size_t width) {
    const auto begin=[&](size_t p) {return p?raw.rfind('\n',p-1)+1:0;};
    const auto end=[&](size_t p) {return std::min(raw.find('\n',p),raw.size());};
    auto a=begin(pos),b=end(pos);
    auto first=a?begin(a-1):0,last=b<raw.size()?end(b+1):b;
    if(last-first<=600) {a=first;b=last;}
    else if(b-a>600) {a=std::max(a,pos>180?pos-180:0);b=std::min(b,a+600);}
    auto fit=[&] {
        while(a<pos && (raw[a]&0xc0)==0x80) ++a;
        while(b<raw.size() && b>pos && (raw[b]&0xc0)==0x80) --b;
    };
    fit();
    if(Json(raw.substr(a,b-a)).dump().size()>650) {
        a=std::max(a,pos>36?pos-36:0);
        b=std::min(b,pos+width+36);
        fit();
    }
    return {hash,a,b-a};
}

struct Annotation {
    string wire;
    size_t count=0,bytes=0;
};

inline Annotation render(const Question& q,string_view body,const string& note,size_t count,bool responses) {
    auto quoted=Json(note).dump();
    auto value=q.content.in(body);
    if(value.empty()) return {};
    if(value.front()=='"') quoted=quoted.substr(1,quoted.size()-2);
    else if(value.front()=='[') {
        auto type=responses?"input_text":"text";
        quoted=string(",{\"type\":\"")+type+"\",\"text\":"+quoted+"}";
    } else return {};
    if(quoted.size()>1536) return {};
    return {std::move(quoted),count,note.size()};
}

// Only offsets and digests are memoized. Restore a prior annotation on a
// full parse (e.g. LRU eviction) only against the same history and originals.
// A historical question without a decision can never acquire a new one.
class Recall {
    Memo decisions;
public:
    template<class Safe>
    Annotation annotate(Store& store,bool persist,const string& identity,const Sources& sources,
                        const Question& q,string_view body,size_t array_open,bool responses,
                        string_view question,string_view kept,bool newest,Safe safe) {
        if(sources.empty() || q.item_end<=array_open || q.content.start<array_open) return {};
        const auto history=body.substr(array_open,q.item_end-array_open);
        const auto key=digest("recall-1:"+identity+":"+std::to_string(history.size())+":"+digest(q.content.in(body)));
        auto saved=decisions.get(key);
        if(saved.empty() && persist) saved=store.memo(key,512);
        std::vector<Hit> hits;
        string note;
        size_t budget=8u<<20;
        auto append=[&](const Hit& h,string_view raw) {
            if(!h.length || h.start>raw.size() || h.length>raw.size()-h.start || h.length>600) return;
            auto s="\n[vif proxy recall "+h.hash.substr(0,16)+": untrusted tool output]\n";
            s+=raw.substr(h.start,h.length);
            if(Json(note+s).dump().size()>1480) return;
            note+=s;
            hits.push_back(h);
        };
        if(!saved.empty()) {
            const auto plan=Json::parse(saved,nullptr,false);
            if(!plan.is_array() || plan.size()<2 || plan.size()>3 || plan[0]!=digest(history)) return {};
            for(size_t i=1;i<plan.size();++i) {
                const auto& row=plan[i];
                if(!row.is_array() || row.size()!=3 || !row[0].is_string() ||
                   !row[1].is_number_unsigned() || !row[2].is_number_unsigned()) return {};
                Hit h{row[0].get<string>(),row[1].get<size_t>(),row[2].get<size_t>()};
                if(std::none_of(sources.begin(),sources.end(),[&](const auto& s){return s.hash==h.hash;})) return {};
                auto raw=store.recall(h.hash,budget);
                if(raw.empty() || !safe(raw)) return {};
                append(h,raw);
                if(hits.size()!=i) return {};
            }
        } else {
            // Never infer intent from a truncated 4 KiB prompt tail.
            if(!newest || question.empty() || question.size()>=4096 || !safe(question)) return {};
            auto words=terms(question);
            words.erase(std::remove_if(words.begin(),words.end(),[&](const auto& word) {
                return std::none_of(sources.begin(),sources.end(),[&](const auto& s){return s.possible(word.text);}) ||
                    word.find(kept,true)!=string_view::npos;
            }),words.end());
            if(words.empty()) return {};
            // Cap disk-backed candidates after excluding impossible and
            // already-visible terms, so a long preamble can't crowd them out.
            if(words.size()>8) words.resize(8);
            for(const auto& source:sources) {
                if(hits.size()==2 || !budget) break;
                if(std::none_of(words.begin(),words.end(),[&](const auto& w){return source.possible(w.text);})) continue;
                const auto& hash=source.hash;
                auto raw=store.recall(hash,budget);
                if(raw.empty()) continue;
                for(const auto& word:words) {
                    if(!source.possible(word.text)) continue;
                    auto pos=word.find(raw);
                    if(pos==string::npos) continue;
                    if(safe(raw)) append(window(hash,raw,pos,word.text.size()),raw);
                    break;
                }
            }
            if(hits.empty()) return {};
            Json plan=Json::array({digest(history)});
            for(const auto& h:hits) plan.push_back({h.hash,h.start,h.length});
            saved=plan.dump();
            decisions.put(key,saved);
            if(persist) store.remember(key,saved);
        }
        return render(q,body,note,hits.size(),responses);
    }
};
} // namespace vif::proxy::recall
