#include "SapiVoice.h"

#include <wrl/client.h>
#include <algorithm>

using Microsoft::WRL::ComPtr;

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

std::wstring EscapeXml(const std::wstring& s) {
    std::wstring out;
    for (wchar_t c : s) {
        switch (c) {
        case L'&': out += L"&amp;"; break;
        case L'<': out += L"&lt;"; break;
        case L'>': out += L"&gt;"; break;
        case L'"': out += L"&quot;"; break;
        case L'\'': out += L"&apos;"; break;
        default: out.push_back(c); break;
        }
    }
    return out;
}

long Clamp(long value, long low, long high) {
    return std::max(low, std::min(high, value));
}

HRESULT EnumVoiceTokens(IEnumSpObjectTokens** tokens) {
    ComPtr<ISpObjectTokenCategory> category;
    HRESULT hr = CoCreateInstance(CLSID_SpObjectTokenCategory, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&category));
    if (FAILED(hr)) return hr;
    hr = category->SetId(SPCAT_VOICES, FALSE);
    if (FAILED(hr)) return hr;
    return category->EnumTokens(nullptr, nullptr, tokens);
}

} // namespace

std::vector<SapiVoice::Voice> SapiVoice::ListVoices() {
    std::vector<Voice> voices;
    HRESULT co = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    bool needUninit = SUCCEEDED(co);

    ComPtr<IEnumSpObjectTokens> tokens;
    if (SUCCEEDED(EnumVoiceTokens(&tokens))) {
        ULONG count = 0;
        tokens->GetCount(&count);
        for (ULONG i = 0; i < count; ++i) {
            ComPtr<ISpObjectToken> token;
            if (FAILED(tokens->Next(1, &token, nullptr)) || !token) continue;

            LPWSTR id = nullptr;
            std::string voiceId;
            if (SUCCEEDED(token->GetId(&id))) {
                voiceId = WideToUtf8(id);
                CoTaskMemFree(id);
            }

            LPWSTR desc = nullptr;
            std::string name = voiceId;
            if (SUCCEEDED(token->GetStringValue(nullptr, &desc))) {
                name = WideToUtf8(desc);
                CoTaskMemFree(desc);
            }

            Voice v;
            v.id = voiceId;
            v.name = name;
            voices.push_back(v);
        }
    }

    if (needUninit) CoUninitialize();
    return voices;
}

void SapiVoice::Speak(const std::string& textUtf8,
                      const std::string& voiceId,
                      int ratePercent,
                      int pitchPercent,
                      std::function<void()> onDone) {
    Stop();
    std::string text = textUtf8;
    std::string chosenVoice = voiceId;
    long rate = Clamp((ratePercent - 100) / 10, -10, 10);
    long pitch = Clamp((pitchPercent - 100) / 10, -10, 10);

    worker_ = std::thread([this, text, chosenVoice, rate, pitch, onDone]() {
        CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

        ComPtr<ISpVoice> spVoice;
        if (SUCCEEDED(CoCreateInstance(CLSID_SpVoice, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&spVoice)))) {
            if (!chosenVoice.empty()) {
                ComPtr<IEnumSpObjectTokens> tokens;
                if (SUCCEEDED(EnumVoiceTokens(&tokens))) {
                    ULONG count = 0;
                    tokens->GetCount(&count);
                    for (ULONG i = 0; i < count; ++i) {
                        ComPtr<ISpObjectToken> token;
                        if (FAILED(tokens->Next(1, &token, nullptr)) || !token) continue;
                        LPWSTR id = nullptr;
                        if (SUCCEEDED(token->GetId(&id))) {
                            std::string current = WideToUtf8(id);
                            CoTaskMemFree(id);
                            if (current == chosenVoice) {
                                spVoice->SetVoice(token.Get());
                                break;
                            }
                        }
                    }
                }
            }

            spVoice->SetRate(rate);
            std::wstring xml = L"<pitch absmiddle=\"" + std::to_wstring(pitch) + L"\">"
                + EscapeXml(Utf8ToWide(text)) + L"</pitch>";

            {
                std::lock_guard<std::mutex> lock(mutex_);
                voice_ = spVoice.Get();
            }
            spVoice->Speak(xml.c_str(), SPF_IS_XML, nullptr);
            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (voice_ == spVoice.Get()) voice_ = nullptr;
            }
        }

        CoUninitialize();
        if (!cancel_ && onDone) onDone();
    });
}

void SapiVoice::Pause() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (voice_) voice_->Pause();
}

void SapiVoice::Resume() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (voice_) voice_->Resume();
}

void SapiVoice::Stop() {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        cancel_ = true;
        if (voice_) voice_->Speak(nullptr, SPF_PURGEBEFORESPEAK, nullptr);
    }
    if (worker_.joinable()) worker_.join();
    cancel_ = false;
}

SapiVoice::~SapiVoice() {
    Stop();
}
