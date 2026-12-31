#pragma once
#include <yajl/yajl_parse.h>
#include <algorithm>
#include <functional>
#include <memory>
#include <map>
#include <string>
#include <string_view>
#include <vector>

namespace vif::proxy {
using std::string;
using std::string_view;

// Capture only the JSON string spans of confirmed tool results. A new
// request can reorder role/content/id fields, so commit a candidate only
// after its enclosing object closes. Never serialize the rest of the body.
struct Output {
    size_t begin, end;
    string id,raw;
};
struct Invocation {
    string name, arguments;
};
// Only checkpoint at a complete top-level history object, never at a byte
// found by searching the JSON text. Keep user/call context for future results.
struct Span {
    size_t start=0,end=0;
    bool contains(size_t pos) const {return pos>=start && pos<end;}
    string_view in(string_view body) const {return end>start && end<=body.size()?body.substr(start,end-start):string_view{};}
};
struct History {
    Span policy,tools,session,conversation_id,cache_key,last_instruction;
    size_t array_open=0,leading_end=0,first_message_end=0;
    bool has_policy=false,ambiguous=false;

    std::map<string,Invocation> invocations;
    string user_text;
    size_t end=0, candidates=0;
    unsigned root_keys=0;
};

// Only real user text can receive an annotation. Tool results can also have
// role=user (Anthropic), so role alone is insufficient.
struct Question {
    Span content;
    size_t item_end;
};

class Scanner {
    enum Shape { other, root, items, item, results, result, parts, part, calls, call, function, args };
    enum Key { none, input, messages, type, role, call_id, tool_call_id, tool_use_id, output, content, text,
               name_key, arguments, id_key, tool_calls, function_key };
    struct Frame {
        Shape shape;
        Key key = none;
        unsigned seen = 0;
        bool tool = false, user = false, is_text = false, invoke = false;
        string id, prompt, invocation_id;
        Invocation invocation;
        size_t start=0;
        bool instruction=false;
        Span message_content;
        enum RootField { unknown, policy, tools, session, conversation_id, cache_key } root_field=unknown;
        std::vector<Output> fields;
        void append(string_view s) {
            if (s.empty()) return;
            if (!prompt.empty()) prompt+=' ';
            prompt+=s.substr(s.size()>4096?s.size()-4096:0);
            if (prompt.size()>4096) prompt.erase(0,prompt.size()-4096);
        }
        explicit Frame(Shape s):shape(s) {}
    };
    string_view body;
    bool responses, anthropic;
    yajl_handle parser = nullptr;
    std::vector<Frame> stack;
    std::vector<Output> found;
    std::vector<Question> questions;
    History& history;
    size_t offset=0;
    bool exhausted=false, valid=false;
    string_view settings;
    size_t reused=0,reused_offset=0;
    size_t last_sanitized=0;
    string field_name;
    size_t position() const {return offset+yajl_get_bytes_consumed(parser);}

    static Key key(string_view name) {
        constexpr string_view names[] = {"input","messages","type","role","call_id","tool_call_id",
                                         "tool_use_id","output","content","text","name","arguments",
                                         "id","tool_calls","function"};
        for (unsigned i=0;i<sizeof(names)/sizeof(*names);++i)
            if (name==names[i]) return Key(i+1);
        return none;
    }
    int field(string_view name) {
        Frame& p=stack.back();
        if (p.shape==other || p.shape==args) return 1;
        if (p.shape==root) {
            p.root_field=Frame::unknown;
            if ((responses && name=="instructions") || (anthropic && name=="system")) {
                if (history.has_policy) history.ambiguous=true;
                history.has_policy=true;
                p.root_field=Frame::policy;
            } else if (name=="tools") p.root_field=Frame::tools;
            else if (name=="session_id") p.root_field=Frame::session;
            else if (name=="conversation") p.root_field=Frame::conversation_id;
            else if (name=="prompt_cache_key") p.root_field=Frame::cache_key;
            p.start=position();
        }
        p.key=key(name);
        if (p.shape==item && p.key==content) p.start=position();
        if (p.key==none) return 1;
        const auto bit=1u<<p.key;
        if (p.seen & bit) return 0; // Ambiguous metadata. Leave the entire request alone.
        p.seen|=bit;
        return 1;
    }
    int enter(bool array) {
        if (stack.size()>=96) { exhausted=true; return 0; }
        field_name.clear();
        Shape s=other;
        if (stack.empty()) {
            if (array) return 0;
            s=root;
        } else {
            const Frame& p=stack.back();
            if (array) {
                if (p.shape==root && p.key==(responses?input:messages)) s=items;
                if (p.shape==item && (p.key==content || (responses && p.key==output))) s=anthropic?results:parts;
                if (p.shape==item && p.key==tool_calls && !responses && !anthropic) s=calls;
                if (p.shape==result && p.key==content) s=parts;
            } else {
                if (p.shape==items) s=item;
                if (p.shape==results) s=result;
                if (p.shape==parts) s=part;
                if (p.shape==calls) s=call;
                if (p.shape==call && p.key==function_key) s=function;
                if ((p.shape==result && p.key==input) || (p.key==arguments && (p.shape==item || p.shape==function))) s=args;
            }
        }
        if (s==items) {
            if (!history.end) history.array_open=position();
            stack.back().seen|=history.root_keys;
            history.root_keys=stack.back().seen;
        }
        stack.emplace_back(s);
        if (s==args || (s==other && stack.size()==2))
            stack.back().start=position()-1;
        return 1;
    }
    // The map key callback ends just before the colon. Keep byte spans,
    // not decoded copies of policy text, schemas or session identifiers.
    void span(Frame& p) {
        if (p.shape!=root && !(p.shape==item && p.key==content)) return;
        size_t start=body.find_first_not_of(": \t\r\n",p.start);
        if(start>=position()) return;
        Span value{start,position()};
        if(p.shape==item) p.message_content=value;
        else if(p.root_field==Frame::policy) history.policy=value;
        else if(p.root_field==Frame::tools) history.tools=value;
        else if(p.root_field==Frame::session) history.session=value;
        else if(p.root_field==Frame::conversation_id) history.conversation_id=value;
        else if(p.root_field==Frame::cache_key) history.cache_key=value;
    }
    int value(string_view v) {
        if (stack.empty()) return 0;
        auto& p=stack.back();
        span(p);
        if (p.shape!=item && p.shape!=result && p.shape!=part && p.shape!=call && p.shape!=function) return 1;
        if (p.key==name_key) {p.invocation.name=v.substr(0,256);return 1;}
        if (p.key==arguments) {p.invocation.arguments=v.substr(0,8192);return 1;}
        if ((p.shape==call || p.shape==result) && p.key==id_key) {
            if (v.size()<=512) p.invocation_id=v;
            return 1;
        }
        if (p.key==type) {
            if (p.shape==part || p.shape==result) p.is_text=v==(responses?"input_text":"text");
            if (p.shape==result) {p.tool=v=="tool_result";p.invoke=v=="tool_use";}
            if (p.shape==item && responses) {p.tool=v=="function_call_output";p.invoke=v=="function_call";}
        } else if (p.key==role && p.shape==item) {
            p.user=v=="user";
            p.instruction=v=="system" || v=="developer";
            if (!responses && !anthropic) p.tool=v=="tool";
        } else if ((p.shape==result && p.key==tool_use_id) ||
                   (p.shape==item && p.key==(responses?call_id:tool_call_id))) {
            if (v.size()<=512) p.id=v;
        } else if ((p.shape==item && p.key==content && (responses||anthropic)) || (p.shape==result && p.key==text)) {
            p.append(v);
        } else if ((p.shape==part && p.key==text) || (p.shape==result && p.key==content) ||
                   (p.shape==item && !anthropic && p.key==(responses?output:content))) {
            if (++history.candidates>16384) { exhausted=true; return 0; }
            // YAJL reports the byte just past the closing quote. Its decoded
            // length alone cannot locate the start of an escaped string.
            const auto end=position();
            if (end<2 || end>body.size() || body[end-1]!='"') return 0;
            auto begin=end-1;
            while (begin) {
                if (body[--begin]!='"') continue;
                auto slash=begin;
                while (slash && body[slash-1]=='\\') --slash;
                if (!((begin-slash)%2)) break;
            }
            if (body[begin]!='"') return 0;
            // The SAX callback already decoded the value. Its storage is
            // transient, so own it until the enclosing item is classified.
            p.fields.push_back({begin,end,{},string(v)});
        }
        return 1;
    }
    int leave() {
        auto f=std::move(stack.back());
        stack.pop_back();
        if (!stack.empty()) span(stack.back());
        if (f.shape==item && position()>history.end) {
            if (!history.first_message_end) {
                if (f.instruction) {
                    history.last_instruction=f.message_content;
                    history.leading_end=position();
                } else history.first_message_end=position();
            }
            history.end=position();
        }
        if (f.shape==other && f.start && stack.size()==1 && history.end) {
            auto block=body.substr(f.start,position()-f.start);
            if (block.size()>settings.size() && block.size()<=2*1024*1024)
                settings=block;
        }
        if (f.shape==args) {
            const auto end=position();
            // Never hand raw nested arguments to the intent scorer when a
            // secret was found in the object. The tool name remains usable.
            if (f.start>=last_sanitized && f.start<end && end<=body.size())
                stack.back().invocation.arguments=body.substr(f.start,std::min<size_t>(end-f.start,8192));
        }
        if (f.shape==function) stack.back().invocation=std::move(f.invocation);
        if (f.shape==call || (f.shape==result && f.invoke)) f.id=std::move(f.invocation_id);
        if ((f.shape==call || f.invoke) && !f.id.empty() && !f.invocation.name.empty() && history.invocations.size()<16384)
            history.invocations.try_emplace(f.id,std::move(f.invocation));
        // User text and tool outputs can share an Anthropic message. Never
        // promote tool contents (or assistant text) to a new user question.
        if (f.shape==result && f.is_text) stack.back().append(f.prompt);
        if (f.shape==part && f.is_text && stack.back().key==none && stack.size()>=2 &&
            stack[stack.size()-2].shape==item && stack[stack.size()-2].key==content) {
            for (auto& out:f.fields) stack.back().append(out.raw);
            if (responses) return 1;
        }
        if (f.shape==results || f.shape==parts) stack.back().append(f.prompt);
        if (f.shape==item && f.user) {
            if (!responses && !anthropic && !f.fields.empty() && f.prompt.empty()) f.append(f.fields[0].raw);
            if (!f.prompt.empty()) {
                history.user_text=std::move(f.prompt);
                if (!f.tool && f.message_content.end && questions.size()<4096)
                    questions.push_back({f.message_content,position()});
            }
        }
        if (f.fields.empty()) return 1;
        if (f.shape==part && !f.is_text) return 1;
        if ((f.shape==item && !anthropic) || f.shape==result) {
            if (!f.tool || f.id.empty()) return 1;
            for (auto& out:f.fields) out.id=f.id;
        }
        if (f.shape==item && anthropic && !f.user) return 1;
        auto& dest=f.shape==item?found:stack.back().fields;
        for (auto& out:f.fields) dest.push_back(std::move(out));
        return 1;
    }
    static Scanner& self(void* p) {return *static_cast<Scanner*>(p);}
    int decoded(string_view v,bool name) {
        if (!sanitize) return name?field(v):value(v);
        // Observe decoded strings, including escaped keys and nested tool
        // arguments, in the same SAX pass as compression. Cached history and
        // validated unmodified settings never need to be scanned again.
        auto safe=sanitize(v,name?string_view{}:field_name,position());
        if (!safe.empty()) {last_sanitized=position();v=safe;}
        if (name) {
            field_name=v.substr(0,96);
            return field(v);
        }
        field_name.clear();
        return value(v);
    }
public:
    std::function<string(string_view,string_view,size_t)> sanitize;
    const Invocation* invocation(const string& id) const {
        auto i=history.invocations.find(id);
        return i==history.invocations.end()?nullptr:&i->second;
    }
    string_view prompt() const {return history.user_text;}
    const std::vector<Question>& user_messages() const {return questions;}
    bool complete() const {return valid;}
    Scanner(string_view path,string_view data,History& context):body(data),responses(path=="/v1/responses" || path=="/api/v1/responses"),
        anthropic(path=="/v1/messages"),history(context) {}
    string_view trailing_settings() const {return settings;}
    size_t reused_bytes() const {return reused;}
    bool reused_settings() const {
        return reused && settings.size()==reused+2 && settings.data()==body.data()+reused_offset;
    }
    std::vector<Output> scan(string_view previous) {
        static const yajl_callbacks callbacks = {
            nullptr,nullptr,nullptr,nullptr,
            [](void*,const char*,size_t){return 1;}, // no numeric conversion
            [](void* p,const unsigned char* v,size_t n){return self(p).decoded({reinterpret_cast<const char*>(v),n},false);},
            [](void* p){return self(p).enter(false);},
            [](void* p,const unsigned char* v,size_t n){return self(p).decoded({reinterpret_cast<const char*>(v),n},true);},
            [](void* p){return self(p).leave();},
            [](void* p){return self(p).enter(true);},
            [](void* p){return self(p).leave();}
        };
        std::unique_ptr<yajl_handle_t,decltype(&yajl_free)> handle(yajl_alloc(&callbacks,nullptr,this),yajl_free);
        parser=handle.get();
        if (!parser) throw std::bad_alloc();
        auto parse=[&](string_view s) {
            return yajl_parse(parser,reinterpret_cast<const unsigned char*>(s.data()),s.size());
        };
        if (history.end) {
            // Fields serialized after the array are scanned anew.
            if (history.policy.start>=history.end) {history.policy={};history.has_policy=false;}
            if (history.tools.start>=history.end) history.tools={};
            if (history.session.start>=history.end) history.session={};
            if (history.conversation_id.start>=history.end) history.conversation_id={};
            if (history.cache_key.start>=history.end) history.cache_key={};
            // Recreate YAJL's root/array/delimiter state with an empty item.
            // YAJL's consumed offset is relative to the current input chunk.
            // The original root key mask still guards duplicate input fields.
            const string_view seed=responses?R"({"input":[{})":R"({"messages":[{})";
            if (history.end<seed.size()) return {};
            offset=history.end-seed.size();
            if (parse(seed)!=yajl_status_ok) return {};
            offset+=seed.size();
        }
        // A large top-level array (usually tools) can stay identical while
        // neighboring metadata changes. Check the full bytes AND let YAJL
        // establish the opener's role before skipping the validated interior.
        // Never skip a match inside a string, nested value or history item.
        if (!previous.empty()) {
            const auto pos=body.find(previous.substr(0,64),offset);
            if (pos!=string_view::npos && body.substr(pos,previous.size())==previous) {
                if (parse(body.substr(offset,pos+1-offset))!=yajl_status_ok) {
                    if (exhausted) throw 413;
                    return {};
                }
                offset=pos+1;
                if (stack.size()==2 && stack.back().shape==other && stack.back().start==pos) {
                    reused_offset=pos;
                    reused=previous.size()-2;
                    offset+=reused;
                }
            }
        }
        auto status=parse(body.substr(offset));
        // Never silently restore a raw prefix because a later turn grew.
        if (exhausted) throw 413;
        if (status!=yajl_status_ok || yajl_complete_parse(parser)!=yajl_status_ok || !stack.empty()) return {};
        valid=true;
        return std::move(found);
    }
};
} // namespace vif::proxy
