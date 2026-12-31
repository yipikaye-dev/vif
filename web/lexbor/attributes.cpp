#include "../web.hpp"
#include <lexbor/html/html.h>
#include <lexbor/html/tree/open_elements.h>
#include <lexbor/css/css.h>
#include <lexbor/selectors/selectors.h>
#include <algorithm>
#include <memory>
#include <unordered_set>

namespace vif::web {
namespace {
using Node = lxb_dom_node_t;
using Bytes = const lxb_char_t*;
using Matches = std::unordered_set<Node*>;

View attribute(Node* node, View name) {
    size_t size = 0;
    auto value = lxb_dom_element_get_attribute(lxb_dom_interface_element(node),
                                              reinterpret_cast<Bytes>(name.data()), name.size(), &size);
    return value ? View(reinterpret_cast<const char*>(value), size) : View{};
}

Matches select(Node* root, View expression) {
    auto free_parser = [](lxb_css_parser_t* p) { lxb_css_parser_destroy(p, true); };
    auto free_selectors = [](lxb_selectors_t* s) { lxb_selectors_destroy(s, true); };
    std::unique_ptr<lxb_css_parser_t, decltype(free_parser)> parser(lxb_css_parser_create(), free_parser);
    std::unique_ptr<lxb_selectors_t, decltype(free_selectors)> selectors(lxb_selectors_create(), free_selectors);
    if (!parser || lxb_css_parser_init(parser.get(), nullptr) != LXB_STATUS_OK ||
        !selectors || lxb_selectors_init(selectors.get()) != LXB_STATUS_OK)
        throw runtime_error("cannot initialize CSS selectors");
    std::unique_ptr<lxb_css_selector_list_t, decltype(&lxb_css_selector_list_destroy_memory)> list(
        lxb_css_selectors_parse(parser.get(), reinterpret_cast<Bytes>(expression.data()), expression.size()),
        lxb_css_selector_list_destroy_memory);
    if (!list || parser->status != LXB_STATUS_OK) throw runtime_error("invalid CSS selector");
    Matches nodes;
    auto record = [](Node* node, lxb_css_selector_specificity_t, void* context) -> lxb_status_t {
        auto& found = *static_cast<Matches*>(context);
        if (found.size() >= 100000) return LXB_STATUS_ERROR;
        found.insert(node);
        return LXB_STATUS_OK;
    };
    if (lxb_selectors_find(selectors.get(), root, list.get(), record, &nodes) != LXB_STATUS_OK)
        throw runtime_error("CSS selection failed or too many matches");
    return nodes;
}

class Renderer {
    const Matches* matches;
    const LinkVisitor& visit;
    string base;
    size_t limit;
    bool markdown, links, headings, clean;
    string output;
    std::vector<size_t> plain_headings;
    Json anchors = Json::array();
    size_t link_bytes = 0, visible = 0;
    bool space = false, scripted = false, app = false, truncated = false;
    bool base_set = false;

    void newline() {
        space = false;
        if (!output.empty() && output.back() != '\n') output += '\n';
    }

    void append(View text) {
        for (char c : text) {
            if (c == ' ' || c == '\n' || c == '\t' || c == '\r' || c == '\f') {
                space = true;
                continue;
            }
            if (space && !output.empty() && output.back() != '\n' && output.back() != ' ')
                output += ' ';
            space = false;
            output += c;
        }
    }

    // Traverse once so nested selector hits produce one copy in document order.
    // The depth limit bounds the stack even for malformed, deeply nested HTML.
    void walk(Node* node, bool active, bool pre, bool in_link, size_t depth) {
        if (depth > 128) throw runtime_error("HTML nesting too deep");
        if (node->type == LXB_DOM_NODE_TYPE_TEXT) {
            auto& text = lxb_dom_interface_character_data(node)->data;
            View value(reinterpret_cast<const char*>(text.data), text.length);
            visible += std::count_if(value.begin(), value.end(), [](unsigned char c) { return c > ' '; });
            if (!visit && active && (!links || in_link)) {
                if (pre) output += value;
                else append(value);
            }
            return;
        }
        if (node->type != LXB_DOM_NODE_TYPE_ELEMENT && node->type != LXB_DOM_NODE_TYPE_DOCUMENT)
            return;
        auto tag = node->local_name;
        if (tag == LXB_TAG_SCRIPT || tag == LXB_TAG_NOSCRIPT) {
            scripted = true;
            return;
        }
        if (tag == LXB_TAG_BASE && !base_set) {
            auto url = resolve_url(base, attribute(node, "href"));
            if (!url.empty()) { base = url; base_set = true; }
        }
        if (tag == LXB_TAG_STYLE || tag == LXB_TAG_TEMPLATE || tag == LXB_TAG_SVG ||
            tag == LXB_TAG_IFRAME || (tag == LXB_TAG_TITLE && !matches)) return;
        if (node->type == LXB_DOM_NODE_TYPE_ELEMENT) {
            if (lxb_dom_element_has_attribute(lxb_dom_interface_element(node),
                                              reinterpret_cast<Bytes>("hidden"), 6) ||
                attribute(node, "aria-hidden") == "true") return;
            if (clean) {
                auto role = attribute(node, "role");
                if (tag == LXB_TAG_NAV || tag == LXB_TAG_FOOTER || tag == LXB_TAG_ASIDE ||
                    (tag == LXB_TAG_HEADER && !matches) || role == "navigation" || role == "banner" ||
                    role == "complementary" || role == "contentinfo" || role == "search") return;
            }
            auto id = attribute(node, "id");
            if (id == "root" || id == "app" || id == "__next" || id == "__nuxt") app = true;
        }
        bool selected = !active && matches && matches->count(node);
        active |= selected;
        bool print = active && !links;
        bool heading = tag >= LXB_TAG_H1 && tag <= LXB_TAG_H6;
        bool block = heading || tag == LXB_TAG_DIV || tag == LXB_TAG_P || tag == LXB_TAG_LI ||
            tag == LXB_TAG_TR || tag == LXB_TAG_SECTION || tag == LXB_TAG_ARTICLE ||
            tag == LXB_TAG_PRE || tag == LXB_TAG_BLOCKQUOTE || tag == LXB_TAG_MAIN ||
            tag == LXB_TAG_NAV || tag == LXB_TAG_ASIDE || tag == LXB_TAG_HEADER || tag == LXB_TAG_FOOTER;
        string url;
        if (active && tag == LXB_TAG_A)
            url = resolve_url(base, attribute(node, "href"));
        if (links && !url.empty()) {
            if (visit) {
                if (!visit(url)) truncated = true;
                return;
            }
            output.clear();
            space = false;
        }
        if (print) {
            if (selected || block || tag == LXB_TAG_BR) newline();
            if (tag == LXB_TAG_TD || tag == LXB_TAG_TH) space = true;
            if (tag == LXB_TAG_IMG) append(attribute(node, "alt"));
            if (heading && !headings && !links && plain_headings.size() < 65536)
                plain_headings.push_back(output.size());
            if (headings && heading) output += string(tag - LXB_TAG_H1 + 1, '#') + " ";
            if (markdown) {
                if (tag == LXB_TAG_LI) output += "- ";
                if (tag == LXB_TAG_BLOCKQUOTE) output += "> ";
                if (tag == LXB_TAG_PRE) output += "```\n";
                if (tag == LXB_TAG_CODE && !pre) append("`");
                if (!url.empty()) append("[");
            }
        }
        for (auto* child = node->first_child; child; child = child->next) {
            walk(child, active, pre || tag == LXB_TAG_PRE, in_link || !url.empty(), depth + 1);
            if (truncated || output.size() + link_bytes > limit) {
                truncated = true;
                return;
            }
        }
        if (links && !url.empty()) {
            anchors.push_back({{"url", url}, {"text", output}});
            link_bytes += anchors.back().dump().size() + 1;
            output.clear();
        }
        if (print && markdown) {
            if (!url.empty()) output += "](" + url + ")";
            if (tag == LXB_TAG_CODE && !pre) output += '`';
            if (tag == LXB_TAG_PRE) { newline(); output += "```"; }
        }
        if (print && block) newline();
    }

public:
    Renderer(const Matches* filter, const string& source, View format, size_t budget, bool filtered,
             bool strip_chrome, const LinkVisitor& visitor)
        : matches(filter), visit(visitor), base(source), limit(budget),
          markdown(format == "markdown" || format == "html"), links(format == "links"),
          headings(markdown || filtered), clean(strip_chrome) {}

    Projection render(Node* root) {
        walk(root, !matches, false, false, 0);
        while (!output.empty() && output.back() == '\n') output.pop_back();
        bool js = (scripted || app) && (visible < 12 || (app && visible < 40) ||
                                        output == "Loading..." || output == "Loading…");
        if (links) return {std::move(anchors), truncated, js};
        return {std::move(output), truncated, js, std::move(plain_headings)};
    }
};

#include "hydration.hpp"
} // namespace

// Check the live tree before end-of-file implicitly closes every open tag.
// Only the first element with a simple, exact id is eligible for early stop.
bool closed_html_id(View body, View selector) {
    std::unique_ptr<lxb_html_document_t, decltype(&lxb_html_document_destroy)> doc(
        lxb_html_document_create(), lxb_html_document_destroy);
    if (!doc || lxb_html_document_parse_chunk_begin(doc.get()) != LXB_STATUS_OK ||
        lxb_html_document_parse_chunk(doc.get(), reinterpret_cast<Bytes>(body.data()), body.size()) != LXB_STATUS_OK)
        return false;
    auto* root = lxb_dom_document_element(&doc->dom_document);
    if (!root) return false;
    auto* found = lxb_dom_element_by_id(root, reinterpret_cast<Bytes>(selector.data()+1), selector.size()-1);
    if (!found) return false;
    auto* parser = static_cast<lxb_html_parser_t*>(doc->dom_document.parser);
    return !lxb_html_tree_open_elements_find_by_node(lxb_html_parser_tree(parser),
                                                      lxb_dom_interface_node(found), nullptr);
}

bool stable_html_prefix(View body, const string& base, View format, size_t limit) {
    std::unique_ptr<lxb_html_document_t, decltype(&lxb_html_document_destroy)> doc(
        lxb_html_document_create(), lxb_html_document_destroy);
    if (!doc || lxb_html_document_parse(doc.get(), reinterpret_cast<Bytes>(body.data()), body.size()) != LXB_STATUS_OK)
        return false;
    auto* root = lxb_dom_interface_node(doc.get());
    auto main = select(root, "main, [role=main]");
    if (main.empty()) return false;
    // Table foster parenting may insert later text before earlier nodes.
    // Open links can also append large synthetic URLs at a provisional EOF.
    if (!select(root, "table, a, template, svg, math").empty()) return false;
    const LinkVisitor no_links;
    auto preview = Renderer(&main, base, format, limit + 512, false, true, no_links).render(root);
    // Leave room for a split character reference, whitespace or code fence.
    return preview.data.get_ref<const string&>().size() > limit + 256;
}

Projection html(View body, const string& base, View format, View selector, size_t limit,
                bool filtered, bool include_chrome, const LinkVisitor& visit, bool first) {
    std::unique_ptr<lxb_html_document_t, decltype(&lxb_html_document_destroy)> doc(
        lxb_html_document_create(), lxb_html_document_destroy);
    if (!doc || lxb_html_document_parse(doc.get(), reinterpret_cast<Bytes>(body.data()), body.size()) != LXB_STATUS_OK)
        throw runtime_error("cannot parse HTML");
    auto root = lxb_dom_interface_node(doc.get());
    Matches matches;
    const bool clean = selector.empty() && format != "links" && !include_chrome;
    if (first && !selector.empty()) {
        if (auto* element = lxb_dom_document_element(&doc->dom_document))
            if (auto* id = lxb_dom_element_by_id(element, reinterpret_cast<Bytes>(selector.data()+1), selector.size()-1))
                matches.insert(lxb_dom_interface_node(id));
    } else if (!selector.empty()) matches = select(root, selector);
    if (clean) {
        matches = select(root, "main, [role=main]");
        if (matches.empty()) matches = select(root, "article");
    }
    Renderer renderer(matches.empty() && selector.empty() ? nullptr : &matches, base, format,
                      limit, filtered, clean, visit);
    auto result = renderer.render(root);
    // An empty or hidden landmark should not discard useful fallback prose.
    if (clean && !matches.empty() && result.data == "")
        result = Renderer(nullptr, base, format, limit, filtered, true, visit).render(root);
    if (clean && !visit && result.data.get_ref<const string&>().size() < 256)
        Embedded(base, format, filtered).recover(root, result, limit);
    return result;
}
} // namespace vif::web
