#pragma once

#include <windows.h>
#include <sapi.h>
#include <string>
#include <vector>
#include <thread>
#include <mutex>
#include <atomic>
#include <functional>

class SapiVoice {
public:
    struct Voice {
        std::string id;
        std::string name;
    };

    static std::vector<Voice> ListVoices();

    void Speak(const std::string& textUtf8,
               const std::string& voiceId,
               int ratePercent,
               int pitchPercent,
               std::function<void()> onDone);

    void Pause();
    void Resume();
    void Stop();

    ~SapiVoice();

private:
    ISpVoice* voice_ = nullptr;
    std::mutex mutex_;
    std::thread worker_;
    std::atomic<bool> cancel_{false};
};
