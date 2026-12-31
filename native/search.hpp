// Included by execute.cpp inside the query implementation namespace.
// Direct operands and recursive discovery feed the same bounded scan.
// Keep the walk, ignore rules, input accounting and delivery in one thread.
// Workers can finish in any order without changing output or limits.
struct SearchFile {
    string path;
    int parent;
    string name;
    struct stat st;
    bool requested;
    string data{};
    struct Hit { uint32_t line, offset; };
    std::vector<Hit> hits{};
    std::exception_ptr failure{};
    bool binary = false;

    // A verified, unanchored literal without line breaks is already a hit.
    // Advance past that row before seeking again, including for overlapping
    // alternatives. Offsets still feed the common context and budget logic.
    template<size_t N>
    void literal_hits(const Workspace& fs, size_t limit, const std::array<View,N>& words) {
        View part(data);
        uint32_t line = 0;
        while (!part.empty()) {
            const auto at = SearchLiterals::find_any(part,words);
            if (at == View::npos) break;
            const auto skip = part.rfind('\n',at) + 1;
            line += std::count(part.begin(),part.begin()+skip,'\n') + 1;
            hits.push_back({line,uint32_t(data.size()-part.size()+skip)});
            if (hits.size()>limit) break;
            if ((hits.size() & 1023) == 0) fs.check_time();
            const auto end = part.find('\n',at);
            if (end == View::npos) break;
            part.remove_prefix(end+1);
        }
    }

    void scan(const Workspace& fs, const Pattern& pattern, size_t limit) {
        auto fd = Workspace::open_entry(parent,name,st);
        data = OpenInput{fd.get(),st}.read_all();
        if (!text_file(data)) {
            if (requested) throw std::runtime_error("Expected a text file");
            binary = true;
            return;
        }

        const auto& words = pattern.literals.needles;
        if (pattern.literals.exact && words.size()<=4 &&
            std::all_of(words.begin(),words.end(),[](const SearchLiterals::Needle& n) {
                return !n.prefix && !n.suffix && n.text.find_first_of("\r\n") == string::npos;
            })) {
            switch (words.size()) {
            case 1: return literal_hits<1>(fs,limit,{words[0].text});
#if (defined(__aarch64__) && defined(__ARM_NEON) && !defined(__AARCH64EB__)) || defined(__SSE2__)
            case 2: return literal_hits<2>(fs,limit,{words[0].text,words[1].text});
            case 3: return literal_hits<3>(fs,limit,{words[0].text,words[1].text,words[2].text});
            case 4: return literal_hits<4>(fs,limit,{words[0].text,words[1].text,words[2].text,words[3].text});
#endif
            }
        }

        View part(data);
        // Advance to the earliest candidate from any alternative. Remember
        // each next hit (including npos) so a sparse branch is scanned once
        // even if another branch occurs on every line.
        struct Seek { View text; size_t next; };
        std::array<Seek, SearchLiterals::max_needles> seeks;
        size_t count = 0;
        for (const auto& needle : pattern.literals.needles) {
            View text(needle.text);
            while (text.size() > 1 && (text.front() == ' ' || text.front() == '\t')) text.remove_prefix(1);
            seeks[count++] = {text, 0};
        }
        uint32_t line = 0, probes = 0;
        while (!part.empty()) {
            if ((++probes & 1023) == 0) fs.check_time();
            if (count && (!line || part.size() >= 1024)) {
                const size_t start = data.size() - part.size();
                size_t at = View::npos;
                for (size_t i=0; i<count; ++i) {
                    auto& seek = seeks[i];
                    if (!start || seek.next < start) {
                        auto pos = SearchLiterals::find(part,seek.text);
                        seek.next = pos == View::npos ? pos : start + pos;
                    }
                    at = std::min(at, seek.next);
                }
                if (at == View::npos) break;
                const auto skip = part.rfind('\n',at - start) + 1;
                line += std::count(part.begin(),part.begin()+skip,'\n');
                part.remove_prefix(skip);
            }
            const auto start = data.size() - part.size();
            auto row = next_line(part);
            ++line;
            if (pattern.match(row,true)) {
                hits.push_back({line,uint32_t(start)});
                if (hits.size()>limit) break;
            }
        }
    }
};

struct SearchResult { size_t files; bool limited; };

template<class Scan>
SearchResult scan_search(Workspace& fs, const Json& args, size_t default_context, Scan consume, bool direct) {
    const auto limit = number(args,"limit",100,10000);
    const auto context = number(args,"context_lines",default_context,10,0);
    Pattern pattern(args,true,fs);
    size_t matches = 0, delivered = 0;

    // Offsets refer to validated input, not copies of match/context lines.
    auto emit = [&](const SearchFile& file) {
        if (file.failure) std::rethrow_exception(file.failure);
        if (file.binary) { ++fs.skipped; return true; }
        ++delivered;
        const View data(file.data);
        for (size_t i=0; i<file.hits.size(); ++i) {
            if (++matches>limit) return false;
            const auto hit = file.hits[i];
            auto part = data.substr(hit.offset);
            auto row = next_line(part);
            if (!consume(file.path,hit.line,row,true,context,data.substr(0,hit.offset),part)) return false;
            for (size_t n=1; n<=context && !part.empty(); ++n) {
                if (i+1<file.hits.size() && hit.line+n>=file.hits[i+1].line) break;
                auto before = data.substr(0,data.size()-part.size());
                row = next_line(part);
                if (!consume(file.path,hit.line+n,row,false,context,before,part)) return false;
            }
        }
        return true;
    };

    std::vector<SearchFile> jobs;
    std::vector<Descriptor> parents;
    string last_parent;
    size_t bytes = 0;
    bool stopped = false;
    auto flush = [&] {
        if (jobs.empty()) return true;
        size_t workers = 1;
        if (jobs.size()>=24 || (jobs.size()>=2 && bytes>=256*1024)) {
            workers = std::min<size_t>({6, jobs.size(), std::max(1u,std::thread::hardware_concurrency())});
        }
        // Claim files in discovery order. Once the claimed prefix contains
        // limit+1 hits, no later file can affect either output or truncation.
        // Never abandon an already claimed file: it may precede those hits.
        const size_t remaining = limit-matches;
        std::atomic<size_t> next{0}, found{0};
        auto run = [&](const Pattern& local) {
            while (found.load(std::memory_order_relaxed)<=remaining) {
                auto i = next.fetch_add(1,std::memory_order_relaxed);
                if (i>=jobs.size()) break;
                try {
                    fs.check_time();
                    jobs[i].scan(fs,local,remaining);
                    if (!jobs[i].hits.empty())
                        found.fetch_add(jobs[i].hits.size(),std::memory_order_relaxed);
                } catch (...) { jobs[i].failure = std::current_exception(); }
            }
        };
        std::vector<std::future<void>> pool;
        for (size_t i=1; i<workers && found.load(std::memory_order_relaxed)<=remaining; ++i) {
            try {
                pool.push_back(std::async(std::launch::async,[&]{ run(Pattern(pattern)); }));
            } catch (const std::system_error& e) {
                if (e.code()!=std::errc::resource_unavailable_try_again) throw;
                break; // The calling thread can finish with fewer workers.
            }
        }
        run(pattern);
        for (auto& worker : pool) worker.get();
        const size_t scanned = std::min(next.load(std::memory_order_relaxed), jobs.size());
        for (size_t i=scanned;i<jobs.size();++i) {
            const size_t unused = size_t(jobs[i].st.st_size);
            fs.budget.bytes -= unused; // release reservations for the next batch op
            bytes -= unused;
        }
        if (fs.budget.metrics) fs.budget.metrics->input_bytes += bytes;
        for (size_t i=0;i<scanned;++i)
            if (!emit(jobs[i])) { stopped = true; break; }
        jobs.clear();
        parents.clear();
        bytes = 0;
        return !stopped;
    };

    const auto paths = args.contains("paths") ? &array(args,"paths") : nullptr;
    auto queue = [&](const string& path,int dir,const string& name,const struct stat& st,bool requested) {
        if (!fs.scanned.insert(path).second) return true;
        if (fs.scanned.size()>8192) {
            if (!flush()) return false;
            throw ScanLimit("Too many files. Narrow paths or globs.");
        }
        if (st.st_size<0 || uint64_t(st.st_size)>Workspace::max_file) {
            if (requested) throw std::runtime_error("File exceeds input limit");
            if (!flush()) return false;
            ++fs.skipped;
            return true;
        }
        const auto size = size_t(st.st_size);
        if (size > Workspace::max_input - fs.budget.bytes) {
            if (!flush()) return false;
            throw ScanLimit("Code scan exceeds 128 MiB. Narrow paths or globs.");
        }
        fs.budget.bytes += size;
        if (requested && paths && paths->size()==1) {
            // A single explicit file borrows the already-open parent directly.
            SearchFile job{path,dir,name,st,true};
            job.scan(fs,pattern,limit);
            if (fs.budget.metrics) fs.budget.metrics->input_bytes += size;
            stopped = !emit(job);
            return !stopped;
        }
        // Keep descriptors open across nested walks. A numeric fd alone
        // cannot identify the parent because the OS can reuse it.
        const View parent = View(path).substr(0,path.size()-name.size());
        if (parents.empty() || parent!=last_parent) {
            parents.emplace_back(fcntl(dir,F_DUPFD_CLOEXEC,0));
            last_parent = parent;
        }
        jobs.push_back({path,parents.back().get(),name,st,requested});
        bytes += size;
        return (jobs.size()<192 && bytes<8*1024*1024 && parents.size()<32) || flush();
    };
    fs.respect_ignore = args.value("respect_gitignore",true);
    if (args.contains("globs"))
        for (const auto& g:array(args,"globs")) fs.globs.emplace_back(g.get<string>());

    // CLI operands name a file directly, as in rg. Directory operands and
    // discovery still apply inherited .gitignore rules. MCP retains its
    // configured ignore policy for every input, including explicit files.
    if (!paths) fs.walk(fs.root.get(),"","",queue);
    else for (const auto& value:*paths) {
        const auto path = Workspace::relative(value.get<string>());
        if (direct && !path.empty() && fs.globs.empty()) {
            bool file = fs.at_file(path,fs.root.get(),[&](int dir,const string& name) {
                const auto st = Workspace::metadata(dir,name);
                if (S_ISDIR(st.st_mode)) return false;
                if (!S_ISREG(st.st_mode) || st.st_nlink!=1)
                    throw std::runtime_error("Links and special files are disabled");
                queue(path,dir,name,st,true);
                return true;
            });
            if (stopped) break;
            if (file) continue;
        }
        if (!fs.walk(fs.root.get(),"",path,queue)) break;
    }
    if (!stopped) flush();
    // Keep the result count logical when workers read ahead of a cutoff.
    return {delivered,matches>limit};
}
