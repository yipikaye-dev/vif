#include "blob.hpp"
#include "request.hpp"
#include "proxy_store.hpp"
#include "../vif.hpp"
#include <charconv>
#include <iostream>
#include <ctime>

namespace vif {
namespace {
using namespace proxy;
struct FD {
    int fd;
    ~FD(){if(fd>=0) close(fd);}
};
constexpr size_t ceiling=32u<<20;
constexpr int openFlags=O_NOFOLLOW|O_RDONLY|O_NONBLOCK|O_CLOEXEC;
bool valid(string_view name) {
    return name.size()==20 && name.substr(16)==".txt" && name.find_first_not_of("0123456789abcdef")==16;
}
bool owned(const struct stat& st) {
    return S_ISREG(st.st_mode) && st.st_uid==geteuid() && st.st_nlink==1 &&
        !(st.st_mode&0077) && st.st_size>=0 && size_t(st.st_size)<=ceiling;
}
}
std::vector<fs::path> blob_directories() {
    std::vector<fs::path> dirs;
    if(auto path=request::env("VIF_BLOB_DIR");path && *path) dirs.emplace_back(request::active ? request::absolute(path) : fs::path(path));
    if(auto home=request::env("HOME");home && *home) {
        auto root=(request::active ? request::absolute(home) : fs::path(home))/".cache/vif";
        for(auto sub:{"openrouter-blobs","blobs","proxy"}) {
            auto dir=root/sub;
            if(std::find(dirs.begin(),dirs.end(),dir)==dirs.end()) dirs.push_back(dir);
        }
    }
    return dirs;
}
namespace {
string read_verified(int dir,const string& name,struct stat& st) {
    FD file{openat(dir,name.c_str(),openFlags)};
    if(file.fd<0 || fstat(file.fd,&st) || !owned(st) || !valid(name))
        throw std::runtime_error("Expected a private, owned proxy blob");
    string data(size_t(st.st_size),'\0');
    for(size_t pos=0;pos<data.size();) {
        auto n=read(file.fd,data.data()+pos,data.size()-pos);
        if(n<0 && errno==EINTR) continue;
        if(n<=0) throw std::runtime_error("Incomplete proxy blob");
        pos+=size_t(n);
    }
    if(digest(data).compare(0,16,name,0,16)!=0) throw std::runtime_error("Blob digest mismatch");
    return data;
}
size_t number(string_view s,bool zero=false) {
    size_t n;
    auto [p,e]=std::from_chars(s.data(),s.data()+s.size(),n);
    if(e!=std::errc{} || p!=s.data()+s.size() || (!zero&&!n) || n>100000000)
        throw std::invalid_argument("Invalid blob range or age");
    return n;
}
int inventory(bool gc,size_t hours) {
    size_t deleted=0,skipped=0;
    const auto cutoff=std::time(nullptr)-int64_t(hours)*3600;
    auto dirs=blob_directories();
    if(gc && request::env("VIF_BLOB_DIR") && *request::env("VIF_BLOB_DIR")) dirs.resize(1);
    for(auto dir:dirs) {
        FD root{open(dir.c_str(),openFlags|O_DIRECTORY)};
        if(root.fd<0) continue;
        struct stat st{};
        if(fstat(root.fd,&st)||st.st_uid!=geteuid()||(st.st_mode&077)) continue;
        FD lock{gc?openat(root.fd,".vif-proxy.lock",openFlags):-1};
        // Never garbage-collect unrelated files or race the active proxy.
        if(gc && (lock.fd<0 || fstat(lock.fd,&st) || !owned(st) || flock(lock.fd,LOCK_EX|LOCK_NB))) {
            ++skipped; continue;
        }
        for(auto& file:fs::directory_iterator(dir)) {
            auto name=file.path().filename().string();
            if(!valid(name) || fstatat(root.fd,name.c_str(),&st,AT_SYMLINK_NOFOLLOW) || !owned(st)) continue;
            if(!gc) {request::out()<<name.substr(0,16)<<"  "<<st.st_size<<" B  "<<file.path().string()<<'\n'; continue;}
            if(st.st_mtime>cutoff) continue;
            struct stat current{};
            try {read_verified(root.fd,name,current);} catch(const std::runtime_error&) {++skipped;continue;}
            if(current.st_ino!=st.st_ino || current.st_dev!=st.st_dev || current.st_mtime>cutoff ||
                unlinkat(root.fd,name.c_str(),0)) ++skipped;
            else ++deleted;
        }
    }
    if(gc) request::out()<<"Removed "<<deleted<<" blobs, skipped "<<skipped<<" active or unverified entries\n";
    return 0;
}
string keys(const string& data) {
    const auto start=data.find("\nOutput:\n");
    auto value=Json::parse(data.begin()+(start<512?start+9:0),data.end(),[](int depth,auto,auto&){
        if(depth>96) throw std::invalid_argument("JSON blob too deep");
        return true;
    },false);
    if(value.is_discarded()) throw std::invalid_argument("Blob is not valid JSON");
    auto shape=[](const Json& obj){
        Json keys=Json::object();
        if(!obj.is_object()) return Json(obj.type_name());
        for(auto i=obj.begin();i!=obj.end() && keys.size()<128;++i)
            keys[i.key().substr(0,160)]=i->is_array()?Json{{"length",i->size()}}:Json(i->type_name());
        return keys;
    };
    Json info={{"type",value.type_name()}};
    if(value.is_object()) {info["keys"]=shape(value);info["count"]=value.size();}
    if(value.is_array()) {info["length"]=value.size(); if(!value.empty()) info["sample"]=shape(value[0]);}
    return info.dump(-1,' ',false,Json::error_handler_t::replace)+"\n";
}
}
int blob_cli(int argc,char** argv) {
    string target,mode,arg;
    size_t hours=24*7;
    bool age=false;
    auto choose=[&](string key,string value=""){
        if(!mode.empty()) throw std::invalid_argument("Choose a single blob operation");
        mode=key;arg=value;
    };
    for(int i=2;i<argc;i++){
        string flag=argv[i];
        auto value=[&]() -> string {
            if(++i>=argc) throw std::invalid_argument("Missing blob option value");
            return argv[i];
        };
        if(flag=="--help"||flag=="-h"){
            request::out()<<"vif blob ID[:START-END] | PATH [--search PATTERN|--lines START-END|--head N|--tail N|--keys]\n"
                       "vif blob --list | --gc [--max-age-hours N] (default 168, inactive stores only)\n";return 0;
        } else if(flag=="--list"||flag=="--gc"||flag=="--keys") choose(flag);
        else if(flag=="--search"||flag=="--lines"||flag=="--head"||flag=="--tail") choose(flag,value());
        else if(flag=="--max-age-hours"){hours=number(value(),true);age=true;}
        else if(target.empty() && flag.rfind("-",0)) target=flag;
        else throw std::invalid_argument("Unexpected blob argument");
    }
    if(age && mode!="--gc") throw std::invalid_argument("--max-age-hours requires --gc");
    if(mode=="--list" || mode=="--gc") {
        if(!target.empty()) throw std::invalid_argument("No target expected");
        return inventory(mode=="--gc",hours);
    }
    auto colon=target.rfind(':');
    if(colon!=string::npos && colon>target.find_last_of('/')+1){
        choose("--lines",target.substr(colon+1)); target.resize(colon);
    }
    fs::path path(target);
    if(target.size()==16 && valid(target+".txt")){
        for(auto dir:blob_directories()) {
            auto candidate=dir/(target+".txt");
            if(fs::is_regular_file(fs::symlink_status(candidate))) {path=candidate;break;}
        }
    }
    if(!valid(path.filename().string())) throw std::invalid_argument("Expected a 16-digit hex blob ID or its .txt path");
    if(request::active) path=request::absolute(path);
    struct stat st{};
    FD folder{open(path.has_parent_path()?path.parent_path().c_str():".",openFlags|O_DIRECTORY)};
    if(folder.fd<0) throw std::runtime_error("Blob folder unavailable");
    auto data=read_verified(folder.fd,path.filename().string(),st);
    if(mode=="--keys") request::out()<<keys(data);
    else if(mode=="--search") request::out()<<blob_search(data,arg,32768);
    else if(mode.empty()) request::out()<<data;
    else {
        size_t start=1,last=SIZE_MAX;
        if(mode=="--tail") {
            size_t count=std::count(data.begin(),data.end(),'\n')+(!data.empty()&&data.back()!='\n');
            size_t n=number(arg); if(n<count) start=count-n+1;
        } else if(mode=="--head") last=number(arg);
        else {
            auto dash=arg.find('-');
            start=number(arg.substr(0,dash));last=dash==string::npos?start:number(arg.substr(dash+1));
            if(last<start) throw std::invalid_argument("Reversed blob range");
        }
        size_t pos=0;
        for(size_t line=1;pos<data.size() && line<=last;++line){
            auto end=data.find('\n',pos);
            end=end==string::npos?data.size():end+1;
            if(line>=start) request::out().write(data.data()+pos,end-pos);
            pos=end;
        }
    }
    return !request::out();
}
}
