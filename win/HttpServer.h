#pragma once

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <string>
#include <vector>
#include <map>
#include <thread>
#include <atomic>

class HttpServer {
public:
    HttpServer(std::wstring rootDir, std::wstring libraryDir);
    ~HttpServer();

    bool Start(int port = 8765);
    void Stop();

private:
    struct Request {
        std::string method;
        std::string path;
        std::vector<unsigned char> body;
        std::map<std::string, std::string> headers;
    };

    struct Response {
        int status = 200;
        std::string contentType = "application/json; charset=utf-8";
        std::vector<unsigned char> body;
        std::string extraHeaders;
    };

    struct BookMeta {
        std::string id;
        std::string name;
        std::string type;
        unsigned long long size = 0;
        unsigned long long addedAt = 0;
    };

    void Loop();
    void HandleClient(SOCKET client);
    bool ReadRequest(SOCKET client, Request& req);
    Response Dispatch(const Request& req);
    Response HandleApi(const Request& req);
    Response ServeStatic(const std::string& path);

    std::map<std::string, BookMeta> LoadMeta() const;
    void SaveMeta(const std::map<std::string, BookMeta>& meta) const;

    std::wstring rootDir_;
    std::wstring readerDir_;
    std::wstring libraryDir_;
    std::wstring booksDir_;
    std::wstring metaFile_;
    std::wstring stateFile_;
    SOCKET listenSocket_ = INVALID_SOCKET;
    std::thread thread_;
    std::atomic<bool> running_{false};
};
