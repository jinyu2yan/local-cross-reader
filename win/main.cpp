#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <shellapi.h>
#include <wrl.h>
#include <wrl/client.h>
#include <wrl/implements.h>
#include <sapi.h>

#include "WebView2.h"
#include "HttpServer.h"
#include "SapiVoice.h"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>
#include <algorithm>
#include <thread>

using Microsoft::WRL::Callback;

static const UINT WM_TTS_DONE = WM_APP + 1;
static const UINT WM_TTS_VOICES = WM_APP + 2;
static const UINT WM_MODEL_READY = WM_APP + 3;
static const UINT WM_FIT_APPLY = WM_APP + 4;

static HWND g_hwnd = nullptr;
static bool g_restartRequested = false;
static ICoreWebView2Controller* g_controller = nullptr;
static ICoreWebView2* g_webview = nullptr;
static HttpServer* g_server = nullptr;
static SapiVoice g_voice;
static HBRUSH g_themeBrush = nullptr;

// 服务管理器独立窗口：复用同一个 WebView2 environment 再开一个 controller。
static ICoreWebView2Environment* g_env = nullptr;
static HINSTANCE g_hInstance = nullptr;
static HWND g_mgr_hwnd = nullptr;
static ICoreWebView2Controller* g_mgr_controller = nullptr;
static ICoreWebView2* g_mgr_webview = nullptr;

namespace {
// 贴合状态的辅助函数在 WndProc 之后定义，这里先声明供关窗/启动调用。
bool LoadWindowFitState();
void SaveWindowFitState(bool fitted);
bool WindowIsFitted(HWND hwnd);
void FitWindow(HWND hwnd);

// 生命周期留痕函数在 WndProc 之后定义，这里先声明供关窗调用。
void TraceLife(const std::string& event, const std::string& detail = "");
void WriteHeartbeat();
void ClearHeartbeat();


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

std::string JsonGetString(const std::wstring& json, const wchar_t* key) {
    std::wstring pattern = std::wstring(L"\"") + key + L"\"";
    size_t p = json.find(pattern);
    if (p == std::wstring::npos) return std::string();
    p = json.find(L':', p + pattern.size());
    if (p == std::wstring::npos) return std::string();
    p = json.find(L'"', p + 1);
    if (p == std::wstring::npos) return std::string();
    std::wstring out;
    for (size_t i = p + 1; i < json.size(); ++i) {
        if (json[i] == L'"') break;
        if (json[i] == L'\\' && i + 1 < json.size()) { out.push_back(json[i + 1]); ++i; }
        else out.push_back(json[i]);
    }
    return WideToUtf8(out);
}

int JsonGetInt(const std::wstring& json, const wchar_t* key) {
    std::wstring pattern = std::wstring(L"\"") + key + L"\"";
    size_t p = json.find(pattern);
    if (p == std::wstring::npos) return 0;
    p = json.find(L':', p + pattern.size());
    if (p == std::wstring::npos) return 0;
    ++p;
    while (p < json.size() && (json[p] == L' ' || json[p] == L'\t')) ++p;
    int value = 0;
    while (p < json.size() && json[p] >= L'0' && json[p] <= L'9') {
        value = value * 10 + (json[p] - L'0');
        ++p;
    }
    return value;
}

// 标题栏跟随阅读主题：Web 端把 CSS 变量里的颜色发过来，原生外壳用 DWM 上色。
bool ParseHexColor(const std::string& value, COLORREF& out) {
    std::string s;
    for (char c : value) {
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '#') continue;
        s.push_back(c);
    }
    if (s.size() == 3) {
        std::string expanded;
        for (char c : s) { expanded.push_back(c); expanded.push_back(c); }
        s = expanded;
    }
    if (s.size() != 6) return false;
    auto hex = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    int r = hex(s[0]) * 16 + hex(s[1]);
    int g = hex(s[2]) * 16 + hex(s[3]);
    int b = hex(s[4]) * 16 + hex(s[5]);
    if (r < 0 || g < 0 || b < 0) return false;
    out = RGB(r, g, b);
    return true;
}

struct AccentPolicy {
    DWORD AccentState;
    DWORD AccentFlags;
    DWORD GradientColor;
    DWORD AnimationId;
};

struct WindowCompositionAttributeData {
    DWORD Attribute;
    PVOID Data;
    ULONG SizeOfData;
};

void ApplyTitleBarTheme(const std::string& theme, const std::string& captionValue,
                        const std::string& textValue, const std::string& borderValue) {
    if (!g_hwnd) return;

    COLORREF caption = RGB(30, 33, 39);
    COLORREF text = RGB(255, 255, 255);
    COLORREF border = RGB(52, 58, 68);
    ParseHexColor(captionValue, caption);
    ParseHexColor(textValue, text);
    ParseHexColor(borderValue, border);

    bool captionSet = false;
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
    if (dwm) {
        using DwmSetWindowAttributeFn = HRESULT (WINAPI *)(HWND, DWORD, LPCVOID, DWORD);
        auto setAttribute = reinterpret_cast<DwmSetWindowAttributeFn>(
            GetProcAddress(dwm, "DwmSetWindowAttribute"));
        if (setAttribute) {
            // Win11 起可用：标题栏、按钮文字、窗口边框都能精确着色。
            BOOL dark = theme == "dark" ? TRUE : FALSE;
            setAttribute(g_hwnd, 20, &dark, sizeof(dark));                // DWMWA_USE_IMMERSIVE_DARK_MODE
            captionSet = SUCCEEDED(setAttribute(g_hwnd, 35, &caption, sizeof(caption))); // DWMWA_CAPTION_COLOR
            setAttribute(g_hwnd, 36, &text, sizeof(text));                // DWMWA_TEXT_COLOR
            // 外边框跟面板同色：浅色主题下 UI 分隔线(--border)接近白色，
            // 直接拿来画窗口边框会露出 1px 白边；用面板底色就融进窗口了。
            setAttribute(g_hwnd, 34, &caption, sizeof(caption));           // DWMWA_BORDER_COLOR
        }
        FreeLibrary(dwm);
    }

    if (!captionSet) {
        // 老版本 Windows 没有 CAPTION_COLOR，退回 Win10 的渐变强调色。
        HMODULE user32 = GetModuleHandleW(L"user32.dll");
        if (user32) {
            using SetWindowCompositionAttributeFn = BOOL (WINAPI *)(HWND, WindowCompositionAttributeData*);
            auto setComposition = reinterpret_cast<SetWindowCompositionAttributeFn>(
                GetProcAddress(user32, "SetWindowCompositionAttribute"));
            if (setComposition) {
                AccentPolicy policy = {};
                policy.AccentState = 1; // ACCENT_ENABLE_GRADIENT
                policy.GradientColor = 0xFF000000u |
                    static_cast<DWORD>(GetRValue(caption)) << 16 |
                    static_cast<DWORD>(GetGValue(caption)) << 8 |
                    static_cast<DWORD>(GetBValue(caption));
                WindowCompositionAttributeData data = { 19, &policy, sizeof(policy) };
                setComposition(g_hwnd, &data);
            }
        }
    }

    HBRUSH brush = CreateSolidBrush(caption);
    if (brush) {
        HBRUSH previous = g_themeBrush;
        SetClassLongPtrW(g_hwnd, GCLP_HBRBACKGROUND, reinterpret_cast<LONG_PTR>(brush));
        g_themeBrush = brush;
        if (previous) DeleteObject(previous);
    }
    RedrawWindow(g_hwnd, nullptr, nullptr, RDW_ERASE | RDW_INVALIDATE | RDW_FRAME | RDW_UPDATENOW);
}

void PostToPage(const std::string& jsonUtf8) {
    if (g_webview) g_webview->PostWebMessageAsJson(Utf8ToWide(jsonUtf8).c_str());
}

std::wstring FindProjectRoot() {
    wchar_t path[MAX_PATH] = {};
    GetModuleFileNameW(nullptr, path, MAX_PATH);
    std::wstring dir(path);
    size_t slash = dir.find_last_of(L"\\/");
    dir = slash == std::wstring::npos ? dir : dir.substr(0, slash);
    for (int i = 0; i < 6; ++i) {
        if (GetFileAttributesW((dir + L"\\reader\\index.html").c_str()) != INVALID_FILE_ATTRIBUTES) return dir;
        slash = dir.find_last_of(L"\\/");
        if (slash == std::wstring::npos) break;
        dir = dir.substr(0, slash);
    }
    return dir;
}

bool IsPortListening(unsigned short port) {
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) { WSACleanup(); return false; }
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = inet_addr("127.0.0.1");
    bool ok = connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0;
    closesocket(s);
    WSACleanup();
    return ok;
}

// 从 exe 所在目录向上逐级查找相对路径（模型下载脚本、便携 Python 都在真正的项目根，
// 而 exe 运行在 dist/windows 下，直接用 FindProjectRoot() 的结果找不到它们）。
// 关主程序时通知 8766 停掉它拉起的 GPT 音色进程，回收数 GB 显存。
// 8766 本身继续常驻（语音服务独立常在），只释放吃显存的 GPT 推理进程。
static void ReleaseGptProcessesOnExit() {
    if (!IsPortListening(8766)) return;
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) { WSACleanup(); return; }
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(8766);
    addr.sin_addr.s_addr = inet_addr("127.0.0.1");
    if (connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        closesocket(s); WSACleanup(); return;
    }
    std::string body = "{\"force\":true}";
    std::string req =
        "POST /gpt/release HTTP/1.1\r\n"
        "Host: 127.0.0.1:8766\r\n"
        "Content-Type: application/json\r\n";
    req += "Content-Length: " + std::to_string(body.size()) + "\r\n";
    req += "Connection: close\r\n\r\n";
    req += body;
    send(s, req.data(), (int)req.size(), 0);
    // 短暂等待，让 8766 收到并执行（taskkill 需要一点时间），关窗最多多等约 0.3 秒。
    char buf[256];
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char*)"\x2c\x01\x00\x00", 4); // 300ms
    recv(s, buf, sizeof(buf), 0);
    closesocket(s);
    WSACleanup();
}

std::wstring FindUpward(const std::wstring& startDir, const std::wstring& rel, int maxLevels = 6) {
    std::wstring dir = startDir;
    for (int i = 0; i < maxLevels; ++i) {
        std::wstring p = dir + L"\\" + rel;
        if (GetFileAttributesW(p.c_str()) != INVALID_FILE_ATTRIBUTES) return p;
        size_t slash = dir.find_last_of(L"\\/");
        if (slash == std::wstring::npos) break;
        if (slash == 2 && dir.size() == 3) break;  // 到盘符根
        dir = dir.substr(0, slash);
    }
    return L"";
}

std::wstring ExeDir() {
    wchar_t path[MAX_PATH] = {};
    GetModuleFileNameW(nullptr, path, MAX_PATH);
    std::wstring dir(path);
    size_t slash = dir.find_last_of(L"\\/");
    return slash == std::wstring::npos ? dir : dir.substr(0, slash);
}

std::wstring FindPythonw() {
    // 让别人电脑零依赖：首选项目自带的便携 Python（含 sherpa-onnx 等全部依赖）。
    // 便携 Python 位于真正的项目根 runtime_portable\Python，exe 在 dist\windows 下，
    // 因此从 exe 目录逐级向上找，而不是只看 FindProjectRoot() 那一层。
    std::wstring p = FindUpward(ExeDir(), L"runtime_portable\\Python\\pythonw.exe");
    if (!p.empty()) return p;
    p = FindUpward(ExeDir(), L"runtime\\pythonw.exe");
    if (!p.empty()) return p;
    // 回退：已装 sherpa-onnx 的 WorkBuddy Python，再回退 PATH 上的系统 Python。
    wchar_t profile[MAX_PATH] = {};
    DWORD n = GetEnvironmentVariableW(L"USERPROFILE", profile, MAX_PATH);
    if (n > 0 && n < MAX_PATH) {
        std::wstring dir(profile);
        const wchar_t* candidates[] = {
            L"\\.workbuddy\\binaries\\python\\versions\\3.13.12\\pythonw.exe",
            L"\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\pythonw.exe"
        };
        for (const wchar_t* c : candidates) {
            std::wstring p = dir + c;
            if (GetFileAttributesW(p.c_str()) != INVALID_FILE_ATTRIBUTES) return p;
        }
    }
    wchar_t found[MAX_PATH] = {};
    if (SearchPathW(nullptr, L"pythonw.exe", nullptr, MAX_PATH, found, nullptr) > 0) return found;
    return L"";
}

// exe 自身拉起本地 AI 语音服务：即使用户直接双击 exe（不经过 bat）也能用自然语音。
void EnsureTtsServer(const std::wstring& root) {
    if (IsPortListening(8766)) return;
    std::wstring script = root + L"\\tts\\tts_server.py";
    if (GetFileAttributesW(script.c_str()) == INVALID_FILE_ATTRIBUTES) {
        script = root + L"\\..\\..\\tts\\tts_server.py";
    }
    if (GetFileAttributesW(script.c_str()) == INVALID_FILE_ATTRIBUTES) return;
    std::wstring py = FindPythonw();
    if (py.empty()) return;
    std::wstring cmd = L"\"" + py + L"\" \"" + script + L"\" --port 8766";
    std::vector<wchar_t> buffer(cmd.begin(), cmd.end());
    buffer.push_back(L'\0');
    STARTUPINFOW si = {};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;  // 不弹窗口
    PROCESS_INFORMATION pi = {};
    CreateProcessW(nullptr, buffer.data(), nullptr, nullptr, FALSE,
                   CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
    if (pi.hProcess) CloseHandle(pi.hProcess);
    if (pi.hThread) CloseHandle(pi.hThread);
}

// 模型下载器：exe 直接双击时也能按需拉起本地 9897 服务（pythonw 无窗口），
// 之后在后台轮询端口，就绪后通知页面把下载管理器嵌进阅读器。
void EnsureModelManager() {
    if (IsPortListening(9897)) {
        PostToPage("{\"type\":\"model-manager-ready\"}");
        return;
    }
    std::wstring script = FindUpward(ExeDir(), L"模型下载\\下载管理器.py");
    if (script.empty()) {
        PostToPage("{\"type\":\"model-manager-error\",\"message\":\"找不到模型下载器脚本（模型下载\\\\下载管理器.py）\"}");
        return;
    }
    std::wstring py = FindPythonw();
    if (py.empty()) {
        PostToPage("{\"type\":\"model-manager-error\",\"message\":\"找不到 Python 运行环境\"}");
        return;
    }
    std::wstring cmd = L"\"" + py + L"\" \"" + script + L"\"";
    std::vector<wchar_t> buffer(cmd.begin(), cmd.end());
    buffer.push_back(L'\0');
    STARTUPINFOW si = {};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    PROCESS_INFORMATION pi = {};
    size_t slash = script.find_last_of(L"\\/");
    std::wstring workDir = slash == std::wstring::npos ? L"" : script.substr(0, slash);
    BOOL started = CreateProcessW(nullptr, buffer.data(), nullptr, nullptr, FALSE,
                                  CREATE_NO_WINDOW, nullptr,
                                  workDir.empty() ? nullptr : workDir.c_str(), &si, &pi);
    if (pi.hProcess) CloseHandle(pi.hProcess);
    if (pi.hThread) CloseHandle(pi.hThread);
    if (!started) {
        PostToPage("{\"type\":\"model-manager-error\",\"message\":\"模型下载服务启动失败\"}");
        return;
    }
    // 后台等端口起来（最多约 15 秒），不阻塞 UI 线程。
    std::thread([]() {
        for (int i = 0; i < 60; ++i) {
            if (IsPortListening(9897)) {
                PostMessage(g_hwnd, WM_MODEL_READY, 0, 0);
                return;
            }
            Sleep(250);
        }
        PostMessage(g_hwnd, WM_MODEL_READY, 1, 0);  // wParam=1 表示超时失败
    }).detach();
}

// 服务管理器独立窗口的窗口过程：只管自身大小和关闭，不影响主阅读器窗口。
LRESULT CALLBACK ManagerWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_SIZE:
        if (g_mgr_controller) {
            RECT rc;
            GetClientRect(hwnd, &rc);
            g_mgr_controller->put_Bounds(rc);
        }
        return 0;
    case WM_CLOSE:
        DestroyWindow(hwnd);
        return 0;
    case WM_DESTROY:
        if (g_mgr_webview) { g_mgr_webview->Release(); g_mgr_webview = nullptr; }
        if (g_mgr_controller) { g_mgr_controller->Release(); g_mgr_controller = nullptr; }
        g_mgr_hwnd = nullptr;
        return 0;
    default:
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

// 打开服务管理器独立窗口：已开就前置聚焦，未开则新建窗口并复用 g_env 挂一个 WebView2。
// 页面直接读 8765 的 /api/services/status 和 8766 的 /prebuilt/jobs，取消走 /prebuilt/cancel。
void OpenManagerWindow(HINSTANCE hInstance) {
    if (g_mgr_hwnd && IsWindow(g_mgr_hwnd)) {
        ShowWindow(g_mgr_hwnd, SW_RESTORE);
        SetForegroundWindow(g_mgr_hwnd);
        return;
    }
    static bool registered = false;
    if (!registered) {
        WNDCLASSEXW wc = {};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = ManagerWndProc;
        wc.hInstance = hInstance;
        wc.lpszClassName = L"LocalReaderManagerWindow";
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
        wc.hIcon = LoadIconW(hInstance, MAKEINTRESOURCEW(1));
        if (RegisterClassExW(&wc)) registered = true;
    }
    g_mgr_hwnd = CreateWindowExW(0, L"LocalReaderManagerWindow", L"服务管理器",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 900, 760,
        nullptr, nullptr, hInstance, nullptr);
    if (!g_mgr_hwnd) return;
    // 高分屏上 900x760 物理像素会显得偏小：按显示器 DPI 放大到等效逻辑尺寸，
    // 并夹在工作区内，避免窗口比屏幕还大。
    {
        UINT dpi = 0;
        HMODULE u32 = LoadLibraryW(L"user32.dll");
        if (u32) {
            using GetDpiFn = UINT (WINAPI *)(HWND);
            auto getDpi = reinterpret_cast<GetDpiFn>(GetProcAddress(u32, "GetDpiForWindow"));
            if (getDpi) dpi = getDpi(g_mgr_hwnd);
            FreeLibrary(u32);
        }
        if (dpi < 96) dpi = 96;
        int w = 900 * (int)dpi / 96;
        int h = 760 * (int)dpi / 96;
        RECT work{};
        HMONITOR mon = MonitorFromWindow(g_mgr_hwnd, MONITOR_DEFAULTTONEAREST);
        MONITORINFO mi{}; mi.cbSize = sizeof(mi);
        if (mon && GetMonitorInfoW(mon, &mi)) work = mi.rcWork;
        int workW = work.right - work.left, workH = work.bottom - work.top;
        if (workW > 200 && workH > 200) {
            if (w > workW - 80) w = workW - 80;
            if (h > workH - 80) h = workH - 80;
            SetWindowPos(g_mgr_hwnd, nullptr,
                work.left + (workW - w) / 2, work.top + (workH - h) / 2,
                w, h, SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }
    ShowWindow(g_mgr_hwnd, SW_SHOW);
    UpdateWindow(g_mgr_hwnd);
    if (!g_env) return;  // WebView2 环境还没就绪，窗口空白但不会崩；下次点击再试。

    g_env->CreateCoreWebView2Controller(
        g_mgr_hwnd,
        Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
            [](HRESULT hr, ICoreWebView2Controller* controller) -> HRESULT {
                if (FAILED(hr) || !controller) return S_OK;
                if (!g_mgr_hwnd) { controller->Release(); return S_OK; }  // 窗口已关
                g_mgr_controller = controller;
                g_mgr_controller->AddRef();
                controller->get_CoreWebView2(&g_mgr_webview);
                ICoreWebView2Settings* settings = nullptr;
                if (SUCCEEDED(g_mgr_webview->get_Settings(&settings)) && settings) {
                    settings->put_IsWebMessageEnabled(TRUE);
                    settings->Release();
                }
                RECT rc;
                GetClientRect(g_mgr_hwnd, &rc);
                controller->put_Bounds(rc);
                g_mgr_webview->Navigate(L"http://127.0.0.1:8765/manager.html");
                return S_OK;
            }).Get());
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_SIZE:
        if (g_controller) {
            RECT rc;
            GetClientRect(hwnd, &rc);
            g_controller->put_Bounds(rc);
        }
        return 0;

    case WM_SETFOCUS:
        if (g_controller) {
            g_controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        }
        return 0;

    case WM_ACTIVATE:
        if (LOWORD(wParam) != WA_INACTIVE && g_controller) {
            g_controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        }
        return 0;

    case WM_KEYDOWN:
        if (wParam == VK_SPACE && !(lParam & 0x40000000)) {
            if (g_controller) {
                g_controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
            if (g_webview) {
                g_webview->ExecuteScript(
                    L"if(window.readerToggleTtsPlayPause && !(window.readerIsTypingTarget && window.readerIsTypingTarget(document.activeElement))){window.readerToggleTtsPlayPause();}",
                    nullptr);
            }
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);

    case WM_TTS_DONE: {
        std::wstring* id = reinterpret_cast<std::wstring*>(lParam);
        if (id) {
            std::string json = "{\"type\":\"tts-done\",\"id\":\"" + JsonEscape(WideToUtf8(*id)) + "\"}";
            PostToPage(json);
            delete id;
        }
        return 0;
    }

    case WM_TTS_VOICES: {
        std::wstring* json = reinterpret_cast<std::wstring*>(lParam);
        if (json) {
            PostToPage(WideToUtf8(*json));
            delete json;
        }
        return 0;
    }

    case WM_MODEL_READY:
        if (wParam) {
            PostToPage("{\"type\":\"model-manager-error\",\"message\":\"服务启动超时，请检查 9897 端口是否被占用\"}");
        } else {
            PostToPage("{\"type\":\"model-manager-ready\"}");
        }
        return 0;

    // 启动显示后再补一次贴合：隐藏窗口时 DWM 边框取不到，会走窄 22px 的兜底路径，
    // 关窗时几何检测就会把「已贴合」误判成「未贴合」。这条消息零延时补正。
    case WM_FIT_APPLY:
        FitWindow(hwnd);
        return 0;

    case WM_TIMER:
        if (wParam == 1) WriteHeartbeat();
        return 0;

    case WM_CLOSE:
        TraceLife("CLOSE", "reason=WM_CLOSE");
        ClearHeartbeat();
        PostToPage("{\"type\":\"app-exit\"}");
        // 记住关窗时是否仍处于贴合状态，下次启动自动贴合。
        SaveWindowFitState(WindowIsFitted(hwnd));
        g_voice.Stop();
        if (g_server) g_server->Stop();
        // 关窗回收 GPT 显存（8766 继续常驻，朗读仍可用；下次用音色会自动重加载）
        if (!g_restartRequested) ReleaseGptProcessesOnExit();
        DestroyWindow(hwnd);
        return 0;

    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;

    default:
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

// ---- 进程生命周期留痕 ----
// 与 window_fit.state 一样放在 exe 同目录，避免污染书库/设置。
// reader_lifecycle.log：追加写，每行一条事件（启动/关窗/重启/异常）；
// reader_heartbeat.txt：覆盖写，本次 pid + 最后心跳时间，正常退出时删掉。
std::wstring LifeLogPath() { return ExeDir() + L"\\reader_lifecycle.log"; }
std::wstring HeartbeatPath() { return ExeDir() + L"\\reader_heartbeat.txt"; }

std::string LocalNow() {
    SYSTEMTIME st = {};
    GetLocalTime(&st);
    char buf[64] = {};
    snprintf(buf, sizeof(buf), "%04d-%02d-%02d %02d:%02d:%02d.%03d",
             st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
    return buf;
}

void TraceLife(const std::string& event, const std::string& detail) {
    FILE* f = nullptr;
    if (_wfopen_s(&f, LifeLogPath().c_str(), L"a") != 0 || !f) return;
    fprintf(f, "[%s] pid=%lu event=%s", LocalNow().c_str(),
            (unsigned long)GetCurrentProcessId(), event.c_str());
    if (!detail.empty()) fprintf(f, " %s", detail.c_str());
    fputc('\n', f);
    fclose(f);
}

void WriteHeartbeat() {
    FILE* f = nullptr;
    if (_wfopen_s(&f, HeartbeatPath().c_str(), L"w") != 0 || !f) return;
    fprintf(f, "pid=%lu time=%s\n", (unsigned long)GetCurrentProcessId(), LocalNow().c_str());
    fclose(f);
}

void ClearHeartbeat() { DeleteFileW(HeartbeatPath().c_str()); }

// 判断一个 pid 是否仍在运行；退出码可直接拿到，能区分"还在"与"已经没了"。
bool ProcessAlive(unsigned long pid) {
    if (!pid) return false;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
    if (!h) return false;
    DWORD code = 0;
    bool alive = (GetExitCodeProcess(h, &code) && code == STILL_ACTIVE);
    CloseHandle(h);
    return alive;
}

// 启动时检查上一次留下的心跳：若上次 pid 已不在，说明上次是非正常终止
// （崩溃 / 外部 taskkill / 强关），写一条 ABNORMAL_EXIT，带上次 pid 和最后心跳时间。
void CheckPreviousSession() {
    FILE* f = nullptr;
    if (_wfopen_s(&f, HeartbeatPath().c_str(), L"r") != 0 || !f) return;
    char line[512] = {};
    if (!fgets(line, sizeof(line), f)) { fclose(f); return; }
    fclose(f);
    std::string s(line);
    unsigned long oldPid = 0;
    size_t p = s.find("pid=");
    if (p != std::string::npos) oldPid = strtoul(s.c_str() + p + 4, nullptr, 10);
    size_t t = s.find("time=");
    std::string lastTime = t == std::string::npos ? "" : s.substr(t + 5);
    while (!lastTime.empty() && (lastTime.back() == '\r' || lastTime.back() == '\n')) lastTime.pop_back();
    if (oldPid && !ProcessAlive(oldPid)) {
        TraceLife("ABNORMAL_EXIT", "previous_pid=" + std::to_string(oldPid) +
                  " last_heartbeat=" + lastTime + " (no clean shutdown record)");
    } else if (oldPid && ProcessAlive(oldPid)) {
        TraceLife("PREVIOUS_ALIVE", "previous_pid=" + std::to_string(oldPid) +
                  " still running; this instance is a duplicate");
    }
}

// 「贴合窗口」状态：关窗时按当前窗口是否仍处于贴合几何来记录，下次启动自动贴合。
// 存在 exe 同目录的小文件里，跟书库/设置互不影响。
std::wstring FitStatePath() {
    wchar_t path[MAX_PATH] = {};
    GetModuleFileNameW(nullptr, path, MAX_PATH);
    std::wstring s(path);
    size_t slash = s.find_last_of(L"\\/");
    return (slash == std::wstring::npos ? s : s.substr(0, slash)) + L"\\window_fit.state";
}

bool LoadWindowFitState() {
    FILE* f = nullptr;
    if (_wfopen_s(&f, FitStatePath().c_str(), L"rb") != 0 || !f) return false;
    int c = fgetc(f);
    fclose(f);
    return c == '1';
}

void SaveWindowFitState(bool fitted) {
    FILE* f = nullptr;
    if (_wfopen_s(&f, FitStatePath().c_str(), L"wb") == 0 && f) {
        fputc(fitted ? '1' : '0', f);
        fclose(f);
    }
}

// 取用户实际看到的窗口矩形（排除 DWM 的不可见阴影/调整边框）。
RECT VisibleWindowRect(HWND hwnd) {
    RECT visible{};
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
    if (dwm) {
        using DwmGetWindowAttributeFn = HRESULT (WINAPI *)(HWND, DWORD, LPVOID, DWORD);
        auto getAttr = reinterpret_cast<DwmGetWindowAttributeFn>(
            GetProcAddress(dwm, "DwmGetWindowAttribute"));
        if (getAttr && SUCCEEDED(getAttr(hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */,
                                        &visible, sizeof(visible)))) {
            FreeLibrary(dwm);
            return visible;
        }
        FreeLibrary(dwm);
    }
    GetWindowRect(hwnd, &visible);
    return visible;
}

int FitWidthForWork(int workW) {
    int width = static_cast<int>(workW * 0.60);
    return width < 480 ? 480 : width;
}

bool WindowIsFitted(HWND hwnd) {
    if (!hwnd || IsZoomed(hwnd) || IsIconic(hwnd)) return false;
    HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    MONITORINFOEXW mi{};
    mi.cbSize = sizeof(mi);
    RECT work{};
    if (mon && GetMonitorInfoW(mon, &mi)) work = mi.rcWork;
    else SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
    if (work.right <= work.left || work.bottom <= work.top) return false;
    RECT vis = VisibleWindowRect(hwnd);
    int expectedW = FitWidthForWork(work.right - work.left);
    int w = vis.right - vis.left;
    auto closeTo = [](int a, int b) { return a > b ? a - b <= 4 : b - a <= 4; };
    return closeTo(vis.top, work.top) && closeTo(vis.bottom, work.bottom) && closeTo(w, expectedW);
}

// 窗口贴合：上边贴屏幕顶、下边贴任务栏上沿，宽度为所在显示器工作区宽度的 60%。
// 水平位置保留点击时窗口的当前左坐标（不强行贴到屏幕左侧），只在超出可用区时向内收。
// 关键：用窗口所在显示器的 rcWork（不是主屏 SPI_GETWORKAREA），多屏/虚拟显示器才不会贴错屏。
void FitWindow(HWND hwnd) {
    if (!hwnd) return;
    // 最大化/最小化状态下 SetWindowPos 的尺寸位置会被系统忽略，必须先还原。
    if (IsZoomed(hwnd) || IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);

    HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    MONITORINFOEXW mi{};
    mi.cbSize = sizeof(mi);
    RECT work{};
    if (mon && GetMonitorInfoW(mon, &mi)) work = mi.rcWork;
    else SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);

    int workW = work.right - work.left;
    int workH = work.bottom - work.top;
    if (workW <= 0 || workH <= 0) return;
    int expectedVisibleW = FitWidthForWork(workW);

    // 取当前窗口的可见左边缘，并换算回 SetWindowPos 用的窗口矩形坐标。
    // DWM 扩展边框把不可见的阴影边框也算进去，它的 left 比 GetWindowRect.left 大几像素；
    // 直接把 DWM 的 left 传给 SetWindowPos，贴合后窗口就会整体右移这段差值。
    RECT win{};
    RECT visible{};
    bool gotRect = false;
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
    if (dwm) {
        using DwmGetWindowAttributeFn = HRESULT (WINAPI *)(HWND, DWORD, LPVOID, DWORD);
        auto getAttr = reinterpret_cast<DwmGetWindowAttributeFn>(
            GetProcAddress(dwm, "DwmGetWindowAttribute"));
        if (getAttr && SUCCEEDED(getAttr(hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */,
                                        &visible, sizeof(visible)))) {
            if (GetWindowRect(hwnd, &win)) {
                int invisibleLeft = visible.left - win.left;
                int invisibleRight = win.right - visible.right;
                int invisibleBottom = win.bottom - visible.bottom;
                // 45% 指的是用户看到的宽度；SetWindowPos 用的是窗口矩形宽度，
                // 要把左右两条不可见阴影边框补进去，否则可见宽度会窄十几像素，
                // WindowIsFitted 再拿可见宽度比对就会判成「没贴合」。
                int width = expectedVisibleW + invisibleLeft + invisibleRight;
                // 越界判断按可见左边缘算，最终传给 SetWindowPos 时扣掉不可见阴影边框。
                int visibleLeft = visible.left;
                if (visibleLeft < work.left) visibleLeft = work.left;
                if (visibleLeft + expectedVisibleW > work.right) visibleLeft = work.right - expectedVisibleW;
                int left = visibleLeft - invisibleLeft;
                int top = work.top;
                // 垂直方向同样补偿 DWM 不可见边框：SetWindowPos 的 height 是窗口矩形高度，
                // 底边含一段不可见调整边框。不补的话可见底边会停在任务栏上沿之上若干像素，
                // 看着像"贴不紧、留了条缝"。加进来后可见底边正好落在工作区底边（任务栏上沿）。
                int height = workH + invisibleBottom;
                SetWindowPos(hwnd, HWND_TOP, left, top, width, height,
                             SWP_SHOWWINDOW | SWP_FRAMECHANGED);
                gotRect = true;
            }
        }
        FreeLibrary(dwm);
    }
    if (!gotRect) {
        if (GetWindowRect(hwnd, &win)) {
            int left = win.left;
            if (left < work.left) left = work.left;
            if (left + expectedVisibleW > work.right) left = work.right - expectedVisibleW;
            SetWindowPos(hwnd, HWND_TOP, left, work.top, expectedVisibleW, workH,
                         SWP_SHOWWINDOW | SWP_FRAMECHANGED);
        }
    }
}

// 先正常关窗，等 HTTP 服务和 WebView 释放完再启动新进程。
void RestartApplication() {
    if (!g_hwnd || g_restartRequested) return;
    TraceLife("RESTART", "reason=app-restart-button");
    g_restartRequested = PostMessage(g_hwnd, WM_CLOSE, 0, 0) != FALSE;
}

static void RelaunchReader() {
    wchar_t exe[MAX_PATH] = {};
    const DWORD len = GetModuleFileNameW(nullptr, exe, MAX_PATH);
    STARTUPINFOW si = {};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi = {};
    if (len && len < MAX_PATH && CreateProcessW(exe, nullptr, nullptr, nullptr,
            FALSE, 0, nullptr, nullptr, &si, &pi)) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    } else {
        MessageBoxW(nullptr, L"重新启动失败，请手动打开阅读器。", L"本地阅读器", MB_ICONERROR);
    }
}

void HandleWebMessage(ICoreWebView2WebMessageReceivedEventArgs* args) {
    LPWSTR raw = nullptr;
    if (FAILED(args->get_WebMessageAsJson(&raw)) || !raw) return;
    std::wstring message(raw);
    CoTaskMemFree(raw);

    std::string type = JsonGetString(message, L"type");
    if (type == "tts-speak") {
        std::string id = JsonGetString(message, L"id");
        std::string text = JsonGetString(message, L"text");
        std::string voice = JsonGetString(message, L"voice");
        int rate = JsonGetInt(message, L"rate");
        int pitch = JsonGetInt(message, L"pitch");
        std::string doneId = id;
        g_voice.Speak(text, voice, rate, pitch, [doneId]() {
            std::wstring* heapId = new std::wstring(Utf8ToWide(doneId));
            PostMessage(g_hwnd, WM_TTS_DONE, 0, (LPARAM)heapId);
        });
    } else if (type == "tts-pause") {
        g_voice.Pause();
    } else if (type == "tts-resume") {
        g_voice.Resume();
    } else if (type == "tts-stop") {
        g_voice.Stop();
    } else if (type == "theme-change") {
        ApplyTitleBarTheme(JsonGetString(message, L"theme"),
                           JsonGetString(message, L"caption"),
                           JsonGetString(message, L"text"),
                           JsonGetString(message, L"border"));
    } else if (type == "window-fit") {
        FitWindow(g_hwnd);
    } else if (type == "restart-app") {
        RestartApplication();
    } else if (type == "open-model-manager") {
        EnsureModelManager();
    } else if (type == "open-manager") {
        OpenManagerWindow(g_hInstance);
    } else if (type == "manager-cancel") {
        // 管理器里的取消请求：页面已直接 POST 8766，这里仅预留，暂不处理。
    } else if (type == "tts-list-voices") {
        auto voices = SapiVoice::ListVoices();
        std::string json = "{\"type\":\"tts-voices\",\"voices\":[";
        for (size_t i = 0; i < voices.size(); ++i) {
            if (i) json += ',';
            json += "{\"id\":\"" + JsonEscape(voices[i].id) + "\",\"name\":\"" + JsonEscape(voices[i].name) + "\"}";
        }
        json += "]}";
        std::wstring* heap = new std::wstring(Utf8ToWide(json));
        PostMessage(g_hwnd, WM_TTS_VOICES, 0, (LPARAM)heap);
    }
}

} // namespace

// 声明 Per-Monitor DPI 感知：4K/缩放屏上让 GetMonitorInfo/SetWindowPos 都用物理像素，
// 否则窗口贴合算出的高度会被系统虚拟化，出现「贴顶没贴到位」。
static void EnableDpiAwareness() {
    HMODULE user32 = LoadLibraryW(L"user32.dll");
    if (user32) {
        // Win10 1607+：PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
        using SetCtxFn = BOOL (WINAPI *)(void*);
        auto setCtx = reinterpret_cast<SetCtxFn>(GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
        if (setCtx && setCtx(reinterpret_cast<void*>(static_cast<INT_PTR>(-4)))) {
            FreeLibrary(user32);
            return;
        }
        FreeLibrary(user32);
    }
    HMODULE shcore = LoadLibraryW(L"Shcore.dll");
    if (shcore) {
        // Win8.1+：PROCESS_PER_MONITOR_DPI_AWARE = 2
        using SetAwareFn = HRESULT (WINAPI *)(int);
        auto setAware = reinterpret_cast<SetAwareFn>(GetProcAddress(shcore, "SetProcessDpiAwareness"));
        if (setAware && SUCCEEDED(setAware(2))) { FreeLibrary(shcore); return; }
        FreeLibrary(shcore);
    }
    SetProcessDPIAware();  // Win7 兜底
}

// 进程声明 DPI 感知后，CreateWindowEx 的 1180x820 是物理像素；在 125%/150%/200%
// 缩放屏上会比以前（系统自动放大）明显小一圈。这里按窗口所在显示器的 DPI 把
// 启动尺寸换回等效逻辑尺寸，并夹进工作区，避免高分屏一打开只有一小块。
static void SizeStartupWindow(HWND hwnd) {
    const int baseW = 1180;
    const int baseH = 820;
    UINT dpi = 0;
    HMODULE user32 = LoadLibraryW(L"user32.dll");
    if (user32) {
        using GetDpiForWindowFn = UINT (WINAPI *)(HWND);
        auto getDpi = reinterpret_cast<GetDpiForWindowFn>(GetProcAddress(user32, "GetDpiForWindow"));
        if (getDpi) dpi = getDpi(hwnd);
        FreeLibrary(user32);
    }
    if (dpi < 96) {
        HDC dc = GetDC(hwnd);
        if (dc) {
            dpi = static_cast<UINT>(GetDeviceCaps(dc, LOGPIXELSX));
            ReleaseDC(hwnd, dc);
        }
    }
    if (dpi < 96) dpi = 96;
    int w = baseW * static_cast<int>(dpi) / 96;
    int h = baseH * static_cast<int>(dpi) / 96;

    RECT work{};
    HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    if (mon && GetMonitorInfoW(mon, &mi)) work = mi.rcWork;
    int workW = work.right - work.left;
    int workH = work.bottom - work.top;
    if (workW > 100 && workH > 100) {
        if (w > workW - 40) w = workW - 40;
        if (h > workH - 40) h = workH - 40;
        int left = work.left + (workW - w) / 2;
        int top = work.top + (workH - h) / 2;
        SetWindowPos(hwnd, nullptr, left, top, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
    } else {
        SetWindowPos(hwnd, nullptr, 0, 0, w, h, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
    }
}

int WINAPI wWinMain(HINSTANCE hInstance, HINSTANCE, PWSTR, int nCmdShow) {
    EnableDpiAwareness();
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    g_hInstance = hInstance;

    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    bool serverOnly = false;
    int serverPort = 8765;
    for (int i = 1; i < argc; ++i) {
        if (wcscmp(argv[i], L"--server") == 0) serverOnly = true;
        if (wcscmp(argv[i], L"--port") == 0 && i + 1 < argc) {
            serverPort = wcstol(argv[++i], nullptr, 10);
        }
    }
    if (serverOnly) {
        std::wstring debugRoot = FindProjectRoot();
        HttpServer debugServer(debugRoot, debugRoot + L"\\library");
        debugServer.Start(serverPort);
        EnsureTtsServer(debugRoot);
        Sleep(INFINITE);
        return 0;
    }

    // 启动留痕：先看上次有没有干净退出，再记本次启动（只记 GUI 阅读器，不含 --server 调试实例）。
    CheckPreviousSession();
    TraceLife("START", "cmd=" + WideToUtf8(GetCommandLineW()));
    WriteHeartbeat();

    std::wstring root = FindProjectRoot();
    HttpServer server(root, root + L"\\library");
    if (!server.Start(8765)) {
        TraceLife("EXIT", "reason=port-8765-busy");
        ClearHeartbeat();
        MessageBoxW(nullptr, L"端口 8765 已被占用，请关闭其他实例后重试。", L"本地阅读器", MB_ICONERROR);
        CoUninitialize();
        return 1;
    }
    g_server = &server;
    // Port probing and Python startup must not block the first window.
    std::thread([root]() { EnsureTtsServer(root); }).detach();

    WNDCLASSEXW wc = {};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInstance;
    wc.lpszClassName = L"LocalReaderWindow";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
    // 窗口图标：任务栏/Alt-Tab 用的是窗口图标，不是 exe 文件图标；
    // 不设置时任务栏只会显示一个通用默认图标。
    wc.hIcon = LoadIconW(hInstance, MAKEINTRESOURCEW(1));
    wc.hIconSm = reinterpret_cast<HICON>(LoadImageW(hInstance, MAKEINTRESOURCEW(1),
        IMAGE_ICON, 16, 16, LR_DEFAULTCOLOR));
    RegisterClassExW(&wc);

    g_hwnd = CreateWindowExW(0, L"LocalReaderWindow", L"本地阅读器",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 1180, 820,
        nullptr, nullptr, hInstance, nullptr);
    if (!g_hwnd) {
        TraceLife("EXIT", "reason=window-create-failed");
        ClearHeartbeat();
        server.Stop();
        CoUninitialize();
        return 1;
    }
    // 每 15 秒刷新一次心跳；正常退出由 WM_CLOSE 清掉，残留即视为异常终止。
    SetTimer(g_hwnd, 1, 15000, nullptr);
    // 再显式发一次，确保任务栏按钮在任何主题下都用应用图标
    if (wc.hIcon) SendMessageW(g_hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(wc.hIcon));
    if (wc.hIconSm) SendMessageW(g_hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(wc.hIconSm));
    // 先用默认深色画一遍边框/背景，等网页主题消息到达再覆盖；避免启动时露出浅色 1px 边。
    ApplyTitleBarTheme("dark", "", "", "");
    // 按当前显示器 DPI 还原等效逻辑尺寸，避免高分屏一打开窗口显得很小。
    SizeStartupWindow(g_hwnd);
    // 上次关窗时是贴合窗口状态，这次打开直接贴合；必须等窗口显示后 DWM 边框才可用，
    // 再用一条零延时消息补一次，确保关窗检测看到的是真正贴合的几何。
    bool restoreFit = LoadWindowFitState();
    ShowWindow(g_hwnd, nCmdShow);
    UpdateWindow(g_hwnd);
    if (restoreFit) {
        FitWindow(g_hwnd);
        PostMessage(g_hwnd, WM_FIT_APPLY, 0, 0);
    }

    HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(
        nullptr, nullptr, nullptr,
        Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [](HRESULT result, ICoreWebView2Environment* environment) -> HRESULT {
                if (FAILED(result) || !environment) {
                    MessageBoxW(nullptr,
                        L"未检测到 WebView2 运行时。请安装 Microsoft Edge WebView2 Runtime 后重试。",
                        L"本地阅读器", MB_ICONERROR);
                    return S_OK;
                }
                // 保存 environment 供服务管理器独立窗口复用（同一个运行时不必重复初始化）。
                g_env = environment;
                g_env->AddRef();
                return environment->CreateCoreWebView2Controller(
                    g_hwnd,
                    Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [](HRESULT controllerResult, ICoreWebView2Controller* controller) -> HRESULT {
                            if (FAILED(controllerResult) || !controller) return S_OK;
                            g_controller = controller;
                            g_controller->AddRef();

                            controller->get_CoreWebView2(&g_webview);
                            ICoreWebView2Settings* settings = nullptr;
                            if (SUCCEEDED(g_webview->get_Settings(&settings)) && settings) {
                                settings->put_IsWebMessageEnabled(TRUE);
                                settings->Release();
                            }

                            // 主题切换时把网页当前配色同步给原生标题栏；MutationObserver 覆盖
                            // 设置面板、同步覆盖、快捷按钮等所有修改 data-theme 的路径。
                            g_webview->AddScriptToExecuteOnDocumentCreated(
                                L"window.__READER_PLATFORM__='win';"
                                L"(function(){"
                                L" function send(){"
                                L"  if(!window.chrome||!window.chrome.webview||!document.body) return;"
                                L"  var s=getComputedStyle(document.body);"
                                L"  function v(n){return (s.getPropertyValue(n)||'').trim();}"
                                L"  window.chrome.webview.postMessage({type:'theme-change',"
                                L"   theme:document.body.dataset.theme||'',caption:v('--panel'),"
                                L"   text:v('--text'),border:v('--border')});"
                                L" }"
                                L" function start(){"
                                L"  if(!document.body){document.addEventListener('DOMContentLoaded',start,{once:true});return;}"
                                L"  send();"
                                L"  new MutationObserver(send).observe(document.body,"
                                L"   {attributes:true,attributeFilter:['data-theme']});"
                                L" }"
                                L" start();"
                                L"})();", nullptr);
                            g_webview->add_WebMessageReceived(
                                Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                                    [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                                        HandleWebMessage(args);
                                        return S_OK;
                                    }).Get(), nullptr);

                            RECT rc;
                            GetClientRect(g_hwnd, &rc);
                            controller->put_Bounds(rc);
                            // 启动与页面加载完成后自动把键盘焦点交给 WebView2（落到 document.body，不触发放大镜跳控件），
                            // 让用户一进软件或切回窗口后直接按空格即可暂停/继续朗读，无需先点鼠标。
                            g_webview->add_NavigationCompleted(
                                Callback<ICoreWebView2NavigationCompletedEventHandler>(
                                    [](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*) -> HRESULT {
                                        if (g_controller && GetForegroundWindow() == g_hwnd) {
                                            g_controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                                        }
                                        return S_OK;
                                    }).Get(), nullptr);
                            g_webview->Navigate(L"http://127.0.0.1:8765/");
                            controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                            return S_OK;
                        }).Get());
            }).Get());

    if (FAILED(hr)) {
        MessageBoxW(nullptr, L"WebView2 初始化失败。", L"本地阅读器", MB_ICONERROR);
    }

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    TraceLife("EXIT", "reason=message-loop-end");
    ClearHeartbeat();
    g_voice.Stop();
    server.Stop();
    if (g_themeBrush) { DeleteObject(g_themeBrush); g_themeBrush = nullptr; }
    if (g_mgr_hwnd && IsWindow(g_mgr_hwnd)) DestroyWindow(g_mgr_hwnd);
    if (g_webview) g_webview->Release();
    if (g_controller) g_controller->Release();
    if (g_env) { g_env->Release(); g_env = nullptr; }
    CoUninitialize();
    if (g_restartRequested) RelaunchReader();
    return 0;
}
