#include "proxy.hpp"
#include "ipc.h"
#include "telemetry.hpp"
#include "error_class.hpp"
#include "proxy_store.hpp"
#include "proxy_intent.hpp"
#include "proxy_policy.hpp"
#include "proxy_tools.hpp"
#include "proxy_overlap.hpp"
#include "proxy_recall.hpp"
#include "shield.hpp"
#include <optional>
#include <cmath>
#include "prune.hpp"
#include "usage.hpp"
#include "../web/proxy_http.hpp"
#include <charconv>
#include <cstring>
#include <iostream>
#include <mutex>
#include <set>

namespace vif::proxy {
namespace {
// Running proxies recognize the on-disk pair by its launcher markers.
__attribute__((used)) static const char handover_client[]="vif-listener-v1:" VIF_CLIENT_ABI "@" VIF_CLIENT_ID;
__attribute__((used)) static const char handover_version[]="vif-listener-v1:" VIF_VERSION "@" VIF_BUILD_ID;
using namespace std::chrono;
struct Options {
    string listen="127.0.0.1:8787",upstream="https://api.openai.com";
    string blobs;
    const char* log=std::getenv("VIF_LOG");
    size_t min=2048,max=3072,budget=64*1024*1024;
    string shaper="off";
    double holdout=0;
    bool persist=false,fixed_min=false,fixed_max=false,no_blobs=false,no_recall=false,mask_secrets=false;
    bool stabilize_tools=false,compact_tools=false;
    hours ttl{24};
    unsigned drain_ms=5000;
};

size_t number(string_view s,size_t lo,size_t hi,const char* what="byte limit") {
    size_t n=0;
    auto [p,err]=std::from_chars(s.data(),s.data()+s.size(),n);
    if (err!=std::errc{} || p!=s.data()+s.size() || n<lo || n>hi)
        throw std::invalid_argument(string("Invalid proxy ")+what+". See vif proxy --help");
    return n;
}

string quantity(size_t n) {
    if (n<1000) return std::to_string(n)+" B";
    auto tenths=(n+50)/100;
    return std::to_string(tenths/10)+"."+std::to_string(tenths%10)+" KB";
}

string compress(string_view raw,const string& file,size_t max,const std::vector<string>& keywords,
                bool preserve_json,bool adaptive,string snapshot={}) {
    const auto id=fs::path(file).stem().string();
    auto link=[&](size_t bytes) {
        auto label="\n[vif proxy: "+quantity(raw.size())+" -> "+quantity(bytes);
        if (file.empty()) return label+"]";
        return label+" | vif blob "+id+" --search <term> | full: "+file+"]";
    };
    const size_t limit=snapshot.empty()?std::min(adaptive?std::max<size_t>(8192,max):max,raw.size()-1):raw.size()-1;
    const size_t pointer=link(limit).size();
    const auto target=preserve_json || !snapshot.empty() ? limit : std::min(max,limit);
    if (pointer+16>=target) return {};
    string summary=snapshot.empty()?prune_output(raw,target-pointer,keywords,preserve_json,limit-pointer)
                                   :std::move(snapshot);
    if (summary.empty()) return {};
    while (summary.back()=='\n' && summary.size()>1) summary.pop_back();
    string footer=link(summary.size()+pointer);
    footer=link(summary.size()+footer.size());
    if (summary.size()+footer.size()>limit) return {};
    return summary+footer;
}

// Forward these results intact. Never spill echoed transport credentials or
// recognizable secrets. When enabled, disk storage requires a trusted,
// private blob directory even with this extra guard.
bool echoesCredential(string_view raw,const std::vector<string>& credentials) {
    for (const string& secret:credentials) {
        string_view token=secret;
        auto space=secret.find_last_of(" \t");
        if (space!=string::npos && space+1<secret.size()) token.remove_prefix(space+1);
        if (raw.find(token)!=string_view::npos) return true;
    }
    return false;
}

bool sensitive(string_view raw) {
    string lower(raw);
    for (auto& c:lower) if (c>='A' && c<='Z') c+='a'-'A';
    for (auto marker:{"authorization:", "\"authorization\"", "x-api-key", "api-key:", "\"api-key\"", "api_key",
                     "apikey", "bearer ", "password=", "password:", "\"password\"", "secret=", "\"secret\"",
                     "access_token", "private key-----", "ghp_", "github_pat_", "sk-proj-", "sk-ant-", "xoxb-",
                     "set-cookie:", "cookie:", "aws_secret_access_key", "-----begin openssh", "refresh_token"})
        if (lower.find(marker)!=string::npos) return true;
    return false;
}

struct Counters {
    string raw_sha256,memo_sha256;
    string shaper="off";
    bool held=false;
    Drift drift;
    size_t raw=0, sent=0, hits=0, replaced=0, outputs=0, prefix_bytes=0, suffix_bytes=0;
    size_t tools_raw_bytes=0,tools_sent_bytes=0;
    size_t recalled_blobs=0,recalled_bytes=0;
    std::optional<shield::Counts> masked;
};
void record(const usage::Log& log,int64_t us,const Counters& n,bool ok,const ProxyMetrics& m={}) noexcept {
    if (log.fd<0) return;
    try {
        auto ts=duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
        Json row={{"kind","proxy"},{"tool","proxy"},{"op","compress"},{"ts_ms",ts},{"elapsed_us",us},
                  {"overhead_ms",us/1000.0},{"raw_bytes",n.raw},{"compressed_bytes",n.sent},
                  {"input_bytes",n.raw},{"output_bytes",n.sent},{"cache_hits",n.hits},{"cache_hit",n.hits>0},
                  {"tool_outputs",n.outputs},{"replaced",n.replaced},{"truncated",n.replaced>0},{"ok",ok},
                  {"http_status",m.http_status?Json(m.http_status):Json(nullptr)},
                  {"error_kind",ok?Json(nullptr):Json(m.error_kind?m.error_kind:"proxy")}};
        row["tools_raw_bytes"]=n.tools_raw_bytes;
        row["tools_sent_bytes"]=n.tools_sent_bytes;
        row["output_shaper_mode"]=n.shaper;
        row["output_shaper_holdout"]=n.held;
        row["recalled_blobs"]=n.recalled_blobs;
        row["recalled_bytes"]=n.recalled_bytes;
        if (n.masked) row["masked_secrets"]=*n.masked;
        if (!n.drift.reason.empty()) {
            row["prefix_drift"]=n.drift.reason;
            row["prefix_drift_offset"]=n.drift.offset;
        }
        if (!n.memo_sha256.empty()) {
            row["raw_sha256"]=n.raw_sha256;
            row["memo_sha256"]=n.memo_sha256;
        }
        if (n.prefix_bytes) row["prefix_bytes"]=n.prefix_bytes;
        if (n.suffix_bytes) row["suffix_bytes"]=n.suffix_bytes;
        if (m.post_bytes) row["post_bytes"]=m.post_bytes;
        if (m.curl_code) row["curl_code"]=m.curl_code;
        if (m.retry_curl_code) row["retry_curl_code"]=m.retry_curl_code;
        if (m.ttft_ms) row["ttft_ms"]=*m.ttft_ms;
        if (m.stream_ms) row["stream_ms"]=*m.stream_ms;
        if (m.input_tokens) row["input_tokens"]=*m.input_tokens;
        if (m.cached_tokens) row["cached_tokens"]=*m.cached_tokens;
        if (m.output_tokens) row["output_tokens"]=*m.output_tokens;
        if (m.cost) row["cost"]=*m.cost;
        auto line=row.dump()+"\n";
        // A burst of simultaneous SSE completions should not use up the
        // bounded flock retries meant for different writer processes.
        static std::mutex writes;
        std::lock_guard<std::mutex> lock(writes);
        log.emit(line);
    } catch (...) {}
}

// Keep original byte offsets for the SAX checkpoint. Splice only changed
// string interiors into otherwise unmodified JSON, including strings that
// will never reach a compressor (short results, prompts, tool arguments).
struct Redactions {
    struct Edit {
        size_t begin,end,checkpoint;
        string bytes;
        ToolCache::Bytes schema;
        string_view value() const {return schema?string_view(*schema):string_view(bytes);}
    };
    std::vector<Edit> edits;
    shield::Counts counts;
    size_t next=0;

    void add(string_view wire,size_t after,size_t checkpoint,string_view text) {
        if(after<2 || after>wire.size() || wire[after-1]!='"') throw 400;
        auto start=after-1;
        while(start) {
            if(wire[--start]!='"') continue;
            auto slash=start;
            while(slash && wire[slash-1]=='\\') --slash;
            if((start-slash)%2==0) break;
        }
        if(wire[start]!='"' || start+1>=after) throw 400;
        auto value=Json(text).dump();
        edits.push_back({start+1,after-1,checkpoint,value.substr(1,value.size()-2),{}});
    }

    void append(string& result,const string& wire,size_t& from,size_t to) {
        while(next<edits.size() && edits[next].begin<to) {
            const auto& e=edits[next++];
            if(e.end<=from) continue; // Entire field replaced by a summary.
            if(e.begin<from || e.end>to) throw 400;
            result.append(wire,from,e.begin-from);
            result+=e.value();
            from=e.end;
        }
        result.append(wire,from,to-from);
        from=to;
    }

    size_t translated(size_t offset) const {
        auto result=offset;
        for(const auto& e:edits) {
            if(e.end>offset) break;
            result=result-(e.end-e.begin)+e.value().size();
        }
        return result;
    }
};

class Transformer {
    Options options;
    Store store;
    Memo memory;
    ToolCache tools_cache;
    recall::Recall recall_cache;
    usage::Log log;
    void report(const Counters& n,int64_t us,const ProxyMetrics& m) const noexcept {
        record(log,us,n,m.ok,m);
        if ((!m.ok || m.http_status>=500) && reports::enabled()) {
            const auto* error=error_class(m.error_kind ? m.error_kind : "proxy");
            const std::string_view kind=error;
            if (m.http_status>=500 || (kind!="client_abort" && kind!="client_timeout" &&
                kind!="upstream_3xx" && kind!="upstream_4xx"))
                reports::failed({reports::Component::proxy,error,0,int(m.http_status)});
        }
        if (!telemetry::enabled()) return;
        size_t count=0;
        if (n.masked) for (auto& pair:*n.masked) count+=pair.second;
        auto saved=n.tools_raw_bytes>n.tools_sent_bytes?n.tools_raw_bytes-n.tools_sent_bytes:0;
        telemetry::proxy(options.upstream,m,n.raw,n.sent,saved,n.shaper,n.held,count,n.recalled_blobs);
    }
    string scope;

    // A passthrough decision is part of the KV prefix too. Store a one-byte
    // marker, or the hash of a duplicate's source ID, never the ID itself.
    static constexpr char intact='\1',duplicate='\2';
    using Earlier=std::map<string,string>;
    // One checkpoint per recent conversation. Exact raw comparison is the
    // authority, not a session ID or a hash of a partial prefix. Never persist
    // the request, credential fingerprint, user text, or call arguments.
    struct Prefix {
        string context,raw,rewritten,settings,session;
        // A policy or tool schema can be serialized *after* the history.
        // The largest such settings block already has a validated copy.
        struct Trailing {
            string extra;
            bool settings=false;
            size_t offset=0;
            string_view value(const string& saved) const {return settings?saved:extra;}
        } tools,policy;
        ToolCache::Bytes schema;
        Overlap overlap;
        History history;
        shield::Session shield;
        Earlier earlier;
        Counters totals;
        std::vector<string> files,memory_keys;
        recall::Sources sources;
        size_t exclusions=0;
        size_t instruction_offset=0;
        uint64_t sequence=0;
    };
    std::list<Prefix> prefixes;
    uint64_t clock=0;
    static constexpr size_t maxHistory=8*1024*1024;
    Prefix resume(const string& route,const string& body,const std::vector<string>& auth,const string& session) {
        string context=route;
        for (const auto& header:auth) context+=digest(header);
        const auto key=session.empty()?string{}:digest(session);
        for (auto it=prefixes.begin();it!=prefixes.end();++it) {
            if (it->context!=context || (!key.empty() && it->session!=key) || it->raw.size()>body.size() ||
                std::memcmp(body.data(),it->raw.data(),it->raw.size())!=0) continue;
            Prefix saved=std::move(*it);
            prefixes.erase(it);
            // A credential exclusion or evicted blob requires a full scan.
            if (saved.exclusions!=store.exclusions() ||
                !store.reuse(saved.files) || !memory.reuse(saved.memory_keys)) break;
            return saved;
        }
        Prefix fresh;
        fresh.context=std::move(context);
        return fresh;
    }
    void save(Prefix&& p,const string& body,const string& result,const Counters& n,size_t suffix) {
        const auto end=p.history.end;
        if (!end || end>maxHistory || end>body.size() || body[end-1]!='}' ||
            result.size()<suffix) return;
        const auto rewrittenEnd=result.size()-suffix;
        if (rewrittenEnd>maxHistory || end<p.raw.size() || rewrittenEnd<p.rewritten.size()) return;
        // Leave headroom for the next small append without copying both
        // multi-megabyte buffers on the first hit.
        if (p.raw.empty()) {
            p.raw.reserve(std::min(maxHistory,end+65536));
            p.rewritten.reserve(std::min(maxHistory,rewrittenEnd+65536));
        }
        p.raw.append(body,p.raw.size(),end-p.raw.size());
        p.rewritten.append(result,p.rewritten.size(),rewrittenEnd-p.rewritten.size());
        p.totals=n;
        p.sequence=++clock;
        p.exclusions=store.exclusions();
        prefixes.push_front(std::move(p));
        if (prefixes.size()>4) prefixes.pop_back();
    }

    // Apply masking first. Replace exactly the array span and translate later
    // policy offsets by its actual wire delta, just like other shield edits.
    ToolCache::Bytes prepare_tools(const Prefix& p,const string& body,const Scanner& scanner,
                                   Redactions& edits,Counters& n) {
        const auto span=p.history.tools;
        auto raw=span.in(body);
        n.tools_raw_bytes=n.tools_sent_bytes=raw.size();
        if(raw.empty() || raw.front()!='[') return {};
        if(span.end<=p.raw.size()) {
            n.tools_sent_bytes=p.totals.tools_sent_bytes;
            return p.schema; // Already in the frozen, rewritten prefix.
        }
        n.tools_sent_bytes=edits.translated(span.end)-edits.translated(span.start);
        if(!options.stabilize_tools && !options.compact_tools) return {};
        auto a=std::lower_bound(edits.edits.begin(),edits.edits.end(),span.start,
            [](const auto& e,size_t start){return e.begin<start;});
        auto b=a;
        string masked;
        if(a!=edits.edits.end() && a->begin<span.end) {
            auto from=span.start;
            while(b!=edits.edits.end() && b->begin<span.end) {
                masked.append(body,from,b->begin-from);
                masked+=b->bytes;
                from=b->end;
                ++b;
            }
            masked.append(body,from,span.end-from);
            raw=masked;
        }
        const auto settings=scanner.trailing_settings();
        const bool reused=p.schema && p.tools.settings && scanner.reused_settings() &&
            settings.data()==raw.data();
        auto schema=reused?p.schema:tools_cache.transform(raw,options.stabilize_tools,options.compact_tools);
        n.tools_sent_bytes=schema->size();
        auto where=edits.edits.erase(a,b);
        edits.edits.insert(where,{span.start,span.end,0,{},schema});
        return schema;
    }

    // Compare only within a session. An exact history hit never scans the
    // frozen prefix twice. Drift is diagnostic and cannot change the memo.
    void policy(Prefix& p,const string& body,const string& session,const Scanner& scanner,Counters& n,ToolCache::Bytes schema) {
        auto key=conversation(p.history,body,session);
        const Prefix* previous=nullptr;
        if(!key.empty()) {
            if(p.session==key) previous=&p;
            // A session may revert to an older exact checkpoint. Report
            // divergence from the most recent request, even on such a hit.
            for(const auto& old:prefixes) {
                if(previous && old.sequence<=previous->sequence) break;
                if(old.context==p.context && old.session==key) {previous=&old;break;}
            }
        }
        n.drift={};
        if(previous && previous!=&p) {
            n.drift=classify(previous->raw,body,previous->history);
            // An order-only change in a leading array did not change the
            // provider prefix. Still check for a second edit after the array.
            if(n.drift.reason=="tools_changed" && schema && previous->schema &&
               *schema==*previous->schema && previous->history.tools.start==p.history.tools.start) {
                auto before=string_view(previous->raw).substr(previous->history.tools.end);
                auto after=string_view(body).substr(p.history.tools.end);
                auto delta=different(before,after);
                n.drift=delta==before.size()?Drift{}:Drift{"early_message_mutated",p.history.tools.end+delta};
            }
        }
        auto settings=scanner.trailing_settings();
        auto track=[&](Span field,Prefix::Trailing Prefix::*member,const char* reason) {
            auto& entry=p.*member;
            auto value=field.start>=p.history.end?field.in(body):string_view{};
            bool inSettings=settings.size()>=1024 && settings.data()==value.data();
            if(previous && n.drift.reason.empty()) {
                const auto& old=previous->*member;
                auto before=old.value(previous->settings);
                const bool reused=previous==&p && inSettings && old.settings && scanner.reused_settings();
                const bool stable=member==&Prefix::tools && schema && previous->schema &&
                    (schema==previous->schema || *schema==*previous->schema);
                if(!reused && !stable && before!=value)
                    n.drift={reason,(value.empty()?old.offset:field.start)+different(before,value)};
            }
            entry.settings=inSettings;
            entry.offset=field.start;
            if(!inSettings && !value.empty() && value.size()<=2*1024*1024) entry.extra=value;
            else entry.extra.clear();
        };
        track(p.history.tools,&Prefix::tools,"tools_changed");
        track(p.history.policy,&Prefix::policy,"system_prompt_changed");
        p.schema=std::move(schema);
        p.session=std::move(key);
        n.shaper=options.shaper;
        n.held=n.shaper!="off" && holdout(options.holdout,p.session.empty()?p.context:p.session);
    }

    string replacement(const Output& field,const Scanner& scanner,const std::vector<string>& auth,
                       Prefix& prefix,Counters& stats) {
        auto& earlier=prefix.earlier;
        const auto& raw=field.raw;
        const auto& id=field.id;
        const auto* call=scanner.invocation(id);
        if (!options.no_blobs && raw.size()>options.budget) return {};
        // Duplicate references and verified line overlaps have independent
        // cutoffs. A fixed sampling floor must not disable either of them.
        if (raw.size()<512 && raw.size()<options.min) {
            return prefix.overlap.apply(call,raw,true,true,[&]{
                return !echoesCredential(raw,auth) && !sensitive(raw);
            });
        }
        auto hash=digest(raw);
        if (store.blocked(hash,echoesCredential(raw,auth))) return {};
        auto key=digest(scope+hash+id);
        string decision=memory.get(key);
        const bool inMemory=!decision.empty();
        if (!inMemory) {
            if (sensitive(raw)) return {};
            if (options.persist) decision=store.memo(key,std::max(options.max,raw.size()));
        }
        const bool hit=!decision.empty();
        string previous;
        if (raw.size()>=512) {
            auto it=earlier.find(hash);
            if (it!=earlier.end() && it->second!=id) previous=it->second;
            if (it==earlier.end() && id.size()<=128 &&
                id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.:")==string::npos &&
                !echoesCredential(id,auth) && !sensitive(id)) earlier.emplace(hash,id);
        }
        // Overlap depends on the exact preceding kept lines, never just
        // call ID or content hash. Rebuild it on a full scan, and reuse the
        // frozen wire bytes on append. Never persist a context-only pointer.
        if(call && previous.empty()) {
            auto overlap=prefix.overlap.apply(call,raw,true,false);
            if(!overlap.empty()) {
                prefix.overlap.apply(call,raw,false);
                return overlap;
            }
        }
        if (!hit) {
            if (!previous.empty()) decision=duplicate+digest(previous);
            else {
                Intent intent(call);
                const bool sample=raw.size()>=(options.fixed_min?options.min:intent.threshold());
                auto snapshot=compact_ax_output(raw);
                if (!snapshot.empty() && raw.size()<2048) decision=std::move(snapshot);
                if (decision.empty() && intent.mcp()) decision=compact_poll_output(raw);
                // Try removing whitespace before sampling a JSON document.
                // Keep exact number spellings, empty values and array indices.
                // MCP can also fold duplicated structuredContent wrappers.
                if(decision.empty() && (raw.size()<1024 || (sample && !intent.mcp() && raw.size()<=8192))) {
                    auto packed=compact_json_output(raw,true);
                    if(packed.size()<=options.max) decision=std::move(packed);
                }
                if (decision.empty() && (sample || !snapshot.empty())) {
                    // Never sacrifice the stdout above a folded traceback or
                    // sample a small MCP record list solely for a smaller cap.
                    const bool preserve=intent.mcp() && raw.size()<=(options.fixed_max?options.max:8192);
                    decision=compress(raw,options.no_blobs?string{}:(store.path/(hash.substr(0,16)+".txt")).string(),
                                      options.max,intent.keywords(scanner.prompt()),preserve,!options.fixed_max,
                                      std::move(snapshot));
                }
                if (decision.empty()) decision=compact_json_output(raw);
                if (decision.empty()) decision=intact;
            }
        }
        if (!inMemory) memory.put(key,decision);
        // Small, unmodified outputs have no query-dependent decision to
        // recover. Avoid a disk write per sub-threshold output. The first
        // occurrence is re-indexed deterministically on any full scan.
        if (raw.size()<options.min && decision.size()==1 && decision.front()==intact) {
            if(call) prefix.overlap.apply(call,raw,false);
            return {};
        }
        if (options.persist) prefix.files.push_back(key+".memo");
        else prefix.memory_keys.push_back(key);
        if (decision.size()==1 && decision.front()==intact) {
            if (options.persist) store.remember(key,decision);
            if(call) prefix.overlap.apply(call,raw,false);
            return {};
        }
        if (decision.size()==65 && decision.front()==duplicate) {
            if (options.persist) store.remember(key,decision);
            // A client can trim its history. Never send a dangling pointer.
            if (previous.empty() || decision.substr(1)!=digest(previous)) return {};
            stats.hits+=hit;
            return "[vif proxy: duplicate of "+previous+" ("+quantity(raw.size())+" unchanged)]";
        }
        stats.hits+=hit;
        if (options.no_blobs) return decision;
        const auto file=hash.substr(0,16)+".txt";
        store.spill(file,hash,raw,options.persist?key:"",decision);
        if (!options.no_recall) recall::remember(prefix.sources,hash,raw);
        prefix.files.push_back(file);
        if (options.persist && (!hit || stats.memo_sha256.empty())) {
            stats.raw_sha256=hash;
            stats.memo_sha256=key;
        }
        return decision;
    }
public:
    explicit Transformer(const Options& opt):options(opt),store(opt.blobs,opt.budget,opt.ttl,opt.no_blobs),log(opt.log, true),
        scope(digest(string(opt.mask_secrets?"proxy-shield-1:":"proxy-1:")+std::to_string(opt.max)+":"+store.path.string()+
                     (opt.fixed_min?":min="+std::to_string(opt.min):"")+
                     (opt.fixed_max && opt.max==3072?":fixed-max":""))) {}

    void sweep() {store.expire(64);}

    string operator()(const string& route,const string& body,const std::vector<string>& auth,const string& session,ProxyFinish& finish) {
        Counters n;
        auto start=steady_clock::now();
        auto elapsed=[&] { return duration_cast<microseconds>(steady_clock::now()-start).count(); };
        try {
            auto prefix=resume(route,body,auth,session);
            std::optional<Scanner> parser;
            Redactions redactions;
            auto scan=[&] {
                auto& scanner=parser.emplace(route,body,prefix.history);
                if (options.mask_secrets) {
                    redactions={};
                    scanner.sanitize=[&](string_view value,string_view field,size_t end) {
                        const auto checkpoint=prefix.shield.checkpoint();
                        auto cleaned=prefix.shield.mask(value,field,redactions.counts,auth);
                        if(!cleaned.empty()) redactions.add(body,end,checkpoint,cleaned);
                        return cleaned;
                    };
                }
                auto out=scanner.scan(prefix.settings);
                // In shield mode, fail closed on malformed/ambiguous JSON.
                if(options.mask_secrets && !scanner.complete()) throw 400;
                return out;
            };
            auto fields=scan();
            // A body-level session identifier may follow the history array.
            // An identical raw prefix alone must never transfer annotations.
            if (!prefix.raw.empty() && parser->complete() &&
                conversation(prefix.history,body,session)!=prefix.session) {
                auto context=std::move(prefix.context);
                prefix=Prefix{};
                prefix.context=std::move(context);
                fields=scan();
            }
            const auto& scanner=*parser;
            size_t offset=0;
            string result;
            result.reserve(body.size());
            if (scanner.complete()) {
                n=prefix.totals;
                n.recalled_blobs=n.recalled_bytes=0;
                n.hits=n.replaced;
                offset=n.prefix_bytes=prefix.raw.size();
                n.suffix_bytes=scanner.reused_bytes();
                const auto settings=scanner.trailing_settings();
                // Trailing settings are re-parsed after each append. Neither
                // their raw bytes nor their alias allocations may be reused
                // as part of an earlier frozen message.
                const auto suffixEdit=std::find_if(redactions.edits.begin(),redactions.edits.end(),
                    [&](const auto& edit){return edit.end>prefix.history.end;});
                const bool masked_suffix=suffixEdit!=redactions.edits.end();
                if (masked_suffix) prefix.shield.rewind(suffixEdit->checkpoint);
                auto schema=prepare_tools(prefix,body,scanner,redactions,n);
                policy(prefix,body,session,scanner,n,std::move(schema));
                if (masked_suffix) {
                    prefix.settings.clear();
                }
                else if (settings.size()<1024) prefix.settings.clear();
                else if (!scanner.reused_settings()) prefix.settings=settings;
                result+=prefix.rewritten;
            }
            if(options.mask_secrets) n.masked=std::move(redactions.counts);
            auto append=[&](size_t to) {redactions.append(result,body,offset,to);};
            const auto& questions=scanner.user_messages();
            auto question=questions.begin();
            // A tool_result and a question can share one Anthropic message.
            // Do not search output from tools that first appear in this POST.
            std::optional<recall::Sources> earlier;
            if (!questions.empty() && !prefix.raw.empty() && !fields.empty())
                earlier=prefix.sources;
            // Merge annotations and replacements in source byte order. Only
            // a newly appended final question can make a new recall decision.
            auto annotateBefore=[&](size_t until) {
                if (options.no_recall || !scanner.complete() || prefix.history.ambiguous) return;
                while (question!=questions.end() && question->content.end<=until) {
                    const auto& q=*question++;
                    if (prefix.sources.empty() || q.content.end<=offset || prefix.session.empty()) continue;
                    const bool newest=!prefix.raw.empty() && q.item_end==prefix.history.end &&
                        q.content.start>=prefix.raw.size();
                    if (offset<q.content.start) append(q.content.start);
                    auto note=recall_cache.annotate(store,options.persist,scope+prefix.context+prefix.session,
                        earlier?*earlier:prefix.sources,q,body,prefix.history.array_open,route.find("/responses")!=string::npos,
                        scanner.prompt(),offset>q.content.start?prefix.rewritten:result,newest,
                        [&](string_view s){return !echoesCredential(s,auth) && !sensitive(s);});
                    if (note.wire.empty()) continue;
                    append(q.content.end-1);
                    result+=note.wire;
                    if (newest) {
                        n.recalled_bytes=note.bytes;
                        n.recalled_blobs=note.count;
                    }
                }
            };
            for (const auto& field:fields) {
                annotateBefore(field.begin);
                const auto& raw=field.raw;
                ++n.outputs;
                n.raw+=raw.size();
                string reduced=replacement(field,scanner,auth,prefix,n);
                if (reduced.empty()) {n.sent+=raw.size();continue;}
                n.sent+=reduced.size();
                ++n.replaced;
                append(field.begin);
                result+=Json(std::move(reduced)).dump();
                offset=field.end;
            }
            annotateBefore(body.size());
            append(body.size());
            if (scanner.complete()) {
                auto edit=n.held?Insertion{}:instruction(route,body,prefix.history,n.shaper);
                const auto length=redactions.translated(body.size());
                const auto suffix=length-redactions.translated(prefix.history.end);
                if (edit.offset>=prefix.history.end) edit.offset=result.size()-(length-redactions.translated(edit.offset));
                else if(edit.offset<prefix.raw.size()) edit.offset=prefix.instruction_offset;
                else prefix.instruction_offset=edit.offset=redactions.translated(edit.offset);
                save(std::move(prefix),body,result,n,suffix);
                if(!edit.bytes.empty()) result.insert(edit.offset,edit.bytes);
            }
            finish=[this,n,us=elapsed()](const ProxyMetrics& m) { report(n,us,m); };
            return result;
        } catch (...) {
            ProxyMetrics failure;
            failure.ok=false;
            report(n,elapsed(),failure);
            // Do not forward a different prefix on a storage or parser error.
            throw;
        }
    }
};
} // namespace
} // namespace vif::proxy

int vif::proxy_cli(int argc,char** argv) {
    using namespace proxy;
    Options opt;
    const char* ttl=std::getenv("VIF_BLOB_TTL_HOURS");
    if (auto env=std::getenv("VIF_NO_BLOBS")) opt.no_blobs=string_view(env)=="1";
    if (auto env=std::getenv("VIF_NO_RECALL")) opt.no_recall=string_view(env)=="1";
    if (auto env=std::getenv("VIF_MASK_SECRETS")) opt.mask_secrets=string_view(env)=="1";
    if(auto env=std::getenv("VIF_COMPACT_TOOLS")) opt.compact_tools=string_view(env)=="1";
    if(auto env=std::getenv("VIF_STABILIZE_TOOLS")) opt.stabilize_tools=string_view(env)=="1";
    if(auto env=std::getenv("VIF_OUTPUT_SHAPER");env && *env) opt.shaper=env;
    std::set<string> seen;
    for (int i=2;i<argc;++i) {
        string flag=argv[i];
        if (flag=="--help" || flag=="-h") {
            std::cout<<"vif proxy [--listen 127.0.0.1:8787] [--upstream https://api.openai.com]\n"
                         "          [--blob-dir DIR] [--blob-budget BYTES] [--min-bytes 2048] [--max-bytes 3072] [--log PATH]\n"
                         "          [--blob-ttl-hours N] [--no-blobs] [--no-recall] [--mask-secrets]\n"
                         "          [--compact-tools] [--stabilize-tools]\n"
                         "          [--output-shaper off|terse|concise] [--output-holdout 0..1] [--drain-ms N]\n"
                         "Adaptive minimum 2 KiB, 16 KiB for source reads, diffs and curated Vif commands. --min-bytes overrides it.\n"
                         "Target 3 KiB, up to 8 KiB for traceback and small MCP evidence. --max-bytes sets a fixed summary ceiling.\n"
                         "Exact repeats and JSON whitespace folding start at 512 B independently of the sampling minimum.\n"
                         "Loopback only. Point an SDK at this listener and select its trusted provider with --upstream.\n"
                         "Full tool results are private local files (default ~/.cache/vif/proxy, 64 MiB LRU).\n"
                         "--blob-ttl-hours (VIF_BLOB_TTL_HOURS) defaults to 24, 0 disables expiry.\n"
                         "--drain-ms (0..60000) waits up to 5000 ms by default for in-flight responses on SIGTERM or SIGINT.\n"
                         "--no-blobs (VIF_NO_BLOBS=1) keeps results and summaries in memory only.\n"
                         "--no-recall (VIF_NO_RECALL=1) disables automatic excerpts in follow-up questions.\n"
                         "--mask-secrets (VIF_MASK_SECRETS=1) masks recognized credentials in request text before storage and forwarding.\n"
                         "--stabilize-tools (VIF_STABILIZE_TOOLS=1) sorts tools by name.\n"
                         "--compact-tools (VIF_COMPACT_TOOLS=1) shortens tool and schema descriptions.\n"
                         "Use a dedicated --blob-dir to also persist summaries. Only use with non-sensitive tool output.\n"
                         "VIF_LOG or --log enables aggregate metadata. No prompt or HTTP headers are logged.\n";
            return 0;
        }
        if (!seen.insert(flag).second) throw std::invalid_argument("Duplicate proxy option");
        if (flag=="--no-blobs") {opt.no_blobs=true;continue;}
        if (flag=="--no-recall") {opt.no_recall=true;continue;}
        if (flag=="--mask-secrets") {opt.mask_secrets=true;continue;}
        if (flag=="--stabilize-tools") {opt.stabilize_tools=true;continue;}
        if (flag=="--compact-tools") {opt.compact_tools=true;continue;}
        if (++i>=argc || !*argv[i]) throw std::invalid_argument("Expected vif proxy options with values");
        if (flag=="--listen") opt.listen=argv[i];
        else if (flag=="--upstream") opt.upstream=argv[i];
        else if (flag=="--min-bytes") {opt.min=number(argv[i],1,32*1024*1024);opt.fixed_min=true;}
        else if (flag=="--max-bytes") {opt.max=number(argv[i],256,1024*1024);opt.fixed_max=true;}
        else if (flag=="--blob-budget") opt.budget=number(argv[i],1024,1024ull*1024*1024);
        else if (flag=="--blob-dir") {opt.blobs=argv[i];opt.persist=true;}
        else if (flag=="--blob-ttl-hours") ttl=argv[i];
        else if (flag=="--drain-ms") opt.drain_ms=number(argv[i],0,60000,"drain duration in milliseconds");
        else if (flag=="--log") opt.log=argv[i];
        else if (flag=="--output-shaper") opt.shaper=argv[i];
        else if (flag=="--output-holdout") {
            char* end=nullptr;
            opt.holdout=std::strtod(argv[i],&end);
            if (*end || end==argv[i] || !std::isfinite(opt.holdout) || opt.holdout<0 || opt.holdout>1)
                throw std::invalid_argument("Expected --output-holdout between 0 and 1");
        }
        else throw std::invalid_argument("Unexpected proxy option. See vif proxy --help");
    }
    if(opt.shaper!="off" && opt.shaper!="terse" && opt.shaper!="concise")
        throw std::invalid_argument("Expected --output-shaper off, terse or concise");
    if (ttl && *ttl) opt.ttl=std::chrono::hours(number(ttl,0,1000000,"blob TTL in hours"));
    if (opt.no_blobs) {opt.persist=false;opt.no_recall=true;}
    else if (!opt.persist) {
        if (const char* dir=std::getenv("VIF_BLOB_DIR");dir && *dir) opt.blobs=dir;
    }
    if (!opt.no_blobs && opt.blobs.empty()) {
        const char* home=std::getenv("HOME");
        if (!home || !*home) throw std::invalid_argument("Set HOME or pass --blob-dir");
        opt.blobs=string(home)+"/.cache/vif/proxy";
    }
    try {
        Transformer transform(opt);
        while(!opt.upstream.empty() && opt.upstream.back()=='/') opt.upstream.pop_back();
        const auto health=Json{{"ok",true},{"service","vif-proxy"},{"version",VIF_VERSION},{"build_id",VIF_BUILD_ID},
                               {"upstream_sha256",digest(opt.upstream)},{"output_shaper",opt.shaper},
                               {"output_holdout",opt.holdout},{"recall",!opt.no_recall},
                               {"blob_ttl_hours",opt.ttl.count()},{"no_blobs",opt.no_blobs},
                               {"mask_secrets",opt.mask_secrets},{"compact_tools",opt.compact_tools},
                               {"stabilize_tools",opt.stabilize_tools}};
        std::function<void()> sweep;
        if (!opt.no_blobs && opt.ttl.count()) sweep=[&]{transform.sweep();};
        if (opt.log && *opt.log && opt.log!=std::getenv("VIF_LOG"))
            setenv("VIF_LOG",opt.log,1);
        reports::watch_fatal_signals(reports::Component::proxy);
        return serve_proxy(opt.listen,opt.upstream,std::ref(transform),health,opt.drain_ms,sweep,argv);
    } catch (const std::filesystem::filesystem_error&) {
        throw std::runtime_error("Cannot access the proxy blob directory");
    }
}
