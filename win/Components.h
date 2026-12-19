namespace components {
namespace fs = std::filesystem;
constexpr auto archiveName = L"LocalReader-runtime-x64-3.240.zip";
constexpr auto sha = "61caf8dd6fd3d93cc0c88bc59740c0b602404ac729f4228cca4b4be27707116d";
constexpr DWORD bytes = 38345348;

bool verify(const fs::path& file) {
    if (fs::file_size(file) != bytes) return false;
    std::ifstream input(file, std::ios::binary);
    std::vector<unsigned char> data(bytes);
    if (!input.read(reinterpret_cast<char*>(data.data()), bytes)) return false;
    BCRYPT_ALG_HANDLE alg{};
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0)) return false;
    unsigned char digest[32]{};
    auto result = BCryptHash(alg, nullptr, 0, data.data(), bytes, digest, sizeof(digest));
    BCryptCloseAlgorithmProvider(alg, 0);
    if (result) return false;
    const char* hex = "0123456789abcdef";
    std::string actual;
    for (auto b : digest) { actual += hex[b >> 4]; actual += hex[b & 15]; }
    return actual == sha;
}

bool run(const fs::path& exe, const std::wstring& args, const fs::path& root,
         const fs::path& partial, HWND hwnd) {
    auto cmd = L"\"" + exe.wstring() + L"\" " + args;
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
                        nullptr, root.c_str(), &si, &pi)) return false;
    CloseHandle(pi.hThread);
    while (WaitForSingleObject(pi.hProcess, 350) == WAIT_TIMEOUT) {
        WIN32_FILE_ATTRIBUTE_DATA info{};
        if (hwnd && GetFileAttributesExW(partial.c_str(), GetFileExInfoStandard, &info)) {
            int pct = int(info.nFileSizeLow * 100ULL / bytes);
            if (pct > 100) pct = 100;
            if (runtimePercent.exchange(pct) != pct) PostMessageW(hwnd, WM_RUNTIME, pct, 0);
        }
    }
    DWORD rc = 1;
    GetExitCodeProcess(pi.hProcess, &rc);
    CloseHandle(pi.hProcess);
    return rc == 0;
}

int install(HWND hwnd) {
    try {
        const fs::path root = fs::path(BundleRoot()).lexically_normal();
        if (!FindPythonw().empty()) return 0;
        if (fs::exists(root / "runtime_portable")) return 4;
        const auto manual = root / archiveName;
        const fs::path partial = manual.wstring() + L".part";
        wchar_t buf[MAX_PATH]{};
        if (!GetSystemDirectoryW(buf, MAX_PATH)) return 1;
        const fs::path systemDir(buf);
        const bool local = fs::exists(manual);
        const auto zip = local ? manual : partial;
        if (!local && (!fs::exists(partial) || fs::file_size(partial) < bytes)) {
            const auto args = std::wstring(L"-q --fail --silent --location --proto =https --proto-redir =https "
                L"--retry 3 --connect-timeout 25 --speed-limit 100 --speed-time 60 -C - -o ") +
                archiveName + L".part https://github.com/jinyu2yan/local-cross-reader/releases/download/v3.240-code350/" + archiveName;
            if (!run(systemDir / "curl.exe", args, root, partial, hwnd)) return 1;
        }
        if (hwnd) { runtimePercent = 100; PostMessageW(hwnd, WM_RUNTIME, 100, 0); }
        if (!verify(zip)) {
            if (!local) fs::remove(partial);
            return 2;
        }
        const auto stage = root / (L".runtime-" + std::to_wstring(GetCurrentProcessId()) +
                                   L"-" + std::to_wstring(GetTickCount64()));
        if (!fs::create_directory(stage)) return 3;
        std::error_code ec;
        const auto src = stage / "runtime_portable";
        if (!run(systemDir / "tar.exe", L"-xf " + zip.filename().wstring() + L" -C " + stage.filename().wstring(), root, {}, nullptr)
            || !run(src / "Python/python.exe", L"-I -c \"import sherpa_onnx,soundfile,numpy,py7zr,ssl\"", stage, {}, nullptr)
            || !fs::exists(src / "Python/pythonw.exe") || !MoveFileW(src.c_str(), (root / "runtime_portable").c_str())) {
            fs::remove_all(stage, ec);
            return 3;
        }
        fs::remove(stage, ec);
        if (!local) fs::remove(partial, ec);
        return 0;
    } catch (...) { return 3; }
}
}

void InstallRuntime() {
    int expected = -1;
    if (!runtimePercent.compare_exchange_strong(expected, 0)) return;
    HWND hwnd = g_hwnd;
    std::thread([hwnd]() {
        int rc = components::install(hwnd);
        if (!rc && IsWindow(hwnd)) EnsureTtsServer(FindProjectRoot());
        runtimePercent = -1;
        PostMessageW(hwnd, WM_RUNTIME, 101 + rc, 0);
    }).detach();
}

