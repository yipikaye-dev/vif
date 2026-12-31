#include "update_archive.hpp"
#include "resident.hpp"

#include <charconv>
#include <map>
#include <memory>
#include <stdexcept>
#include <zlib.h>
#ifdef __APPLE__
#include <dlfcn.h>
#endif

namespace vif::update {
namespace {
using local::Descriptor;
using std::string;
using View = std::string_view;
namespace fs = std::filesystem;

constexpr size_t max_bytes = 64 * 1024 * 1024, block = 512;

void require(bool ok, const char* why) {
    if (!ok) throw std::runtime_error(string("Update archive: ") + why);
}

// Use the same system decoder as the proxy, without adding a startup dylib.
string gunzip(const fs::path& path) {
#ifdef __APPLE__
    static void* const z = dlopen("/usr/lib/libz.1.dylib", RTLD_NOW | RTLD_LOCAL | RTLD_FIRST);
    require(z, "cannot open system zlib");
    auto init = reinterpret_cast<decltype(&inflateInit2_)>(dlsym(z, "inflateInit2_"));
    auto step = reinterpret_cast<decltype(&inflate)>(dlsym(z, "inflate"));
    auto end = reinterpret_cast<decltype(&inflateEnd)>(dlsym(z, "inflateEnd"));
    require(init && step && end, "missing system zlib functions");
#else
    auto init = &inflateInit2_;
    auto step = &inflate;
    auto end = &inflateEnd;
#endif
    Descriptor fd(open(path.c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC));
    struct stat st{};
    require(!fstat(fd.get(), &st) && S_ISREG(st.st_mode) && st.st_size > 0 &&
            size_t(st.st_size) <= max_bytes, "invalid or oversized gzip file");
    z_stream stream{};
    require(init(&stream, 31, ZLIB_VERSION, sizeof(stream)) == Z_OK, "gzip initialization failed");
    std::unique_ptr<z_stream, decltype(end)> cleanup(&stream, end);
    Bytef input[32768], output[32768];
    string tar;
    for (;;) {
        if (!stream.avail_in) {
            auto n = read(fd.get(), input, sizeof(input));
            if (n < 0 && errno == EINTR) continue;
            require(n > 0 && stream.total_in + n <= max_bytes, "truncated or oversized gzip file");
            stream.next_in = input;
            stream.avail_in = uInt(n);
        }
        stream.next_out = output;
        stream.avail_out = sizeof(output);
        auto status = step(&stream, Z_NO_FLUSH);
        require(status == Z_OK || status == Z_STREAM_END, "corrupt gzip stream");
        require(stream.total_out <= max_bytes, "unpacked size exceeds 64 MiB");
        tar.append(reinterpret_cast<const char*>(output), sizeof(output) - stream.avail_out);
        if (status == Z_STREAM_END) {
            require(stream.total_in == size_t(st.st_size), "trailing gzip data");
            return tar;
        }
    }
}

size_t number(View field, int base) {
    size_t value = 0;
    auto end = field.data() + field.size();
    auto result = std::from_chars(field.data(), end, value, base);
    require(result.ec == std::errc{} && result.ptr == end, "malformed numeric field");
    return value;
}

size_t octal(View field) {
    while (!field.empty() && field.front() == ' ') field.remove_prefix(1);
    while (!field.empty() && (!field.back() || field.back() == ' ')) field.remove_suffix(1);
    return number(field, 8);
}

bool zero(View data) { return data.find_first_not_of('\0') == View::npos; }

string text(View field) {
    auto n = field.find('\0');
    require(n == View::npos || zero(field.substr(n)), "invalid tar name padding");
    return string(field.substr(0, n));
}

void check_path(View path) {
    for (;;) {
        auto slash = path.find('/');
        auto part = path.substr(0, slash);
        require(!part.empty() && part != "." && part != ".." &&
                part.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-+@") == View::npos,
                "unsafe path in tar entry");
        if (slash == View::npos) return;
        path.remove_prefix(slash + 1);
    }
}

// bsdtar emits timestamps and extended attributes even for short paths.
// Never interpret PAX path, size, link, sparse or other extraction overrides.
void check_metadata(View data) {
    require(!data.empty() && data.size() <= 65536, "invalid PAX metadata size");
    while (!data.empty()) {
        auto space = data.find(' ');
        require(space < 8, "invalid PAX record");
        auto n = number(data.substr(0, space), 10);
        require(n > space + 2 && n <= data.size() && data[n - 1] == '\n', "invalid PAX record length");
        auto record = data.substr(space + 1, n - space - 2);
        auto equals = record.find('=');
        auto key = record.substr(0, equals);
        require(equals != View::npos && (key == "mtime" || key == "ctime" || key == "atime" ||
                key.rfind("LIBARCHIVE.xattr.", 0) == 0 || key.rfind("SCHILY.xattr.", 0) == 0),
                "unsupported PAX metadata");
        data.remove_prefix(n);
    }
}

struct Binaries { View client, engine; };

// Accept only our release layout. No name or mode from the tar stream is
// ever passed to a filesystem operation, including for the two executables.
Binaries inspect(View tar, const string& package) {
    check_path(package);
    require(package.find('/') == string::npos && tar.size() % block == 0, "invalid package or tar size");
    const auto root = package + "/";
    std::map<string, bool> members;
    Binaries result;
    bool pending_pax = false;
    while (tar.size() >= block && !zero(tar.substr(0, block))) {
        auto h = tar.substr(0, block);
        tar.remove_prefix(block);
        size_t checksum = 0;
        for (size_t i = 0; i < block; ++i)
            checksum += i >= 148 && i < 156 ? ' ' : static_cast<unsigned char>(h[i]);
        require(checksum == octal(h.substr(148, 8)), "bad tar header checksum");
        const bool gnu = h.substr(257, 8) == View("ustar  \0", 8);
        const bool posix = h.substr(257, 6) == View("ustar\0", 6) && h.substr(263, 2) == "00";
        require(gnu || posix, "unsupported tar format");
        auto kind = h[156];
        bool directory = kind == '5';
        require((directory || kind == '0' || kind == '\0' || kind == 'x') && zero(h.substr(157, 100)),
                "unsupported entry (links and special files are forbidden)");
        auto name = text(h.substr(0, 100));
        auto prefix = text(h.substr(345, 155));
        require(!name.empty() && (!gnu || prefix.empty()), "invalid tar name");
        if (!prefix.empty()) name = prefix + "/" + name;
        if (directory && name.back() == '/') name.pop_back();
        if (kind != 'x' || name != "././@PaxHeader") check_path(name);
        size_t size = octal(h.substr(124, 12));
        require(size <= tar.size() && (!directory || !size), "invalid tar entry size");
        auto data = tar.substr(0, size);
        auto padded = (size + block - 1) / block * block;
        require(zero(tar.substr(size, padded - size)), "invalid tar data padding");
        tar.remove_prefix(padded);
        if (kind == 'x') {
            require(!pending_pax, "consecutive PAX headers");
            check_metadata(data);
            pending_pax = true;
            continue;
        }
        pending_pax = false;
        require((name == package && directory) || name.rfind(root, 0) == 0, "unexpected package directory");
        require(members.size() < 4096 && members.emplace(name, directory).second, "duplicate or excess entries");
        if (name == root + "vif") result.client = data;
        if (name == root + "vifd") result.engine = data;
    }
    require(!pending_pax && tar.size() >= 2 * block && zero(tar), "truncated tar or trailing data");
    for (const auto& [name, directory] : members) {
        if (directory) continue;
        auto child = members.lower_bound(name + "/");
        require(child == members.end() || child->first.rfind(name + "/", 0) != 0, "file used as directory");
    }
    require(!result.client.empty() && !result.engine.empty(), "missing or empty vif or vifd executable");
    return result;
}

void stage(int dir, const char* name, View data) {
    int fd = openat(dir, name, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0600);
    require(fd >= 0, "cannot create staged executable");
    Descriptor file(fd);
    try {
        while (!data.empty()) {
            auto n = write(fd, data.data(), data.size());
            if (n < 0 && errno == EINTR) continue;
            require(n > 0, "cannot write staged executable");
            data.remove_prefix(size_t(n));
        }
        require(!fchmod(fd, 0755) && !fsync(fd) && !close(file.release()), "cannot finalize staged executable");
    } catch (...) {
        unlinkat(dir, name, 0);
        throw;
    }
}
} // namespace

void extract(const fs::path& archive, const fs::path& staging, const string& package) {
    Descriptor dir(open(staging.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    struct stat st{};
    require(!fstat(dir.get(), &st) && st.st_uid == geteuid() && !(st.st_mode & 077),
            "staging requires a private directory");
    auto tar = gunzip(archive);
    auto files = inspect(tar, package);
    stage(dir.get(), "vif", files.client);
    try {
        stage(dir.get(), "vifd", files.engine);
    } catch (...) {
        unlinkat(dir.get(), "vif", 0);
        throw;
    }
}
} // namespace vif::update
