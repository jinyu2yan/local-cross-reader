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

#include <string>
#include <vector>
#include <algorithm>

using Microsoft::WRL::Callback;

static const UINT WM_TTS_DONE = WM_APP + 1;
static const UINT WM_TTS_VOICES = WM_APP + 2;

static HWND g_hwnd = nullptr;
static ICoreWebView2Controller* g_controller = nullptr;
static ICoreWebView2* g_webview = nullptr;
static HttpServer* g_server = nullptr;
static SapiVoice g_voice;
static HBRUSH g_themeBrush = nullptr;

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
            setAttribute(g_hwnd, 34, &border, sizeof(border));            // DWMWA_BORDER_COLOR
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

std::wstring FindPythonw() {
    // 优先使用已安装 sherpa-onnx 的 WorkBuddy Python 3.13，再回退 PATH/其他版本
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

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_SIZE:
        if (g_controller) {
            RECT rc;
            GetClientRect(hwnd, &rc);
            g_controller->put_Bounds(rc);
        }
        return 0;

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

    case WM_CLOSE:
        PostToPage("{\"type\":\"app-exit\"}");
        g_voice.Stop();
        if (g_server) g_server->Stop();
        DestroyWindow(hwnd);
        return 0;

    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;

    default:
        return DefWindowProcW(hwnd, msg, wParam, lParam);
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
        // 窗口贴合：上边贴屏幕顶、下边贴任务栏上沿，宽度为所在显示器工作区宽度的 66%。
        // 水平位置保留点击时窗口的当前左坐标（不强行贴到屏幕左侧），只在超出可用区时向内收。
        // 关键：用窗口所在显示器的 rcWork（不是主屏 SPI_GETWORKAREA），多屏/虚拟显示器才不会贴错屏。
        if (g_hwnd) {
            // 最大化/最小化状态下 SetWindowPos 的尺寸位置会被系统忽略，必须先还原。
            if (IsZoomed(g_hwnd) || IsIconic(g_hwnd)) ShowWindow(g_hwnd, SW_RESTORE);

            HMONITOR mon = MonitorFromWindow(g_hwnd, MONITOR_DEFAULTTONEAREST);
            MONITORINFOEXW mi{};
            mi.cbSize = sizeof(mi);
            RECT work{};
            if (mon && GetMonitorInfoW(mon, &mi)) work = mi.rcWork;
            else SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);

            int workW = work.right - work.left;
            int workH = work.bottom - work.top;
            if (workW > 0 && workH > 0) {
                int width = static_cast<int>(workW * 0.66);
                if (width < 480) width = 480;

                // 取当前窗口的可见左边缘，并换算回 SetWindowPos 用的窗口矩形坐标。
                // DWM 扩展边框把不可见的阴影边框也算进去，它的 left 比 GetWindowRect.left 大几像素；
                // 直接把 DWM 的 left 传给 SetWindowPos，贴合后窗口就会整体右移这段差值。
                int currentLeft = work.left;
                int invisibleLeft = 0;    // 窗口矩形左边缘 → 可见左边缘的内缩
                int invisibleBottom = 0;  // 窗口矩形下边缘 → 可见下边缘的内缩（DWM 底部不可见调整边框）
                RECT win{};
                RECT visible{};
                bool gotRect = false;
                HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
                if (dwm) {
                    using DwmGetWindowAttributeFn = HRESULT (WINAPI *)(HWND, DWORD, LPVOID, DWORD);
                    auto getAttr = reinterpret_cast<DwmGetWindowAttributeFn>(
                        GetProcAddress(dwm, "DwmGetWindowAttribute"));
                    if (getAttr && SUCCEEDED(getAttr(g_hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */,
                                                    &visible, sizeof(visible)))) {
                        if (GetWindowRect(g_hwnd, &win)) {
                            invisibleLeft = visible.left - win.left;
                            invisibleBottom = win.bottom - visible.bottom;
                        }
                        currentLeft = visible.left;  // 用户实际看到的左边缘
                        gotRect = true;
                    }
                    FreeLibrary(dwm);
                }
                if (!gotRect && GetWindowRect(g_hwnd, &win)) currentLeft = win.left;

                // 越界判断按可见左边缘算，最终传给 SetWindowPos 时扣掉不可见阴影边框。
                int visibleLeft = currentLeft;
                if (visibleLeft < work.left) visibleLeft = work.left;
                if (visibleLeft + width > work.right) visibleLeft = work.right - width;
                int left = visibleLeft - invisibleLeft;
                int top = work.top;
                // 垂直方向同样补偿 DWM 不可见边框：SetWindowPos 的 height 是窗口矩形高度，
                // 底边含一段不可见调整边框。不补的话可见底边会停在任务栏上沿之上若干像素，
                // 看着像"贴不紧、留了条缝"。加进来后可见底边正好落在工作区底边（任务栏上沿）。
                int height = workH + invisibleBottom;
                SetWindowPos(g_hwnd, HWND_TOP, left, top, width, height,
                             SWP_SHOWWINDOW | SWP_FRAMECHANGED);
            }
        }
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

    std::wstring root = FindProjectRoot();
    HttpServer server(root, root + L"\\library");
    if (!server.Start(8765)) {
        MessageBoxW(nullptr, L"端口 8765 已被占用，请关闭其他实例后重试。", L"本地阅读器", MB_ICONERROR);
        CoUninitialize();
        return 1;
    }
    g_server = &server;
    EnsureTtsServer(root);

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
        server.Stop();
        CoUninitialize();
        return 1;
    }
    // 再显式发一次，确保任务栏按钮在任何主题下都用应用图标
    if (wc.hIcon) SendMessageW(g_hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(wc.hIcon));
    if (wc.hIconSm) SendMessageW(g_hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(wc.hIconSm));
    // 按当前显示器 DPI 还原等效逻辑尺寸，避免高分屏一打开窗口显得很小。
    SizeStartupWindow(g_hwnd);
    ShowWindow(g_hwnd, nCmdShow);
    UpdateWindow(g_hwnd);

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
                            g_webview->Navigate(L"http://127.0.0.1:8765/");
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

    g_voice.Stop();
    server.Stop();
    if (g_themeBrush) { DeleteObject(g_themeBrush); g_themeBrush = nullptr; }
    if (g_webview) g_webview->Release();
    if (g_controller) g_controller->Release();
    CoUninitialize();
    return 0;
}
