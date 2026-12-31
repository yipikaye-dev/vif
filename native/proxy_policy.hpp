#pragma once
#include <cstring>
#include "proxy_store.hpp"
#include "tool_output.hpp"
#include "../vif.hpp"

namespace vif::proxy {
// Keep the same assignment when a session moves between a header and a
// JSON string or conversation object. Ignore empty or malformed IDs.
inline string conversation(const History& h,string_view body,const string& header) {
    if(!header.empty()) return digest(header);
    // A shared prompt_cache_key must never override an actual conversation ID.
    for(auto field:{h.session,h.conversation_id,h.cache_key}) {
        auto raw=field.in(body);
        if(raw.empty() || raw.size()>8192) continue;
        const auto value=Json::parse(raw,nullptr,false);
        const auto& id=value.contains("id")?value["id"]:value;
        if(id.is_string() && !id.get_ref<const string&>().empty())
            return digest(id.get_ref<const string&>());
    }
    if(!h.first_message_end) return {};
    // Long project preambles can be identical across unrelated sessions.
    // Namespace the complete opening message separately from explicit IDs.
    const auto from=h.leading_end?h.leading_end:h.array_open;
    return "opening:"+digest(body.substr(from,h.first_message_end-from));
}

inline bool holdout(double fraction,const string& key) {
    if(fraction<=0) return false;
    if(fraction>=1) return true;
    const auto bucket=std::stoul(digest(key).substr(0,8),nullptr,16);
    return bucket<4294967296.0*fraction;
}

// Apply after saving the unshaped checkpoint. The only edit is an insertion
// at an instruction boundary. No re-serialization of user or tool messages.
struct Insertion {
    size_t offset=0;
    string bytes;
};
inline Insertion instruction(const string& route,string_view body,const History& h,const string& mode) {
    if(mode=="off" || h.ambiguous) return {};
    const string note=mode=="terse"?
        "Be terse. Give only the answer and essential evidence.":
        "Be concise. Lead with the result and omit unnecessary repetition.";
    const bool anthropic=route=="/v1/messages";
    const bool chat=route.find("/chat/completions")!=string::npos;
    const Span span=!anthropic && h.leading_end?h.last_instruction:h.policy;
    auto value=span.in(body);
    if(!value.empty()) {
        if(value.front()=='"' && value.back()=='"')
            return {span.end-1,"\\n"+note};
        if(value.front()=='[' && value.back()==']') {
            bool empty=value.find_first_not_of(" \t\r\n",1)==value.size()-1;
            string type=chat || anthropic?"text":"input_text";
            return {span.end-1,string(empty?"":",")+"{\"type\":\""+type+"\",\"text\":\""+note+"\"}"};
        }
        return {};
    }
    if(h.has_policy || h.leading_end) return {};
    if(chat) {
        if(!h.array_open) return {};
        bool empty=body[body.find_first_not_of(" \t\r\n",h.array_open)]==']';
        return {h.array_open,"{\"role\":\"system\",\"content\":\""+note+"\"}"+(empty?"":",")};
    }
    const auto start=body.find_first_not_of(" \t\r\n");
    if(start==string_view::npos || body[start]!='{') return {};
    const bool empty=body[body.find_first_not_of(" \t\r\n",start+1)]=='}';
    return {start+1,string(anthropic?"\"system\":\"":"\"instructions\":\"")+note+"\""+(empty?"":",")};
}

struct Drift {
    string reason;
    size_t offset=0;
};
inline size_t different(string_view a,string_view b) {
    const auto n=std::min(a.size(),b.size());
    size_t pos=0;
    while(pos+1024<=n && !std::memcmp(a.data()+pos,b.data()+pos,1024)) pos+=1024;
    while(pos<n && a[pos]==b[pos]) ++pos;
    return pos;
}
inline Drift classify(string_view before,string_view after,const History& h) {
    const size_t pos=different(before,after);
    if(pos>=before.size()) return {};
    auto near=before.substr(pos>72?pos-72:0,std::min<size_t>(pos,72));
    for(auto key:{"\"timestamp\"","\"request_id\"","\"nonce\"","\"current_time\"","\"created_at\"","\"trace_id\"","\"x-request-id\""}) {
        auto k=near.rfind(key);
        if(k!=string_view::npos && near.find_first_of(",}]",k)==string_view::npos)
            return {"volatile_prefix_token",pos};
    }
    if(h.tools.contains(pos)) return {"tools_changed",pos};
    if(h.policy.contains(pos) || (h.leading_end && pos>=h.array_open && pos<h.leading_end))
        return {"system_prompt_changed",pos};
    return {"early_message_mutated",pos};
}
} // namespace vif::proxy
