// Included beside Renderer so rich text and noscript use the same inert DOM
// renderer. Embedded strings never re-enter discovery or hydration extraction.
class Embedded {
    struct Candidate {
        string title, text;
        bool clipped = false;
    } next, linked, noscript, meta;
    const string& base;
    View format;
    bool filtered;
    size_t remaining = 512 * 1024, blocks = 16, nodes = 12000, fragments = 32;
    static constexpr size_t max_text = 128 * 1024;
    const LinkVisitor no_links{};

    static string lowercase(View s) {
        if (s.size() > 128) return {};
        string out(s);
        for (auto& c : out) if (c >= 'A' && c <= 'Z') c += 'a'-'A';
        return out;
    }

    static bool meaningful(View s) {
        auto prefix = lowercase(s.substr(0, 128));
        if ((s.size() < 80 && (prefix.rfind("loading", 0) == 0 || prefix.rfind("please wait", 0) == 0)) ||
            prefix.find("enable javascript") != View::npos ||
            prefix.find("javascript is required") != View::npos ||
            prefix.find("requires javascript") != View::npos) return false;
        return std::count_if(s.begin(), s.end(), [](unsigned char c) { return c > ' '; }) >= 12;
    }

    string rich(View value) {
        if (value.find('<') == View::npos && value.find('&') == View::npos) return string(value);
        if (!fragments) return {};
        --fragments;
        std::unique_ptr<lxb_html_document_t, decltype(&lxb_html_document_destroy)> doc(
            lxb_html_document_create(), lxb_html_document_destroy);
        if (!doc || lxb_html_document_parse(doc.get(), reinterpret_cast<Bytes>(value.data()), value.size()) != LXB_STATUS_OK)
            return {};
        auto p = Renderer(nullptr, base, format, max_text, filtered, true, no_links)
                     .render(lxb_dom_interface_node(doc.get()));
        return p.data.get<string>();
    }

    void add(Candidate& out, View value, bool title = false) {
        if (value.empty() || out.clipped) return;
        string text = rich(value);
        if (text.empty() || text == out.title) return;
        if (title && out.title.empty() && text.size() <= 512) {
            out.title = std::move(text);
            return;
        }
        if (out.text.size() + text.size() + 5 > max_text) { out.clipped = true; return; }
        if (!out.text.empty()) out.text += '\n';
        if (title && (format != "text" || filtered)) out.text += "## ";
        out.text += text;
    }

    // Visit only editorial fields. Never dump pageProps, runtime settings,
    // arbitrary JSON strings, navigation, URLs or other application state.
    void fields(const Json& item, Candidate& out, unsigned depth = 0, bool prose = false) {
        if (depth > 32 || !nodes || out.clipped) { out.clipped = true; return; }
        --nodes;
        if (item.is_string()) {
            if (prose) add(out, item.get_ref<const string&>());
        } else if (item.is_array()) {
            for (auto& child : item) {
                fields(child, out, depth+1, prose);
                if (out.clipped) break;
            }
        } else if (item.is_object()) {
            for (auto key : {"headline","title","heading","name","question"}) {
                auto it = item.find(key);
                if (it != item.end() && it->is_string()) {
                    add(out, it->get_ref<const string&>(), true);
                    break;
                }
            }
            for (auto key : {"description","summary","excerpt","articleBody","body","content",
                             "markdown","html","text","paragraph","children","blocks","sections",
                             "nodes","answer","acceptedAnswer","suggestedAnswer","steps"}) {
                auto it = item.find(key);
                if (it != item.end()) fields(*it, out, depth+1, true);
            }
            if (prose && item.contains("value") && (item.contains("nodeType") || item.contains("type")))
                fields(item.at("value"), out, depth+1, true);
            for (auto key : {"@graph","mainEntity","article","post","page","document","data","faq","items"}) {
                auto it = item.find(key);
                if (it != item.end()) fields(*it, out, depth+1);
            }
        }
    }

    void script(Node* node) {
        auto type = lowercase(attribute(node, "type"));
        type.resize(std::min(type.size(), type.find(';')));
        bool is_next = type == "application/json" && attribute(node, "id") == "__NEXT_DATA__";
        if (!is_next && type != "application/ld+json") return;
        --blocks;
        string input;
        for (auto* child = node->first_child; child; child = child->next) {
            if (child->type != LXB_DOM_NODE_TYPE_TEXT) return;
            auto& s = lxb_dom_interface_character_data(child)->data;
            if (s.length > remaining || input.size()+s.length > 256*1024) return;
            remaining -= s.length;
            input.append(reinterpret_cast<const char*>(s.data), s.length);
        }
        // Validate the entire script before exposing any of its fields.
        auto data = project_json(input, is_next ? "$.props.pageProps" : "$", 256*1024);
        fields(data.data, is_next ? next : linked);
    }

    void collect(Node* node, unsigned depth) {
        if (depth > 128 || !nodes || !blocks || !remaining) return;
        --nodes;
        auto tag = node->local_name;
        if (tag == LXB_TAG_TEMPLATE || tag == LXB_TAG_SVG || tag == LXB_TAG_IFRAME) return;
        if (tag == LXB_TAG_SCRIPT) {
            try { script(node); } catch (const std::exception&) {} // malformed or unsupported data
        } else if (tag == LXB_TAG_NOSCRIPT) {
            --blocks;
            for (auto* child = node->first_child; child; child = child->next) {
                if (!nodes || !remaining || noscript.clipped) break;
                --nodes;
                auto text = Renderer(nullptr, base, format, std::min(remaining, max_text), filtered, true, no_links)
                                .render(child);
                auto& value = text.data.get_ref<const string&>();
                if (value.size() > remaining) break;
                remaining -= value.size();
                add(noscript, value);
            }
        } else if (tag == LXB_TAG_META) {
            auto name = lowercase(attribute(node, "property"));
            if (name.empty()) name = lowercase(attribute(node, "name"));
            bool title = name == "og:title";
            if (!title && name != "description" && name != "og:description") return;
            auto value = attribute(node, "content");
            if (value.size() > 4096 || value.size() > remaining) return;
            remaining -= value.size();
            if (title || meta.text.empty()) add(meta, value, title);
        } else {
            for (auto* child = node->first_child; child && nodes && blocks && remaining; child = child->next)
                if (child->type == LXB_DOM_NODE_TYPE_ELEMENT) collect(child, depth+1);
        }
    }

public:
    Embedded(const string& url, View mode, bool rank) : base(url), format(mode), filtered(rank) {}

    void recover(Node* root, Projection& result, size_t limit) {
        const auto& visible = result.data.get_ref<const string&>();
        if (meaningful(visible)) { result.needs_browser = false; return; }
        collect(root, 0);
        if (meta.text.empty() && meaningful(meta.title)) meta.text.swap(meta.title);
        for (auto* source : {&next, &linked, &noscript, &meta}) {
            if (!meaningful(source->text)) continue;
            string text;
            if (!source->title.empty())
                text = (format != "text" || filtered ? "# " : "") + source->title + "\n";
            text += source->text;
            bool clipped = source->clipped || text.size() > limit;
            result = {std::move(text), clipped};
            result.extracted_from = source == &next ? "hydration" : source == &linked ? "json_ld" :
                                    source == &noscript ? "noscript" : "metadata";
            return;
        }
    }
};
