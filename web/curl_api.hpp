#pragma once
#include <curl/curl.h>
#if defined(VIF_APPLE_CURL) || defined(VIF_LINUX_CURL)
#include <dlfcn.h>
#include <stdexcept>
#endif

namespace vif::web {
void ensure_curl();

// Keep the SDK signatures (including the varargs ABI on Apple Silicon).
// Resolve the system implementation only on first web use. Its lifetime
// includes shutdown of the connection pool and curl_global_cleanup.
struct CurlApi {
#if defined(VIF_APPLE_CURL) || defined(VIF_LINUX_CURL)
    static void* symbol(const char* name) {
#ifdef VIF_APPLE_CURL
        static void* const handle = dlopen("/usr/lib/libcurl.4.dylib", RTLD_LOCAL | RTLD_NOW | RTLD_FIRST);
#else
        static void* const handle = dlopen(VIF_LINUX_CURL, RTLD_LOCAL | RTLD_NOW);
#endif
        void* fn = handle ? dlsym(handle, name) : nullptr;
        if (!fn) throw std::runtime_error("Cannot load system libcurl (requires 7.68 or newer)");
        return fn;
    }
#define VIF_CURL(fn) decltype(&::curl_##fn) fn = reinterpret_cast<decltype(fn)>(symbol("curl_" #fn))
#else
#define VIF_CURL(fn) static constexpr auto fn = &::curl_##fn
#endif
    VIF_CURL(global_init);
    VIF_CURL(global_cleanup);
    VIF_CURL(version_info);
    VIF_CURL(free);
    VIF_CURL(getdate);
    VIF_CURL(url);
    VIF_CURL(url_set);
    VIF_CURL(url_get);
    VIF_CURL(url_cleanup);
    VIF_CURL(slist_append);
    VIF_CURL(slist_free_all);
    VIF_CURL(easy_init);
    VIF_CURL(easy_reset);
    VIF_CURL(easy_setopt);
    VIF_CURL(easy_perform);
    VIF_CURL(easy_getinfo);
    VIF_CURL(easy_strerror);
    VIF_CURL(easy_cleanup);
    VIF_CURL(multi_init);
    VIF_CURL(multi_setopt);
    VIF_CURL(multi_add_handle);
    VIF_CURL(multi_remove_handle);
    VIF_CURL(multi_perform);
    VIF_CURL(multi_info_read);
    VIF_CURL(multi_poll);
    VIF_CURL(multi_strerror);
    VIF_CURL(multi_cleanup);
#undef VIF_CURL
};

inline const CurlApi& curl_api() {
    static const CurlApi api{};
    return api;
}
} // namespace vif::web
