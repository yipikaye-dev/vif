#include "native/prune.hpp"
#include "native/proxy_recall.hpp"
#include "native/resident.hpp"
#include <iostream>
#include <stdexcept>

using namespace std;
using vif::Json;
using vif::prune_output;

// Assertions stay active in Release builds.
static void require(bool ok, const char* reason) {
    if (!ok) throw runtime_error(reason);
}
static string prune(const string& raw, size_t limit, const vector<string>& words = {}) {
    auto text = prune_output(raw, limit, words);
    require(text.size() <= limit, "byte budget exceeded");
    require(vif::local::text_file(text), "invalid UTF-8");
    require(text == prune_output(raw, limit, words), "nondeterministic output");
    return text;
}

static void recall_terms() {
    using namespace vif::proxy::recall;
    const string raw="hidden\nbefore\nprocessQueue(code=E5144)\nafter\nhidden";
    auto words=terms("Please explain processQueue, E5144 or src/queue.ts.");
    require(words.size()==3 && words[0].text=="processQueue" && words[1].text=="E5144" &&
            words[2].text=="src/queue.ts","recall preserves case and path");
    auto status=terms("Check HTTP 429");
    require(status.size()==1 && status[0].http && status[0].find("line 429")==string::npos &&
            status[0].find("HTTP/2 429")==7,"recall distinguishes HTTP status from numbers");
    auto hit=window("key",raw,raw.find("processQueue"),12);
    require(raw.substr(hit.start,hit.length)=="before\nprocessQueue(code=E5144)\nafter","one line of context");
    Source index("key",raw);
    for(size_t i=0;i+5<=raw.size();++i)
        require(index.possible(string_view(raw).substr(i,5)),"recall fingerprint false negative");
    require(!index.possible("unrelated_method"),"recall fingerprint missed a cheap rejection");
}

static void mcp_poll() {
    Json marker = {{"id", "tool-12"}, {"turnId", "turn-2"}, {"status", "running"}};
    Json msg = {{"id", "msg-3"}, {"text", "Check the worker. " + string(1000, 'x')}};
    Json turn = {{"id", "turn-2"}, {"latestAssistantMessage", msg}, {"latestToolMarker", marker}};
    Json poll = {{"thread", {{"id", "worker"}}}, {"latestTurn", turn}, {"latestToolMarker", marker},
                 {"latestAssistantMessage", msg}, {"latestAssistantMessageId", "msg-3"}, {"changed", false},
                 {"revision", 0}, {"nextCursor", "cursor"}, {"schemaVersion", 1}};
    auto raw = poll.dump();
    auto compact = prune_output(raw, raw.size() - 130, {}, true);
    require(raw.size() >= 2048 && compact.size() < raw.size()*3/5, "fold duplicate MCP wrappers");
    auto result = Json::parse(compact);
    require(result.at("latestTurn") == turn && !result.contains("latestToolMarker") &&
                !result.contains("latestAssistantMessage") && !result.contains("latestAssistantMessageId") &&
                result.at("changed") == false && result.at("revision") == 0 && result.at("nextCursor") == "cursor",
            "preserve all poll evidence");
    poll["latestToolMarker"]["status"] = "failed";
    poll["latestToolMarker"]["error"] = "test failed";
    poll["latestAssistantMessageId"] = "different-id";
    poll["first"] = {{"nextCursor", "cursor"}, {"schemaVersion", 4}};
    poll["second"] = {{"nextCursor", "different"}, {"schemaVersion", 1}};
    result = Json::parse(prune_output(poll.dump(), raw.size() - 130, {}, true));
    require(result.at("latestToolMarker").at("error") == "test failed" &&
                result.at("latestToolMarker").at("status") == "failed" &&
                result.at("latestAssistantMessageId") == "different-id",
            "do not equate stale marker status or mismatched IDs");
    require(!result.at("first").contains("nextCursor") && result.at("first").at("schemaVersion") == 4 &&
                result.at("second") == poll.at("second"),
            "preserve independent cursors and unrelated schema versions");
}

static void relevance() {
    Json list = {{"threads", Json::array()}, {"nextCursor", "PAGE_TWO"}};
    for (int i = 0; i < 30; ++i)
        list["threads"].push_back({{"id", "thread-" + to_string(i)},
                                   {"title", i == 14   ? "Orchard-Node"
                                             : i == 25 ? "Orchard-Node tests"
                                                       : "Other thread"},
                                   {"summary", string(390, 'X')},
                                   {"unknown", nullptr},
                                   {"activeFlags", Json::array()},
                                   {"next_cursor", "IGNORE_INSIDE"}});
    auto selected = prune(list.dump(), 7900, {"orchard-node"});
    require(Json::accept(selected) && selected.find("PAGE_TWO") != string::npos &&
                selected.find("IGNORE_INSIDE") == string::npos && selected.find("activeFlags") == string::npos &&
                selected.find("unknown") == string::npos && selected.find("Orchard-Node") != string::npos,
            "thread filtering and pagination");
    for (const auto& i : {0, 14, 25, 28, 29})
        require(selected.find("\"thread-" + to_string(i) + "\"") != string::npos, "head, target and tail");
    auto compact = prune(R"({ "items": [ { "value": 0, "ok": false, "note": null, "summary": [] } ],
                              "next_cursor": "keep" })",
                         128);
    auto parsed = Json::parse(compact);
    require(parsed.at("items").at(0) == Json({{"value", 0}, {"ok", false}}) && parsed.at("next_cursor") == "keep",
            "preserve zeros and flags");
    Json items = Json::array();
    for (int i = 0; i < 30; ++i) {
        items.push_back({{"type", "reasoning"}, {"summary", Json::array()}, {"id", "EMPTY_STUB"}});
        items.push_back({{"type", "commandExecution"},
                         {"command", "task-" + to_string(i)},
                         {"output", string(305, 'x') + (i == 12 ? "middle_symbol" : "") + string(95, 'x')}});
    }
    items.push_back({{"type", "agentMessage"}, {"phase", "final_answer"}, {"text", "Target answer here"}});
    Json thread = {{"turns", Json::array({Json{{"id", "thread-id"}, {"items", items}}})}};
    auto packet = prune(thread.dump(), 2800, {"middle_symbol"});
    require(Json::accept(packet) && packet.find("final_answer") != string::npos &&
                packet.find("Target answer here") != string::npos && packet.find("EMPTY_STUB") == string::npos &&
                packet.find("middle_symbol") != string::npos && packet.find("task-29") != string::npos,
            "priority across nested turns");
    Json content = {{"content", Json::array({Json{{"type", "text"}, {"text", list.dump()}}})}};
    auto wrapped = prune(content.dump(), 4000, {"orchard-node"});
    require(Json::accept(wrapped) && wrapped.find("Orchard-Node") != string::npos &&
                wrapped.find("thread-29") != string::npos,
            "MCP text carries nested JSON");
    auto text = Json::parse(wrapped).at("content").at(0).at("text");
    require(text.is_string() && Json::parse(text.get<string>()).at("nextCursor") == "PAGE_TWO",
            "preserve MCP text type and wrapped pagination");
    Json dump = {{"rows", Json::array()}};
    for (int i = 0; i < 22; ++i)
        dump["rows"].push_back({{"id", i}, {"body", string(140, 'X')}, {"details", nullptr}});
    dump["rows"][8]["error"] = "missing_permission";
    auto rows = prune(dump.dump(), dump.dump().size() - 160);
    require(Json::accept(rows) && rows.find("missing_permission") != string::npos &&
                rows.size() < dump.dump().size() / 2,
            "compact noisy 2-8 KiB input and preserve middle error");

    string log = "BEGIN\n";
    for (int i = 0; i < 400; ++i)
        log += "line " + to_string(i) + (i == 204 ? " SearchMe" : i == 251 ? " ERROR broken" : " normal") + "\n";
    auto result = prune(log + "FINISHED", 300, {"searchme"});
    for (auto signal : {"BEGIN", "SearchMe", "line 203", "line 205", "ERROR broken", "FINISHED"})
        require(result.find(signal) != string::npos, "query, context, error and endpoints");
    auto longline = prune(string(5000, 'x') + "📦SearchMe" + string(5000, 'y'), 200, {"searchme"});
    require(longline.find("SearchMe") != string::npos, "single line query centered snippet");
}

// A failed command can produce useful data before a stack trace. Never let
// Codex's non-zero exit metadata turn that data into passing-test noise.
static void traces() {
    string rows = "Chunk ID: a\nWall time: 0.5 seconds\nProcess exited with code 1\nOutput:\n";
    for (int i = 0; i < 79; ++i) rows += "row_" + to_string(i) + " " + string(70, '.') + "\n";
    auto check = [&](string start, string local, auto library, string error) {
        string raw = rows + start;
        for (int i = 0; i < 48; ++i) {
            if (i == 24) raw += local;
            raw += library(i);
        }
        if (start.find(error) == string::npos) raw += error;
        auto out = prune(raw, 8000);
        require(out.find(rows) == 0, "fold stack before clipping stdout");
        require(out.find(local) != string::npos && out.find(error) != string::npos, "preserve user frame and error");
        require(out.find(library(0)) != string::npos && out.find(library(47)) != string::npos, "stack endpoints");
        require(out.find(library(10)) == string::npos && out.find(library(33)) == string::npos, "fold library frames");
        require(out.find("library frames") != string::npos, "label folded frames");
        auto shortOut = prune(raw, 1200);
        require(shortOut.find("row_0 ") != string::npos && shortOut.find(error) != string::npos &&
                shortOut.find("handler") != string::npos, "prioritize useful stdout and user frames under pressure");
    };
    check("Traceback (most recent call last):\n", "  File \"handler.py\", line 3, in fetch\n    open_url()\n",
          [](int i) { return "  File \"/opt/lib/python3.12/urllib/request.py\", line " + to_string(901 + i) +
                             ", in open\n    return self._call_chain(request, **kwargs)\n"; },
          "urllib.error.URLError: timed out");
    check("TypeError: missing route\n", "    at request (/app/handler.js:3:8)\n",
          [](int i) { return "    at dispatch (node:internal/modules/cjs/loader:" + to_string(901 + i) + ":18)\n"; },
          "TypeError: missing route");
    check("panic: missing route\n\ngoroutine 1 [running]:\n", "main.handler()\n\t/project/main.go:3 +0x7e\n",
          [](int i) { return "runtime.dispatch()\n\t/usr/local/go/src/runtime/proc.go:" + to_string(901 + i) + " +0x21\n"; },
          "panic: missing route");
    check("thread 'main' panicked at src/main.rs:1\nstack backtrace:\n", "  24: example::handler\n    at src/main.rs:4:1\n",
          [](int i) { return "  " + to_string(i) + ": core::panicking::panic\n    at /rustc/abc/library/core/src/panicking.rs:89:1\n"; },
          "thread 'main' panicked at src/main.rs:1");
}

static void diagnostic_priority() {
    string noise;
    for (int i=0; i<320; ++i)
        noise += "INFO request=poll-" + to_string(i) + " component=worker status=200\n";
    const string signals = "ERROR request_id=fb-76 component=router status=503\n"
                           "Retry-After: 41\n"
                           "Traceback (most recent call last):\n"
                           "  File \"/srv/tasks/router.py\", line 126, in submit\n"
                           "    client.post('/tasks')\n";
    string library;
    for(int i=0; i<30; ++i)
        library += "  File \"/usr/lib/python3.13/request.py\", line " + to_string(501+i) + ", in send\n";
    const string frames = "    at process (/app/core.ts:78:10)\n"
                          "main.handle()\n\t/src/main.go:51 +0xab\n"
                          "  4: service::handle\n    at src/router.rs:97:9\n";
    const auto keywords = vector<string>{"worker","request","component","status"};
    const auto raw = noise + signals + library + "HTTPError: unavailable\n" + frames + noise;
    auto text = prune(raw, 620, keywords);
    for (auto term : {"request_id=fb-76 component=router", "Retry-After: 41", "router.py\", line 126",
                      "client.post('/tasks')", "/app/core.ts:78:10", "main.handle()", "main.go:51", "service::handle",
                      "src/router.rs:97:9", "HTTPError: unavailable"})
        require(text.find(term)!=string::npos, "diagnostic displaced by ordinary keyword hits");
    require(prune(raw, 60, keywords).empty(), "decline pruning when essential evidence cannot fit");
    auto wrapped = prune(noise + "src/parser.cpp:44:7: error: invalid expression\n" + noise, 256, keywords);
    require(wrapped.find("src/parser.cpp:44:7: error: invalid expression")!=string::npos, "compiler location");

    Json wide;
    for (int i=0; i<60; ++i) wide["attr"+to_string(i)] = string(60,'x');
    wide["file"]="service.ts";
    wide["line"]=92;
    wide["requestId"]="api-412";
    wide["component"]="billing";
    wide["retry_after"]=27;
    wide["error"]="busy";
    auto packet = prune(wide.dump(), 600);
    require(Json::accept(packet), "valid diagnostic JSON");
    const auto fields = Json::parse(packet).at("items");
    for (auto key : {"file","line","requestId","component","retry_after","error"})
        require(fields.at(key)==wide.at(key), "wide error object lost diagnostic fields");
    Json timeline = Json::array();
    for (int i=0; i<80; ++i) timeline.push_back({{"title","worker "+to_string(i)},{"output",string(160, 'x')}});
    timeline[38] = {{"file","orders.ts"},{"line",137},{"requestId","x4"},{"component","sync"}};
    timeline[51]["output"] = "    at commit (/src/store.ts:115:5)";
    auto sampled = prune(timeline.dump(), 1500, keywords);
    require(Json::accept(sampled) && sampled.find("orders.ts")!=string::npos &&
            sampled.find("\"line\":137")!=string::npos && sampled.find("store.ts:115:5")!=string::npos,
            "embedded application frames survive JSON sampling");
    require(prune(timeline.dump(), 80, keywords).empty(), "do not flatten away mandatory JSON evidence");
}

static void failed_test_summaries() {
    string passing, details;
    for (int i = 1; i <= 199; ++i) {
        passing += "ok " + to_string(i) + " - routine test\n";
        details += "AssertionError: detail " + to_string(i) + "\n";
    }
    const string failures = "not ok 200 - stale lease\nnot ok 201 - missing retry\n";
    // Multiple runners print totals only after a long failure report.
    // Keep both counts and the failure names even under byte pressure.
    for (const string summary : {"# pass 199\n# fail 2", "ℹ pass 199\nℹ fail 2", "199 passed\n2 failed",
                                 "99% tests passed, 2 tests failed out of 201",
                                 "=== 2 failed, 199 passed in 0.08s ===", "Tests: 2 failed, 199 passed, 201 total",
                                 "Tests  2 failed | 199 passed (201)", "test result: FAILED. 199 passed; 2 failed"}) {
        auto out = prune(passing + failures + details + "\033[31m" + summary + "\033[0m\n", 160);
        require(out.find(summary) != string::npos && out.find(failures) != string::npos &&
                    out.find("routine test") == string::npos, "retain test counts alongside failing cases");
    }
    auto mixed = prune(passing + "199 passed, 1 error in 0.2s\n", 128);
    require(mixed.find("199 passed, 1 error") != string::npos && mixed.find("PASS") == string::npos,
            "a setup error is not a passing run");
    auto prose = prune(passing + failures + "1 passed through the gateway\n# pass 5 records\n", 160);
    require(prose.find("gateway") == string::npos && prose.find("records") == string::npos,
            "do not promote prose to runner summaries");
}

static void table_sampling() {
    Json rows = Json::array();
    for (int i = 0; i < 240; ++i)
        rows.push_back({{"id", i}, {"status", 200}, {"type", "update"}, {"level", "info"},
                        {"state", "stable"}, {"ok", true}, {"latency", i%3 + 10.5}, {"name", "ordinary"}});
    rows[24]["status"] = 429;
    rows[47]["level"] = "NOTICE";
    rows[64]["type"] = "checkpoint";
    rows[98]["state"] = "draining";
    rows[103]["ok"] = false;
    rows[119]["error"] = "broken link";
    rows[130]["latency"] = -7.25;
    rows[157]["latency"] = 98000.125;
    rows[187]["name"] = "tulip";
    auto raw = rows.dump();
    auto packet = Json::parse(prune(raw, 2500, {"tulip"}));
    require(packet.at("count") == 240 && packet.at("fields").size() == 9, "full count and union of fields");
    Json selected = Json::array();
    for (int n : {0,24,47,64,98,103,119,130,157,187,238,239}) selected.push_back(rows[n]);
    require(packet.at("items") == selected, "in-order rare, extreme, query and boundary rows");
    auto tight = Json::parse(prune(raw, 640, {"tulip"}));
    require(tight.at("count") == 240 && tight.at("projected") &&
            tight.at("items").size() == selected.size() && tight.dump().find("tulip") != string::npos &&
            tight.dump().find("98000.125") != string::npos, "drop columns before dropping high-signal rows");
    require(prune_output(raw, 2500, {}, true).empty(), "lossless MCP mode must not sample tables");
    for (int i = 0; i < 240; ++i) {
        rows[i]["type"] = "event-" + to_string(i);
        rows[i]["seq"] = UINT64_MAX-20;
    }
    rows[100]["seq"] = UINT64_MAX;
    rows[160]["seq"] = UINT64_MAX-21;
    auto nested = Json::parse(prune(Json{{"rows",rows}}.dump(), 3100));
    require(nested.at("rows").at("items").size() < 20 && nested.dump().find(to_string(UINT64_MAX)) != string::npos &&
            nested.dump().find(to_string(UINT64_MAX-21)) != string::npos, "ignore high cardinality, exact 64-bit range");
}

static void structured_text() {
    const string shell = "Exit code: 0\nWall time: 1.2 seconds\nOutput:\n";
    for (char delim : {',', '\t'}) {
        const string header = string("id") + delim + "name" + delim + "message";
        string data = header + "\r\n";
        for (int n=0; n<240; ++n) {
            data += to_string(n) + delim + "service-" + to_string(n) + delim;
            data += n == 57 ? "\"zephyr, inside\r\n\"\"two lines\"\"\"" : n == 145 ? "FAILED upload" : "normal";
            data += "\r\n";
        }
        auto summary = prune(shell + data, 330, {"zephyr"});
        require(summary.find(shell+header+"\n0") == 0 && summary.find("239") != string::npos &&
                summary.find("zephyr, inside\r\n\"\"two lines\"\"\"") != string::npos &&
                summary.find("FAILED upload") != string::npos && summary.find("240 rows") != string::npos &&
                summary.find(delim==',' ? "CSV" : "TSV") != string::npos, "logical records and exact row count");
        require(prune(data + "unclosed,field,\"abc", 320).find("240 rows") == string::npos,
                "avoid bogus counts for malformed input");
    }
    string statuses = "id,status,ok,detail\n";
    for (int i=400; i<600; ++i)
        statuses += to_string(i) + (i == 493 ? ",429,true,retry\n" : i == 550 ? ",200,false,offline\n" :
                                    i == 575 ? ",200,true,worker.js:18\n" : ",200,true,normal\n");
    auto alerts = prune(statuses, 190);
    require(alerts.find("493,429,true,retry") != string::npos && alerts.find("550,200,false,offline") != string::npos &&
            alerts.find("575,200,true,worker.js:18") != string::npos, "distinguish status codes from numeric IDs");
    string yaml = "---\nversion: 1\nservices:\n", toml = "version = 1\n[services]\n";
    for (int i=0; i<120; ++i) {
        string name = "worker_" + to_string(i);
        string value = i == 31 ? "zephyr" : i == 74 ? "fatal" : "normal";
        yaml += "  "+name+":\n    status: "+value+"\n";
        toml += "[services."+name+"]\nstatus = \""+value+"\"\n";
    }
    yaml += "summary: |\n  details: not-a-key\n  end\ncomplete: true\n";
    toml += "complete = true\n";
    for (auto& data : {yaml, toml}) {
        auto summary = prune(shell + data, 440, {"zephyr"});
        require(summary.find(shell+"version") == 0 && summary.find("services") != string::npos &&
                summary.find("worker_31") != string::npos && summary.find("zephyr") != string::npos &&
                summary.find("worker_74") != string::npos && summary.find("fatal") != string::npos &&
                summary.find("complete") != string::npos, "keep matching section ancestry and endpoints");
        require(summary.find(data == yaml ? "244 keys" : "122 keys") != string::npos, "exact config counts");
    }
    string jobs = "jobs:\n";
    for (int i=0; i<80; ++i)
        jobs += "- name: task" + to_string(i) + "\n  enabled: " + (i==44 ? "zephyr" : "off") + "\n";
    auto subset = prune(jobs, 260, {"zephyr"});
    require(subset.find("jobs:\n") == 0 && subset.find("- name: task44\n  enabled: zephyr") != string::npos &&
            subset.find("161 keys") != string::npos, "indentless YAML sequence retains its item and mapping key");
    string log;
    for (int i=0; i<100; ++i) log += "level=info status=200 id="+to_string(i)+"\n";
    require(prune(log, 320).find("TOML") == string::npos, "logfmt is not a config");
}

int main() {
    failed_test_summaries();
    table_sampling();
    structured_text();
    recall_terms();
    mcp_poll();
    diagnostic_priority();
    relevance();
    traces();
    string tests, noise, code;
    Json items = Json::array();
    for (int i = 0; i < 500; ++i) {
        auto n = to_string(i);
        tests += "ok " + n + " - handles request " + n + "\n";
        noise += "INFO heartbeat\n";
        code += "const value_" + n + " = '📦';\n";
        items.push_back({{"id", i}, {"name", "user-" + n}, {"note", string(200, 'a')}});
    }
    require(prune(tests + "# pass 500\n# fail 0\n", 256) == "PASS — 500 passed", "TAP pass");
    require(prune(tests + "100% tests passed, 0 tests failed out of 500\n", 256) == "PASS — 500 passed",
            "CTest pass");
    require(prune(tests + "\033[32m=== 500 passed in 1.2s ===\033[0m\n", 256) == "PASS — 500 passed",
            "pytest pass");
    const auto failed = prune(tests + "not ok 501 - bad request\nAssertionError: wanted 404\n"
                                      "    at src/router.js:15:8\n# pass 500\n# fail 1\n",
                              512);
    require(failed.find("bad request") != string::npos && failed.find("wanted 404") != string::npos &&
                failed.find("src/router.js:15:8") != string::npos &&
                failed.find("handles request") == string::npos,
            "failure context");
    require(prune(tests + "# pass 500\n# fail 1\n", 256).find("PASS") == string::npos, "mixed summary");
    require(prune(tests + "Tests: 2 failed, 500 passed\n", 256).find("PASS") == string::npos,
            "Jest mixed summary");
    require(prune(tests + "Tests: 10 failed, 500 passed\n", 256).find("PASS") == string::npos,
            "multi-digit failures");
    require(prune(tests + "# pass 500\nProcess exited with code 1\n", 256).find("PASS") == string::npos,
            "exit status");
    require(prune(noise + "[100%] Built target vif\n", 256) == "PASS — [100%] Built target vif", "build pass");
    const auto comp = prune(tests + "a.cpp:7:2: error: unknown type 'Foo'\n" + noise, 256);
    require(comp.find("a.cpp:7:2: error:") != string::npos && comp.find("handles request") == string::npos,
            "compiler error");
    items.back()["error"] = "retry_exhausted";
    for (const auto& input : {items, Json{{"results", items}, {"status", 503}}}) {
        const auto folded = prune(input.dump(), 512);
        require(Json::accept(folded) && folded.find("500") != string::npos &&
                    folded.find("user-0") != string::npos && folded.find("retry_exhausted") != string::npos &&
                    folded.find("fields") != string::npos,
                "folded JSON omitted schema, first item or late error");
    }
    const string metadata = "Chunk ID: c9af11\nWall time: 0.021 seconds\nProcess exited with code 1\n"
                            "Original token count: 5400\nOutput:\n";
    auto wrapped = prune(metadata + items.dump() + "\n", 860);
    require(wrapped.find(metadata) == 0 && Json::accept(wrapped.substr(metadata.size())) &&
                wrapped.find("retry_exhausted") != string::npos, "Codex shell JSON envelope");
    Json schema = {{"openapi", "3.1.0"}};
    for (int i=0; i<100; ++i)
        schema["paths"]["/job-" + to_string(i)]["post"]["responses"]["429"]["headers"]["Retry-After"]["schema"]
              ["default"] = 30;
    auto spec = prune(metadata + schema.dump(), 3000);
    require(spec.find("\"default\":30") != string::npos && spec.find("100") != string::npos &&
                Json::accept(spec.substr(metadata.size())),
            "OpenAPI nested scalar");
    auto focused=prune(metadata+schema.dump(),3000,{"retry-after","/job-93"});
    require(Json::accept(focused.substr(metadata.size())) && focused.find("/job-93")!=string::npos,
            "specific endpoint among many repeated OpenAPI terms");
    // Alphabetical sampling would remove the leading operation.
    string paths = R"({"paths":{"/z-first":{"verb":"POST"})";
    for(int i=0;i<64;++i) paths += ",\"/a-" + to_string(i) + "\":{\"verb\":\"GET\"}";
    require(prune(metadata+paths+"}}", 1100).find("/z-first") != string::npos, "source order");
    for(int i=64;i<600;++i) paths += ",\"/a-" + to_string(i) + "\":{\"verb\":\"GET\"}";
    auto wide=prune(paths+"}}", 1100);
    require(Json::accept(wide) && wide.find("601") != string::npos, "bounded wide object fallback");
    auto logs = prune("START\n" + noise + "2025 ERROR lost database\n" + noise + "END", 256);
    require(logs.find("START") == 0 && logs.find("END") != string::npos &&
                logs.find("ERROR lost database") != string::npos && logs.find("omitted") != string::npos &&
                logs.find("heartbeat") == logs.rfind("heartbeat"),
            "dedup, head, error and tail");
    auto diff =
        prune("diff --git a/a b/a\n" + code + "@@ -901 +901 @@\n-old_value\n+new_value\n" + code + "END", 512);
    require(diff.find("@@ -901") != string::npos && diff.find("+new_value") != string::npos &&
                diff.find("-old_value") != string::npos,
            "diff context");
    auto dump = prune(code, 384);
    require(dump.find("value_0 ") != string::npos && dump.find("value_499 ") != string::npos &&
                dump.find("lines omitted") != string::npos,
            "file head and tail");
    const string unicode = "🌅😀🎵" + string(8000, 'a') + "📦é end";
    require(prune(unicode, 128).find("end") != string::npos, "long single line tail");
    require(prune(string(1500, 'a'), 4096).size() <= 750, "small single line still reduces bytes");
    for (size_t n = 0; n < 120; ++n) {
        prune(unicode, n);
        prune("λ\n☃️\n" + code.substr(0, code.find('\n', 512)), n);
    }
    prune(string(10000, '[') + string(10000, ']'), 256);
    prune("{not json\n" + code, 256);
    cout << "prune tests passed\n";
}
