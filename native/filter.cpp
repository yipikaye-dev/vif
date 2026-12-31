#include "filter.hpp"
#include "filter_registry.hpp"
#include "cloud_filters.hpp"
#include "workflows.hpp"
#include "package_filters.hpp"
#include "file_checks.h"
#include "grouped.hpp"
#include "usage.hpp"
#include "telemetry.hpp"
#include <algorithm>
#include <cerrno>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <poll.h>
#include <spawn.h>
#include <string_view>
#include <sys/wait.h>
#include <sys/ioctl.h>
#include <unistd.h>

extern char** environ;

namespace vif {
namespace {
using std::string;
using std::to_string;
using View = std::string_view;
using Args = std::vector<string>;

constexpr View kinds[] = {"git-status","git-log","git-diff","gh-pr-list","gh-pr-view",
    "gh-pr-checks","gh-issue-list","gh-issue-view","docker-ps","docker-logs","kubectl-get","kubectl-logs"};

constexpr View diagnostic_kinds[] = {"tsc","eslint","ruff","mypy","cargo-check","cargo-clippy",
    "pytest","go-test","jest","vitest","playwright"};
bool diagnostic_kind(View name) {
    return std::find(std::begin(diagnostic_kinds),std::end(diagnostic_kinds),name)!=std::end(diagnostic_kinds);
}
bool known(View name) {
    return std::find(std::begin(kinds),std::end(kinds),name)!=std::end(kinds);
}

bool number(View value) {
    return !value.empty() && value.find_first_not_of("0123456789")==View::npos;
}

bool operand(View v) {
    return !v.empty() && v.front()!='-' && v.front()!='/' && v.find("..")==View::npos &&
        v.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._/")==View::npos;
}

// Accept only the value forms for a specific flag, without rewriting argv.
bool option(const Args& args,size_t& i,View short_name,View long_name,bool (*valid)(View)) {
    View arg=args[i];
    if (arg==long_name || (!short_name.empty() && arg==short_name)) {
        if (i+1==args.size() || !valid(args[i+1])) return false;
        ++i;
        return true;
    }
    if (arg.size()>long_name.size() && arg.substr(0,long_name.size())==long_name &&
        arg[long_name.size()]=='=') return valid(arg.substr(long_name.size()+1));
    return !short_name.empty() && arg.substr(0,short_name.size())==short_name &&
        valid(arg.substr(short_name.size()));
}
} // namespace

// Keep discovery's baseline classification stable across versions. The
// additional workflow catalog is used by the hook and explicit filters only.
string filter_kind(const Args& args) {
    if (args.empty() || (args[0]!="git" && args[0]!="gh" && args[0]!="docker" && args[0]!="kubectl")) return {};
    const bool gh=args[0]=="gh", kube=args[0]=="kubectl";
    size_t i=1;
    if (i<args.size() && args[0]=="git" && args[i]=="--no-pager") ++i;
    if (i<args.size() && kube && option(args,i,"-n","--namespace",operand)) ++i;
    if (i>=args.size() || (gh && i+1>=args.size())) return {};
    string kind=args[0]+"-"+args[i++];
    if (gh) kind+="-"+args[i++];
    if (!known(kind)) return {};
    const bool list=kind=="gh-pr-list" || kind=="gh-issue-list";
    const bool logs=kind=="docker-logs" || kind=="kubectl-logs";
    unsigned positional=0;
    for (;i<args.size();++i) {
        const View a=args[i];
        if (kind=="git-diff" && (a=="--cached" || a=="--staged" || a=="--no-color" || a=="--")) continue;
        if (kind=="git-log" && (a=="--no-merges" || a=="--all" || a=="--no-color" || a=="--" ||
            (a.size()>1 && a[0]=='-' && number(a.substr(1))) || option(args,i,"-n","--max-count",number))) continue;
        if (kind=="git-status" && (a=="-b" || a=="--branch" || a=="-uall" || a=="--untracked-files=all")) continue;
        if (list && (option(args,i,"-L","--limit",number) || option(args,i,"-s","--state",operand))) continue;
        if (kind=="gh-pr-checks" && a=="--required") continue;
        if (kind=="docker-ps" && (a=="-a" || a=="--all" || option(args,i,"-n","--last",number))) continue;
        if (kind=="kubectl-get" && (a=="-A" || a=="--all-namespaces")) continue;
        if (logs && option(args,i,"","--tail",number)) continue;
        if (kube && option(args,i,"-n","--namespace",operand)) continue;
        if (kind=="kubectl-logs" && option(args,i,"-c","--container",operand)) continue;
        if (!operand(a)) return {};
        ++positional;
        if (gh && !list && positional==1 && number(a)) continue;
        if (kind=="git-diff" || kind=="git-log" || (kind=="kubectl-get" && positional<=2) ||
            (logs && positional==1)) continue;
        return {};
    }
    return (logs || kind=="kubectl-get") && !positional ? "" : kind;
}

namespace {
using filter_text::trim;
using filter_text::starts;
using filter_text::take;

string status(View raw) {
    if (!starts(raw,"On branch ") && !starts(raw,"HEAD detached ")) return {};
    string out="## ";
    auto first=take(raw);
    out+=starts(first,"On branch ") ? first.substr(10) : first;
    out+='\n';
    enum {other,index,worktree,untracked} section=other;
    while (!raw.empty()) {
        auto line=take(raw), text=trim(line);
        if (text.empty() || starts(line,"  (use \"git ")) continue;
        if (line=="Changes to be committed:") section=index;
        else if (line=="Changes not staged for commit:") section=worktree;
        else if (line=="Untracked files:") section=untracked;
        else if (line.front()=='\t' && section==untracked) out+="?? "+string(line.substr(1))+"\n";
        else if (line.front()=='\t' && (section==index || section==worktree)) {
            auto colon=text.find(':');
            auto label=text.substr(0,colon);
            if (colon==View::npos) return {};
            char c=label=="modified"?'M':label=="new file"?'A':label=="deleted"?'D':
                label=="renamed"?'R':label=="copied"?'C':label=="typechange"?'T':0;
            if (!c) return {};
            out+=section==index ? c : ' ';
            out+=section==index ? ' ' : c;
            out+=' ';
            out+=trim(text.substr(colon+1));
            out+='\n';
        } else {
            section=other;
            out+=line;
            out+='\n';
        }
    }
    return out;
}

string history(View raw) {
    string out;
    while (!raw.empty()) {
        auto head=take(raw);
        if (!starts(head,"commit ")) return {};
        auto hash=head.substr(7);
        hash=hash.substr(0,hash.find(' '));
        if (hash.size()<7 || hash.find_first_not_of("0123456789abcdef")!=View::npos) return {};
        out+=hash.substr(0,12);
        if (head.size()>7+hash.size()) out+=head.substr(7+hash.size());
        bool subject=false;
        while (!raw.empty() && !starts(raw,"commit ")) {
            auto line=take(raw);
            if (line.empty() || starts(line,"Author: ") || starts(line,"Date: ") || starts(line,"Merge: ")) continue;
            if (!starts(line,"    ")) return {};
            if (!subject && !trim(line).empty()) {
                out+=' ';
                out+=trim(line);
                subject=true;
            }
        }
        out+='\n';
    }
    return out;
}

struct Patch {
    View path, raw, metadata;
    std::vector<View> hunks;
    size_t lines = 0, added = 0, removed = 0;
    size_t weight = 4;
    bool special = false;

    // Hunk views refer to the bounded raw input, never copies of file contents.
    explicit Patch(View input) : raw(input) {
        auto rest = input;
        while (!rest.empty()) {
            auto section = rest;
            auto line = take(rest);
            ++lines;
            if (starts(line, "@@ ")) {
                auto size = raw.size() - section.size();
                if (!hunks.empty())
                    hunks.back() = hunks.back().substr(0, hunks.back().size() - section.size());
                else
                    metadata = raw.substr(0, size);
                hunks.push_back(section);
            } else if (!hunks.empty()) {
                added += starts(line, "+");
                removed += starts(line, "-");
            } else if (starts(line, "diff --git ")) {
                auto pos = line.rfind(" b/");
                path = line.substr(pos == View::npos ? 11 : pos + 3);
            } else if (starts(line, "+++ b/"))
                path = line.substr(6);
            else if (starts(line, "rename to ") || starts(line, "deleted file mode ") ||
                     starts(line, "copy to "))
                special = true;
        }
        if (hunks.empty()) metadata = raw;
        const auto base = path.substr(path.rfind('/') + 1);
        auto ends = [&](View suffix) {
            return path.size() >= suffix.size() && path.substr(path.size() - suffix.size()) == suffix;
        };
        if (base == "package-lock.json" || base == "pnpm-lock.yaml" || base == "go.sum" || ends(".lock") ||
            ends(".map") || ends(".pb.go") || ends(".min.js") || ends(".min.css") ||
            path.find(".generated.") != View::npos || path.find("generated/") != View::npos ||
            starts(path, "vendor/") || starts(path, "dist/") || starts(path, "node_modules/"))
            weight = 1;
        else if (starts(path, "src/") || starts(path, "test/") || starts(path, "tests/") || ends(".cpp") ||
                 ends(".hpp") || ends(".h") || ends(".c") || ends(".rs") || ends(".py") || ends(".go") ||
                 ends(".js") || ends(".ts") || ends(".tsx"))
            weight = 8;
    }

    // Reserve enough room up front to identify this file and account for
    // every omitted line. Split the remaining room between its hunks.
    size_t minimum() const { return std::min(raw.size(), metadata.size() + 32); }
    string render(size_t budget) const {
        if (raw.size() <= budget) return string(raw);
        string body(metadata);
        auto left = budget - minimum();
        for (size_t i = 0; i < hunks.size() && left; ++i) {
            auto part = hunks[i];
            auto cap = std::min(left, std::max<size_t>(128, left / (hunks.size() - i)));
            if (part.size() > cap) part = part.substr(0, part.substr(0, cap).rfind('\n') + 1);
            body += part;
            left -= part.size();
        }
        const auto shown =
            std::count(body.begin(), body.end(), '\n') + (!body.empty() && body.back() != '\n');
        body += "[" + to_string(lines - shown) + " diff lines omitted]\n";
        return body;
    }
};

string diff(View raw) {
    constexpr size_t budget = 8192;
    if (raw.size() <= budget || !starts(raw, "diff --git ")) return {};
    std::vector<Patch> files;
    size_t added = 0, removed = 0;
    while (!raw.empty()) {
        auto end = raw.find("\ndiff --git ");
        auto size = end == View::npos ? raw.size() : end + 1;
        if (files.size() >= 16384) return {}; // Pathological count. Pass through.
        files.emplace_back(raw.substr(0, size));
        raw.remove_prefix(size);
        added += files.back().added;
        removed += files.back().removed;
    }
    // Prefer renames/deletions and source over generated content. Within
    // each tier keep git's ordering, including for the diffstat.
    std::stable_sort(files.begin(), files.end(), [](const Patch& a, const Patch& b) {
        if (a.special != b.special) return a.special;
        return a.weight > b.weight;
    });
    string out = to_string(files.size()) + (files.size() == 1 ? " file changed, +" : " files changed, +") +
                 to_string(added) + " -" + to_string(removed) + "\n";
    size_t reserve = 0, weight = 0, omitted = 0;
    std::vector<const Patch*> preview;
    for (const auto& file : files) {
        auto row = string(file.path) + " | +" + to_string(file.added) + " -" + to_string(file.removed) + "\n";
        // Keep a change preview even for large manifests. Unshown files
        // still contribute their exact line counts to the final total.
        if (out.size() + row.size() + reserve + file.minimum() + 256 > budget / 2) {
            omitted += file.lines;
            continue;
        }
        out += row;
        preview.push_back(&file);
        reserve += file.minimum();
        weight += file.weight;
    }
    if (preview.empty()) return {};
    if (files.size() > preview.size())
        out += "[" + to_string(files.size() - preview.size()) + " more files, " + to_string(omitted) +
               " diff lines omitted]\n";
    for (auto file : preview) {
        const auto share = (budget - out.size() - reserve) * file->weight / weight;
        reserve -= file->minimum();
        weight -= file->weight;
        out += file->render(file->minimum() + share);
    }
    return out;
}

// Count only adjacent, byte-identical rows. Leave log text and the final
// newline intact. In tables remove padding between columns.
string rows(View raw, View kind) {
    const bool log=kind=="docker-logs" || kind=="kubectl-logs";
    string out;
    while (!raw.empty()) {
        const auto original=raw;
        auto line=take(raw);
        size_t repeats=1;
        while (!raw.empty()) {
            auto rest=raw;
            if (take(rest)!=line) break;
            raw=rest;
            ++repeats;
        }
        auto group=original.substr(0,original.size()-raw.size());
        size_t before=out.size();
        if (!log) {
            // GitHub CLI prints tab-delimited rows on a pipe. Keep the day
            // and all issue/PR IDs.
            const auto tab=line.rfind('\t');
            if (tab!=View::npos && (kind=="gh-pr-list" || kind=="gh-issue-list")) {
                auto date=line.substr(tab+1);
                if (date.size()==20 && date[4]=='-' && date[7]=='-' && date[10]=='T' && date[19]=='Z')
                    line=line.substr(0,tab+11);
            }
            line=trim(line);
            while (!line.empty()) {
                auto pos=line.find_first_of(" \t");
                out+=line.substr(0,pos);
                if (pos==View::npos) break;
                out+=' ';
                line.remove_prefix(line.find_first_not_of(" \t",pos));
            }
        } else out+=line;
        if (repeats>1) out+=" x"+to_string(repeats);
        if (group.back()=='\n') out+='\n';
        if (out.size()-before>group.size()) {
            out.resize(before);
            out+=group;
        }
    }
    return out;
}

string view_body(View raw) {
    if (!starts(raw,"title:")) return {};
    auto separator=raw.find("\n--\n");
    if (separator==View::npos) return {};
    string out=rows(raw.substr(0,separator+4),"");
    auto body=raw.substr(separator+4);
    if (body.size()<=8192) return out+string(body);
    auto first=body.substr(0,6144).rfind('\n');
    auto last=body.find('\n',body.size()-1536);
    if (first==View::npos || last==View::npos) return out+string(body);
    out+=body.substr(0,first+1);
    out+="["+to_string(last-first)+" body bytes omitted]\n";
    out+=body.substr(last+1);
    return out;
}

// A failed or pending check is a normal result of gh pr checks. Validate
// every row before replacing passing checks with a count. Unexpected output
// (e.g. an API error) and unrelated nonzero exits remain byte-for-byte raw.
string checks(View raw, bool failed) {
    size_t passed = 0;
    string actionable;
    while (!raw.empty()) {
        auto line = take(raw);
        auto tab = line.find('\t');
        if (!tab || tab == View::npos) return {};
        auto fields = line.substr(tab + 1);
        auto state = fields.substr(0, fields.find('\t'));
        if (state == "pass")
            ++passed;
        else if (state == "fail" || state == "pending" || state == "cancel" || state == "skipping" ||
                 state == "skipped") {
            actionable += line;
            actionable += '\n';
        } else
            return {};
    }
    if (failed && actionable.empty()) return {};
    return to_string(passed) + " passed\n" + rows(actionable, "gh-pr-checks");
}

string grouped(View raw) {
    diagnostics::Groups groups;
    string out;
    while (!raw.empty()) {
        auto line = trim(take(raw));
        if (line.size() > 8192 || out.size() > 8192) return {};
        if (diagnostics::test_summary(line)) {
            out += line;
            out += '\n';
        } else
            groups.consume(line);
    }
    auto go = groups.go_totals();
    if (!go.empty()) out += go + "\n";
    const bool clipped = groups.finish(
        [&](const string& text, const string&, unsigned) {
            out += text + "\n";
        },
        [&](const string& title, const string& details) {
            out += title + details + "\n";
        });
    if (clipped) out += "[truncated]\n";
    return out;
}

using filter_text::plain_text;

bool prefix_in(View line, std::initializer_list<View> options) {
    for (auto option : options)
        if (starts(line, option)) return true;
    return false;
}

string git_output(View kind, View raw) {
    if (kind == "git-show" || kind == "git-stash") {
        if (starts(raw, "diff --git ")) return diff(raw);
        const auto split = raw.find("\ndiff --git ");
        if (split != View::npos) {
            auto patch = diff(raw.substr(split + 1));
            if (patch.empty()) return {};
            auto intro = raw.substr(0, split + 1);
            auto subject = history(intro);
            return (subject.empty() ? string(intro) : subject) + patch;
        }
    }
    if (kind == "git-stash" && starts(raw, "stash@{")) {
        string out;
        while (!raw.empty()) {
            const auto line = take(raw);
            auto end = line.find("}: ");
            if (!starts(line, "stash@{") || end == View::npos || !number(line.substr(7, end - 7))) return {};
            out += "#";
            out += line.substr(7, end - 7);
            out += line.substr(end + 2);
            out += '\n';
        }
        return out;
    }
    if (kind == "git-branch") {
        if (!prefix_in(raw, {"  ", "* ", "+ "})) return {};
        return rows(raw, kind);
    }
    // Preserve every conflict/rejection, ref update and hint verbatim. Only
    // collapse known progress, repetitive per-path confirmations and diffstat.
    string out;
    size_t paths = 0, progress = 0;
    while (!raw.empty()) {
        const auto line = take(raw), text = trim(line);
        auto item = starts(text, "remote: ") ? text.substr(8) : text;
        if (prefix_in(item, {"Enumerating objects:", "Counting objects:", "Compressing objects:",
                             "Writing objects:", "Unpacking objects:", "Receiving objects:", "Resolving deltas:",
                             "Updating files:", "Finding sources:"})) {
            ++progress;
            continue;
        }
        if ((kind == "git-add" && prefix_in(text, {"add '", "remove '"})) ||
            prefix_in(text, {"create mode ", "delete mode "}) ||
            (kind == "git-pull" && text.find(" | ") != View::npos &&
             text.find_first_not_of("0123456789 +-\t", text.rfind(" | ") + 3) == View::npos)) {
            if (++paths > 4) continue;
        }
        out += line;
        out += '\n';
    }
    if (paths > 4) out += "[" + to_string(paths - 4) + " more path updates]\n";
    if (progress && out.empty()) out = "[" + to_string(progress) + " progress updates]\n";
    return paths > 4 || progress ? out : string{};
}

string actions(View kind, View raw) {
    if (kind == "gh-run-list") {
        if (!prefix_in(raw, {"STATUS", "completed\t", "queued\t", "in_progress\t", "waiting\t"})) return {};
        string out;
        while (!raw.empty()) {
            auto line = take(raw);
            if (starts(line, "completed\t")) line.remove_prefix(10);
            out += line;
            out += '\n';
        }
        return rows(out, kind);
    }
    // gh run view --log-failed emits JOB<TAB>STEP<TAB>ISO_DATE message.
    // Retain step boundaries and all unrecognized lines, including stack frames.
    string out;
    const View original = raw;
    View previous;
    bool parsed = false;
    while (!raw.empty()) {
        View line = take(raw);
        auto tab = line.find('\t');
        if (tab != View::npos) tab = line.find('\t', tab + 1);
        if (tab != View::npos) {
            auto message = line.substr(tab + 1);
            auto time = message.substr(0, message.find(' '));
            if (time.size() >= 20 && time.size() <= 36 && time[4] == '-' && time[7] == '-' && time[10] == 'T' &&
                time.back() == 'Z' && time.size() < message.size()) {
                parsed = true;
                auto step = line.substr(0, tab);
                if (step != previous) {
                    previous = step;
                    out += step;
                    out += '\n';
                }
                line = message.substr(time.size() + 1);
                if (prefix_in(line, {"##[group]", "##[endgroup]", "Current runner version:", "Runner name:",
                                     "Runner group name:", "Machine name:", "Prepare workflow directory",
                                     "Prepare all required actions", "Getting action download info",
                                     "Download action repository ", "Post job cleanup."}))
                    continue;
            }
        }
        out += line;
        out += '\n';
    }
    if (parsed) return rows(out, "docker-logs");
    if (starts(original, "✓ ") || starts(original, "X ") || original.find("\nJOBS\n") != View::npos)
        return rows(original, kind);
    return {};
}

string build_output(View raw, bool failed) {
    string out, last;
    size_t steps = 0;
    auto input = raw;
    while (!input.empty()) {
        const auto line = take(input), text = trim(line);
        const auto stop = text.find(']');
        const bool counter = starts(text, "[") && stop != View::npos && stop > 2 &&
                             text.find_first_not_of("0123456789 /%", 1) == stop;
        const bool progress =
            prefix_in(text, {"Compiling ",
                             "Checking ",
                             "Fresh ",
                             "Downloading ",
                             "Downloaded ",
                             "Building ",
                             "Linking ",
                             "transforming (",
                             "rendering chunks",
                             "computing gzip size",
                             "Creating an optimized production build",
                             "Generating static pages (",
                             "✓ Compiled ",
                             "✓ built in ",
                             "Finished `",
                             "Finished release ",
                             "Finished dev ",
                             "✓ Generating static pages",
                             "-- Detecting ",
                             "-- Looking for ",
                             "-- Checking ",
                             "gcc -",
                             "g++ -",
                             "cc -",
                             "c++ -",
                             "clang -",
                             "clang++ -"}) ||
            counter || (starts(text, "test ") && text.size() >= 7 && text.substr(text.size() - 7) == " ... ok");
        if (progress && !diagnostics::diagnostic(text, true) && text.find("warning") == View::npos &&
            text.find("WARNING") == View::npos && text.find("FAILED") == View::npos) {
            ++steps;
            last = text;
        } else if (!text.empty()) {
            out += line;
            out += '\n';
        }
    }
    // A filter sees one channel only. Do not infer a successful build from
    // the absence of diagnostics on that channel.
    if (!steps) return grouped(raw);
    if (out.empty()) return failed ? string{} : last + "\n";
    if (failed) {
        auto summary = grouped(out);
        if (!summary.empty() && summary.size() < out.size() &&
            (summary.find("error") != string::npos || summary.find("FAILED") != string::npos) &&
            out.find("warning") == string::npos)
            return summary;
    }
    return rows(out, "docker-logs");
}

string compact(View kind, View raw, bool failed) {
    if (raw.size() < 1024 || !vif_valid_text(raw.data(), raw.size(), 0)) return {};
    auto spec = workflow::lookup(kind);
    string plain;
    if (raw.find_first_of("\033\r") != View::npos) {
        if (!spec || !plain_text(raw, plain)) return {};
        raw = plain;
    }
    if (spec) {
        using workflow::Family;
        switch (spec->family) {
        case Family::cloud:
            return cloud::compact(kind, raw, failed);
        case Family::git:
            return git_output(kind, raw);
        case Family::actions:
            return actions(kind, raw);
        case Family::packages:
            return packages::compact(kind, raw, failed);
        case Family::build:
            return build_output(raw, failed);
        case Family::diagnostics:
            return grouped(raw);
        }
    }
    if (kind == "gh-pr-checks") return checks(raw, failed);
    if (failed) return {};
    if (diagnostic_kind(kind)) return grouped(raw);
    if (kind == "git-status") return status(raw);
    if (kind == "git-log") return history(raw);
    if (kind == "git-diff") return diff(raw);
    if (kind == "gh-pr-view" || kind == "gh-issue-view") return view_body(raw);
    if ((kind == "gh-pr-list" || kind == "gh-issue-list") && !starts(raw, "#") && !starts(raw, "ID ") &&
        !starts(raw, "NUMBER ") && !number(raw.substr(0, raw.find_first_of(" \t\n"))))
        return {};
    if (kind == "docker-ps" && !starts(raw, "CONTAINER ID")) return {};
    if (kind == "kubectl-get" && !starts(raw, "NAME ") && !starts(raw, "NAMESPACE ") && !starts(raw, "NAME\t") &&
        !starts(raw, "NAMESPACE\t"))
        return {};
    return rows(raw, kind);
}

struct Output {
    size_t in = 0, out = 0;
    string pending;
    bool filter;
    int target = STDOUT_FILENO;
    bool write_all(View bytes) {
        while (!bytes.empty()) {
            auto n = write(target, bytes.data(), bytes.size());
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return false;
            out += size_t(n);
            bytes.remove_prefix(size_t(n));
        }
        return true;
    }
    bool flush(View kind = {}, int code = 0, const declarative::Engine* engine=nullptr) {
        filter = false;
        if (pending.empty()) return true;
        string result;
        if (!kind.empty()) {
            try {
                result = engine ? declarative::evaluate(*engine,pending,code).bytes : compact(kind,pending,code!=0);
            } catch (const std::exception &) {
                result.clear();
                engine=nullptr;
            }
        }
        bool ok = write_all((engine || !result.empty()) && result.size() < pending.size() ? result : pending);
        pending.clear();
        return ok;
    }
    bool accept(View bytes) {
        in += bytes.size();
        if (filter && in <= 4 * 1024 * 1024) {
            pending.append(bytes);
            return true;
        }
        return flush() && write_all(bytes);
    }
};

// Drain both streams together: many compilers, package managers and Git
// progress writers send their entire report to stderr. Never combine streams
// or wait for one to close while the other fills the kernel pipe.
bool drain(int source, Output &out, int errors = -1, Output *err = nullptr, pid_t child = 0) {
    pollfd pipes[] = {{source, POLLIN, 0}, {errors, POLLIN, 0}};
    Output *sink[] = {&out, err};
    const int count = errors < 0 ? 1 : 2;
    int open = count;
    char buffer[32768];
    using Clock = std::chrono::steady_clock;
    auto probe = Clock::now() + std::chrono::milliseconds(200);
    while (open) {
        const int ready = poll(pipes, count, 200);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) return false;
        if (child && (!ready || Clock::now() >= probe)) {
            probe = Clock::now() + std::chrono::milliseconds(200);
            siginfo_t info{};
            if (!waitid(P_PID, child, &info, WEXITED | WNOHANG | WNOWAIT) && info.si_pid == child) {
                // A background worker can inherit the pipes and keep writing.
                // Finish only the bytes already queued when our child exited.
                for (int i = 0; i < count; ++i) {
                    int left = 0;
                    if (pipes[i].fd < 0 || ioctl(pipes[i].fd, FIONREAD, &left) < 0) continue;
                    while (left > 0) {
                        auto n = read(pipes[i].fd, buffer, std::min(size_t(left), sizeof buffer));
                        if (n < 0 && errno == EINTR) continue;
                        if (n <= 0 || !sink[i]->accept({buffer, size_t(n)})) return false;
                        left -= int(n);
                    }
                }
                break;
            }
        }
        if (!ready) {
            for (int i = 0; i < count; ++i)
                if (!sink[i]->pending.empty() && !sink[i]->flush()) return false;
            continue;
        }
        for (int i = 0; i < count; ++i) {
            if (!pipes[i].revents) continue;
            auto n = read(pipes[i].fd, buffer, sizeof buffer);
            if (n < 0 && errno == EINTR) continue;
            if (n < 0) return false;
            if (!n) {
                pipes[i].fd = -1;
                --open;
            } else if (!sink[i]->accept({buffer, size_t(n)}))
                return false;
        }
    }
    return true;
}

struct Channel {
    int in = -1, out = -1;
    bool setup(posix_spawn_file_actions_t &actions, int target) {
        int fds[2];
        if (pipe(fds)) return false;
        in = fds[0];
        out = fds[1];
        return in > STDERR_FILENO && !posix_spawn_file_actions_adddup2(&actions, out, target) &&
               !posix_spawn_file_actions_addclose(&actions, in) &&
               !posix_spawn_file_actions_addclose(&actions, out);
    }
    void finish() {
        if (out >= 0) close(out);
        out = -1;
    }
    void reset() {
        finish();
        if (in >= 0) close(in);
        in = -1;
    }
    ~Channel() { reset(); }
};

int run(char **argv, Output &output, Output &errors, bool capture) {
    Channel stdout_pipe, stderr_pipe;
    posix_spawn_file_actions_t actions;
    if (capture && posix_spawn_file_actions_init(&actions)) capture = false;
    if (capture && (!stdout_pipe.setup(actions, STDOUT_FILENO) ||
                    (errors.filter && !stderr_pipe.setup(actions, STDERR_FILENO)))) {
        posix_spawn_file_actions_destroy(&actions);
        stdout_pipe.reset();
        stderr_pipe.reset();
        capture = false;
    }
    pid_t child;
    std::signal(SIGPIPE, SIG_DFL);
    auto safe=telemetry::child_environment(environ);
    const int error = posix_spawnp(&child, argv[0], capture ? &actions : nullptr, nullptr, argv, safe.empty()?environ:safe.data());
    std::signal(SIGPIPE, SIG_IGN);
    if (capture) {
        posix_spawn_file_actions_destroy(&actions);
        stdout_pipe.finish();
        stderr_pipe.finish();
        if (!error) drain(stdout_pipe.in, output, stderr_pipe.in, &errors, child);
        stdout_pipe.reset();
        stderr_pipe.reset();
    }
    if (error) {
        std::cerr << "vif: " << argv[0] << ": " << std::strerror(error) << '\n';
        return error == ENOENT ? 127 : 126;
    }
    int status;
    while (waitpid(child, &status, 0) < 0)
        if (errno != EINTR) return 1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
} // namespace

declarative::Args declarative::native_names() {
    Args out;
    for (auto k : kinds) out.emplace_back(k);
    for (auto &k : workflow::catalog) out.emplace_back(k.kind);
    for (auto k : diagnostic_kinds) out.emplace_back(k);
    return out;
}

int filter_cli(int argc, char **argv) {
    const View mode = argv[1];
    if (argc == 3 && (View(argv[2]) == "--help" || View(argv[2]) == "-h")) {
        std::cout << "vif run [--filter-file FILE] -- PROGRAM [ARG ...]\nvif bypass -- PROGRAM [ARG ...]\n"
                     "vif filter KIND < input\nvif filter --filter-file FILE < input\n"
                     "vif filter --list [--json]\nvif filter --test FILE_OR_FIXTURE_DIR\nNative kinds:";
        for (const auto &name : declarative::native_names()) std::cout << ' ' << name;
        std::cout << "\nSee --list for bundled and local filters. VIF_ROUTE_BYPASS=1 disables filtering.\n";
        return 0;
    }
    const bool stdin_filter = mode == "filter";
    if (stdin_filter && argc >= 3) {
        if (View(argv[2]) == "--list") {
            if (argc == 3 || (argc == 4 && View(argv[3]) == "--json")) return declarative::list(argc == 4);
            throw std::invalid_argument("Expected --list [--json]");
        }
        if (View(argv[2]) == "--test") {
            if (argc == 4) return declarative::test(argv[3]);
            throw std::invalid_argument("Expected --test FILE_OR_FIXTURE_DIR");
        }
    }
    string file, kind;
    int pos = 2;
    const bool routed = mode == "run" && pos < argc && View(argv[pos]) == "--routed";
    if (routed) ++pos;
    if (!routed && mode != "bypass" && pos < argc && View(argv[pos]) == "--filter-file") {
        if (++pos >= argc || !*argv[pos]) throw std::invalid_argument("Expected --filter-file FILE");
        file = argv[pos++];
    }
    Args cmd;
    if (stdin_filter) {
        for (; pos < argc; ++pos) {
            if (!kind.empty()) kind += '-';
            kind += argv[pos];
        }
        if (kind.empty() && file.empty()) throw std::invalid_argument("Expected filter KIND");
        for (auto &ch : kind)
            if (ch == ' ' || ch == ':' || ch == '.') ch = '-';
    } else {
        if (pos + 1 >= argc || View(argv[pos]) != "--" || !*argv[pos + 1])
            throw std::invalid_argument("Expected -- PROGRAM [ARG ...]");
        ++pos;
        cmd.assign(argv + pos, argv + argc);
        cmd[0] = cmd[0].substr(cmd[0].rfind('/') + 1);
        if (file.empty() && !routed) {
            kind = filter_kind(cmd);
            if (kind.empty()) kind = workflow::classify(cmd, false);
        }
    }
    if (mode == "bypass" && setenv("VIF_ROUTE_BYPASS", "1", 1))
        throw std::runtime_error("Could not set VIF_ROUTE_BYPASS");
    const auto *bypass = std::getenv("VIF_ROUTE_BYPASS");
    const bool disabled = bypass && View(bypass) == "1";
    usage::Log log(std::getenv("VIF_LOG"));
    const auto start = std::chrono::steady_clock::now();
    std::optional<declarative::Selection> rule;
    if (!file.empty() || (!known(kind) && !diagnostic_kind(kind) && !workflow::lookup(kind))) {
        if (!disabled) rule = declarative::select(cmd, kind, file, routed);
        // Never log a local rule name or any part of its configuration.
        kind = rule ? "declarative" : "";
    }
    Output bytes{0, 0, {}, !kind.empty() && !disabled};
    const bool extended = rule || workflow::lookup(kind) != nullptr;
    Output errors{0, 0, {}, bytes.filter && extended && !isatty(STDERR_FILENO), STDERR_FILENO};
    int code = 0;
    if (stdin_filter) {
        if (isatty(STDIN_FILENO)) throw std::invalid_argument("Pipe the command output into vif filter KIND");
        if (!drain(STDIN_FILENO, bytes)) code = 1;
    } else {
        // Preserve inherited terminal descriptors for interactive bypasses.
        const bool interactive = extended && isatty(STDIN_FILENO) && isatty(STDOUT_FILENO);
        code = run(argv + pos, bytes, errors,
                   !interactive && (bytes.filter || (log.fd >= 0 && !isatty(STDOUT_FILENO))));
    }
    const auto *engine = rule ? &rule->engine : nullptr;
    if (!bytes.flush(kind, code, engine) && stdin_filter) code = 1;
    errors.flush(kind, code, engine);
    bytes.in += errors.in;
    bytes.out += errors.out;
    if (log.fd >= 0) {
        const Metrics metrics{bytes.in, false, bytes.out < bytes.in, code ? "command" : nullptr};
        log.append(start, argv[1], {{"op", kind.empty() ? "passthrough" : kind}}, metrics, bytes.out,code);
    }
    if (telemetry::enabled()) {
        auto us=std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now()-start).count();
        telemetry::cli(mode,us,bytes.in,bytes.out,code,code?"command":nullptr);
    }
    return code;
}
} // namespace vif
