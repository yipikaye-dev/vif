cmake_minimum_required(VERSION 3.20)
project(vif VERSION 0.6.10 LANGUAGES C CXX)
# CMake's project() accepts only the numeric part of a release.
set(VIF_PRERELEASE "")
set(VIF_VERSION "${PROJECT_VERSION}${VIF_PRERELEASE}")
option(VIF_ENABLE_PDF "Enable PDF extraction via poppler-cpp (GPL)" OFF)
option(VIF_STANDALONE "Link non-system dependencies statically for release packages" OFF)

# git archive substitutes the full commit without exposing a checkout to
# the builder. A container can also receive an explicit pinned revision.
file(STRINGS "${CMAKE_CURRENT_SOURCE_DIR}/packaging/revision" archive_revision LIMIT_COUNT 1)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/packaging/revision")
if(NOT VIF_BUILD_ID AND archive_revision MATCHES "^[0-9a-f]+$")
  set(VIF_BUILD_ID "${archive_revision}")
endif()
if(NOT VIF_BUILD_ID AND EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/.git")
  find_package(Git QUIET)
  if(Git_FOUND)
    execute_process(COMMAND "${GIT_EXECUTABLE}" rev-parse --verify HEAD
      WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}" OUTPUT_VARIABLE VIF_BUILD_ID
      OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
    # Follow both detached HEADs and the branch ref in linked worktrees.
    execute_process(COMMAND "${GIT_EXECUTABLE}" symbolic-ref -q HEAD
      WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}" OUTPUT_VARIABLE branch_ref
      OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
    foreach(ref HEAD ${branch_ref})
      execute_process(COMMAND "${GIT_EXECUTABLE}" rev-parse --git-path "${ref}"
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}" OUTPUT_VARIABLE ref_path
        OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
      if(ref_path)
        get_filename_component(ref_path "${ref_path}" ABSOLUTE BASE_DIR "${CMAKE_CURRENT_SOURCE_DIR}")
      endif()
      if(ref_path AND EXISTS "${ref_path}")
        set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${ref_path}")
      endif()
    endforeach()
  endif()
endif()
if(VIF_BUILD_ID)
  string(LENGTH "${VIF_BUILD_ID}" revision_length)
  if(NOT VIF_BUILD_ID MATCHES "^[0-9a-f]+$" OR revision_length LESS 12)
    message(FATAL_ERROR "VIF_BUILD_ID must contain at least 12 lowercase hexadecimal digits")
  endif()
  string(SUBSTRING "${VIF_BUILD_ID}" 0 12 VIF_BUILD_ID)
else()
  set(VIF_BUILD_ID "unknown")
endif()
# Keep the launcher's identity independent of engine releases. Its source
# fingerprint changes only when the launcher or a header it uses changes.
option(VIF_LEGACY_LAUNCHER "Build a transition archive for release-pinned updaters" OFF)
set(client_sources "")
foreach(source client.c daemon_start.h ipc.h client_fast.h file_checks.h log_file.h)
  set(path "${CMAKE_CURRENT_SOURCE_DIR}/native/${source}")
  set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${path}")
  file(SHA256 "${path}" digest)
  string(APPEND client_sources "${digest}")
endforeach()
string(SHA256 client_hash "${client_sources}")
string(SUBSTRING "${client_hash}" 0 12 VIF_CLIENT_ID)
set_source_files_properties(native/client.c native/doctor.cpp native/proxy.cpp
  PROPERTIES COMPILE_DEFINITIONS "VIF_CLIENT_ID=\"${VIF_CLIENT_ID}\"")
set_property(SOURCE main.cpp native/update.cpp native/auto_update.cpp native/auto_report.cpp native/telemetry.cpp native/doctor.cpp native/daemon.cpp native/wrap.cpp native/service.cpp native/proxy.cpp web/proxy_http.cpp
  APPEND PROPERTY COMPILE_DEFINITIONS "VIF_BUILD_ID=\"${VIF_BUILD_ID}\"")
message(STATUS "Vif build ID: ${VIF_BUILD_ID}")
set(VIF_SANITIZERS "" CACHE STRING "Comma-separated sanitizers, e.g. address,undefined or thread")
option(VIF_LIBFUZZER "Build the boundary harness with Clang libFuzzer" OFF)
if(VIF_SANITIZERS)
  if(NOT VIF_SANITIZERS MATCHES "^(address|undefined|address,undefined|undefined,address|thread)$"
     OR NOT CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU" OR VIF_STANDALONE)
    message(FATAL_ERROR "Use a dynamic Clang/GCC build with address,undefined or thread separately")
  endif()
  add_compile_options("-fsanitize=${VIF_SANITIZERS}" -fno-sanitize-recover=all -fno-omit-frame-pointer "$<$<COMPILE_LANG_AND_ID:C,Clang,AppleClang>:-gline-tables-only>" "$<$<COMPILE_LANG_AND_ID:CXX,Clang,AppleClang>:-gline-tables-only>")
  add_link_options("-fsanitize=${VIF_SANITIZERS}")
  add_compile_definitions(VIF_INSTRUMENTED=1)
endif()
include(FetchContent)
if(POLICY CMP0135)
  cmake_policy(SET CMP0135 NEW)
endif()
find_package(PkgConfig REQUIRED)
find_package(Threads REQUIRED)
# Standalone Linux uses libcurl.pc's static dependency list. Loading
# CURLConfig.cmake first can cache a shared OpenSSL before static selection.
if(NOT VIF_STANDALONE OR APPLE)
  find_package(CURL 7.68 REQUIRED)
endif()
pkg_check_modules(PCRE2 REQUIRED IMPORTED_TARGET libpcre2-8)
if(VIF_ENABLE_PDF)
  if(VIF_STANDALONE)
    message(FATAL_ERROR "Standalone packages require VIF_ENABLE_PDF=OFF")
  endif()
  pkg_check_modules(POPPLER REQUIRED IMPORTED_TARGET poppler-cpp)
endif()

# Fixed releases and content hashes. FetchContent also supports local source
# overrides for packagers and offline builds.
set(LEXBOR_BUILD_SHARED OFF CACHE BOOL "" FORCE)
set(LEXBOR_BUILD_STATIC ON CACHE BOOL "" FORCE)
set(LEXBOR_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(LEXBOR_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
FetchContent_Declare(lexbor
  URL https://codeload.github.com/lexbor/lexbor/tar.gz/refs/tags/v3.0.0
  URL_HASH SHA256=eafaa79ef9871f0bbb1978eda8677d184f7ecdcaa203d7cd25b3f86e32c014c2)
FetchContent_Declare(yajl
  URL https://codeload.github.com/rtobar/yajl/tar.gz/3bbfef03a9eea20ce52bfdaa944f1182afabc5ee
  URL_HASH SHA256=42a7d5d5b41780e99854613aaacb919f88d71bc6f8a09ba14653ce3a8ca8b386
  SOURCE_SUBDIR vif-no-subproject)
FetchContent_MakeAvailable(lexbor yajl)
set(json_header "${CMAKE_BINARY_DIR}/include/nlohmann/json.hpp")
set(json_sha256 aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63)
if(EXISTS "${json_header}")
  file(SHA256 "${json_header}" cached_sha256)
endif()
if(NOT cached_sha256 STREQUAL json_sha256)
  file(DOWNLOAD https://raw.githubusercontent.com/nlohmann/json/v3.12.0/single_include/nlohmann/json.hpp
    "${json_header}" TLS_VERIFY ON
    EXPECTED_HASH SHA256=${json_sha256})
endif()
set(parser "${yajl_SOURCE_DIR}/src")
file(COPY "${parser}/api/" DESTINATION "${CMAKE_BINARY_DIR}/include/yajl")
add_library(vif_yajl STATIC web/yajl_cursor.c
  ${parser}/yajl.c ${parser}/yajl_alloc.c ${parser}/yajl_buf.c
  ${parser}/yajl_encode.c ${parser}/yajl_gen.c ${parser}/yajl_lex.c ${parser}/yajl_parser.c)
target_include_directories(vif_yajl PRIVATE "${parser}" "${CMAKE_BINARY_DIR}/include")

add_library(vif_prune OBJECT native/prune.cpp)
target_compile_features(vif_prune PRIVATE cxx_std_17)
target_include_directories(vif_prune PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}" "${CMAKE_BINARY_DIR}/include")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/native/shell.zsh")
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/native/shell.zsh" VIF_ZSH)
configure_file(native/shell.hpp.in include/vif_shell.hpp @ONLY)
# Encode rule bytes, never interpolate data as C++ source. Regenerate on
# edits, additions and removals. The CLI launcher has no rule dependencies.
file(GLOB vif_rules CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/filters/*.toml")
set(vif_bundle "")
foreach(rule IN LISTS vif_rules)
  set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${rule}")
  get_filename_component(rule_name "${rule}" NAME)
  if(IS_SYMLINK "${rule}" OR IS_DIRECTORY "${rule}" OR NOT rule_name MATCHES "^[a-z][a-z0-9-]*[.]toml$")
    message(FATAL_ERROR "Expected filters/<slug>.toml without symlinks: ${rule}")
  endif()
  file(SIZE "${rule}" rule_size)
  if(rule_size GREATER 65536)
    message(FATAL_ERROR "Expected a regular bundled filter of at most 64 KiB: ${rule}")
  endif()
  file(READ "${rule}" rule_hex HEX)
  string(REGEX REPLACE "(..)" "\\\\x\\1" rule_encoded "${rule_hex}")
  string(APPEND vif_bundle "View{\"${rule_encoded}\", ${rule_size}},\n")
endforeach()
file(GENERATE OUTPUT "${CMAKE_BINARY_DIR}/include/vif_filters.inc" CONTENT "${vif_bundle}")

add_executable(vifd main.cpp native/daemon.cpp native/auto_report.cpp native/report_store.cpp native/bugreport.cpp native/telemetry.cpp
                   native/update.cpp native/update_archive.cpp native/auto_update.cpp
                   native/telemetry_store.cpp native/telemetry_settings.cpp native/heartbeat.cpp native/codex_telemetry.cpp native/execute.cpp native/check.cpp native/route.cpp native/proxy.cpp native/init.cpp
                   native/wrap.cpp native/blob.cpp native/doctor.cpp native/demo.cpp native/service.cpp native/filter.cpp native/filter_registry.cpp
                   native/filter_toml.cpp native/filter_rules.cpp native/shield.cpp native/discover.cpp
                   web/proxy_http.cpp web/web.cpp web/lexbor/attributes.cpp
                   web/json.cpp web/csv.cpp)
target_compile_features(vifd PRIVATE cxx_std_17)
target_compile_definitions(vifd PRIVATE VIF_USER_AGENT="vif/${VIF_VERSION}" VIF_VERSION="${VIF_VERSION}")
target_include_directories(vifd PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}" "${CMAKE_BINARY_DIR}/include")
target_link_libraries(vifd PRIVATE lexbor_static vif_yajl vif_prune Threads::Threads)
# Decode Codex's zstd POSTs when a static decoder is available. Never add
# another startup dylib or resolve libraries from the caller's working tree.
pkg_check_modules(ZSTD QUIET libzstd>=1.4.0)
if(ZSTD_FOUND)
  find_file(VIF_ZSTD_ARCHIVE libzstd.a PATHS ${ZSTD_LIBRARY_DIRS} NO_DEFAULT_PATH)
  if(VIF_ZSTD_ARCHIVE)
    set(VIF_HAS_ZSTD ON)
    target_compile_definitions(vifd PRIVATE VIF_PROXY_ZSTD=1)
    target_include_directories(vifd PRIVATE ${ZSTD_INCLUDE_DIRS})
    target_link_libraries(vifd PRIVATE "${VIF_ZSTD_ARCHIVE}")
  endif()
endif()
if(NOT APPLE)
  # macOS loads the system decoder only for gzip/deflate requests. The
  # standalone Linux build already links zlib through static libcurl.
  if(NOT VIF_STANDALONE)
    find_package(ZLIB REQUIRED)
    target_link_libraries(vifd PRIVATE ZLIB::ZLIB)
  endif()
  if(VIF_STANDALONE)
    set(OPENSSL_USE_STATIC_LIBS TRUE)
  endif()
  find_package(OpenSSL REQUIRED COMPONENTS Crypto)
  target_link_libraries(vifd PRIVATE OpenSSL::Crypto)
endif()
# Defer platform libcurl until first web use. Keep custom builds and
# standalone Linux's static musl archive on their selected implementation.
if(APPLE AND CURL_LIBRARY_RELEASE MATCHES "(^|[.]sdk)/usr/lib/libcurl([.]4)?[.](tbd|dylib)$")
  target_compile_definitions(vifd PRIVATE VIF_APPLE_CURL=1)
  target_include_directories(vifd SYSTEM PRIVATE ${CURL_INCLUDE_DIRS})
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux" AND NOT VIF_STANDALONE
       AND CURL_LIBRARY_RELEASE MATCHES "^(/usr)?/lib(64)?/([^/]+/)?libcurl[.]so([.]4)?$")
  # Resolve only the system SONAME next to the detected development library.
  get_filename_component(curl_dir "${CURL_LIBRARY_RELEASE}" DIRECTORY)
  target_compile_definitions(vifd PRIVATE VIF_LINUX_CURL="${curl_dir}/libcurl.so.4")
  target_include_directories(vifd SYSTEM PRIVATE ${CURL_INCLUDE_DIRS})
  target_link_libraries(vifd PRIVATE ${CMAKE_DL_LIBS})
elseif(NOT VIF_STANDALONE OR APPLE)
  target_link_libraries(vifd PRIVATE CURL::libcurl)
endif()
if(VIF_ENABLE_PDF)
  target_sources(vifd PRIVATE web/pdf/reader.cpp)
  target_compile_definitions(vifd PRIVATE VIF_ENABLE_PDF=1)
  target_link_libraries(vifd PRIVATE PkgConfig::POPPLER)
endif()
if(VIF_STANDALONE)
  set_property(SOURCE native/doctor.cpp APPEND PROPERTY COMPILE_DEFINITIONS VIF_STANDALONE=1)
  find_file(PCRE2_ARCHIVE libpcre2-8.a PATHS ${PCRE2_LIBRARY_DIRS} NO_DEFAULT_PATH REQUIRED)
  target_include_directories(vifd PRIVATE ${PCRE2_INCLUDE_DIRS})
  target_link_libraries(vifd PRIVATE "${PCRE2_ARCHIVE}")
  if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    pkg_check_modules(RELEASE_CURL REQUIRED libcurl>=7.68)
    target_link_options(vifd PRIVATE -static)
    target_link_directories(vifd PRIVATE ${RELEASE_CURL_STATIC_LIBRARY_DIRS})
    target_include_directories(vifd PRIVATE ${RELEASE_CURL_INCLUDE_DIRS})
    target_link_libraries(vifd PRIVATE ${RELEASE_CURL_STATIC_LIBRARIES})
  elseif(APPLE)
    # The executable loads system libraries explicitly and exports no plug-in
    # API. Drop unused static library code and its exported symbols.
    # Keep the hot search/indexing and JSON scanners at full optimization.
    # Size-optimize the rest and omit local symbols in the release CLI.
    target_compile_options(vifd PRIVATE "$<$<CONFIG:Release>:-Os>")
    target_compile_options(vif_prune PRIVATE "$<$<CONFIG:Release>:-Os>")
    set_property(SOURCE native/execute.cpp web/json.cpp APPEND PROPERTY COMPILE_OPTIONS "$<$<CONFIG:Release>:-O3>")
    target_link_options(vifd PRIVATE "LINKER:-dead_strip,-no_exported_symbols" "$<$<CONFIG:Release>:LINKER:-x>")
  else()
    message(FATAL_ERROR "Standalone builds support macOS and Linux")
  endif()
else()
  target_link_libraries(vifd PRIVATE PkgConfig::PCRE2)
endif()
add_executable(vif native/client.c)
if(VIF_LEGACY_LAUNCHER)
  target_compile_definitions(vif PRIVATE VIF_LEGACY_VERSION="${VIF_VERSION}" VIF_LEGACY_BUILD="${VIF_BUILD_ID}")
endif()
add_dependencies(vif vifd)
target_compile_features(vif PRIVATE c_std_11)
# Keep the launcher in a single Mach-O text page. Preserve the normal
# optimization level of the separate C++ engine.
if(APPLE AND CMAKE_C_COMPILER_ID MATCHES "Clang")
  target_compile_options(vif PRIVATE "$<$<CONFIG:Release>:-Oz>")
else()
  target_compile_options(vif PRIVATE "$<$<CONFIG:Release>:-Os>")
endif()
if(APPLE AND NOT VIF_SANITIZERS)
  # The pure-C executable's sole dependency is libSystem. No @rpath
  # install names need the extra 1 KiB of Mach-O load-command padding.
  string(REPLACE "-Wl,-headerpad_max_install_names" "" CMAKE_C_LINK_FLAGS "${CMAKE_C_LINK_FLAGS}")
  target_link_options(vif PRIVATE "LINKER:-dead_strip,-no_exported_symbols" "$<$<CONFIG:Release>:LINKER:-x>")
elseif(VIF_STANDALONE)
  target_link_options(vif PRIVATE -static)
endif()
if(VIF_SANITIZERS)
  target_sources(vif PRIVATE tests/sanitizer_options.c)
  target_sources(vifd PRIVATE tests/sanitizer_options.c)
endif()
install(TARGETS vif vifd RUNTIME DESTINATION bin COMPONENT vif)

include(CTest)
if(BUILD_TESTING)
  if(VIF_SANITIZERS STREQUAL "thread")
    set_property(SOURCE native/filter_rules.cpp APPEND PROPERTY COMPILE_DEFINITIONS VIF_TSAN_TEST)
  endif()
  add_executable(vif_prune_tests tests/prune.cpp)
  target_compile_features(vif_prune_tests PRIVATE cxx_std_17)
  target_include_directories(vif_prune_tests PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}" "${CMAKE_BINARY_DIR}/include")
  target_link_libraries(vif_prune_tests PRIVATE vif_prune)
  # Existing CI, packaging and local smoke runs all build --target vif.
  add_executable(vif_peer_tests tests/peer.c)
  target_compile_definitions(vif_peer_tests PRIVATE VIF_BUILD_ID="${VIF_BUILD_ID}")
  add_dependencies(vif vif_prune_tests vif_peer_tests)
  function(vif_boundary_target target)
    add_executable(${target} tests/boundaries.cpp tests/boundary_client.c)
    target_compile_features(${target} PRIVATE cxx_std_17 c_std_11)
    target_include_directories(${target} PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}" "${CMAKE_BINARY_DIR}/include")
    target_compile_definitions(${target} PRIVATE VIF_BUILD_ID="${VIF_BUILD_ID}")
    target_link_libraries(${target} PRIVATE vif_yajl)
  endfunction()
  vif_boundary_target(vif_boundaries)
  target_link_libraries(vif_boundaries PRIVATE vif_prune)
  add_dependencies(vif vif_boundaries)
  add_test(NAME vif-boundaries COMMAND vif_boundaries)
  set_tests_properties(vif-boundaries PROPERTIES TIMEOUT 30)
  if(VIF_LIBFUZZER)
    if(NOT CMAKE_CXX_COMPILER_ID MATCHES "Clang" OR VIF_SANITIZERS STREQUAL "thread")
      message(FATAL_ERROR "libFuzzer requires Clang and a separate build from TSan")
    endif()
    vif_boundary_target(vif_fuzz)
    target_sources(vif_fuzz PRIVATE native/prune.cpp)
    target_compile_definitions(vif_fuzz PRIVATE VIF_LIBFUZZER=1)
    target_compile_options(vif_fuzz PRIVATE -fsanitize=fuzzer-no-link)
    target_link_options(vif_fuzz PRIVATE -fsanitize=fuzzer)
  endif()
  foreach(rule IN LISTS vif_rules)
    get_filename_component(slug "${rule}" NAME_WE)
    foreach(golden raw.txt expected.txt)
      if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures/filters/${slug}/${golden}")
        message(FATAL_ERROR "Bundled filter ${slug} needs tests/fixtures/filters/${slug}/${golden}")
      endif()
    endforeach()
  endforeach()
  add_test(NAME vif-filter-catalog COMMAND vif filter --test "${CMAKE_CURRENT_SOURCE_DIR}/filters")
  add_test(NAME vif-filter-goldens COMMAND vif filter --test "${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures/filters")
  set_tests_properties(vif-filter-catalog vif-filter-goldens PROPERTIES TIMEOUT 20 ENVIRONMENT "VIF_AUTO_BUGREPORT=;VIF_POSTHOG_KEY=;VIF_POSTHOG_HOST=;VIF_TELEMETRY_ID=;VIF_LOG=;VIF_PROJECT_FILTERS=0")
  add_test(NAME vif-peer COMMAND vif_peer_tests)
  add_test(NAME vif-prune COMMAND vif_prune_tests)
  set_tests_properties(vif-peer vif-prune PROPERTIES TIMEOUT 30)
  find_program(NODE_EXECUTABLE node)
  if(NODE_EXECUTABLE)
    if(VIF_SANITIZERS)
      # Instrumented child processes are expensive. Limit concurrent test files,
      # not concurrent clients in the daemon/proxy stress test.
      set(node_options --test-concurrency=3)
      if(VIF_SANITIZERS STREQUAL "thread" AND VIF_TSAN_SHARD)
        list(APPEND node_options "--test-shard=${VIF_TSAN_SHARD}")
      endif()
      set(sanitized_build 1)
    endif()
    add_test(NAME vif-integration
      COMMAND "${CMAKE_COMMAND}" -E env "VIF_BIN=$<TARGET_FILE:vif>" "VIF_TEST_PDF=$<BOOL:${VIF_ENABLE_PDF}>"
              "VIF_TEST_ZSTD=$<BOOL:${VIF_HAS_ZSTD}>" "VIF_TEST_SANITIZED=${sanitized_build}"
              "VIF_TEST_LEGACY_LAUNCHER=$<BOOL:${VIF_LEGACY_LAUNCHER}>"
              "${NODE_EXECUTABLE}" --test ${node_options} tests/mcp.test.mjs tests/daemon.test.mjs tests/client_fast.test.mjs tests/code.test.mjs tests/cli.test.mjs
              tests/keepalive.test.mjs tests/torture.test.mjs tests/shell_init.test.mjs tests/sdk.test.mjs
              tests/search_prefilter.test.mjs tests/search_parallel.test.mjs
              eval/transport_report.test.mjs eval/transports.test.mjs
              eval/v04_bench.test.mjs eval/v04_tasks.test.mjs eval/v04_report.test.mjs eval/v04_retrieval.test.mjs
              tests/web.test.mjs tests/web_v2.test.mjs tests/web_v3.test.mjs tests/cache.test.mjs tests/trace.test.mjs tests/logs.test.mjs
              tests/locate.test.mjs tests/pack.test.mjs tests/check.test.mjs tests/check_cli.test.mjs tests/telemetry.test.mjs tests/bugreport.test.mjs tests/posthog.test.mjs tests/auto_bugreport.test.mjs tests/auto_signal.test.mjs tests/adoption.test.mjs
              tests/bump.test.mjs tests/update.test.mjs
              tests/init.test.mjs tests/demo_init.test.mjs tests/service.test.mjs tests/proxy_drain.test.mjs tests/proxy_handover.test.mjs tests/log_rotation.test.mjs tests/production.test.mjs tests/install.test.mjs tests/route.test.mjs tests/proxy.test.mjs tests/proxy_intent.test.mjs tests/proxy_sse.test.mjs
              tests/filter_toml.test.mjs tests/filter_rules.test.mjs tests/filter_starters.test.mjs tests/filter_registry.test.mjs
              tests/workflows.test.mjs tests/workflows_route.test.mjs tests/new_diagnostics.test.mjs tests/cloud_filters.test.mjs tests/package_filters.test.mjs
              tests/diagnostics.test.mjs tests/grouped.test.mjs tests/shield.test.mjs tests/discover.test.mjs tests/filter.test.mjs tests/proxy_structured.test.mjs tests/proxy_v3.test.mjs tests/proxy_tools.test.mjs tests/proxy_compact.test.mjs tests/proxy_overlap.test.mjs tests/proxy_recall.test.mjs tests/wrap.test.mjs tests/blob.test.mjs
              eval/pack_cli.test.mjs eval/test.mjs eval/gate.test.mjs eval/docs.test.mjs
              eval/live_ab.test.mjs eval/live_session.test.mjs eval/live_guard.test.mjs
              eval/live_runner.test.mjs eval/live_table.test.mjs eval/live_watch.test.mjs eval/live_privacy.test.mjs
              eval/step_events.test.mjs eval/step_shell.test.mjs eval/step_plan.test.mjs eval/step_run.test.mjs eval/live_steps.test.mjs
              eval/write_clone.test.mjs eval/write_runner.test.mjs eval/write_guard.test.mjs eval/live_write.test.mjs
              eval/ui_data.test.mjs eval/ui_http.test.mjs eval/ui.test.mjs
      WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}")
    add_test(NAME vif-fixtures
      COMMAND "${NODE_EXECUTABLE}" eval/run.mjs --binary "$<TARGET_FILE:vif>" --smoke --suite agent
      WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}")
    # Keep fixtures out of the developer's live usage log and disk cache.
    set(test_timeout 150)
    if(VIF_SANITIZERS)
      set(test_timeout 600)
    endif()
    set_tests_properties(vif-integration vif-fixtures PROPERTIES TIMEOUT ${test_timeout} ENVIRONMENT "VIF_AUTO_BUGREPORT=;VIF_POSTHOG_KEY=;VIF_POSTHOG_HOST=;VIF_TELEMETRY_ID=;VIF_LOG=;VIF_AB_LOG=;VIF_WEB_CACHE=0;VIF_ALLOW_LOCALHOST=0")
    if(VIF_SANITIZERS STREQUAL "thread" AND VIF_TSAN_SHARD)
      # Keep slow hosted runners inside the 14-minute build + test step.
      set_tests_properties(vif-integration PROPERTIES TIMEOUT 720)
    endif()
  else()
    message(STATUS "Node.js not found. Skipping vif test registration.")
  endif()
  # Never let a developer's saved opt-in update the binaries under test.
  # The updater integration cases supply a fresh HOME and loopback feed.
  get_property(vif_test_names DIRECTORY PROPERTY TESTS)
  set_property(TEST ${vif_test_names} APPEND PROPERTY ENVIRONMENT "VIF_NO_AUTO_UPDATE=1")
endif()
