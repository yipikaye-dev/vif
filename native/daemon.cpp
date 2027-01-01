#include "request.hpp"
#include "daemon_start.h"
#include "file_checks.h"
#include "daemon_wire.hpp"
#include <vif_shell.hpp>
#include <algorithm>
#include <deque>
#include <array>
#include <chrono>
#include <condition_variable>
#include <fcntl.h>
#include <iostream>
#include <mutex>
#include <poll.h>
#include <stdexcept>
#include <sys/file.h>
#include <thread>

namespace vif::request {
using std::string;

string input(size_t limit) {
    string data;
    if (active) {
        if (active->socket<0) throw std::invalid_argument("Pass JSON as an argument");
        auto end=Clock::now()+wire::transfer_limit;
        vif_reply reply{uint32_t(getpid()),VIF_INPUT,uint32_t(limit),0};
        uint32_t n;
        if (!wire::transfer(active->socket,&reply,sizeof(reply),true,end) ||
            !wire::transfer(active->socket,&n,sizeof(n),false,end) || n>limit)
            throw std::runtime_error("Input exceeds 2 MiB or connection closed");
        data.resize(n);
        if (!wire::transfer(active->socket,data.data(),n,false,end)) throw std::runtime_error("Input incomplete");
    } else {
        for (char ch; std::cin.get(ch);) {
            if (data.size()==limit) throw std::runtime_error("Input exceeds 2 MiB");
            data+=ch;
        }
    }
    return data;
}

namespace {
struct File {
    int fd;
    ~File() { if (fd>=0) close(fd); }
};

// The poll loop owns all idle and partially received frames. Workers process
// complete requests only. A completion pipe hands the slot back to poll.
class Pool {
    static constexpr int capacity=64;
    struct Slot {
        wire::Frame frame;
        bool running=false, reuse=false;
    };
    std::array<Slot,capacity> slots{};
    std::mutex mutex;
    std::condition_variable ready;
    std::deque<int> queue, done;
    bool stopping=false;
    std::vector<std::thread> workers;
    File wake{-1},notify{-1};

    void work(Dispatch dispatch) {
        for (;;) {
            std::unique_lock lock(mutex);
            ready.wait(lock,[&]{return stopping || !queue.empty();});
            if (stopping) return;
            int i=queue.front();
            queue.pop_front();
            lock.unlock();
            auto& slot=slots[i];
            try { slot.reuse=slot.frame.run(dispatch); }
            catch (...) { slot.reuse=false; } // Malformed or abandoned client.
            lock.lock();
            done.push_back(i);
            lock.unlock();
            while (write(notify.fd,".",1)<0 && errno==EINTR) {}
        }
    }

    static void drop(Slot& slot) {
        if (slot.frame.fd>=0) close(slot.frame.fd);
        slot=Slot{};
    }
public:
    void run(int listener,int idle,Dispatch dispatch,const char* image,const struct stat& revision) {
        int pair[2];
        if (pipe(pair)) throw std::runtime_error("Cannot create worker pipe");
        wake.fd=pair[0]; notify.fd=pair[1];
        for (int i=0;i<4;++i) workers.emplace_back([this,dispatch] { work(dispatch); });
        const auto lifetime=std::chrono::seconds(idle);
        auto expiry=Clock::now()+lifetime;
        std::array<pollfd,capacity+2> fds{};
        for (;;) {
            auto now=Clock::now();
            // Retire the listening path before a final idle peer observes EOF.
            // Otherwise an immediate 'daemon start' can dial the dying socket.
            // serve() unlinks the endpoint before ~Pool drops those peers.
            if (now>=expiry && std::none_of(slots.begin(),slots.end(),
                                            [](const Slot& s){return s.running;})) return;
            // Recheck on wake as well as periodically, so an existing VIF1
            // connection cannot keep using a replaced engine. Workers finish
            // their current frame before Pool closes the sockets. SDKs retry
            // the next read-only frame after discovering the new endpoint.
            auto next=now+std::chrono::seconds(1);
            int free=-1, busy=0;
            for (int i=0;i<capacity;++i) {
                auto& slot=slots[i];
                auto& frame=slot.frame;
                if (slot.running) ++busy;
                else if (frame.fd<0 || frame.deadline<=now) {
                    if (frame.fd>=0) drop(slot);
                    free=i;
                } else next=std::min(next,frame.deadline);
                fds[i]={slot.running ? -1 : frame.fd,POLLIN,0};
            }
            if (!busy) next=std::min(next,expiry);
            if (next<=now) return;
            fds[capacity]={listener,POLLIN,0};
            fds[capacity+1]={wake.fd,POLLIN,0};
            int ms=int(std::chrono::duration_cast<std::chrono::milliseconds>(next-now).count())+1;
            int n=poll(fds.data(),fds.size(),ms);
            if (n<0 && errno!=EINTR) break;
            struct stat current{};
            if (stat(image,&current) || !vif_same_revision(&revision,&current)) return;
            if (n<=0) continue;
            if (fds[capacity+1].revents) {
                char buf[capacity];
                if (read(wake.fd,buf,sizeof(buf))<=0) continue;
                std::lock_guard lock(mutex);
                // One wake can collect several completions. A late byte for
                // an already collected slot must not extend the idle timer.
                if (!done.empty()) expiry=Clock::now()+lifetime;
                for (int i:done) {
                    auto& slot=slots[i];
                    if (!slot.reuse) drop(slot);
                    else {
                        slot.running=false;
                        slot.frame.used=0;
                        slot.frame.deadline=expiry;
                        if (slot.frame.body.capacity()>65536) std::string{}.swap(slot.frame.body);
                    }
                }
                done.clear();
            }
            if (fds[capacity].revents) {
                int fd=accept(listener,nullptr,nullptr);
                if (fd<0) { if (errno==EINTR) continue; break; }
                if (!vif_peer(fd)) close(fd);
                else {
                    // Never let a full set of idle clients stall the accept
                    // queue. Recycle the oldest quiescent connection first.
                    if (free<0) for (int i=0;i<capacity;++i) {
                        auto& slot=slots[i];
                        if (slot.running || fds[i].revents || slot.frame.used) continue;
                        if (free<0 || slot.frame.deadline<slots[free].frame.deadline) free=i;
                    }
                    if (free<0) close(fd); // busy: client can run directly
                    else {
                        drop(slots[free]);
                        auto& frame=slots[free].frame;
                        frame.fd=fd;
                        frame.deadline=Clock::now()+wire::transfer_limit;
                    }
                }
            }
            for (int i=0;i<capacity;++i) {
                if (!fds[i].revents) continue;
                auto& slot=slots[i];
                auto state=slot.frame.receive();
                if (state==wire::Frame::invalid) drop(slot);
                else if (state==wire::Frame::ready) {
                    slot.running=true;
                    { std::lock_guard lock(mutex); queue.push_back(i); }
                    ready.notify_one();
                }
            }
        }
    }
    ~Pool() {
        { std::lock_guard lock(mutex); stopping=true; }
        ready.notify_all();
        for (auto& worker:workers) worker.join();
        for (auto& slot:slots) drop(slot);
    }
};
} // namespace

int daemon_cli(int argc,char** argv) {
    bool shell=std::string_view(argv[1])=="shell-init";
    auto op=argc==3 ? std::string_view(argv[2]) : std::string_view{};
    if (shell ? op!="zsh" : op!="path" && op!="start")
        throw std::invalid_argument("Expected daemon path, daemon start or shell-init zsh");
    char image[4096];
    sockaddr_un addr;
    const char* bypass=std::getenv("VIF_NO_DAEMON");
    bool ok=getuid()==geteuid() && getgid()==getegid() &&
        (op=="path" || (!std::getenv("CODEX_SANDBOX") && !vif_network_disabled() &&
                        !(shell && vif_codex_tool()) && !(bypass && !strcmp(bypass,"1")))) &&
        vif_image(image) && vif_endpoint(&addr,image) && !strpbrk(addr.sun_path,"\r\n");
    if (ok && op!="path") {
        File connection{dial(&addr)};
        if (connection.fd<0 && (errno==ENOENT || errno==ECONNREFUSED) && start(image)) {
            // Another launcher may have won the lock but not bound yet.
            for (int i=0;i<100 && connection.fd<0;++i) {
                connection.fd=dial(&addr);
                if (connection.fd<0) usleep(5000);
            }
        }
        ok=connection.fd>=0;
    }
    if (shell) {
        std::cout<<"typeset -g _VIF_SOCKET='";
        if (ok) for (char c:string(addr.sun_path)) {
            if (c=='\'') std::cout<<"'\\''";
            else std::cout<<c;
        }
        std::cout<<"'\n"<<shell_zsh;
    } else {
        if (!ok) throw std::runtime_error("No secure vifd endpoint available");
        std::cout<<addr.sun_path<<'\n';
    }
    return 0;
}

int serve(Dispatch dispatch) {
    char image[4096];
    sockaddr_un addr;
    struct stat revision{};
    if (!vif_image(image) || stat(image,&revision) || !vif_endpoint(&addr,image) || chdir("/")!=0) return 1;
    umask(0077);
    // A cold, opted-in C fast path can leave one complete measurement in
    // place of the usual readiness pipe. It must never dispatch a query.
    if (std::getenv("VIF_DAEMON_STARTING") && vif_peer(STDOUT_FILENO)) {
        constexpr char notice[]="/\0vif\0--metric\0";
        wire::Frame first;
        first.fd=STDOUT_FILENO;
        if (first.receive()==wire::Frame::ready && !first.text && first.req.argc==4 &&
            first.body.compare(0,sizeof notice-1,notice,sizeof notice-1)==0)
            first.run(dispatch);
    }
    string lock=string(addr.sun_path)+".lock";
    File owner{open(lock.c_str(),O_RDWR|O_CREAT|O_NOFOLLOW|O_NONBLOCK,0600)};
    struct stat st{};
    if (owner.fd<0 || fstat(owner.fd,&st) || !S_ISREG(st.st_mode) || st.st_uid!=geteuid() ||
        st.st_nlink!=1 || flock(owner.fd,LOCK_EX|LOCK_NB)) return 1;
    // The previous owner may have unlinked its lock as we opened it.
    struct stat current{};
    if (lstat(lock.c_str(),&current) || current.st_dev!=st.st_dev || current.st_ino!=st.st_ino) return 1;
    // Only the lock holder can clean up a socket left behind by a crash.
    if (!lstat(addr.sun_path,&st) && (!S_ISSOCK(st.st_mode) || st.st_uid!=geteuid() || unlink(addr.sun_path))) return 1;
    File listener{socket(AF_UNIX,SOCK_STREAM,0)};
    if (listener.fd<0 || bind(listener.fd,reinterpret_cast<sockaddr*>(&addr),sizeof(addr)) ||
        chmod(addr.sun_path,0600) || listen(listener.fd,64)) return 1;
    // During autostart only, stdout is the private readiness pipe. Replacing
    // it with the launcher's /dev/null stderr wakes the waiting client.
    if (std::getenv("VIF_DAEMON_STARTING") && dup2(STDERR_FILENO,STDOUT_FILENO)<0) return 1;
    int idle=300;
    if (const char* env=std::getenv("VIF_DAEMON_IDLE")) {
        long n=std::strtol(env,nullptr,10);
        if (n>=1 && n<=3600) idle=int(n);
    }
    Pool pool;
    pool.run(listener.fd,idle,dispatch,image,revision);
    unlink(addr.sun_path);
    unlink(lock.c_str());
    return 0;
}
} // namespace vif::request
