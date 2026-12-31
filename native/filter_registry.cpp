#include "filter_registry.hpp"
#include "request.hpp"
#include "workflows.hpp"
#include "../vif.hpp"
#include <algorithm>
#include <cerrno>
#include <cmath>
#include <dirent.h>
#include <fcntl.h>
#include <filesystem>
#include <iostream>
#include <map>
#include <set>
#include <stdexcept>
#include <sys/stat.h>
#include <unistd.h>

namespace vif::declarative {
namespace {
namespace fs = std::filesystem;
using std::string;
using Error = std::invalid_argument;

constexpr size_t rule_bytes = 64 * 1024;
constexpr size_t stream_bytes = 4 * 1024 * 1024;
constexpr size_t max_files = 64;
constexpr View bundled[] = {
#include "vif_filters.inc"
    View{} // Also allow a checkout with no bundled filters.
};

struct Fd {
    int value;
    explicit Fd(int fd) : value(fd) {}
    Fd(const Fd &) = delete;
    ~Fd() {
        if (value >= 0) close(value);
    }
    void descend(const char *part) {
        int next = openat(value, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        close(value);
        value = next;
    }
};

enum class Access { user, explicit_rule, fixture };
constexpr int directory_flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;

bool trusted(const struct stat &st, Access access) {
    return access == Access::fixture ||
           (st.st_uid == geteuid() && !(st.st_mode & (access == Access::user ? 0077 : 0022)));
}

// Check the opened object, never a path that might be replaced between stat
// and read. O_NONBLOCK keeps a FIFO from hanging an agent during discovery.
string read_at(int dir, const fs::path &name, size_t limit, Access access) {
    Fd fd(openat(dir, name.c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC | O_NOCTTY));
    struct stat st{};
    if (fd.value < 0 || fstat(fd.value, &st) || !S_ISREG(st.st_mode))
        throw Error("expected a readable regular file without symlinks");
    if (!trusted(st, access) || (access != Access::fixture && st.st_nlink != 1))
        throw Error("unsafe file ownership, permissions or hard link");
    if (st.st_size < 0 || size_t(st.st_size) > limit)
        throw Error("file exceeds " + std::to_string(limit) + " bytes");
    string data(size_t(st.st_size), '\0');
    size_t pos = 0;
    while (pos < data.size()) {
        auto n = read(fd.value, data.data() + pos, data.size() - pos);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) throw Error("short file read");
        pos += size_t(n);
    }
    char extra;
    if (read(fd.value, &extra, 1) != 0) throw Error("file changed during read");
    return data;
}

bool suffix(View value, View ending) {
    return value.size() >= ending.size() && value.substr(value.size() - ending.size()) == ending;
}

// Fixed hierarchy. Open every config component relative to the previous
// directory handle. Project files are never discovered from a route event.
template <class Fn> void local_rules(bool project, Fn accept) {
    auto home = request::env("HOME");
    if (!project && (!home || home[0] != '/')) return;
    Fd dir(open(project ? "." : home, directory_flags));
    auto check = [&](Access level) {
        struct stat st{};
        return dir.value >= 0 && !fstat(dir.value, &st) && trusted(st, level);
    };
    if (!check(Access::explicit_rule)) return;
    if (!project) {
        dir.descend(".config");
        if (!check(Access::explicit_rule)) return;
    }
    dir.descend(project ? ".vif" : "vif");
    if (!check(Access::explicit_rule)) return;
    dir.descend("filters");
    auto level = project ? Access::explicit_rule : Access::user;
    if (!check(level)) return;
    DIR *entries = fdopendir(dir.value);
    if (!entries) return;
    dir.value = -1; // fdopendir owns it now.
    std::unique_ptr<DIR, decltype(&closedir)> close_entries(entries, &closedir);
    Args names;
    size_t count = 0;
    while (auto *entry = readdir(entries)) {
        if (++count > 1024) return;
        View name(entry->d_name);
        if (name.front() == '.' || !suffix(name, ".toml")) continue;
        if (names.size() == max_files) return; // fail closed, independent of readdir order
        names.emplace_back(name);
    }
    std::sort(names.begin(), names.end());
    for (const auto &name : names) {
        try {
            accept(read_at(dirfd(entries), name, rule_bytes, level), project ? "project" : "user");
        } catch (const Error &) {
        } // One broken file cannot disable unrelated rules.
    }
}

bool project_enabled() {
    auto value = request::env("VIF_PROJECT_FILTERS");
    return value && View(value) == "1";
}

template <class Fn> void visit(bool project, Fn accept) {
    auto native = native_names();
    std::set<string> seen(native.begin(), native.end());
    auto add = [&](View source, View origin) {
        try {
            Rule rule = parse(source);
            if (seen.count(rule.name)) return;
            accept(rule, origin, Engine(rule));
            seen.insert(rule.name);
        } catch (const std::exception &) {
        } // No config errors on a live command.
    };
    for (auto data : bundled)
        if (!data.empty()) add(data, "bundled");
    local_rules(false, add);
    if (project) local_rules(true, add);
}

bool matches(const Rule &rule, const Args &args, View kind) {
    if (args.empty()) return kind.empty() || kind == rule.name;
    return args.size() >= rule.match.size() && std::equal(rule.match.begin(), rule.match.end(), args.begin());
}

// A table formatter must never modify whitespace inside JSON/YAML values.
bool unfiltered_mode(const Args &args) {
    for (View word : args) {
        const auto name = word.substr(0, word.find('='));
        if (workflow::one_of(name, {"--follow", "--watch", "--watchAll", "--tail", "-o", "--output", "--json",
                                    "--yaml", "--format", "--output-style", "--outputStyle", "--log-format",
                                    "--log_format", "--test_output", "--build_event_json_file",
                                    "--build_event_binary_file", "--xml_output_file"}) ||
            (name.size() > 2 && name.substr(0, 2) == "-o"))
            return true;
    }
    return false;
}

// Data may narrow this finite catalog, but can never declare a new command
// safe for a hook. Never execute a rule's match tokens as a replacement.
bool allowed(const Args &a) {
    if (a.size() < 2) return false;
    if (a[0] == "helm" && a[1] == "list")
        return a.size() == 2 ||
               (a.size() == 3 && workflow::one_of(a[2], {"-A", "--all-namespaces", "--deployed", "--failed"}));
    if (a[0] == "flyctl" && a[1] == "logs" && a.size() >= 3 && a[2] == "--no-tail")
        return a.size() == 3 ||
               (a.size() == 5 && a[3] == "--app" && workflow::operand(a[4]) && a[4].find('/') == string::npos);
    // Additional reviewed queries available to personal filters.
    if (a[0] == "git") return a.size() == 3 && a[1] == "tag" && a[2] == "--list";
    return a.size() == 3 && a[0] == "gh" && a[1] == "release" && a[2] == "list";
}

} // namespace

std::optional<Selection> select(const Args &args, View kind, const string &file, bool routed) {
    if (routed && (!file.empty() || !allowed(args))) return {};
    std::optional<Selection> selected;
    try {
        if (!file.empty()) {
            auto rule = parse(read_at(AT_FDCWD, file, rule_bytes, Access::explicit_rule));
            if (matches(rule, args, kind)) return Selection{rule.name, Engine(rule)};
            return {};
        }
        if (args.empty() && kind.empty()) return {};
        size_t best = 0;
        visit(!routed && project_enabled(), [&](const Rule &rule, View origin, Engine engine) {
            if ((routed && !rule.read_only) || rule.match.size() <= best || !matches(rule, args, kind)) return;
            if (origin == "bundled" && !args.empty() && unfiltered_mode(args)) return;
            selected = Selection{rule.name, std::move(engine)};
            best = rule.match.size();
        });
    } catch (const std::exception &) {
        return {};
    }
    return selected;
}

bool routable(const Args &args) { return allowed(args) && select(args, {}, {}, true).has_value(); }

int list(bool json) {
    Json items = Json::array();
    for (const auto &name : native_names()) items.push_back({{"name", name}, {"source", "native"}});
    visit(project_enabled(), [&](const Rule &r, View origin, const Engine &) {
        items.push_back({{"name", r.name}, {"match", r.match}, {"source", origin}, {"read_only", r.read_only}});
    });
    if (json)
        std::cout << items.dump() << '\n';
    else
        for (const auto &row : items) {
            std::cout << row["source"].get_ref<const string &>() << '\t' << row["name"].get_ref<const string &>();
            if (row.contains("match")) {
                std::cout << '\t';
                for (const auto &token : row["match"]) std::cout << ' ' << token.get_ref<const string &>();
            }
            std::cout << '\n';
        }
    return 0;
}

Result evaluate(const Engine &engine, View raw, int status) {
    auto bytes = engine.apply(raw, status);
    if (bytes.size() >= raw.size()) bytes.assign(raw);
    return {std::move(bytes), status};
}

namespace {
// A standalone rule may be validated on its own. A fixture directory must
// always have a raw input and a byte-exact expectation. No command is spawned.
bool present(const fs::path &file) {
    auto status = fs::symlink_status(file);
    if (fs::is_symlink(status)) throw Error("fixture cannot be a symlink");
    return fs::exists(status);
}

struct Golden {
    int status = 0;
    double reduction = 0;
};

Golden metadata(const fs::path &file, size_t bytes) {
    Golden meta{0, bytes >= 1024 ? 20.0 : 0.0};
    if (!present(file)) return meta;
    auto src = read_at(AT_FDCWD, file, 4096, Access::fixture);
    auto j = Json::parse(
        src,
        [](int depth, auto, auto &) {
            if (depth > 4) throw Error("meta.json is too deeply nested");
            return true;
        },
        false);
    if (!j.is_object()) throw Error("expected an object in meta.json");
    for (auto it = j.begin(); it != j.end(); ++it) {
        if (it.key() == "exit_code" && it->is_number_unsigned() && it->get<uint64_t>() <= 255)
            meta.status = it->get<int>();
        else if (it.key() == "min_reduction_pct" && it->is_number() && *it >= 0 && *it <= 100)
            meta.reduction = it->get<double>();
        else
            throw Error("meta.json expects exit_code 0..255 and min_reduction_pct 0..100");
    }
    return meta;
}

void golden(const fs::path &input, std::set<string> &names) {
    const bool file = fs::is_regular_file(input);
    auto dir = file ? input.parent_path() : input;
    fs::path source = file ? input : dir / "filter.toml";
    // Support both a self-contained contribution and the repository layout.
    if (!file && !present(source)) {
        auto root = dir.parent_path().parent_path().parent_path();
        if (dir.parent_path().filename() != "filters" ||
            dir.parent_path().parent_path().filename() != "fixtures" || root.filename() != "tests")
            throw Error("missing filter.toml");
        source = root.parent_path() / "filters" / (dir.filename().string() + ".toml");
    }
    bool bundled_case = !file && source.filename() != "filter.toml";
    if (file && dir.filename() == "filters") {
        auto other = dir.parent_path() / "tests" / "fixtures" / "filters" / source.stem();
        if (present(other)) {
            dir = other;
            bundled_case = true;
        }
    }
    Rule rule = parse(read_at(AT_FDCWD, source, rule_bytes, Access::fixture));
    if (bundled_case && rule.name != source.stem().string()) throw Error("name must match bundled file stem");
    Engine engine(rule);
    if (!names.insert(rule.name).second) throw Error("duplicate or reserved filter name");
    const bool raw_exists = present(dir / "raw.txt"), expected_exists = present(dir / "expected.txt");
    if (file && !raw_exists && !expected_exists && !present(dir / "meta.json")) {
        std::cout << "PASS " << rule.name << " (syntax and patterns only)\n";
        return;
    }
    if (!raw_exists || !expected_exists) throw Error("fixture requires raw.txt and expected.txt");
    auto raw = read_at(AT_FDCWD, dir / "raw.txt", stream_bytes, Access::fixture);
    auto expected = read_at(AT_FDCWD, dir / "expected.txt", stream_bytes, Access::fixture);
    auto meta = metadata(dir / "meta.json", raw.size());
    auto result = evaluate(engine, raw, meta.status);
    if (result.status != meta.status) throw Error("exit code changed");
    if (result.bytes.size() > raw.size()) throw Error("filtered output grew");
    if (result.bytes != expected) {
        auto diff = std::mismatch(expected.begin(), expected.end(), result.bytes.begin(), result.bytes.end());
        throw Error("expected.txt mismatch at byte " + std::to_string(diff.first - expected.begin()) +
                    " (expected " + std::to_string(expected.size()) + ", got " +
                    std::to_string(result.bytes.size()) + ")");
    }
    const double pct = raw.empty() ? 0 : 100.0 * (raw.size() - result.bytes.size()) / raw.size();
    if (pct < meta.reduction)
        throw Error("reduction below min_reduction_pct (" + std::to_string(pct) + "% < " +
                    std::to_string(meta.reduction) + "%)");
    std::cout << "PASS " << rule.name << "  " << raw.size() << " -> " << result.bytes.size() << " B  "
              << std::round(pct * 10) / 10 << "% saved  exit " << result.status << '\n';
}
} // namespace

int test(const string &path) {
    if (path.empty()) throw Error("expected a .toml file or fixture directory");
    auto root = fs::absolute(path).lexically_normal();
    if (root.filename().empty() && root != root.root_path()) root = root.parent_path();
    if (!present(root)) throw Error("filter test path does not exist");
    std::vector<fs::path> cases;
    if (fs::is_regular_file(root) && root.extension() == ".toml")
        cases.push_back(root);
    else if (fs::is_directory(root)) {
        if (present(root / "filter.toml") || present(root / "raw.txt") || present(root / "expected.txt"))
            cases.push_back(root);
        else {
            for (const auto &entry : fs::directory_iterator(root)) {
                if (entry.path().filename().native().front() == '.') continue;
                if (entry.is_symlink()) throw Error("fixture cannot be a symlink");
                if (entry.is_directory() || entry.path().extension() == ".toml") cases.push_back(entry.path());
                if (cases.size() > 256) throw Error("too many fixtures (maximum 256)");
            }
        }
    }
    if (cases.empty()) throw Error("no filter fixtures or .toml files found");
    std::sort(cases.begin(), cases.end());
    auto native = native_names();
    std::set<string> names(native.begin(), native.end());
    size_t failures = 0;
    for (const auto &item : cases) {
        try {
            golden(item, names);
        } catch (const std::exception &e) {
            ++failures;
            std::cerr << "FAIL "
                      << Json(item.filename().string()).dump(-1, ' ', false, Json::error_handler_t::replace)
                      << "  " << e.what() << '\n';
        }
    }
    return failures ? 1 : 0;
}
} // namespace vif::declarative
