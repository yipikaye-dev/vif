// Tests and daemon startup intentionally provide minimal environments.
// Darwin's sanitizer runtime cannot discover atos without PATH.
#ifdef __APPLE__
#define SYMBOLIZER "external_symbolizer_path=/usr/bin/atos:"
#else
#define SYMBOLIZER ""
#endif
const char *__asan_default_options(void) { return SYMBOLIZER "halt_on_error=1"; }
const char *__ubsan_default_options(void) { return SYMBOLIZER "halt_on_error=1"; }
// The suite launches hundreds of short-lived tools. Keep a brief exit-race
// observation window without paying TSan's full second per threaded exit.
// Set the default here because isolated child environments omit TSAN_OPTIONS.
const char *__tsan_default_options(void) { return SYMBOLIZER "halt_on_error=1:atexit_sleep_ms=10"; }
