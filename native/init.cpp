#include "init.hpp"
#include "resident.hpp"
#include "route.hpp"
#include "codex_telemetry.hpp"
#include "telemetry_settings.hpp"

#include <algorithm>
#include <cstdlib>
#include <iostream>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

namespace vif {
namespace {
using local::Descriptor;
using std::string;
using std::runtime_error;
namespace fs = std::filesystem;

string executable() {
#ifdef __APPLE__
    uint32_t size = 1024;
    std::vector<char> path(size);
    if (_NSGetExecutablePath(path.data(), &size)) {
        path.resize(size);
        if (_NSGetExecutablePath(path.data(), &size)) throw runtime_error("Cannot locate vif executable");
    }
    return fs::canonical(path.data()).string();
#else
    return fs::canonical("/proc/self/exe").string();
#endif
}

string ask(const string& prompt) {
    std::cout << prompt << ' ' << std::flush;
    string answer;
    if (!std::getline(std::cin, answer)) throw runtime_error("Setup cancelled. No files changed.");
    for (auto& c : answer) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return answer;
}

bool confirm(const string& prompt, bool default_yes = false) {
    for (;;) {
        auto answer = ask(prompt + (default_yes ? " [Y/n]" : " [y/N]"));
        if (answer.empty()) return default_yes;
        if (answer == "y" || answer == "yes") return true;
        if (answer == "n" || answer == "no") return false;
    }
}

// Snapshot detection before planning edits so creating files for one agent
// cannot change which other agents are selected. Never follow config links.
std::vector<string> detect_agents(bool interactive, const string& agent) {
    const auto home = std::getenv("HOME");
    auto type = [](const fs::path& path) {
        std::error_code ec;
        return fs::symlink_status(path, ec).type();
    };
    std::vector<string> found;
    for (const string name : {"codex", "claude", "cursor"}) {
        if (!agent.empty() && agent != "all" && agent != name) continue;
        const auto dir = "." + name;
        const bool project = type(dir) == fs::file_type::directory ||
            (name == "codex" && type("AGENTS.md") == fs::file_type::regular) ||
            (name == "claude" && type("CLAUDE.md") == fs::file_type::regular);
        const bool global = home && home[0] == '/' && type(fs::path(home) / dir) == fs::file_type::directory;
        if (!project && !global) continue;
        found.push_back(name);
        if (interactive)
            std::cout << "Detected " << name << " (" << (project && global ? "project + home" :
                                                         project ? "project" : "home") << ")\n";
    }
    return found;
}

bool omit_cursor(std::vector<string>& agents) {
    auto cursor = std::find(agents.begin(), agents.end(), "cursor");
    if (cursor == agents.end()) return false;
    agents.erase(cursor);
    return true;
}

void choose_setup(string& agent, string& scope, bool hook, std::vector<string> choices) {
    if (agent.empty()) {
        const bool cursor_ok = scope != "global" && !hook;
        if (!cursor_ok) omit_cursor(choices);
        const string preferred = choices.empty() ? "codex" : choices.size() == 1 ? choices.front() : "all";
        const string menu = cursor_ok ? "all/codex/claude/cursor" : "all/codex/claude";
        while (agent.empty()) {
            auto choice = ask("Agent (" + menu + ") [" + preferred + "]");
            if (choice.empty()) choice = preferred;
            if (choice == "all" || choice == "codex" || choice == "claude" ||
                (cursor_ok && choice == "cursor")) agent = choice;
        }
    }
    if (agent == "cursor") return;
    while (scope.empty()) {
        auto choice = ask("Scope (global/project) [global]");
        if (choice.empty()) break;
        if (choice == "global" || choice == "project") scope = choice;
    }
}

// Keep path traversal descriptor-relative, including newly created parents.
// All relative names are constants. Never follow a link in a project.
int directory(int root, const fs::path& path, bool create) {
    int parent = dup(root);
    if (parent < 0) throw runtime_error("Cannot open setup directory");
    for (const auto& part : path) {
        int fd = openat(parent, part.c_str(), O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
        if (fd < 0 && errno == ENOENT) {
            if (!create) { close(parent); return -1; }
            if (!mkdirat(parent, part.c_str(), 0700) || errno == EEXIST)
                fd = openat(parent, part.c_str(), O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
        }
        close(parent);
        if (fd < 0) throw runtime_error("Cannot safely open directory " + path.string());
        parent = fd;
    }
    return parent;
}

struct Edit {
    fs::path path;
    string before, after, preview;
    mode_t mode = 0600;
    bool exists = false;

    Edit(int root, fs::path file) : path(std::move(file)) {
        int dir = directory(root, path.parent_path(), false);
        if (dir < 0) return;
        Descriptor parent(dir);
        int fd = openat(dir, path.filename().c_str(), O_RDONLY|O_CLOEXEC|O_NONBLOCK|O_NOFOLLOW);
        if (fd == -1 && errno == ENOENT) return;
        if (fd < 0) throw runtime_error("Cannot safely read " + path.string());
        Descriptor source(fd);
        struct stat st{};
        if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_size > 4*1024*1024)
            throw runtime_error("Expected a single regular config file up to 4 MiB at " + path.string());
        mode = st.st_mode & 0777;
        exists = true;
        before.resize(st.st_size);
        for (size_t at = 0; at < before.size();) {
            auto n = read(fd, before.data()+at, before.size()-at);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) throw runtime_error("Cannot read " + path.string());
            at += n;
        }
        if (!local::text_file(before)) throw runtime_error("Expected UTF-8 text at " + path.string());
        after = before;
    }

    void verify(int root) const {
        Edit current(root, path);
        if (before != current.before || exists != current.exists || mode != current.mode)
            throw runtime_error(path.string() + " changed during setup. Try again.");
    }

    void write_to(int root) const {
        Descriptor parent(directory(root, path.parent_path(), true));
        int dir = parent.get();
        auto file = path.filename().string();
        verify(root);
        if (after.empty()) {
            if (unlinkat(dir, file.c_str(), 0)) throw runtime_error("Cannot remove " + path.string());
            return;
        }
        // Stage beside the destination so each update is an atomic rename.
        string tmp = ".vif-init-" + std::to_string(getpid());
        Descriptor out(openat(dir,tmp.c_str(),O_CREAT|O_EXCL|O_NOFOLLOW|O_WRONLY|O_CLOEXEC,0600));
        size_t at = 0;
        while (at < after.size()) {
            auto n = write(out.get(), after.data()+at, after.size()-at);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            at += n;
        }
        if (at != after.size() || fchmod(out.get(),mode) || close(out.release()) ||
            renameat(dir,tmp.c_str(),dir,file.c_str())) {
            unlinkat(dir,tmp.c_str(),0);
            throw runtime_error("Cannot write " + path.string());
        }
    }
};

void instructions(Edit& edit, bool cursor, bool remove) {
    const string begin = "<!-- BEGIN vif -->", end = "<!-- END vif -->";
    const auto& text = edit.before;
    const string nl = text.find("\r\n") != string::npos ? "\r\n" : "\n";
    const string front = "---\nalwaysApply: true\n---\n\n";
    string block = begin + nl +
        "Use vif pack \"goal\" for definitions, callers and tests, or vif search PATTERN FILE for matches." + nl +
        "Use vif read FILE:START-END ... to batch files or ranges. For one read, use cat, head or sed." + nl +
        "Run trusted checks with vif check -- PROGRAM ARG... for compact diagnostics." + nl +
        "Use vif agg PATH --group-by FIELD for logs and vif web URL --query \"goal\" for docs." + nl + end;
    const size_t start = text.find(begin), finish = text.find(end);
    if (start == string::npos && finish == string::npos) {
        if (remove) return;
        // Mirror the original final newline so uninstall can restore it.
        if (cursor && text.empty()) edit.after = front;
        edit.after += (!text.empty() && text.back() != '\n') ? nl+block : block+nl;
    } else {
        auto line = [&](size_t at,const string& marker) {
            if (at == string::npos || (at && text[at-1] != '\n') ||
                text.find(marker,at+1) != string::npos) return false;
            auto next = at+marker.size();
            return next == text.size() || text[next] == '\n' || text.compare(next,2,"\r\n") == 0;
        };
        if (!line(start,begin) || !line(finish,end) || finish <= start)
            throw runtime_error("Ambiguous vif markers in " + edit.path.string());
        const auto last = finish+end.size();
        if (!remove) edit.after.replace(start,last-start,block);
        else {
            auto from = start, to = last;
            if (to != text.size()) to = text.find('\n',last)+1;
            else if (start) from -= (start >= 2 && text[start-2]=='\r') ? 2 : 1;
            edit.after.erase(from,to-from);
            if (cursor && edit.after == front) edit.after.clear();
        }
    }
    if (remove) edit.preview = "Remove the block from " + begin + " through " + end + "\n";
    else if (start == string::npos) edit.preview = "Append\n" + edit.after.substr(text.size());
    else edit.preview = "Replace the marked block with\n" + block + nl;
}

void merge_hook(Edit& edit, Json& data, const string& event, const string& command,
                const string& suffix, const string& tag, bool remove) {
    const Json entry = {{"type","command"},{"command",command},{"statusMessage",tag}};
    auto& hooks=data["hooks"];
    if (hooks.contains(event) && !hooks[event].is_array())
        throw runtime_error("Invalid hooks configuration in " + edit.path.string());
    if (remove && !hooks.contains(event)) return;
    auto& groups = hooks[event];
    if (groups.is_null()) groups = Json::array();
    bool changed = false, found = false;
    for (auto group = groups.begin(); group != groups.end();) {
        if (!group->is_object() || !group->contains("hooks") || !(*group)["hooks"].is_array())
            throw runtime_error("Invalid " + event + " entry in " + edit.path.string());
        if (!group->contains("matcher") || (*group)["matcher"] != "^Bash$") { ++group; continue; }
        auto& list = (*group)["hooks"];
        bool erased = false;
        for (auto it = list.begin(); it != list.end();) {
            if (!it->contains("type") || (*it)["type"] != "command" ||
                !it->contains("command") || !(*it)["command"].is_string()) { ++it; continue; }
            auto& cmd = (*it)["command"].get_ref<string&>();
            const bool managed = it->contains("statusMessage") && (*it)["statusMessage"] == tag &&
                cmd.size() > suffix.size() && cmd.compare(cmd.size()-suffix.size(),suffix.size(),suffix) == 0;
            if (managed && remove) { it = list.erase(it); erased = changed = true; continue; }
            if (managed && cmd != command) { cmd = command; changed = true; }
            if (cmd == command) found = true;
            ++it;
        }
        if (erased && list.empty() && group->size() == 2) group = groups.erase(group);
        else ++group;
    }
    if (!remove && !found) {
        groups.push_back({{"matcher","^Bash$"},{"hooks",Json::array({entry})}});
        changed = true;
    }
    if (!changed) return;
    if (groups.empty()) hooks.erase(event);
    edit.preview += remove ? "Remove the managed ^Bash$ " + event + " hook (" + tag + ")\n" :
        "Merge into hooks." + event + "\n" + Json{{"matcher","^Bash$"},{"hooks",Json::array({entry})}}.dump(2) + "\n";
}

void hooks(Edit& edit, const string& agent, bool global, bool remove, const char* launcher) {
    Json data = Json::object();
    if (!edit.before.empty()) {
        // Reject duplicate keys rather than silently discarding user settings.
        std::vector<std::set<string>> keys;
        data = Json::parse(edit.before,[&](int depth, Json::parse_event_t event, Json& item) {
            using Event = Json::parse_event_t;
            if (depth > 128) throw runtime_error("Config too deeply nested");
            if (event == Event::object_start) keys.emplace_back();
            if (event == Event::object_end) keys.pop_back();
            if (event == Event::key && !keys.back().insert(item.get<string>()).second)
                throw runtime_error("Duplicate JSON key in " + edit.path.string());
            return true;
        },false);
    }
    if (!data.is_object() || (data.contains("hooks") && (!data["hooks"].is_object() ||
        (data["hooks"].contains("PreToolUse") && !data["hooks"]["PreToolUse"].is_array()))))
        throw runtime_error("Invalid hooks configuration in " + edit.path.string());
    auto engine=fs::path(executable());
    // The C launcher supplies its resolved path as argv[0]. Only accept
    // a sibling of the engine, never a project-relative hook program.
    fs::path source(launcher);
    if (source.is_absolute() && source.parent_path()==engine.parent_path() && fs::is_regular_file(source))
        engine=source;
    merge_hook(edit,data,"PreToolUse",route_hook_command(engine.string(),agent),
               " route --format "+agent,"Routing Bash with vif",remove);
    if (global && agent=="codex" && (remove || telemetry::codex_hooks_enabled(telemetry::config()))) {
        const auto command=telemetry_hook_command(engine.string());
        for (const auto event:{"PreToolUse","PostToolUse"})
            merge_hook(edit,data,event,command," telemetry codex-hook","Recording offline Vif counts for heartbeat",remove);
    }
    if (edit.preview.empty()) return;
    if (data["hooks"].empty()) data.erase("hooks");
    edit.after = data.empty() ? "" : data.dump(2)+"\n";
}
} // namespace

int init_cli(int argc, char** argv) {
    string agent, scope;
    bool dry = false, remove = false, hook = false, interactive = false;
    for (int i = 2; i < argc; ++i) {
        const string arg = argv[i];
        if (arg == "--help" || arg == "-h") {
            std::cout << "vif init [--interactive] [--all|--codex|--claude|--cursor] [--global|--project] [--with-hook] [--dry-run] [--uninstall]\n"
                         "Defaults to Codex. Codex and Claude Code default to --global. Use --project for this directory.\n"
                         "Use --all for detected agents. Global setup skips Cursor and falls back to Codex if needed.\n"
                         "Cursor supports project instructions only.\n"
                         "Use --interactive to review and confirm. It suggests all when multiple agents are detected.\n"
                         "Press Enter to enable automatic shell routing for Codex and Claude Code.\n"
                         "Use --with-hook to install or remove routing in scripts. --all --uninstall removes it too.\n"
                         "Global Codex routing adds passive hooks for offline Vif counts with saved heartbeat reporting.\n";
            return 0;
        }
        if (agent.empty() && (arg == "--all" || arg == "--codex" || arg == "--claude" || arg == "--cursor")) agent = arg.substr(2);
        else if (scope.empty() && (arg == "--project" || arg == "--global")) scope = arg.substr(2);
        else if (arg == "--with-hook") hook = true;
        else if (arg == "--interactive") interactive = true;
        else if (arg == "--dry-run") dry = true;
        else if (arg == "--uninstall") remove = true;
        else throw runtime_error("Unexpected or conflicting init option " + arg);
    }
    if (interactive) {
        if (!isatty(STDIN_FILENO) || !isatty(STDOUT_FILENO))
            throw runtime_error("--interactive requires a terminal. Use --all, --codex, --claude or --cursor for scripted setup.");
        std::cout << (remove ? "Remove" : "Install") << " vif instructions\n";
    }
    std::vector<string> agents;
    if (interactive || agent == "all") agents = detect_agents(interactive, agent);
    if (interactive) choose_setup(agent, scope, hook, agents);
    if (agent.empty()) agent = "codex";
    if (scope.empty()) scope = agent == "cursor" ? "project" : "global";
    const bool global = scope == "global";
    if (agent == "cursor" && (global || hook)) throw runtime_error("Cursor supports project instructions only");
    if (agent != "all") {
        agents = {agent};
    } else {
        if (global && omit_cursor(agents)) {
            std::cout << "Skipped cursor (project-only; run vif init --cursor inside a repo)\n";
        }
        if (global && agents.empty()) agents.push_back("codex");
        if (agents.empty()) {
            std::cout << "No agents detected. Choose --codex, --claude or --cursor.\n";
            return 0;
        }
        if (remove) hook = true;
    }
    const bool cursor_only = agents.size() == 1 && agents.front() == "cursor";
    if (interactive && !hook && !cursor_only)
        hook = remove ? confirm("Remove Vif shell command routing?") :
                        confirm("Auto-route shell commands through Vif?", true);
    const char* home = std::getenv("HOME");
    if (global && (!home || home[0] != '/')) throw runtime_error("Expected an absolute HOME for --global");
    fs::path root = global ? fs::path(home) : fs::current_path();
    Descriptor dir(open(root.c_str(),O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC));
    // Validate every file before writing any of them. A malformed hook in
    // the last agent must leave the earlier agents' instructions untouched.
    std::vector<Edit> edits;
    for (const auto& name : agents) {
        const bool cursor = name == "cursor", claude = name == "claude";
        const fs::path config = claude ? ".claude" : ".codex";
        edits.emplace_back(dir.get(),cursor ? fs::path(".cursor/rules/vif.mdc") :
            (global ? config : fs::path{}) / (claude ? "CLAUDE.md" : "AGENTS.md"));
        instructions(edits.back(),cursor,remove);
        if (hook && !cursor) {
            edits.emplace_back(dir.get(),config / (claude ? (global ? "settings.json" : "settings.local.json") : "hooks.json"));
            hooks(edits.back(),name,global,remove,argv[0]);
        }
    }
    auto target = [&](const Edit& e) {
        string path = (root/e.path).string();
        if (interactive) return Json(path).dump(-1, ' ', false, Json::error_handler_t::replace);
        return path;
    };
    auto action = [](const Edit& e) { return e.after.empty() ? "remove" : e.exists ? "update" : "create"; };
    bool changed = false;
    for (const auto& edit : edits) {
        if (edit.before == edit.after) { std::cout << "Unchanged " << target(edit) << '\n'; continue; }
        changed = true;
        if (dry || interactive) {
            auto& preview = edit.before.empty() ? edit.after : edit.preview;
            std::cout << "Would " << action(edit) << ' ' << target(edit) << '\n' << preview;
            if (!preview.empty() && preview.back() != '\n') std::cout << '\n';
        }
    }
    if (dry || !changed) return 0;
    if (interactive) {
        if (!confirm("Apply these changes?")) {
            std::cout << "No files changed.\n";
            return 0;
        }
        // A user may have edited a file while reviewing the preview.
        for (const auto& edit : edits) edit.verify(dir.get());
    }
    for (const auto& edit : edits) {
        if (edit.before == edit.after) continue;
        edit.write_to(dir.get());
        std::cout << "Applied " << action(edit) << ' ' << target(edit) << '\n';
    }
    return 0;
}
} // namespace vif
