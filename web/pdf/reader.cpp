#include "../web.hpp"
#include <poppler-document.h>
#include <poppler-page.h>
#include <memory>

namespace vif::web {
Projection pdf(View body, size_t limit) {
    if (body.substr(0, 1024).find("%PDF-") == View::npos)
        throw runtime_error("expected a PDF");
    std::unique_ptr<poppler::document> doc(
        poppler::document::load_from_raw_data(body.data(), static_cast<int>(body.size())));
    if (!doc) throw runtime_error("cannot parse PDF");
    if (doc->is_locked()) throw runtime_error("PDF requires a password");
    string out;
    for (int i = 0; i < doc->pages(); ++i) {
        if (i == 100) {
            if (out.empty()) throw runtime_error("no extractable text in first 100 pages (scan may need OCR)");
            return {std::move(out), true};
        }
        std::unique_ptr<poppler::page> page(doc->create_page(i));
        if (!page) throw runtime_error("cannot read PDF page");
        auto bytes = page->text(poppler::rectf(), poppler::page::non_raw_non_physical_layout).to_utf8();
        if (bytes.empty()) continue;
        View text(bytes.data(), bytes.size());
        while (!text.empty()) {
            auto end = text.find_first_of("\r\n\f");
            auto line = text.substr(0, end);
            auto start = line.find_first_not_of(" \t");
            if (start != View::npos) {
                if (!out.empty()) out += '\n';
                out += line.substr(start, line.find_last_not_of(" \t") + 1 - start);
                if (out.size() > limit) return {std::move(out), true};
            }
            if (end == View::npos) break;
            text.remove_prefix(end + 1);
        }
    }
    if (out.empty()) throw runtime_error("no extractable PDF text (scan may need OCR)");
    return {std::move(out)};
}
} // namespace vif::web
