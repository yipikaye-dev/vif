#include "vif.hpp"
#include "native/bugreport.hpp"
#include "native/ipc.h"
#include "native/auto_report.hpp"
#include "native/telemetry.hpp"
#include "native/request.hpp"
#include "native/check.hpp"
#include "native/cli.hpp"
#include "native/cli_paths.hpp"
#include "native/init.hpp"
#include "native/demo.hpp"
#include "native/service.hpp"
#include "native/wrap.hpp"
#include "native/blob.hpp"
#include "native/doctor.hpp"
#include "native/debug_watch.hpp"
#include "native/update.hpp"
#include "native/auto_update.hpp"
#include "native/discover.hpp"
#include "native/shield.hpp"
#include "native/filter.hpp"
#include "native/proxy.hpp"
#include "native/route.hpp"
#include "native/text.hpp"
#include "native/usage.hpp"
#include <algorithm>
#include <array>
#include <cerrno>
#include <csignal>
#include <iostream>
#include <stdexcept>
#include <string_view>
#include <unistd.h>

namespace {
using vif::Json;
using std::string;
namespace fs = std::filesystem;
constexpr size_t frame_limit = 2 * 1024 * 1024;
constexpr char version[] = VIF_VERSION;

Json parse(const string& text) {
    if (text.size() > frame_limit) throw std::runtime_error("Input exceeds 2 MiB");
    return Json::parse(text, [](int depth, Json::parse_event_t, Json&) {
        if (depth > 64) throw std::runtime_error("JSON nesting exceeds 64");
        return true;
    });
}

string encode(const Json& value) {
    return value.dump(-1, ' ', false, Json::error_handler_t::replace);
}

size_t limit(const Json& args, const char* name, size_t fallback, size_t minimum) {
    auto it = args.find(name);
    if (it == args.end()) return fallback;
    if (!it->is_number_integer() || *it < minimum || *it > 131072)
        throw std::invalid_argument(string(name) + " must be an integer from " + std::to_string(minimum) + " to 131072");
    return it->get<size_t>();
}

string query(const string& name, const Json& args, const fs::path& root, const vif::Checks& checks = {},
             vif::Metrics* metrics = nullptr, bool json = true, bool headers = true, std::string_view shortcut = {}) {
    if (!args.is_object()) throw std::invalid_argument("Expected a JSON object");
    // This is a model-independent estimate. The byte limit is exact and
    // includes JSON syntax and escaping, excluding the transport envelope.
    const bool pack = shortcut == "pack";
    const auto estimated_bytes = 4 * limit(args, "max_tokens", 8192, 64);
    const vif::Budget budget{std::min(estimated_bytes, limit(args, "max_bytes", pack ? 16384 : 32768, 256)), metrics};
    if (shortcut == "search" || (!json && shortcut == "read"))
        return vif::code_text(args,root,budget,headers,json);
    // Each producer reserves metadata space and clips its own typed results.
    // A second truncation here would discard already-complete records.
    auto result = pack ? vif::code_pack(args, root, budget)
                : name == "run_check" && checks.enabled ? checks.run(args, budget)
                : name == "code_query" ? vif::code_query(args, root, budget)
                                       : vif::web_query(args, budget);
    if (metrics) metrics->truncated |= result.value("truncated", false);
    return json ? encode(result) : vif::cli::plain_text(result, args, budget);
}

fs::path project_root(const fs::path& path) {
    if (fs::is_symlink(path)) throw std::invalid_argument("Root cannot be a symlink");
    auto root = fs::canonical(path);
    if (!fs::is_directory(root) || root == root.root_path())
        throw std::invalid_argument("Choose a project directory below the filesystem root");
    return root;
}

const char* failure_kind(const std::exception& e) {
    return dynamic_cast<const std::invalid_argument*>(&e) || dynamic_cast<const Json::parse_error*>(&e)
        ? "invalid_args" : "query";
}

Json read_query(int argc, char** argv, int pos) {
    if (pos+1 < argc) throw std::invalid_argument("Unexpected arguments");
    if (pos < argc) return parse(argv[pos]);
    return parse(vif::request::input(frame_limit));
}

int cli_query(const string& command, int argc, char** argv) {
    using Clock = std::chrono::steady_clock;
    const char* dest = vif::cli::log_path(argc, argv);
    auto* client = vif::request::active;
    if (dest && *dest && dest!=vif::request::env("VIF_LOG") && vif::reports::enabled()) {
        // --log overrides the default journal for this invocation only.
        if (client) client->env.insert(client->env.begin(),{"VIF_LOG",dest});
        else setenv("VIF_LOG",dest,1);
    }
    const auto path = dest && *dest && client ? vif::request::absolute(dest).string() : string{};
    vif::usage::Log log(path.empty() ? dest : path.c_str());
    const bool web = command == "web" || command == "web_query";
    const string name = web ? "web_query" : "code_query";
    vif::Metrics metrics;
    const bool capture=vif::telemetry::enabled();
    Clock::time_point start{};
    auto report=[&](int status,const char* error,size_t bytes) {
        if (!capture) return;
        auto us=start==Clock::time_point{} ? 0 : std::chrono::duration_cast<std::chrono::microseconds>(Clock::now()-start).count();
        vif::telemetry::cli(command,us,metrics.input_bytes,bytes,status,error);
    };
    Json args;
    try {
        fs::path root;
        int pos = 2;
        bool json = command == name, headers = true;
        if (!json) args = vif::cli::arguments(command, argc, argv, root, json, headers);
        else {
            bool rooted = false, cached = false;
            while (pos < argc) {
                const std::string_view flag = argv[pos];
                if (flag == "--root" && !rooted) {
                    if (++pos == argc || !*argv[pos]) throw std::invalid_argument("Expected --root DIRECTORY");
                    root = argv[pos++];
                    rooted = true;
                } else if (web && flag == "--cache-dir" && !cached) {
                    if (++pos == argc) throw std::invalid_argument("Expected --cache-dir DIR");
                    vif::cli::web_cache(argv[pos++]);
                    cached = true;
                } else break;
            }
        }
        if (command == name) args = read_query(argc, argv, pos);
        if (!web) {
            // Relative reads open the working directory itself. No need to
            // reconstruct its absolute name and walk back down the same path.
            const bool relative = command == "read" && root.empty() &&
                std::all_of(args.at("ranges").begin(), args.at("ranges").end(), [](const Json& range) {
                    return range.at("path").get_ref<const string&>().front() != '/';
                });
            if (relative && !client) root = ".";
            else {
                const auto requested = root.empty() ? vif::request::cwd() : vif::request::absolute(root);
                root = root.empty() && requested != requested.root_path() ? requested : project_root(requested);
                vif::cli::normalize_paths(args,root,requested);
            }
        }
        // Exclude stdin wait and argument parsing, as with stdio MCP framing.
        const bool raw = !json && (command == "read" || command == "search");
        const char* complete = raw ? vif::request::env("VIF_REQUIRE_COMPLETE") : nullptr;
        const bool strict = complete && std::string_view(complete) == "1";
        if (log.fd >= 0 || capture) start = Clock::now();
        auto output = query(name,args,root,{},log.fd >= 0 || strict || capture ? &metrics : nullptr,json,headers,command);
        if (raw && (client ? client->tty : isatty(STDOUT_FILENO))) vif::cli::sanitize_terminal(output);
        const auto bytes=output.size();
        if (log.fd >= 0) log.append(start,name,args,metrics,bytes);
        if (client) {
            if (!raw) output += '\n';
            client->output = std::move(output);
        } else if (raw) {
            // One write on the usual pipe path, after the entire batch has
            // been checked. Preserve terminal sanitization and handle short writes.
            for (size_t pos=0; pos<output.size();) {
                auto n = write(STDOUT_FILENO, output.data()+pos, output.size()-pos);
                if (n < 0 && errno == EINTR) continue;
                if (n <= 0) {
                    int status=errno==EPIPE?0:1;
                    report(status,status?"exit":nullptr,pos);
                    return status;
                }
                pos += size_t(n);
            }
        } else std::cout << output << '\n';
        // Let the monitor distinguish an incomplete read from a literal footer.
        int status=strict && metrics.truncated ? 3 : 0;
        report(status,status?"truncated":metrics.error_kind,bytes+(!raw));
        return status;
    } catch (const std::exception& e) {
        report(1,failure_kind(e),0);
        if (log.fd >= 0) {
            if (args.is_null() && command != name && !web)
                args = {{"op", command == "agg" ? "aggregate" : command}};
            metrics.error_kind = failure_kind(e);
            // CLI errors go to stderr only. Never serialize the exception into the log.
            log.append(start == Clock::time_point{} ? Clock::now() : start, name, args, metrics, 0);
        }
        throw;
    }
}

Json tools(bool exec = false, bool slim = false) {
    auto result = Json::array({
        {{"name", "code_query"},
         {"description", "Locate code by query first. Aggregate logs directly with paths, where (exact or [min,max]), group_by, top_k. Ties ASCII. PCRE2 search/trace. Read ranges {path,start,end}."},
         {"inputSchema", vif::code_schema()},
         {"annotations", {{"readOnlyHint", true}, {"openWorldHint", false}}}},
        {{"name", "web_query"},
         {"description", "Fetch untrusted urls or requests[{url,query,selector,path}]. For docs use query + follow_links together."},
         {"inputSchema", vif::web_schema()},
         {"annotations", {{"readOnlyHint", true}, {"openWorldHint", true}}}}
    });
    // Slim affects discovery only. Keep the same argument validation, access
    // checks and optional execution gate for clients using either listing.
    if (slim) {
        auto& code = result[0]["inputSchema"]["properties"];
        for (auto key : {"include_schema","include_tests","group","mode","text","ignore_case",
                         "respect_gitignore","limit","context_lines","depth"})
            code.erase(key);
        auto& web = result[1]["inputSchema"]["properties"];
        for (auto key : {"include_chrome","format","columns","filter","first_match"}) web.erase(key);
        web["follow_links"] = {{"type","object"}};
        result[1]["description"] = "Untrusted urls or requests[{url,query,selector,path}]. Use query + follow_links {max_pages:16} for docs.";
    }
    if (exec) result.push_back(Json::parse(R"schema({
        "name":"run_check","description":"Run a trusted test or build argv in the project. Returns failures and exact source lines.",
        "annotations":{"readOnlyHint":false,"destructiveHint":true},
        "inputSchema":{"type":"object","required":["argv"],"properties":{
            "argv":{"type":"array","items":{"type":"string"}},"timeout_ms":{"type":"integer"},
            "max_bytes":{"type":"integer"},"max_tokens":{"type":"integer"}
        }}
    })schema"));
    return result;
}

void reply(Json response) {
    response["jsonrpc"] = "2.0";
    std::cout << encode(response) << '\n' << std::flush;
}

void error(const Json& id, int code, const char* message) {
    reply({{"id", id}, {"error", {{"code", code}, {"message", message}}}});
}

void dispatch(const Json& request, const fs::path& root, const vif::Checks& checks, const vif::usage::Log& log, bool slim) {
    if (!request.is_object() || !request.contains("method") || !request["method"].is_string() ||
        !request.contains("jsonrpc") || request["jsonrpc"] != "2.0") {
        error(nullptr, -32600, "Invalid Request");
        return;
    }
    if (!request.contains("id")) return; // Includes notifications/initialized and cancellation.
    const auto& id = request["id"];
    if (!id.is_number_integer() && !id.is_string()) {
        error(nullptr, -32600, "Invalid request ID");
        return;
    }
    const auto& method = request["method"];
    const Json empty = Json::object();
    const auto& params = request.contains("params") ? request["params"] : empty;
    if (!params.is_object()) {
        if (method == "tools/call") log.append(std::chrono::steady_clock::now(), empty, empty, {0,false,false,"invalid_params"}, 0);
        error(id, -32602, "Invalid params");
        return;
    }
    Json result = Json::object();
    if (method == "initialize") {
        static constexpr std::array versions{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"};
        if (!params.contains("protocolVersion") || !params["protocolVersion"].is_string()) {
            error(id, -32602, "Expected protocolVersion");
            return;
        }
        string protocol = params["protocolVersion"];
        if (std::find(versions.begin(), versions.end(), protocol) == versions.end()) protocol = versions.front();
        result = {{"protocolVersion", protocol}, {"capabilities", {{"tools", Json::object()}}},
                  {"serverInfo", {{"name", "vif"}, {"version", version}}}};
    } else if (method == "tools/list") {
        result["tools"] = tools(checks.enabled, slim);
    } else if (method == "tools/call") {
        using Clock = std::chrono::steady_clock;
        const auto start = log.fd >= 0 ? Clock::now() : Clock::time_point{};
        vif::Metrics metrics;
        const auto& args = params.contains("arguments") ? params["arguments"] : empty;
        if (!params.contains("name") || (params["name"] != "code_query" && params["name"] != "web_query" &&
            !(checks.enabled && params["name"] == "run_check"))) {
            metrics.error_kind = "unknown_tool";
            log.append(start, params.contains("name") ? params["name"] : empty, args, metrics, 0);
            error(id, -32602, "Unknown tool");
            return;
        }
        string text;
        try {
            text = query(params["name"], args, root, checks, log.fd >= 0 ? &metrics : nullptr);
        } catch (const std::exception& e) {
            metrics.error_kind = failure_kind(e);
            text = encode({{"error", e.what()}});
            if (text.size() > 256) text = R"({"error":"Invalid query"})";
            result["isError"] = true;
        }
        log.append(start, params["name"], args, metrics, text.size());
        result["content"] = Json::array({{{"type", "text"}, {"text", text}}});
    } else if (method != "ping") {
        error(id, -32601, "Method not found");
        return;
    }
    reply({{"id", id}, {"result", result}});
}

int serve(const fs::path& root, const vif::Checks& checks, const vif::usage::Log& log, bool slim) {
    // Bounded, newline-delimited stdio. Drain oversized frames and keep serving.
    string line;
    bool overflow = false;
    for (char ch; std::cin.get(ch);) {
        if (ch != '\n') {
            if (line.size() < frame_limit) line += ch;
            else overflow = true;
            continue;
        }
        if (overflow) error(nullptr, -32700, "Frame exceeds 2 MiB");
        else {
            try { dispatch(parse(line), root, checks, log, slim); }
            catch (const std::exception&) { error(nullptr, -32700, "Invalid JSON"); }
        }
        line.clear();
        overflow = false;
        if (!std::cout) return 1;
    }
    return std::cin.bad() ? 1 : 0;
}

void usage();
int resident_run(int argc, char** argv) {
    const std::string_view cmd=argv[1];
    int status=0;
    if (cmd=="--metric") return vif::telemetry::receive(argc,argv);
    if (cmd!="route" && vif::request::active->socket>=0) vif::update::automatic::schedule();
    if (cmd=="route") status=vif::route_cli(argc,argv);
    else if (cmd=="blob") status=vif::blob_cli(argc,argv);
    else if (cmd=="stats") status=vif::usage::stats(argc,argv);
    else if (argc==3 && (std::string_view(argv[2])=="--help" || std::string_view(argv[2])=="-h")) usage();
    else return cli_query(argv[1],argc,argv);
    vif::request::active->output=vif::request::active->stream.str();
    return status;
}

int resident_query(int argc, char** argv) {
    try {
        auto status=resident_run(argc,argv);
        if (status) vif::reports::command_error(argc,argv,status);
        return status;
    } catch (const std::exception& e) {
        vif::reports::command_error(argc,argv,1,failure_kind(e));
        throw;
    }
}

void usage() {
    vif::request::out() << "vif bugreport [--out PATH] [--json] [--days N]\n"
                 "vif bugreport --test-auto [--dry-run]\n"
                 "vif telemetry status | on | off | ping-install | test | codex (see vif telemetry --help)\n"
                 "vif --version [--build-id] | --build-id\n"
                 "vif daemon path | start\n"
                 "vif shell-init zsh\n"
                 "vif service install|start|stop|restart|status|uninstall [--dry-run] [--label NAME] (see --help)\n"
                 "vif demo\n"
                 "vif init [--interactive] [--all|--codex|--claude|--cursor] [--global|--project] [--with-hook] [--dry-run] [--uninstall]\n"
                 "vif mcp [--slim] [--root DIRECTORY] [--log PATH] [--cache-dir DIR] [--allow-exec [--check-argv JSON_ARRAY]]\n"
                 "vif discover [--days N] [--project DIR] [--json]\n"
                 "vif shield test [FILE]\n"
                 "vif doctor [--json]\n"
                 "vif debug --watch\n"
                 "vif update [--check] [--version X.Y.Z] [--manifest-url URL] [--dry-run] [--json]\n"
                 "vif update --auto on [--manifest-url URL] | --auto off | --status [--json]\n"
                 "vif stats [PATH] [--watch] [--days N] [--daily] [--history N|--recent N] [--by-cmd] [--graph] [--recalls] [--secrets] [--json] [--color|--no-color]\n"
                 "vif wrap AGENT [--upstream URL] [--proxy-url URL] [--port N] [--dry-run] [-- ARGS...]\n"
                 "vif blob ID_OR_PATH [--search REGEX|--lines A-B|--keys|--head N|--tail N] | --list | --gc\n"
                 "vif run [--filter-file FILE] -- COMMAND... | vif filter KIND | vif bypass -- COMMAND...\n"
                 "vif filter --list [--json] | --test FILE_OR_DIR | --filter-file FILE\n"
                 "vif read FILE[:START[-END]] ... [--no-headers]\n"
                 "vif search [-F|--fixed-strings] PATTERN [PATH ...] [--globs GLOB ...] [-n] [-i|--ignore-case] [-C|--context N] [--limit N]\n"
                 "vif locate QUERY [--paths PATH ...] [--globs GLOB ...] [--depth N] [--limit N] [--no-tests]\n"
                 "vif pack GOAL [--paths PATH ...] [--globs GLOB ...] [--depth N] [--limit N] [--no-tests]\n"
                 "  Bundle definitions, callers, imports and tests for a code change.\n"
                 "vif check [--root DIR] [--timeout-ms N] [--json] -- PROGRAM [ARG ...]\n"
                 "  Run a trusted command directly and show failures with source context.\n"
                 "vif proxy [--listen 127.0.0.1:8787] [--upstream URL] [--blob-dir DIR] [--blob-ttl-hours N] [--no-blobs] [--no-recall] [--mask-secrets] [--drain-ms N] [--min-bytes N] [--max-bytes N] [--log PATH]\n"
                 "  [--output-shaper off|terse|concise] [--output-holdout FRACTION]\n"
                 "vif route [--dry-run] [--format codex|claude|plain] [COMMAND]\n"
                 "  Optional PreToolUse hook. Use vif route --help for usage. VIF_ROUTE_BYPASS=1 disables rewriting.\n"
                 "vif agg PATH ... [--where k=v,...] [--group-by FIELD] [--unique-by FIELD] [--top K] [--mode MODE]\n"
                 "  Repeat --where or combine fields, e.g. --where 'env=prod,status>=500' or --where status=500..599.\n"
                 "vif web URL ... [--query TEXT] [--selector CSS] [--path JSONPATH] [--follow [N]] [--filter REGEX] [--format FORMAT] [--first-match] [--cache-dir DIR]\n"
                 "  --follow visits up to 8 linked pages by default (1..16).\n"
                 "  Shortcuts print text. Use --json for structured output. All accept --max-bytes N and --max-tokens N.\n"
                 "  read, search, locate, pack and agg also accept --root DIRECTORY.\n"
                 "vif code_query [--root DIRECTORY] [JSON]\n"
                 "vif web_query [--cache-dir DIR] [JSON]\n"
                 "  All query commands accept --log PATH (default VIF_LOG, otherwise off).\n"
                 "  Queries start vifd on demand. VIF_NO_DAEMON=1 runs them directly.\n"
                 "vif schema [--slim]\n"
                 "Omit JSON to read one object from stdin. The default root is the current directory.\n";
}
}

int execute_cli(int argc, char** argv, const char*& error) {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    std::signal(SIGPIPE, SIG_IGN);
    try {
        string command = argc > 1 ? argv[1] : "--help";
        if (command=="--update-worker" && argc==2) {
            if (std::getenv("VIF_UPDATE_WORKER")) vif::update::automatic::worker();
            return 0;
        }
        if (vif_hot(command.c_str()) && std::getenv("VIF_DAEMON_DISCONNECT")) {
            unsetenv("VIF_DAEMON_DISCONNECT");
            vif::reports::failed({vif::reports::Component::daemon,"daemon_disconnect",1});
        }
        if (command == "daemon" || command == "shell-init") return vif::request::daemon_cli(argc,argv);
        if (command == "--daemon" && argc==2) {
            vif::reports::watch_fatal_signals(vif::reports::Component::daemon);
            return vif::request::serve(resident_query);
        }
        if (command == "--help" || command == "-h") { usage(); return 0; }
        if (command == "--build-id") { std::cout << VIF_BUILD_ID << '\n'; return 0; }
        if (command == "--version") {
            std::cout << "vif " << version;
            if (argc==3 && std::string_view(argv[2])=="--build-id") std::cout << " (" VIF_BUILD_ID ")";
            std::cout << '\n';
            return 0;
        }
        if (command == "--metric") return vif::telemetry::receive(argc,argv);
        if (command == "telemetry") return vif::telemetry::command(argc,argv);
        if (command == "--auto-report") return vif::reports::worker(argc,argv);
        if (command == "bugreport") {
            if (argc>=3 && std::string_view(argv[2])=="--test-auto") return vif::reports::test_auto(argc,argv);
            return vif::bugreport(argc,argv);
        }
        if (command == "service") return vif::service_cli(argc, argv);
        if (command == "demo") return vif::demo_cli(argc, argv);
        if (command == "init") return vif::init_cli(argc, argv);
        if (command == "schema") {
            if (argc > 3 || (argc == 3 && std::string_view(argv[2]) != "--slim"))
                throw std::invalid_argument("Expected schema [--slim]");
            std::cout << tools(false, argc == 3).dump(2) << '\n';
            return 0;
        }
        if (command == "discover") return vif::discover_cli(argc,argv);
        if (command == "shield") return vif::shield_cli(argc,argv);
        if (command == "update") return vif::update::command(argc,argv);
        if (command == "debug") return vif::debug::command(argc,argv);
        if (command == "doctor") return vif::doctor_cli(argc,argv);
        if (command == "wrap") return vif::wrap_cli(argc,argv);
        if (command == "blob") return vif::blob_cli(argc,argv);
        if (command == "run" || command == "filter" || command == "bypass")
            return vif::filter_cli(argc,argv);
        if (command == "stats") return vif::usage::stats(argc, argv);
        if (command == "proxy") return vif::proxy_cli(argc, argv);
        if (command == "route") return vif::route_cli(argc, argv);
        if (command == "read" || command == "search" || command == "locate" || command == "pack" ||
            command == "check" || command == "agg" || command == "web" ||
            command == "code_query" || command == "web_query") {
            if (argc == 3 && (std::string_view(argv[2]) == "--help" || std::string_view(argv[2]) == "-h")) {
                usage();
                return 0;
            }
            if (command == "check") return vif::check_cli(argc, argv);
            return cli_query(command, argc, argv);
        }
        if (command != "mcp")
            throw std::invalid_argument("Expected update, telemetry, bugreport, service, demo, init, read, search, locate, pack, check, agg, web, mcp, code_query, web_query, proxy, wrap, blob, route, run, filter, bypass, debug, doctor, discover, shield, stats or schema");
        fs::path root = fs::current_path();
        int pos = 2;
        vif::Checks checks;
        const char* log_path = nullptr;
        bool rooted = false, slim = false, cache_dir = false;
        while (pos < argc) {
            const std::string_view flag = argv[pos];
            if (flag == "--root" && !rooted && pos + 1 < argc) {
                rooted = true;
                root = argv[++pos];
            } else if (flag == "--cache-dir" && !cache_dir && pos + 1 < argc) {
                cache_dir = true;
                vif::cli::web_cache(argv[++pos]);
            } else if (flag == "--log" && !log_path && pos + 1 < argc)
                log_path = argv[++pos];
            else if (flag == "--slim" && !slim)
                slim = true;
            else if (flag == "--allow-exec" && !checks.enabled)
                checks.enabled = true;
            else if (flag == "--check-argv" && checks.pin.is_null() && pos + 1 < argc) {
                checks.pin = parse(argv[++pos]);
                if (!checks.pin.is_array()) throw std::invalid_argument("Expected a command array");
            } else break;
            ++pos;
        }
        if (pos != argc) throw std::invalid_argument("Unexpected arguments");
        root = project_root(root);
        checks.validate();
        vif::usage::Log log(log_path ? log_path : std::getenv("VIF_LOG"), true);
        // Keep the chosen directory pinned even if its pathname is replaced.
        fs::current_path(root);
        return serve(".", checks, log, slim);
    } catch (const std::exception& e) {
        error=failure_kind(e);
        if (argc>1) {
            const std::string_view cmd=argv[1];
            if (cmd=="check" || cmd=="filter" || cmd=="run" || cmd=="bypass")
                vif::telemetry::cli(cmd,0,0,0,1,failure_kind(e));
        }
        std::cerr << "vif: " << e.what() << '\n';
        return 1;
    }
}

int main(int argc,char** argv) {
    const char* error=nullptr;
    auto status=execute_cli(argc,argv,error);
    // The one-shot engine schedules only after completing real local work.
    // Help, configuration, doctor, telemetry and internal workers stay offline.
    if (!status && argc>=2 && !(argc==3 && (std::string_view(argv[2])=="--help" || std::string_view(argv[2])=="-h"))) {
        std::string_view cmd=argv[1];
        if ((vif_hot(argv[1]) && cmd!="route") || cmd=="schema" || cmd=="stats" || cmd=="check" ||
            cmd=="run" || cmd=="filter" || cmd=="blob" || cmd=="discover" ||
            (cmd=="daemon" && argc==3 && std::string_view(argv[2])=="start"))
            vif::update::automatic::schedule();
    }
    if (status) vif::reports::command_error(argc,argv,status,error);
    return status;
}
