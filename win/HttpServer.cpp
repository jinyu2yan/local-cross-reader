#include "HttpServer.h"

#include <ws2tcpip.h>
#include <algorithm>
#include <chrono>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <set>
#include <sstream>
#include <utility>

namespace {

std::wstring Utf8ToWide(const std::string& s) {
    if (s.empty()) return std::wstring();
    int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    std::wstring out((size_t)len, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &out[0], len);
    return out;
}

std::string WideToUtf8(const std::wstring& w) {
    if (w.empty()) return std::string();
    int len = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string out((size_t)len, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &out[0], len, nullptr, nullptr);
    return out;
}

std::string UrlDecode(const std::string& s) {
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '%' && i + 2 < s.size()) {
            char hex[3] = { s[i + 1], s[i + 2], 0 };
            out.push_back((char)strtol(hex, nullptr, 16));
            i += 2;
        } else if (s[i] == '+') {
            out.push_back(' ');
        } else {
            out.push_back(s[i]);
        }
    }
    return out;
}

std::string JsonEscape(const std::string& s) {
    std::string out;
    for (char c : s) {
        switch (c) {
        case '\\': out += "\\\\"; break;
        case '"': out += "\\\""; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default: out.push_back(c); break;
        }
    }
    return out;
}

std::string JsonGetString(const std::string& json, const char* key) {
    std::string pattern = std::string("\"") + key + "\"";
    size_t p = json.find(pattern);
    if (p == std::string::npos) return std::string();
    p = json.find(':', p + pattern.size());
    if (p == std::string::npos) return std::string();
    p = json.find('"', p + 1);
    if (p == std::string::npos) return std::string();
    std::string out;
    for (size_t i = p + 1; i < json.size(); ++i) {
        if (json[i] == '"') break;
        if (json[i] == '\\' && i + 1 < json.size()) { out.push_back(json[i + 1]); ++i; }
        else out.push_back(json[i]);
    }
    return out;
}

unsigned long long JsonGetNumber(const std::string& json, const char* key) {
    std::string pattern = std::string("\"") + key + "\"";
    size_t p = json.find(pattern);
    if (p == std::string::npos) return 0;
    p = json.find(':', p + pattern.size());
    if (p == std::string::npos) return 0;
    ++p;
    while (p < json.size() && (json[p] == ' ' || json[p] == '\t')) ++p;
    unsigned long long value = 0;
    while (p < json.size() && json[p] >= '0' && json[p] <= '9') {
        value = value * 10 + (unsigned)(json[p] - '0');
        ++p;
    }
    return value;
}

std::string SafeId(const std::string& input) {
    std::string out;
    for (char c : input) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
            out.push_back(c);
        }
        if (out.size() >= 80) break;
    }
    return out;
}

std::string SafeName(const std::string& input) {
    std::string out;
    for (char c : input) {
        if (c == '\\' || c == '/' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|' || c == '\r' || c == '\n' || c == '\t') {
            out.push_back('_');
        } else {
            out.push_back(c);
        }
        if (out.size() >= 160) break;
    }
    return out.empty() ? std::string("book.txt") : out;
}

bool ReadFileBinary(const std::wstring& path, std::vector<unsigned char>& out) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return false;
    f.seekg(0, std::ios::end);
    std::streamoff len = f.tellg();
    if (len < 0) return false;
    f.seekg(0, std::ios::beg);
    out.resize((size_t)len);
    if (len > 0) f.read((char*)out.data(), len);
    return true;
}

bool WriteFileBinary(const std::wstring& path, const std::vector<unsigned char>& data) {
    std::ofstream f(path, std::ios::binary | std::ios::trunc);
    if (!f) return false;
    if (!data.empty()) f.write((const char*)data.data(), (std::streamsize)data.size());
    return true;
}

std::string GuessMime(const std::string& ext) {
    if (ext == ".html" || ext == ".htm") return "text/html; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".js") return "application/javascript; charset=utf-8";
    if (ext == ".json") return "application/json; charset=utf-8";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".gif") return "image/gif";
    if (ext == ".ico") return "image/x-icon";
    if (ext == ".woff2") return "font/woff2";
    if (ext == ".woff") return "font/woff";
    if (ext == ".ttf") return "font/ttf";
    if (ext == ".epub") return "application/epub+zip";
    if (ext == ".pdf") return "application/pdf";
    if (ext == ".txt") return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

std::string ExtensionOf(const std::string& name) {
    size_t p = name.rfind('.');
    if (p == std::string::npos) return std::string();
    std::string ext = name.substr(p);
    std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char c) { return (char)tolower(c); });
    return ext;
}

unsigned long long NowMs() {
    return (unsigned long long)std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string LanIp() {
    char host[256] = {};
    if (gethostname(host, sizeof(host)) != 0) return "127.0.0.1";
    hostent* he = gethostbyname(host);
    if (he && he->h_addr_list && he->h_addr_list[0]) {
        in_addr addr = {};
        memcpy(&addr, he->h_addr_list[0], sizeof(addr));
        std::string ip = inet_ntoa(addr);
        if (!ip.empty() && ip != "0.0.0.0") return ip;
    }
    return "127.0.0.1";
}

bool SendAll(SOCKET s, const char* data, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        int n = send(s, data + sent, (int)(len - sent), 0);
        if (n <= 0) return false;
        sent += (size_t)n;
    }
    return true;
}

void EnsureDir(const std::wstring& dir) {
    CreateDirectoryW(dir.c_str(), nullptr);
}

std::wstring ExeDir() {
    wchar_t path[MAX_PATH] = {};
    GetModuleFileNameW(nullptr, path, MAX_PATH);
    std::wstring p(path);
    size_t slash = p.find_last_of(L"\\/");
    return slash == std::wstring::npos ? p : p.substr(0, slash);
}

std::wstring FindProjectRoot() {
    std::wstring dir = ExeDir();
    for (int i = 0; i < 6; ++i) {
        std::wstring candidate = dir + L"\\reader\\index.html";
        if (GetFileAttributesW(candidate.c_str()) != INVALID_FILE_ATTRIBUTES) return dir;
        size_t slash = dir.find_last_of(L"\\/");
        if (slash == std::wstring::npos) break;
        dir = dir.substr(0, slash);
    }
    return ExeDir();
}

} // namespace

HttpServer::HttpServer(std::wstring rootDir, std::wstring libraryDir)
    : rootDir_(std::move(rootDir)), libraryDir_(std::move(libraryDir)) {
    readerDir_ = rootDir_ + L"\\reader";
    booksDir_ = libraryDir_ + L"\\books";
    metaFile_ = libraryDir_ + L"\\meta.tsv";
    stateFile_ = libraryDir_ + L"\\state.json";
    EnsureDir(libraryDir_);
    EnsureDir(booksDir_);
    if (GetFileAttributesW(stateFile_.c_str()) == INVALID_FILE_ATTRIBUTES) {
        std::string def = "{\"version\":1,\"settings\":{},\"bookmarks\":{},\"progress\":{},\"history\":[],\"booksMeta\":{}}";
        std::vector<unsigned char> data(def.begin(), def.end());
        WriteFileBinary(stateFile_, data);
    }
}

HttpServer::~HttpServer() {
    Stop();
}

bool HttpServer::Start(int port) {
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
    listenSocket_ = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (listenSocket_ == INVALID_SOCKET) return false;

    int reuse = 1;
    setsockopt(listenSocket_, SOL_SOCKET, SO_REUSEADDR, (const char*)&reuse, sizeof(reuse));
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = INADDR_ANY;
    addr.sin_port = htons((u_short)port);
    if (bind(listenSocket_, (sockaddr*)&addr, sizeof(addr)) == SOCKET_ERROR) {
        closesocket(listenSocket_);
        listenSocket_ = INVALID_SOCKET;
        return false;
    }
    listen(listenSocket_, 16);
    running_ = true;
    thread_ = std::thread(&HttpServer::Loop, this);
    return true;
}

void HttpServer::Stop() {
    if (!running_.exchange(false)) return;
    if (listenSocket_ != INVALID_SOCKET) {
        shutdown(listenSocket_, SD_BOTH);
        closesocket(listenSocket_);
        listenSocket_ = INVALID_SOCKET;
    }
    if (thread_.joinable()) thread_.join();
    WSACleanup();
}

void HttpServer::Loop() {
    while (running_) {
        SOCKET client = accept(listenSocket_, nullptr, nullptr);
        if (client == INVALID_SOCKET) break;
        HandleClient(client);
        closesocket(client);
    }
}

bool HttpServer::ReadRequest(SOCKET client, Request& req) {
    DWORD timeout = 20000;
    setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, (const char*)&timeout, sizeof(timeout));
    std::string buffer;
    char chunk[8192];
    size_t headerEnd = std::string::npos;
    while ((headerEnd = buffer.find("\r\n\r\n")) == std::string::npos) {
        int n = recv(client, chunk, sizeof(chunk), 0);
        if (n <= 0) return false;
        buffer.append(chunk, (size_t)n);
        if (buffer.size() > 4 * 1024 * 1024) return false;
    }

    std::istringstream head(buffer.substr(0, headerEnd));
    std::string firstLine;
    std::getline(head, firstLine);
    std::istringstream parts(firstLine);
    parts >> req.method >> req.path;
    std::string line;
    while (std::getline(head, line)) {
        size_t colon = line.find(':');
        if (colon == std::string::npos) continue;
        std::string key = line.substr(0, colon);
        std::string value = line.substr(colon + 1);
        while (!value.empty() && (value[0] == ' ' || value[0] == '\t')) value.erase(0, 1);
        while (!value.empty() && (value.back() == '\r' || value.back() == '\n')) value.pop_back();
        std::transform(key.begin(), key.end(), key.begin(), [](unsigned char c) { return (char)tolower(c); });
        req.headers[key] = value;
    }

    size_t bodyStart = headerEnd + 4;
    size_t contentLength = 0;
    auto it = req.headers.find("content-length");
    if (it != req.headers.end()) contentLength = (size_t)strtoull(it->second.c_str(), nullptr, 10);
    if (contentLength > 300ull * 1024ull * 1024ull) return false;

    while (buffer.size() - bodyStart < contentLength) {
        int n = recv(client, chunk, sizeof(chunk), 0);
        if (n <= 0) return false;
        buffer.append(chunk, (size_t)n);
    }
    req.body.assign(buffer.begin() + (std::ptrdiff_t)bodyStart,
                    buffer.begin() + (std::ptrdiff_t)(bodyStart + contentLength));
    return true;
}

void HttpServer::HandleClient(SOCKET client) {
    Request req;
    if (!ReadRequest(client, req)) return;

    Response res;
    if (req.path.rfind("/api/", 0) == 0) res = HandleApi(req);
    else res = ServeStatic(req.path);

    std::string head = "HTTP/1.1 " + std::to_string(res.status) + " OK\r\n";
    head += "Access-Control-Allow-Origin: *\r\n";
    head += "Access-Control-Allow-Methods: GET,POST,PUT,DELETE,OPTIONS\r\n";
    head += "Access-Control-Allow-Headers: Content-Type,X-Book-Id,X-File-Name,X-File-Type\r\n";
    head += "Cache-Control: no-cache\r\n";
    head += "Content-Type: " + res.contentType + "\r\n";
    head += "Content-Length: " + std::to_string(res.body.size()) + "\r\n";
    head += "Connection: close\r\n";
    if (!res.extraHeaders.empty()) head += res.extraHeaders + "\r\n";
    head += "\r\n";

    if (SendAll(client, head.c_str(), head.size()) && !res.body.empty()) {
        SendAll(client, (const char*)res.body.data(), res.body.size());
    }
}

std::map<std::string, HttpServer::BookMeta> HttpServer::LoadMeta() const {
    std::map<std::string, BookMeta> out;
    std::ifstream f(metaFile_);
    std::string line;
    while (std::getline(f, line)) {
        if (line.empty()) continue;
        std::vector<std::string> fields;
        std::stringstream ss(line);
        std::string item;
        while (std::getline(ss, item, '\t')) fields.push_back(item);
        if (fields.size() < 4) continue;
        BookMeta m;
        m.id = fields[0];
        m.name = fields[1];
        m.type = fields[2];
        m.size = strtoull(fields[3].c_str(), nullptr, 10);
        m.addedAt = fields.size() > 4 ? strtoull(fields[4].c_str(), nullptr, 10) : 0;
        out[m.id] = m;
    }
    return out;
}

void HttpServer::SaveMeta(const std::map<std::string, BookMeta>& meta) const {
    std::ofstream f(metaFile_, std::ios::trunc);
    for (const auto& pair : meta) {
        const BookMeta& m = pair.second;
        f << m.id << '\t' << SafeName(m.name) << '\t' << m.type << '\t' << m.size << '\t' << m.addedAt << '\n';
    }
}

HttpServer::Response HttpServer::HandleApi(const Request& req) {
    Response res;
    std::string path = UrlDecode(req.path);
    std::string jsonBody(req.body.begin(), req.body.end());

    // 跨域 POST/PUT/DELETE 带自定义头会先发 OPTIONS 预检，必须回 2xx，
    // 否则浏览器报「Failed to fetch」（GET 能成功、上传却失败就是这个问题）。
    if (req.method == "OPTIONS") {
        res.status = 204;
        return res;
    }

    if (path == "/api/debug" && req.method == "GET") {
        std::wstring index = rootDir_ + L"\\reader\\index.html";
        wchar_t resolved[MAX_PATH] = {};
        _wfullpath(resolved, (rootDir_ + L"\\reader\\index.html").c_str(), MAX_PATH);
        std::vector<unsigned char> probe;
        bool readable = ReadFileBinary(resolved, probe);
        std::string decoded = UrlDecode("/");
        std::string rel = decoded.empty() || decoded == "/" ? "/index.html" : decoded;
        if (!rel.empty() && rel[0] == '/') rel.erase(0, 1);
        wchar_t served[MAX_PATH] = {};
        _wfullpath(served, (readerDir_ + L"\\" + Utf8ToWide(rel)).c_str(), MAX_PATH);
        std::vector<unsigned char> probe2;
        bool servedReadable = ReadFileBinary(served, probe2);
        std::string json = "{\"ok\":true,\"root\":\"" + JsonEscape(WideToUtf8(rootDir_))
            + "\",\"indexExists\":" + (GetFileAttributesW(index.c_str()) != INVALID_FILE_ATTRIBUTES ? "true" : "false")
            + ",\"resolved\":\"" + JsonEscape(WideToUtf8(resolved)) + "\""
            + ",\"readable\":" + (readable ? "true" : "false")
            + ",\"rel\":\"" + JsonEscape(rel) + "\""
            + ",\"served\":\"" + JsonEscape(WideToUtf8(served)) + "\""
            + ",\"servedReadable\":" + (servedReadable ? "true" : "false")
            + ",\"library\":\"" + JsonEscape(WideToUtf8(libraryDir_)) + "\"}";
        res.body.assign(json.begin(), json.end());
        return res;
    }

    if (path == "/api/info" && req.method == "GET") {
        std::string body = "{\"ok\":true,\"device\":\"desktop\",\"version\":1,\"addresses\":[\""
            + JsonEscape(LanIp()) + "\"],\"port\":8765}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path == "/api/library" && req.method == "GET") {
        auto meta = LoadMeta();
        // 只列出真正存在书文件的记录。meta.tsv 里可能残留文件已丢失的旧条目，
        // 若原样列出，手机能看到却下载 404，桌面端补传也会误判"已在书库"而跳过。
        std::set<std::string> existing;
        WIN32_FIND_DATAW fd = {};
        std::wstring pattern = booksDir_ + L"\\*";
        HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
        if (h != INVALID_HANDLE_VALUE) {
            do {
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                std::wstring fileName(fd.cFileName);
                size_t dot = fileName.find_last_of(L'.');
                std::string id = dot == std::wstring::npos ? WideToUtf8(fileName) : WideToUtf8(fileName.substr(0, dot));
                existing.insert(id);
                if (meta.find(id) == meta.end()) {
                    BookMeta m;
                    m.id = id;
                    m.name = WideToUtf8(fileName);
                    m.type = dot == std::wstring::npos ? "" : WideToUtf8(fileName.substr(dot + 1));
                    m.size = ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
                    meta[id] = m;
                }
            } while (FindNextFileW(h, &fd));
            FindClose(h);
        }
        std::string body = "{\"ok\":true,\"books\":[";
        bool first = true;
        for (const auto& pair : meta) {
            if (existing.find(pair.first) == existing.end()) continue;
            const BookMeta& m = pair.second;
            if (!first) body += ',';
            first = false;
            body += "{\"id\":\"" + JsonEscape(m.id) + "\",\"name\":\"" + JsonEscape(m.name)
                + "\",\"type\":\"" + JsonEscape(m.type) + "\",\"size\":" + std::to_string(m.size)
                + ",\"modified\":" + std::to_string(m.addedAt) + "}";
        }
        body += "]}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path == "/api/state" && req.method == "GET") {
        std::vector<unsigned char> data;
        if (!ReadFileBinary(stateFile_, data)) {
            std::string def = "{\"version\":2,\"settings\":{},\"settingsUpdatedAt\":0,\"bookmarks\":{},\"progress\":{},\"deleted\":{},\"readmarks\":{},\"history\":[],\"lastBookId\":null,\"booksMeta\":{}}";
            data.assign(def.begin(), def.end());
        }
        std::string body = "{\"ok\":true,\"state\":" + std::string(data.begin(), data.end()) + "}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path == "/api/state" && req.method == "PUT") {
        WriteFileBinary(stateFile_, req.body);
        std::string body = "{\"ok\":true}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path == "/api/book" && req.method == "POST") {
        std::string id = SafeId(req.headers.count("x-book-id") ? req.headers.at("x-book-id") : "");
        if (id.empty()) {
            id = "b" + std::to_string(NowMs());
        }
        std::string rawName = req.headers.count("x-file-name") ? req.headers.at("x-file-name") : "book.txt";
        std::string name = SafeName(UrlDecode(rawName));
        std::string type = req.headers.count("x-file-type") ? req.headers.at("x-file-type") : ExtensionOf(name);
        std::transform(type.begin(), type.end(), type.begin(), [](unsigned char c) { return (char)tolower(c); });
        std::string ext = ExtensionOf(name);
        if (type != "txt" && type != "epub" && type != "pdf" && type != "mobi" && type != "azw3") {
            type = ext.empty() ? "txt" : ext.substr(1);
        }
        if (type != "txt" && type != "epub" && type != "pdf" && type != "mobi" && type != "azw3") type = "txt";
        std::wstring target = booksDir_ + L"\\" + Utf8ToWide(id) + L"." + Utf8ToWide(type);
        if (!WriteFileBinary(target, req.body)) {
            res.status = 500;
            std::string body = "{\"error\":\"写入失败\"}";
            res.body.assign(body.begin(), body.end());
            return res;
        }
        auto meta = LoadMeta();
        BookMeta m;
        m.id = id; m.name = name; m.type = type; m.size = req.body.size(); m.addedAt = NowMs();
        meta[id] = m;
        SaveMeta(meta);
        std::string body = "{\"ok\":true,\"id\":\"" + JsonEscape(id) + "\",\"name\":\"" + JsonEscape(name)
            + "\",\"size\":" + std::to_string(req.body.size()) + "}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path == "/api/meta" && req.method == "POST") {
        std::string id = SafeId(JsonGetString(jsonBody, "id"));
        if (!id.empty()) {
            auto meta = LoadMeta();
            BookMeta m;
            m.id = id;
            m.name = SafeName(JsonGetString(jsonBody, "name"));
            m.type = JsonGetString(jsonBody, "type");
            m.size = JsonGetNumber(jsonBody, "size");
            m.addedAt = NowMs();
            meta[id] = m;
            SaveMeta(meta);
        }
        std::string body = "{\"ok\":true}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path.rfind("/api/book/", 0) == 0) {
        std::string id = SafeId(path.substr(10));
        std::wstring pattern = booksDir_ + L"\\" + Utf8ToWide(id) + L".*";
        if (req.method == "DELETE") {
            // 老书可能只剩 meta.tsv 记录、文件早已不在；这种情况也必须能删掉记录。
            WIN32_FIND_DATAW fd = {};
            HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
            if (h != INVALID_HANDLE_VALUE) {
                do {
                    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                    std::wstring fileName(fd.cFileName);
                    size_t dot = fileName.find_last_of(L'.');
                    if (dot != std::wstring::npos && WideToUtf8(fileName.substr(0, dot)) == id) {
                        DeleteFileW((booksDir_ + L"\\" + fileName).c_str());
                    }
                } while (FindNextFileW(h, &fd));
                FindClose(h);
            }
            auto meta = LoadMeta();
            meta.erase(id);
            SaveMeta(meta);
            std::string body = "{\"ok\":true}";
            res.body.assign(body.begin(), body.end());
            return res;
        }
        WIN32_FIND_DATAW fd = {};
        HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
        std::wstring found;
        if (h != INVALID_HANDLE_VALUE) {
            do {
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                std::wstring fileName(fd.cFileName);
                size_t dot = fileName.find_last_of(L'.');
                if (dot != std::wstring::npos && WideToUtf8(fileName.substr(0, dot)) == id) {
                    found = fileName;
                    break;
                }
            } while (FindNextFileW(h, &fd));
            FindClose(h);
        }
        if (found.empty()) {
            res.status = 404;
            std::string body = "{\"error\":\"书籍不存在\"}";
            res.body.assign(body.begin(), body.end());
            return res;
        }
        if (req.method == "GET") {
            std::vector<unsigned char> data;
            ReadFileBinary(booksDir_ + L"\\" + found, data);
            std::string ext = WideToUtf8(found.substr(found.find_last_of(L'.')));
            auto meta = LoadMeta();
            std::string name = meta.count(id) ? meta[id].name : WideToUtf8(found);
            res.contentType = GuessMime(ext);
            res.extraHeaders = "Content-Disposition: attachment; filename=\"" + JsonEscape(name) + "\"";
            res.body = data;
            return res;
        }
    }

    res.status = 404;
    std::string body = "{\"error\":\"未知接口\"}";
    res.body.assign(body.begin(), body.end());
    return res;
}

HttpServer::Response HttpServer::ServeStatic(const std::string& path) {
    Response res;
    std::string decoded = UrlDecode(path);
    std::string rel = decoded.empty() || decoded == "/" ? "/index.html" : decoded;
    if (!rel.empty() && rel[0] == '/') rel.erase(0, 1);
    for (char& c : rel) if (c == '/') c = '\\';

    wchar_t full[MAX_PATH] = {};
    _wfullpath(full, (readerDir_ + L"\\" + Utf8ToWide(rel)).c_str(), MAX_PATH);
    std::wstring target(full);
    if (_wcsnicmp(target.c_str(), readerDir_.c_str(), readerDir_.size()) != 0 ||
        (target.size() > readerDir_.size() && target[readerDir_.size()] != L'\\')) {
        res.status = 403;
        std::string body = "{\"error\":\"禁止访问\"}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    std::vector<unsigned char> data;
    if (!ReadFileBinary(target, data)) {
        res.status = 404;
        std::string body = "{\"error\":\"文件不存在\"}";
        res.body.assign(body.begin(), body.end());
        return res;
    }
    size_t dot = target.find_last_of(L'.');
    std::string ext = dot == std::wstring::npos ? "" : WideToUtf8(target.substr(dot));
    res.contentType = GuessMime(ext);
    res.body = data;
    return res;
}
