#pragma once
#include "request.hpp"
#include "../vif.hpp"

namespace vif::reports {
bool enabled() noexcept;

// Only constants and bounded numeric status codes may identify a failure.
enum class Component { cli, daemon, proxy };
struct Failure {
    Component component;
    const char* error;
    int code;
    int http=0;
};
struct Result {
    bool accepted=false, saved=false, sent=false;
    const char* reason="storage_unavailable";
    Json properties;
};

Result prepare(Failure failure,bool dry=false);
void failed(Failure failure) noexcept;
void command_error(int argc,char** argv,int code,const char* error=nullptr) noexcept;
int test_auto(int argc,char** argv);
int worker(int argc,char** argv);
void watch_fatal_signals(Component component) noexcept;
}
