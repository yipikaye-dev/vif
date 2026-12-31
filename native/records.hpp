// Included inside the native executor. Predicates compile once per query.
// Logfmt fields are views into a shard unless unescaping is necessary.
// IDs, counters and nanosecond timestamps routinely exceed the exact integer
// range of a double. Retain sign and magnitude when comparing integer tokens.
struct Numeric {
    double value = 0;
    uint64_t magnitude = 0;
    bool integral = false;

    bool parse(View src) {
        if (src.empty() || src.size() > 128) return false;
        const bool negative = src.front() == '-';
        auto digits = src.substr(negative || src.front() == '+');
        const auto end = digits.data() + digits.size();
        auto parsed = std::from_chars(digits.data(), end, magnitude);
        if (parsed.ec == std::errc{} && parsed.ptr == end) {
            integral = true;
            value = negative ? -double(magnitude) : double(magnitude);
            return true;
        }
        if (src.find_first_not_of("0123456789.eE+-") != View::npos) return false;
        char buf[129];
        std::memcpy(buf, src.data(), src.size());
        buf[src.size()] = 0;
        char* tail = nullptr;
        value = std::strtod(buf, &tail);
        return tail == buf + src.size() && std::isfinite(value);
    }

    int compare(const Numeric& rhs) const {
        if (value != rhs.value) return value < rhs.value ? -1 : 1;
        if (!integral || !rhs.integral || magnitude == rhs.magnitude) return 0;
        return (value < 0 ? -1 : 1) * (magnitude < rhs.magnitude ? -1 : 1);
    }
};

enum class Scalar { logfmt, json_text, boolean, number };

struct Predicate {
    enum Comparison { exact, equal_number, between, lt, le, gt, ge } kind = exact;
    string field, text;
    Scalar type = Scalar::json_text;
    Numeric lower, upper;

    Predicate(string name, const Json& arg) : field(std::move(name)) {
        if (arg.is_array()) {
            if (arg.size() != 2 || !arg[0].is_number() || !arg[1].is_number() ||
                !lower.parse(arg[0].dump()) || !upper.parse(arg[1].dump()) || lower.compare(upper) > 0)
                throw std::invalid_argument("Expected ordered numeric [min,max]");
            kind = between;
        } else if (arg.is_number()) {
            kind = equal_number;
            type = Scalar::number;
            if (!lower.parse(arg.dump())) throw std::invalid_argument("Expected finite number");
        } else if (arg.is_boolean()) {
            text = arg.dump();
            type = Scalar::boolean;
        } else if (arg.is_string()) {
            text = arg.get<string>();
            if (!text.empty() && (text[0] == '<' || text[0] == '>')) {
                const bool inclusive = text.size() > 1 && text[1] == '=';
                if (lower.parse(View(text).substr(inclusive ? 2 : 1)))
                    kind = text[0] == '<' ? (inclusive ? le : lt) : (inclusive ? ge : gt);
                else if (inclusive)
                    throw std::invalid_argument("Invalid numeric comparison in where");
            }
        } else
            throw std::invalid_argument("Expected scalar or numeric range in where");
    }

    bool accepts(View value, Scalar source) const {
        if ((kind == exact || kind == equal_number) && source != Scalar::logfmt && source != type)
            return false;
        if (kind == exact) return value == text;
        Numeric x;
        if (!x.parse(value)) return false;
        const auto cmp = x.compare(lower);
        switch (kind) {
        case between:
            return cmp >= 0 && x.compare(upper) <= 0;
        case lt:
            return cmp < 0;
        case le:
            return cmp <= 0;
        case gt:
            return cmp > 0;
        case ge:
            return cmp >= 0;
        default:
            return cmp == 0;
        }
    }
};

struct Fields {
    string group, unique;
    std::vector<Predicate> tests;
    explicit Fields(const Json& args) {
        auto valid = [](const string& name) {
            if (name.empty() || name.size() > 256 || name.find('\0') != string::npos)
                throw std::invalid_argument("Expected nonempty field name up to 256 bytes");
        };
        if (args.contains("group_by")) {
            if (args.contains("group")) throw std::invalid_argument("Choose group or group_by");
            group = args.at("group_by").get<string>();
            valid(group);
        }
        if (args.contains("unique_by")) {
            unique = args.at("unique_by").get<string>();
            valid(unique);
        }
        if (!args.contains("where")) return;
        const auto& where = args.at("where");
        if (!where.is_object() || where.size() > 32)
            throw std::invalid_argument("Expected where object with at most 32 fields");
        for (auto it = where.begin(); it != where.end(); ++it) {
            valid(it.key());
            tests.emplace_back(it.key(), it.value());
        }
    }
};

// One reader per worker. All output views are consumed before the next row.
class RecordReader {
    const Fields& fields;
    uint64_t matched = 0;
    bool found = false;
    string storage, identifier;
    View value;
    std::set<string>* collect = nullptr;

    bool field(View name, View field_value, Scalar source = Scalar::logfmt) {
        if (collect && name.size() <= 128 && collect->size() < 32) collect->emplace(name);
        for (size_t i = 0; i < fields.tests.size(); ++i) {
            auto& test = fields.tests[i];
            if (name == test.field) {
                if (!test.accepts(field_value, source)) return false;
                matched |= uint64_t(1) << i;
                break;
            }
        }
        if (name == fields.group && !fields.group.empty()) {
            value = field_value;
            found = true;
        }
        // Copy before JSON SAX or escaped logfmt releases its scratch buffer.
        if (!fields.unique.empty() && name == fields.unique) identifier.assign(field_value);
        return true;
    }

    bool logfmt(View s) {
        while (!s.empty()) {
            while (!s.empty() && (s[0] == ' ' || s[0] == '\t'))
                s.remove_prefix(1);
            if (s.empty()) break;
            size_t n = 0;
            while (n < s.size() && s[n] != '=' && s[n] != ' ' && s[n] != '\t')
                ++n;
            if (n == s.size()) break;
            View name = s.substr(0, n);
            const bool assignment = s[n] == '=';
            s.remove_prefix(n + 1);
            if (!assignment) continue; // timestamp or message prefix
            if (name.empty()) return false;
            if (!s.empty() && s.front() == '"') {
                bool escaped = false;
                size_t i = 1;
                for (; i < s.size() && s[i] != '"'; ++i) {
                    if (s[i] == '\\') {
                        ++i;
                        escaped = true;
                    }
                }
                if (i >= s.size() || (i + 1 < s.size() && s[i + 1] != ' ' && s[i + 1] != '\t')) return false;
                if (!escaped) {
                    if (!field(name, s.substr(1, i - 1))) return false;
                } else {
                    auto decoded = Json::parse(s.begin(), s.begin() + i + 1, nullptr, false);
                    if (!decoded.is_string()) return false;
                    auto& text = decoded.get_ref<string&>();
                    if (name == fields.group) {
                        storage = std::move(text);
                        if (!field(name, storage)) return false;
                    } else if (!field(name, text))
                        return false;
                }
                s.remove_prefix(i + 1);
            } else {
                size_t end = 0;
                while (end < s.size() && s[end] != ' ' && s[end] != '\t')
                    ++end;
                if (!field(name, s.substr(0, end))) return false;
                s.remove_prefix(end);
            }
        }
        return true;
    }

    // SAX visits scalar fields without constructing a DOM for every log line.
    // Keys and strings from the parser expire at the end of each callback.
    struct JsonFields {
        RecordReader& reader;
        std::string name;
        size_t depth = 0;
        bool start_object(size_t) { return ++depth <= 64; }
        bool end_object() {
            --depth;
            return true;
        }
        bool start_array(size_t) { return ++depth <= 64; }
        bool end_array() {
            --depth;
            return true;
        }
        bool key(std::string& key) {
            if (depth == 1) name = key;
            return true;
        }
        bool scalar(View text, Scalar source = Scalar::number) {
            if (depth != 1) return true;
            if (name == reader.fields.group && !name.empty()) {
                reader.storage.assign(text);
                text = reader.storage;
            }
            return reader.field(name, text, source);
        }
        bool string(std::string& value) { return scalar(value, Scalar::json_text); }
        bool boolean(bool value) { return scalar(value ? "true" : "false", Scalar::boolean); }
        template <class T> bool integer(T n) {
            char buf[32];
            auto end = std::to_chars(buf, buf + sizeof(buf), n).ptr;
            return scalar(View(buf, end - buf));
        }
        bool number_unsigned(Json::number_unsigned_t n) { return integer(n); }
        bool number_integer(Json::number_integer_t n) { return integer(n); }
        bool number_float(double, const std::string& token) { return scalar(token); }
        bool null() { return true; }
        bool binary(Json::binary_t&) { return false; }
        bool parse_error(size_t, const std::string&, const Json::exception&) { return false; }
    };
    bool json_line(View s) {
        JsonFields parser{*this, {}};
        return Json::sax_parse(s.begin(), s.end(), &parser);
    }

  public:
    explicit RecordReader(const Fields& spec) : fields(spec) {}
    View id() const { return identifier; }
    bool select(View original, View& key) {
        if (fields.group.empty() && fields.tests.empty() && fields.unique.empty()) return true;
        matched = 0;
        found = false;
        identifier.clear();
        auto start = original.find_first_not_of(" \t");
        if (start == View::npos) return false;
        auto record = original.substr(start);
        if (!(record.front() == '{' ? json_line(record) : logfmt(record))) return false;
        if (matched != (uint64_t(1) << fields.tests.size()) - 1) return false;
        if (!fields.unique.empty() && identifier.empty()) return false;
        if (!fields.group.empty()) {
            if (!found) return false;
            key = value;
        }
        return true;
    }
    string inspect(View row, std::set<string>& keys) {
        const auto start = row.find_first_not_of(" \t");
        if (start == View::npos) return "text";
        row.remove_prefix(start);
        std::set<string> names;
        collect = &names;
        const bool json = row.front() == '{';
        const bool valid = json ? json_line(row) : logfmt(row);
        collect = nullptr;
        if (!valid || (!json && names.empty())) return "text";
        for (const auto& key : names)
            if (keys.size() < 32) keys.insert(key);
        return json ? "jsonl" : "logfmt";
    }
};

// Keep a small bounded prefix while scanning. Only decode it for a zero-hit
// query or a caller explicitly requesting hints. Never sample a skipped file.
struct LogSample {
    std::vector<string> rows;
    bool clipped = false;

    void offer(View row) {
        if (row.empty() || rows.size() >= 2) return;
        size_t n = std::min<size_t>(4096, row.size());
        while (n < row.size() && n && (static_cast<unsigned char>(row[n]) & 0xc0) == 0x80)
            --n;
        clipped |= n != row.size();
        rows.emplace_back(row.substr(0, n));
    }

    void merge(const LogSample& sample) {
        for (const auto& row : sample.rows) {
            if (rows.size() == 16) break;
            rows.push_back(row);
        }
        clipped |= sample.clipped;
    }

    void attach(Output& out) const {
        const Fields all(Json::object());
        RecordReader reader(all);
        std::set<string> keys;
        string format = "unknown";
        for (const auto& row : rows) {
            const auto type = reader.inspect(row, keys);
            if (format == "unknown")
                format = type;
            else if (format != type)
                format = "mixed";
        }
        Json hints = {{"detected_format", format}, {"fields", Json::array()}, {"samples", Json::array()}};
        // Account for object members, commas, string escaping and array delimiters.
        auto remaining = std::min<size_t>(out.remaining, 4096);
        const size_t overhead = hints.dump().size() - 1;
        if (remaining < overhead) {
            out.stop();
            return;
        }
        remaining -= overhead;
        bool partial = clipped;
        const size_t reserve = rows.empty() ? 0 : remaining / 2;
        for (const auto& key : keys) {
            const auto cost = Json(key).dump().size() + !hints["fields"].empty();
            if (cost + reserve > remaining) {
                partial = true;
                break;
            }
            hints["fields"].push_back(key);
            remaining -= cost;
        }
        const auto count = std::min<size_t>(2, rows.size());
        for (size_t i = 0; i < count; ++i) {
            const size_t share = remaining / (count - i);
            View line(rows[i]);
            size_t cost = 2 + i, n = 0;
            for (; n < line.size(); ++n) {
                const unsigned char c = line[n];
                const size_t bytes = c < 32 ? 6 : c == '"' || c == '\\' ? 2 : 1;
                if (cost + bytes > share) break;
                cost += bytes;
            }
            while (n && n < line.size() && (static_cast<unsigned char>(line[n]) & 0xc0) == 0x80)
                --n;
            if (n < line.size()) partial = true;
            if (!n) break;
            hints["samples"].push_back(line.substr(0, n));
            remaining -= cost;
        }
        out.remaining -= hints.dump().size() - 1;
        out.result.update(hints);
        if (partial) out.stop();
    }
};

struct PartialLog {
    LogSample sample;
    CountTable counts;
    // Allocated only for unique_by. Worker entries keep the first matching
    // projection for each ID, in scan order, until the ordered merge.
    std::optional<CountTable> ids;
    std::vector<string> projections;
    size_t matches = 0, bytes = 0;
    std::vector<string> lines;
    bool binary = false;
};

Json aggregate(Workspace& fs, const Json& args, Budget budget) {
    const auto mode = args.value("mode", "rank");
    const bool rank = mode == "rank", dedupe = mode == "dedupe", filter = mode == "filter";
    if (!rank && !dedupe && !filter && mode != "count")
        throw std::invalid_argument("Unknown aggregation mode");
    const size_t limit = rank ? number(args, "top_k", 10, 10000) : number(args, "limit", 100, 10000);
    const bool include_schema = args.value("include_schema", false);
    Fields fields(args);
    Pattern compiled(args, false, fs);
    Output out(budget, true);
    PartialLog total;
    const bool unique = !fields.unique.empty();
    if (unique) total.ids.emplace();
    auto accept = [&](PartialLog& part, View key) {
        ++part.matches;
        if (rank || dedupe)
            part.counts.add(key);
        else if (filter && part.lines.size() < limit && part.bytes <= budget.max_bytes) {
            part.bytes += key.size() + 1;
            if (part.bytes <= budget.max_bytes) part.lines.emplace_back(key);
        }
    };
    auto read_rows = [&](View rows, Pattern& pattern, PartialLog& part) {
        RecordReader record(fields);
        if (unique) part.ids.emplace();
        size_t line = 0;
        while (!rows.empty()) {
            if ((++line & 2047) == 0) fs.check_time();
            auto row = next_line(rows);
            if (part.sample.rows.size() < 2) part.sample.offer(row);
            auto key = row;
            if (!pattern.match(key) || !record.select(row, key)) continue;
            if (!unique) accept(part, key);
            else if (part.ids->add(record.id()) && mode != "count")
                part.projections.emplace_back(key);
        }
    };
    auto merge = [&](PartialLog& part) {
        total.sample.merge(part.sample);
        if (unique) {
            // Filter before deduplicating. Only assign a group once all
            // preceding files and shards have contributed their IDs.
            size_t index = 0;
            for (const auto& entry : part.ids->entries) {
                if ((index & 2047) == 0) fs.check_time();
                if (total.ids->add(entry.key))
                    accept(total, mode == "count" ? View{} : View(part.projections[index]));
                ++index;
            }
            return;
        }
        total.matches += part.matches;
        for (const auto& entry : part.counts.entries)
            total.counts.add(entry.key, entry.count);
        if (filter && total.lines.size() == total.matches - part.matches) {
            for (auto& line : part.lines) {
                total.bytes += line.size() + 1;
                if (total.lines.size() >= limit || total.bytes > budget.max_bytes) break;
                total.lines.emplace_back(std::move(line));
            }
        }
    };
    if (args.contains("text")) {
        if (args.contains("paths") || args.contains("globs"))
            throw std::invalid_argument("Provide inline text or input paths, not both");
        PartialLog part;
        const auto& text = args.at("text").get_ref<const string&>();
        if (budget.metrics) budget.metrics->input_bytes += text.size();
        read_rows(text, compiled, part);
        merge(part);
    } else {
        if (!args.contains("paths")) throw std::invalid_argument("aggregate requires paths or text");
        walk_inputs<true>(fs, args, out, [&](int fd, size_t size, bool explicit_path) {
            MappedLog log(fd, size);
            auto cuts = log.boundaries();
            std::vector<PartialLog> parts(cuts.size() - 1);
            auto worker = [&](size_t i) {
                size_t length = cuts[i + 1] - cuts[i];
                auto data = log.snapshot(cuts[i], length);
                View rows(data.get(), length);
                if (!text_file(rows)) {
                    parts[i].binary = true;
                    return;
                }
                if (i == 0)
                    read_rows(rows, compiled, parts[i]);
                else {
                    Pattern pattern(args, false, fs);
                    read_rows(rows, pattern, parts[i]);
                }
            };
            std::vector<std::future<void>> workers;
            for (size_t i = 1; i < parts.size(); ++i)
                workers.push_back(std::async(std::launch::async, worker, i));
            worker(0);
            for (auto& task : workers)
                task.get();
            log.verify();
            for (auto& part : parts)
                if (part.binary) {
                    if (explicit_path) throw std::runtime_error("Expected a text file");
                    ++fs.skipped;
                    return true;
                }
            // Merge in input order, independent of worker completion order.
            for (auto& part : parts)
                merge(part);
            return true;
        });
    }
    out.result["matches"] = total.matches;
    if (filter) {
        for (const auto& line : total.lines)
            if (!out.add(line)) break;
        if (total.lines.size() < total.matches) out.stop();
    }
    if (rank || dedupe) {
        out.result["distinct"] = total.counts.entries.size();
        if (rank) {
            out.result["order"] = "count_desc,value_asc";
            out.result["tied_at_cutoff"] = false;
            // Reserve the exact header including ordering and tie metadata.
            out.remaining = budget.max_bytes - std::min(budget.max_bytes, out.result.dump().size());
            top(out, total.counts, limit);
        } else
            for (auto& entry : total.counts.entries) {
                if (out.result["results"].size() >= limit || entry.key.size() > out.remaining) {
                    out.stop();
                    break;
                }
                if (!out.add(entry.key)) break;
            }
    }
    // Optional hints can spend only the space left after requested rows.
    if (include_schema || !total.matches) total.sample.attach(out);
    return out.result;
}
