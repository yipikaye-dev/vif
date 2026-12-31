#pragma once
#include <algorithm>
#include <initializer_list>
#include <string>
#include <string_view>
#include <vector>

namespace vif::workflow {
using View = std::string_view;
using Args = std::vector<std::string>;

// Match whole argv words. In particular, "gh run-view" is not "gh run view".
// The catalog describes filters. Only the narrower allowlist below may
// produce a PreToolUse replacement, which grants permission on Codex.
enum class Family { git, actions, packages, build, diagnostics, cloud };
struct Spec {
    View command, kind;
    Family family;
};
inline constexpr Spec catalog[] = {{"git add", "git-add", Family::git},
                                   {"git commit", "git-commit", Family::git},
                                   {"git push", "git-push", Family::git},
                                   {"git pull", "git-pull", Family::git},
                                   {"git fetch", "git-fetch", Family::git},
                                   {"git branch", "git-branch", Family::git},
                                   {"git show", "git-show", Family::git},
                                   {"git stash", "git-stash", Family::git},
                                   {"gh run list", "gh-run-list", Family::actions},
                                   {"gh run view", "gh-run-view", Family::actions},
                                   {"npm install", "npm-install", Family::packages},
                                   {"pnpm install", "pnpm-install", Family::packages},
                                   {"yarn install", "yarn-install", Family::packages},
                                   {"bun install", "bun-install", Family::packages},
                                   {"pip install", "pip-install", Family::packages},
                                   {"uv sync", "uv-sync", Family::packages},
                                   {"uv pip install", "uv-pip-install", Family::packages},
                                   {"npm audit", "npm-audit", Family::packages},
                                   {"pnpm audit", "pnpm-audit", Family::packages},
                                   {"npm outdated", "npm-outdated", Family::packages},
                                   {"cargo build", "cargo-build", Family::build},
                                   {"cargo test", "cargo-test", Family::build},
                                   {"cmake", "cmake", Family::build},
                                   {"make", "make", Family::build},
                                   {"ninja", "ninja", Family::build},
                                   {"next build", "next-build", Family::build},
                                   {"vite build", "vite-build", Family::build},
                                   {"webpack", "webpack", Family::build},
                                   {"turbo", "turbo", Family::build},
                                   {"docker build", "docker-build", Family::cloud},
                                   {"docker images", "docker-images", Family::cloud},
                                   {"docker compose ps", "docker-compose-ps", Family::cloud},
                                   {"docker compose logs", "docker-compose-logs", Family::cloud},
                                   {"kubectl describe", "kubectl-describe", Family::cloud},
                                   {"kubectl events", "kubectl-events", Family::cloud},
                                   {"kubectl top", "kubectl-top", Family::cloud},
                                   {"terraform plan", "terraform-plan", Family::cloud},
                                   {"terraform apply", "terraform-apply", Family::cloud},
                                   {"aws", "aws", Family::cloud},
                                   {"golangci-lint", "golangci-lint", Family::diagnostics},
                                   {"go build", "go-build", Family::diagnostics},
                                   {"go vet", "go-vet", Family::diagnostics},
                                   {"biome", "biome", Family::diagnostics},
                                   {"prettier", "prettier", Family::diagnostics},
                                   {"flake8", "flake8", Family::diagnostics},
                                   {"pylint", "pylint", Family::diagnostics},
                                   {"rubocop", "rubocop", Family::diagnostics},
                                   {"rspec", "rspec", Family::diagnostics},
                                   {"gradle", "gradle", Family::diagnostics},
                                   {"mvn", "mvn", Family::diagnostics},
                                   {"dotnet build", "dotnet-build", Family::diagnostics},
                                   {"dotnet test", "dotnet-test", Family::diagnostics},
                                   {"phpunit", "phpunit", Family::diagnostics},
                                   {"prisma", "prisma", Family::diagnostics}};

inline const Spec *lookup(View kind) {
    for (auto &spec : catalog)
        if (spec.kind == kind) return &spec;
    return nullptr;
}

inline bool one_of(View s, std::initializer_list<View> values) {
    return std::find(values.begin(), values.end(), s) != values.end();
}
inline bool starts(View s, View prefix) { return s.substr(0, prefix.size()) == prefix; }
inline bool number(View s) { return !s.empty() && s.find_first_not_of("0123456789") == View::npos; }
inline bool operand(View s) {
    return !s.empty() && s.front() != '-' && s.front() != '/' && s.find("..") == View::npos &&
           s.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./_-") ==
               View::npos;
}

// Finite invocations only. Keep mutating Git/IaC operations, arbitrary build
// targets, interactive selectors, output formats and user-supplied flags out.
inline bool safe(View k, const Args &a, size_t i) {
    const auto n = a.size() - i;
    const View arg = n ? View(a[i]) : View{};
    auto all = [&](auto pred) { return std::all_of(a.begin() + i, a.end(), pred); };
    if (k == "git-branch")
        return all([](View s) {
            return one_of(s, {"-a", "-r", "-v", "-vv", "--list", "--all", "--remotes", "--verbose"});
        });
    if (k == "git-show") return !n || (n == 1 && (operand(arg) || arg == "--stat"));
    if (k == "git-stash") return n == 1 && one_of(arg, {"list", "show"});
    if (k == "git-add" || k == "git-commit") {
        // For commit, -n means --no-verify and can create a real commit.
        if (arg != "--dry-run" && !(k == "git-add" && arg == "-n")) return false;
        ++i;
        return all(operand);
    }
    if (k == "gh-run-list") return !n || (n == 2 && one_of(arg, {"--limit", "-L"}) && number(a[i + 1]));
    if (k == "gh-run-view")
        return (n == 1 || (n == 2 && one_of(a[i + 1], {"--log-failed", "--log", "--exit-status"}))) &&
               number(arg);
    if (k == "docker-images" || k == "docker-compose-ps") return !n || (n == 1 && one_of(arg, {"-a", "--all"}));
    if (k == "docker-compose-logs") {
        if (arg == "--tail" && n >= 2 && number(a[i + 1]))
            i += 2;
        else if (starts(arg, "--tail=") && number(arg.substr(7)))
            ++i;
        return all(operand);
    }
    if (starts(k, "kubectl-")) {
        if (k != "kubectl-events" && !n) return false;
        for (; i < a.size(); ++i) {
            if (one_of(a[i], {"-n", "--namespace"})) {
                if (++i == a.size() || !operand(a[i])) return false;
            } else if (!operand(a[i]) && !one_of(a[i], {"-A", "--all-namespaces", "--containers"}))
                return false;
        }
        return true;
    }
    if (k == "aws")
        return n == 2 && operand(a[i + 1]) &&
               ((arg == "ec2" && starts(a[i + 1], "describe-")) ||
                (one_of(arg, {"ecs", "lambda", "s3api", "dynamodb"}) && starts(a[i + 1], "list-")));
    if (one_of(k, {"npm-outdated", "npm-audit", "pnpm-audit", "next-build", "vite-build", "webpack"})) return !n;
    if (k == "cargo-build")
        return all([](View s) { return one_of(s, {"--locked", "--offline", "--release", "--workspace"}); });
    if (k == "cmake") return n == 2 && arg == "--build" && operand(a[i + 1]);
    if (k == "make" || k == "ninja")
        return !n || (n == 1 && (arg == "all" || (starts(arg, "-j") && number(arg.substr(2)))));
    if (k == "turbo") return (n == 1 && arg == "build") || (n == 2 && arg == "run" && a[i + 1] == "build");
    if (k == "docker-build") return n == 1 && arg == ".";
    if (k == "terraform-plan")
        return std::find(a.begin() + i, a.end(), "-input=false") != a.end() &&
               all([](View s) { return one_of(s, {"-input=false", "-no-color", "-detailed-exitcode"}); });
    if (k == "go-build" || k == "go-vet") return !n || (n == 1 && one_of(arg, {".", "./..."}));
    if (k == "prettier" || k == "biome" || k == "golangci-lint") {
        if (k == "prettier" ? arg != "--check" : k == "biome" ? !one_of(arg, {"check", "lint"}) : arg != "run")
            return false;
        ++i;
        return all([](View s) { return operand(s) || s == "./..."; });
    }
    if (k == "prisma") return n == 1 && arg == "validate";
    if (k == "gradle" || k == "mvn")
        return n == 1 && one_of(arg, {"test", "build", "check", "verify", "compile"});
    return one_of(k, {"pylint", "flake8", "rubocop", "rspec", "dotnet-build", "dotnet-test", "phpunit"}) &&
           all(operand);
}

inline View classify(const Args &a, bool hook) {
    if (a.empty()) return {};
    size_t offset = 1;
    if (a[0] == "git" && a.size() > 1 && a[1] == "--no-pager") ++offset;
    if (a[0] == "kubectl" && a.size() > 2 && one_of(a[1], {"-n", "--namespace"}) && operand(a[2])) offset += 2;
    for (const auto &spec : catalog) {
        auto words = spec.command;
        if (words.substr(0, words.find(' ')) != a[0]) continue;
        size_t i = offset;
        for (auto sep = words.find(' '); sep != View::npos; sep = words.find(' ')) {
            words.remove_prefix(sep + 1);
            if (i == a.size() || a[i++] != words.substr(0, words.find(' '))) {
                words = {};
                break;
            }
        }
        if (words.empty()) continue;
        if (hook) return safe(spec.kind, a, i) ? spec.kind : View{};
        // Output copied from a remote object, a file or a subprocess must
        // never be treated as the enclosing tool's diagnostic stream.
        if (spec.kind == "aws") {
            if (a.size() - i < 2) return {};
            const View op = a[i + 1];
            if (!starts(op, "list-") && !starts(op, "describe-") && op != "get-caller-identity") return {};
        }
        if (spec.kind == "cmake" && i < a.size() && one_of(a[i], {"-E", "-P", "--system-information"})) return {};
        if (spec.kind == "git-show") {
            for (size_t j = i; j < a.size(); ++j)
                if (a[j].find(':') != std::string::npos) return {};
        }
        if (spec.kind == "prettier" && std::find(a.begin() + i, a.end(), "--check") == a.end()) return {};
        for (; i < a.size(); ++i) {
            const View flag = a[i];
            const auto name = flag.substr(0, flag.find('='));
            if (one_of(name, {"-f",       "--follow",   "--watch",     "--watchAll",
                              "--format", "--json",     "--porcelain", "--output-file",
                              "--web",    "--patch",    "-p",          "--interactive",
                              "-i",       "--write",    "--fix",       "--message-format",
                              "-z",       "--help",     "--name-only", "--raw",
                              "--pretty", "--progress", "--stdout",    "-o"}))
                return {};
            if (name == "--output" &&
                !(spec.kind == "aws" && i + 1 < a.size() && one_of(a[i + 1], {"json", "table"})))
                return {};
        }
        return spec.kind;
    }
    return {};
}
} // namespace vif::workflow
