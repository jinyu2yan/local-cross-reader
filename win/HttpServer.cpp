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

// 从请求路径的 query 里取一个参数值。
std::string QueryParam(const std::string& path, const char* key) {
    size_t q = path.find('?');
    if (q == std::string::npos) return std::string();
    std::string qs = path.substr(q + 1);
    std::string pat = std::string(key) + "=";
    size_t p = qs.find(pat);
    if (p == std::string::npos) return std::string();
    p += pat.size();
    size_t e = qs.find('&', p);
    return UrlDecode(e == std::string::npos ? qs.substr(p) : qs.substr(p, e - p));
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

// ---- state.json 按字段合并（不引第三方 JSON 库，只处理顶层结构）----
// 取对象里某个 key 的原始值片段（含引号/大括号），缺失返回空串。
std::string JsonValueOf(const std::string& obj, const char* key) {
    std::string pattern = std::string("\"") + key + "\"";
    size_t p = obj.find(pattern);
    if (p == std::string::npos) return std::string();
    p = obj.find(':', p + pattern.size());
    if (p == std::string::npos) return std::string();
    ++p;
    while (p < obj.size() && (obj[p] == ' ' || obj[p] == '\t' || obj[p] == '\r' || obj[p] == '\n')) ++p;
    if (p >= obj.size()) return std::string();
    size_t s = p;
    char open = obj[p];
    if (open == '{' || open == '[') {
        char close = open == '{' ? '}' : ']';
        int depth = 0; bool inStr = false; bool esc = false;
        for (; p < obj.size(); ++p) {
            char c = obj[p];
            if (inStr) {
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') inStr = false;
                continue;
            }
            if (c == '"') inStr = true;
            else if (c == open) ++depth;
            else if (c == close) { if (--depth == 0) { ++p; break; } }
        }
    } else if (open == '"') {
        bool esc = false;
        ++p;
        for (; p < obj.size(); ++p) {
            if (esc) { esc = false; continue; }
            if (obj[p] == '\\') { esc = true; continue; }
            if (obj[p] == '"') { ++p; break; }
        }
    } else {
        while (p < obj.size() && obj[p] != ',' && obj[p] != '}') ++p;
    }
    return obj.substr(s, p - s);
}

// 拆分对象的一层子项：返回 {key -> 原始值片段}。只切一层，内部整体保留。
std::map<std::string, std::string> JsonObjectItems(const std::string& obj) {
    std::map<std::string, std::string> out;
    if (obj.size() < 2 || obj[0] != '{') return out;
    size_t p = 1;
    while (p < obj.size()) {
        while (p < obj.size() && (obj[p] == ' ' || obj[p] == ',' || obj[p] == '\r' || obj[p] == '\n' || obj[p] == '\t')) ++p;
        if (p >= obj.size() || obj[p] == '}') break;
        if (obj[p] != '"') break;
        size_t ks = ++p;
        bool esc = false;
        for (; p < obj.size(); ++p) {
            if (esc) { esc = false; continue; }
            if (obj[p] == '\\') { esc = true; continue; }
            if (obj[p] == '"') break;
        }
        std::string key = obj.substr(ks, p - ks);
        ++p;
        size_t colon = obj.find(':', p);
        if (colon == std::string::npos) break;
        p = colon + 1;
        while (p < obj.size() && (obj[p] == ' ' || obj[p] == '\t')) ++p;
        size_t vs = p;
        if (p < obj.size() && (obj[p] == '{' || obj[p] == '[')) {
            char open = obj[p], close = open == '{' ? '}' : ']';
            int depth = 0; bool inStr = false; bool esc2 = false;
            for (; p < obj.size(); ++p) {
                char c = obj[p];
                if (inStr) {
                    if (esc2) esc2 = false;
                    else if (c == '\\') esc2 = true;
                    else if (c == '"') inStr = false;
                    continue;
                }
                if (c == '"') inStr = true;
                else if (c == open) ++depth;
                else if (c == close) { if (--depth == 0) { ++p; break; } }
            }
        } else if (p < obj.size() && obj[p] == '"') {
            bool esc2 = false; ++p;
            for (; p < obj.size(); ++p) {
                if (esc2) { esc2 = false; continue; }
                if (obj[p] == '\\') { esc2 = true; continue; }
                if (obj[p] == '"') { ++p; break; }
            }
        } else {
            while (p < obj.size() && obj[p] != ',' && obj[p] != '}') ++p;
        }
        out[key] = obj.substr(vs, p - vs);
    }
    return out;
}

// 从一条记录里取「最后真实操作时间」，与前端 sync.js 的 stamp 一致。
double JsonStamp(const std::string& item) {
    const char* keys[] = { "actAt", "updatedAt", "time", "at" };
    for (const char* k : keys) {
        std::string v = JsonValueOf(item, k);
        if (!v.empty() && (v[0] == '-' || (v[0] >= '0' && v[0] <= '9'))) {
            return atof(v.c_str());
        }
    }
    return 0;
}

// 按 key 合并对象字段；同 key 取时间戳较新的一条。
std::string MergeObjectField(const std::string& oldVal, const std::string& newVal) {
    std::map<std::string, std::string> merged = JsonObjectItems(oldVal);
    std::map<std::string, std::string> incoming = JsonObjectItems(newVal);
    for (const auto& kv : incoming) {
        auto it = merged.find(kv.first);
        if (it == merged.end() || JsonStamp(kv.second) >= JsonStamp(it->second)) {
            merged[kv.first] = kv.second;
        }
    }
    std::string out = "{";
    bool first = true;
    for (const auto& kv : merged) {
        if (!first) out += ",";
        first = false;
        out += "\"" + JsonEscape(kv.first) + "\":" + kv.second;
    }
    out += "}";
    return out;
}

// 合并 history / infoBlocks 这类数组。
// 去重键优先用 idKey（history 用 id、屏蔽墓碑用 id），没有该字段的记录用整条
// 原始 JSON 当键——infoBlocks.blocks 只有 scope/category/reason 没有 id，
// 若按「无 id 就跳过去重」处理，每轮合并都会累加一遍、把 state 撑大几百倍。
std::string MergeArrayField(const std::string& oldVal, const std::string& newVal, const char* idKey) {
    if (oldVal.empty()) return newVal;
    if (newVal.empty()) return oldVal;
    std::map<std::string, std::string> byKey;
    auto collect = [&](const std::string& arr) {
        // 只切顶层数组的一层元素
        size_t p = arr.find('[');
        if (p == std::string::npos) return;
        ++p;
        while (p < arr.size()) {
            while (p < arr.size() && (arr[p] == ' ' || arr[p] == ',' || arr[p] == '\r' || arr[p] == '\n')) ++p;
            if (p >= arr.size() || arr[p] == ']') break;
            size_t s = p;
            if (arr[p] == '{') {
                int depth = 0; bool inStr = false; bool esc = false;
                for (; p < arr.size(); ++p) {
                    char c = arr[p];
                    if (inStr) { if (esc) esc = false; else if (c == '\\') esc = true; else if (c == '"') inStr = false; continue; }
                    if (c == '"') inStr = true;
                    else if (c == '{') ++depth;
                    else if (c == '}') { if (--depth == 0) { ++p; break; } }
                }
            } else if (arr[p] == '"') {
                bool esc = false; ++p;
                for (; p < arr.size(); ++p) { if (esc) { esc = false; continue; } if (arr[p] == '\\') { esc = true; continue; } if (arr[p] == '"') { ++p; break; } }
            } else {
                while (p < arr.size() && arr[p] != ',' && arr[p] != ']') ++p;
            }
            std::string item = arr.substr(s, p - s);
            std::string id = idKey && *idKey ? JsonValueOf(item, idKey) : std::string();
            std::string key;
            if (!id.empty()) {
                key = std::string("id:") + id;
            } else if (idKey && !*idKey) {
                // idKey 传空串表示用消息屏蔽的业务键，与前端 blockId 一致
                std::string scope = JsonValueOf(item, "scope");
                std::string category = JsonValueOf(item, "category");
                std::string reason = scope == "\"reason\"" ? JsonValueOf(item, "reason") : std::string();
                key = "blk:" + scope + "|" + category + "|" + reason;
            } else {
                key = item;  // 兜底：无 id 字段的记录用整条内容去重
            }
            auto it = byKey.find(key);
            if (it == byKey.end() || JsonStamp(item) >= JsonStamp(it->second)) byKey[key] = item;
        }
    };
    collect(oldVal);
    collect(newVal);
    std::string out = "[";
    bool first = true;
    for (const auto& kv : byKey) { if (!first) out += ","; first = false; out += kv.second; }
    out += "]";
    return out;
}

// 把对象里某个字段的值整体替换（值可为对象/数组/标量）；字段不存在则追加到末尾。
static void ReplaceJsonField(std::string& obj, const char* key, const std::string& value) {
    std::string pattern = std::string("\"") + key + "\"";
    size_t cp = obj.find(pattern);
    if (cp != std::string::npos) {
        size_t colon = obj.find(':', cp + pattern.size());
        if (colon == std::string::npos) return;
        size_t vs = colon + 1;
        while (vs < obj.size() && (obj[vs] == ' ' || obj[vs] == '\t' || obj[vs] == '\r' || obj[vs] == '\n')) ++vs;
        size_t ve = vs;
        if (ve < obj.size() && (obj[ve] == '{' || obj[ve] == '[')) {
            char open = obj[ve], close = open == '{' ? '}' : ']';
            int depth = 0; bool inStr = false, esc = false;
            for (; ve < obj.size(); ++ve) {
                char c = obj[ve];
                if (inStr) { if (esc) esc = false; else if (c == '\\') esc = true; else if (c == '"') inStr = false; continue; }
                if (c == '"') inStr = true;
                else if (c == open) ++depth;
                else if (c == close) { if (--depth == 0) { ++ve; break; } }
            }
        } else {
            while (ve < obj.size() && obj[ve] != ',' && obj[ve] != '}') ++ve;
        }
        obj = obj.substr(0, vs) + value + obj.substr(ve);
    } else if (obj.size() >= 2 && obj[obj.size() - 1] == '}') {
        obj = obj.substr(0, obj.size() - 1) + ",\"" + key + "\":" + value + "}";
    }
}

// 合并 cutoffs 数组：按 chapter:index 去重、at 取新的，与前端 ReadMarks.importAll 一致。
// 旧端只认单条 cutoff、推回的快照不带 cutoffs；若不从两份原始数据做并集，
// 另一端继续朗读推来的新快照（按书整份取新）就会把本机多次「之后设为未读」冲掉。
static std::string MergeCutoffsArray(const std::string& oldVal, const std::string& newVal) {
    bool oldNone = oldVal.empty() || oldVal == "null";
    bool newNone = newVal.empty() || newVal == "null";
    if (oldNone && newNone) return std::string("[]");
    if (oldNone) return newVal;
    if (newNone) return oldVal;
    std::map<std::string, std::string> byKey;
    auto unquote = [](std::string v) {
        if (v.size() >= 2 && v[0] == '"' && v[v.size() - 1] == '"') return v.substr(1, v.size() - 2);
        return v;
    };
    auto collect = [&](const std::string& arr) {
        size_t p = arr.find('[');
        if (p == std::string::npos) return;
        ++p;
        while (p < arr.size()) {
            while (p < arr.size() && (arr[p] == ' ' || arr[p] == ',' || arr[p] == '\r' || arr[p] == '\n')) ++p;
            if (p >= arr.size() || arr[p] == ']') break;
            size_t s = p;
            if (arr[p] == '{') {
                int depth = 0; bool inStr = false, esc = false;
                for (; p < arr.size(); ++p) {
                    char c = arr[p];
                    if (inStr) { if (esc) esc = false; else if (c == '\\') esc = true; else if (c == '"') inStr = false; continue; }
                    if (c == '"') inStr = true;
                    else if (c == '{') ++depth;
                    else if (c == '}') { if (--depth == 0) { ++p; break; } }
                }
            } else {
                while (p < arr.size() && arr[p] != ',' && arr[p] != ']') ++p;
            }
            std::string item = arr.substr(s, p - s);
            std::string key = unquote(JsonValueOf(item, "chapter")) + ":" + unquote(JsonValueOf(item, "index"));
            auto it = byKey.find(key);
            if (it == byKey.end() || JsonStamp(item) >= JsonStamp(it->second)) byKey[key] = item;
        }
    };
    collect(oldVal);
    collect(newVal);
    std::string out = "[";
    bool first = true;
    for (const auto& kv : byKey) { if (!first) out += ","; first = false; out += kv.second; }
    out += "]";
    return out;
}

// 合并 readmarks：先按书取 updatedAt 新的整份，再把「清除水位」单独取新。
// 单条 cutoff 保底兼容旧端；cutoffs 数组按 ch:index 并集，保证多次「之后设为未读」
// 不会被另一端继续朗读推来的无水位旧快照冲掉（黄标复活）。
std::string MergeReadMarksField(const std::string& oldVal, const std::string& newVal) {
    std::string merged = MergeObjectField(oldVal, newVal);
    auto oldItems = JsonObjectItems(oldVal);
    auto newItems = JsonObjectItems(newVal);
    auto outItems = JsonObjectItems(merged);
    bool changed = false;
    for (auto& kv : outItems) {
        const std::string& bookId = kv.first;
        std::string obj = kv.second;
        bool objChanged = false;
        // 单条 cutoff：取 at 新的，兼容只认单条的旧端。
        std::string bestCut;
        double bestAt = 0;
        auto pick = [&](const std::map<std::string, std::string>& items) {
            auto it = items.find(bookId);
            if (it == items.end()) return;
            std::string c = JsonValueOf(it->second, "cutoff");
            if (c.empty() || c == "null") return;
            double at = atof(JsonValueOf(c, "at").c_str());
            if (bestCut.empty() || at >= bestAt) { bestCut = c; bestAt = at; }
        };
        pick(oldItems);
        pick(newItems);
        if (!bestCut.empty() && JsonValueOf(obj, "cutoff") != bestCut) {
            ReplaceJsonField(obj, "cutoff", bestCut);
            objChanged = true;
        }
        // cutoffs 数组：必须从「两份原始快照」取并集，不能从 merged 取
        // （merged 已按书取了新整份，可能已丢掉旧那份的水位）。
        auto oi = oldItems.find(bookId), ni = newItems.find(bookId);
        std::string oldArr = oi == oldItems.end() ? std::string() : JsonValueOf(oi->second, "cutoffs");
        std::string newArr = ni == newItems.end() ? std::string() : JsonValueOf(ni->second, "cutoffs");
        if (!oldArr.empty() || !newArr.empty()) {
            std::string mergedArr = MergeCutoffsArray(oldArr, newArr);
            if (JsonValueOf(obj, "cutoffs") != mergedArr) {
                ReplaceJsonField(obj, "cutoffs", mergedArr);
                objChanged = true;
            }
        }
        if (objChanged) { kv.second = obj; changed = true; }
    }
    if (!changed) return merged;
    std::string out = "{";
    bool first = true;
    for (const auto& kv : outItems) {
        if (!first) out += ",";
        first = false;
        out += "\"" + JsonEscape(kv.first) + "\":" + kv.second;
    }
    out += "}";
    return out;
}

// 把磁盘现状与某端推来的快照合并，结果不丢任一侧的更新。
std::string MergeStateJson(const std::string& oldJson, const std::string& newJson) {
    std::map<std::string, std::string> merged = JsonObjectItems(oldJson);
    std::map<std::string, std::string> incoming = JsonObjectItems(newJson);
    if (incoming.empty()) return oldJson;
    // 进度 / 书签 / 删除墓碑 / 按书设置：按书合并，取 actAt/updatedAt 新的
    const char* mapKeys[] = { "progress", "bookmarks", "deleted", "bookSettings", "bookCovers" };
    for (const char* k : mapKeys) {
        auto it = incoming.find(k);
        if (it == incoming.end()) continue;
        auto cur = merged.find(k);
        merged[k] = (cur == merged.end()) ? it->second : MergeObjectField(cur->second, it->second);
    }
    // 已读标记：按书取新的整份，但清除水位 cutoff 单独按 at 取新，
    // 免得另一端继续朗读推来的旧快照把「之后设为未读」冲掉。
    {
        auto it = incoming.find("readmarks");
        if (it != incoming.end()) {
            auto cur = merged.find("readmarks");
            merged["readmarks"] = (cur == merged.end())
                ? it->second : MergeReadMarksField(cur->second, it->second);
        }
    }
    // 历史按 id 去重取新（记录里有 id，不是 bookId）
    {
        auto it = incoming.find("history");
        if (it != incoming.end()) {
            auto cur = merged.find("history");
            merged["history"] = (cur == merged.end()) ? it->second : MergeArrayField(cur->second, it->second, "id");
        }
    }
    // 消息屏蔽规则：blocks 用「scope|category|reason」做标识（与前端 blockId 一致），
    // deleted 用 id。blocks 记录没有 id，用整条 JSON 当键会因字段顺序差异重复累加。
    {
        auto it = incoming.find("infoBlocks");
        if (it != incoming.end() && !it->second.empty() && it->second != "null") {
            auto cur = merged.find("infoBlocks");
            std::string ob = cur == merged.end() ? std::string("{}") : cur->second;
            std::string nb = it->second;
            std::string blocks = MergeArrayField(JsonValueOf(ob, "blocks"), JsonValueOf(nb, "blocks"), "");
            std::string dels = MergeArrayField(JsonValueOf(ob, "deleted"), JsonValueOf(nb, "deleted"), "id");
            merged["infoBlocks"] = std::string("{\"blocks\":") + blocks + ",\"deleted\":" + dels + "}";
        }
    }
    // settings：新快照 settingsUpdatedAt 更大才采用
    {
        auto it = incoming.find("settingsUpdatedAt");
        double nt = it == incoming.end() ? 0 : atof(it->second.c_str());
        auto ct = merged.find("settingsUpdatedAt");
        double ot = ct == merged.end() ? 0 : atof(ct->second.c_str());
        if (nt > ot) {
            auto s = incoming.find("settings");
            if (s != incoming.end()) merged["settings"] = s->second;
            merged["settingsUpdatedAt"] = it->second;
        }
    }
    // lastBookId：非空取新
    {
        auto it = incoming.find("lastBookId");
        if (it != incoming.end() && it->second != "null" && it->second != "\"\"") merged["lastBookId"] = it->second;
    }
    // 其余标量字段（version / booksMeta / bookSettingsUpdatedAt）取新
    const char* scalarKeys[] = { "version", "booksMeta", "bookSettingsUpdatedAt" };
    for (const char* k : scalarKeys) {
        auto it = incoming.find(k);
        if (it != incoming.end()) merged[k] = it->second;
    }
    std::string out = "{";
    bool first = true;
    for (const auto& kv : merged) {
        if (!first) out += ",";
        first = false;
        out += "\"" + JsonEscape(kv.first) + "\":" + kv.second;
    }
    out += "}";
    return out;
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

// 递归扫描预合成缓存目录：收集 manifest.json 的相对路径，或按 hash 找音频文件。
// 只做文件传输，不解析 JSON——清单的解析/合并交给前端 JS，避免 C++ 引第三方库。
void ScanPrebuilt(const std::wstring& dir, const std::wstring& base,
                  std::vector<std::pair<std::wstring, std::wstring>>& out,
                  const std::string& hash, bool findAudio) {
    // Voice folders contain one manifest and potentially thousands of audio files.
    if (!findAudio && dir != base) {
        const auto manifest = dir + L"\\manifest.json";
        const DWORD attrs = GetFileAttributesW(manifest.c_str());
        if (attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY)) {
            out.emplace_back(manifest.substr(base.size() + 1), manifest);
            return;
        }
    }
    std::wstring pattern = dir + L"\\*";
    WIN32_FIND_DATAW fd = {};
    HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            std::wstring name(fd.cFileName);
            if (name == L"." || name == L"..") continue;
            ScanPrebuilt(dir + L"\\" + name, base, out, hash, findAudio);
            continue;
        }
        std::wstring name(fd.cFileName);
        std::wstring full = dir + L"\\" + name;
        if (findAudio) {
            // 音频文件名有两种：纯 <hash>.mp3，或带序号前缀的 <前缀>_<hash>.mp3
            // （清单里 file 字段就是「第2590句_f934....mp3」这种）。旧实现只比对
            // 整个 stem==hash，带前缀的文件永远匹配不到 → 按 hash 取音频 404 →
            // 朗读降级实时合成（切音色后听起来就是「用了新音色」）。这里改成按
            // 「stem 结尾是 _<hash>」或「stem 正好是 hash」匹配，确保 hash 是完整 token。
            std::wstring stem = name;
            size_t dot = stem.find_last_of(L'.');
            if (dot != std::wstring::npos) stem = stem.substr(0, dot);
            std::wstring hw = Utf8ToWide(hash);
            bool match = (stem == hw);
            if (!match && stem.size() > hw.size() &&
                stem.compare(stem.size() - hw.size(), hw.size(), hw) == 0) {
                wchar_t sep = stem[stem.size() - hw.size() - 1];
                match = (sep == L'_' || sep == L'-' || sep == L' ');
            }
            if (match) {
                std::wstring rel = full.substr(base.size() + 1);
                out.push_back(std::make_pair(rel, full));
                break;
            }
        } else if (name == L"manifest.json") {
            std::wstring rel = full.substr(base.size() + 1);
            out.push_back(std::make_pair(rel, full));
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
}

// 按魔数判断音频 MIME，与 Python 端 sniff_format 保持一致（扩展名可能被写成 .bin）。
std::string AudioMime(const std::vector<unsigned char>& d) {
    if (d.size() >= 12 && d[0] == 'R' && d[1] == 'I' && d[2] == 'F' && d[3] == 'F' &&
        d[8] == 'W' && d[9] == 'A' && d[10] == 'V' && d[11] == 'E') return "audio/wav";
    if (d.size() >= 3 && d[0] == 'I' && d[1] == 'D' && d[2] == '3') return "audio/mpeg";
    if (d.size() >= 2 && d[0] == 0xFF && (d[1] & 0xE0) == 0xE0) return "audio/mpeg";
    if (d.size() >= 4 && d[0] == 'O' && d[1] == 'g' && d[2] == 'g' && d[3] == 'S') return "audio/ogg";
    if (d.size() >= 4 && d[0] == 'f' && d[1] == 'L' && d[2] == 'a' && d[3] == 'C') return "audio/flac";
    return "application/octet-stream";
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

// 端口是否有人监听（连一下 127.0.0.1，短超时）。服务管理器用来探测 8766/9880-9883。
bool PortListening(unsigned short port) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return false;
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    DWORD ms = 120;
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (const char*)&ms, sizeof(ms));
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char*)&ms, sizeof(ms));
    bool ok = connect(s, (sockaddr*)&addr, sizeof(addr)) == 0;
    closesocket(s);
    return ok;
}

// 向本地服务发一个极简 GET，取回响应体（只取 body，跳过 header）。带超时，失败返回空串。
// 服务管理器用来读 8766 /health 的引擎信息；失败不影响端口探测结果。
std::string LocalGetJson(unsigned short port, const std::string& path) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return "";
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    // 8766 忙时 /health 可能要 1 秒（合成任务占着 GIL），250ms 会误判成服务不可用；
    // 给 1.5 秒，聚合接口本身在后台线程，不会卡 UI。
    DWORD ms = 1500;
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (const char*)&ms, sizeof(ms));
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char*)&ms, sizeof(ms));
    if (connect(s, (sockaddr*)&addr, sizeof(addr)) != 0) { closesocket(s); return ""; }
    std::string req = "GET " + path + " HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if (!SendAll(s, req.data(), req.size())) { closesocket(s); return ""; }
    std::string all;
    char buf[2048];
    while (true) {
        int n = recv(s, buf, sizeof(buf), 0);
        if (n <= 0) break;
        all.append(buf, (size_t)n);
        if (all.size() > 1 << 20) break; // 上限 1MB，防止异常响应
    }
    closesocket(s);
    size_t sep = all.find("\r\n\r\n");
    if (sep == std::string::npos) return "";
    return all.substr(sep + 4);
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

// 书在磁盘上的实际文件名：新书用原名（原名.扩展名），老书回退 id.type。
static std::string BookFileName(const std::string& file, const std::string& id, const std::string& type) {
    if (!file.empty()) return file;
    return id + "." + type;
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
        // 第 6 列是磁盘实际文件名（原名.扩展名）。老记录没有这列 → 留空，
        // 读写时回退到 id.type，保证升级后原有书照常可用。
        m.file = fields.size() > 5 ? fields[5] : "";
        out[m.id] = m;
    }
    return out;
}

void HttpServer::SaveMeta(const std::map<std::string, BookMeta>& meta) const {
    std::ofstream f(metaFile_, std::ios::trunc);
    for (const auto& pair : meta) {
        const BookMeta& m = pair.second;
        f << m.id << '\t' << SafeName(m.name) << '\t' << m.type << '\t' << m.size << '\t' << m.addedAt
          << '\t' << SafeName(m.file) << '\n';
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

    // 服务管理器：一次拿到 8765/8766/9880-9883 的存活状态 + 8766 引擎信息。
    // 主服务自身(8765)能响应这个请求，必然是活的；其余端口用 connect 探测。
    if (path == "/api/services/status" && req.method == "GET") {
        bool p8766 = PortListening(8766);
        bool p9880 = PortListening(9880), p9881 = PortListening(9881), p9882 = PortListening(9882);
        bool p9883 = PortListening(9883);
        // /health 的 JSON 原样嵌进 engine 字段；读不到就给空对象，不影响端口状态。
        std::string health = p8766 ? LocalGetJson(8766, "/health") : "";
        if (health.empty() || health[0] != '{') health = "{}";
        std::string body = "{\"ok\":true,\"services\":{"
            "\"main\":{\"port\":8765,\"up\":true,\"address\":\"" + JsonEscape(LanIp()) + "\"},"
            "\"tts\":{\"port\":8766,\"up\":" + (p8766 ? "true" : "false") + "},"
            "\"gpt\":{\"ports\":{\"9880\":" + (p9880 ? "true" : "false")
                + ",\"9881\":" + (p9881 ? "true" : "false")
                + ",\"9882\":" + (p9882 ? "true" : "false")
                + ",\"9883\":" + (p9883 ? "true" : "false") + "}}"
            "},\"engine\":" + health + "}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path == "/api/library" && req.method == "GET") {
        auto meta = LoadMeta();
        // 只列出真正存在书文件的记录。meta.tsv 里可能残留文件已丢失的旧条目，
        // 若原样列出，手机能看到却下载 404，桌面端补传也会误判"已在书库"而跳过。
        // 磁盘上真实存在的文件名集合。新方案下文件名是原名（不等于 bookId），
        // 所以按「实际文件名」比对，而不是按 id。
        std::set<std::string> existingFiles;
        WIN32_FIND_DATAW fd = {};
        std::wstring pattern = booksDir_ + L"\\*";
        HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
        if (h != INVALID_HANDLE_VALUE) {
            do {
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                existingFiles.insert(WideToUtf8(std::wstring(fd.cFileName)));
            } while (FindNextFileW(h, &fd));
            FindClose(h);
        }
        std::string body = "{\"ok\":true,\"books\":[";
        bool first = true;
        // 同一本书可能因重复导入留下多个 id 指向同一文件：列表只显示一份，
        // 从源头避免「桌面书库」里堆满同名副本。取最新一条代表。
        std::set<std::string> listed;
        std::vector<const BookMeta*> ordered;
        for (const auto& pair : meta) ordered.push_back(&pair.second);
        std::sort(ordered.begin(), ordered.end(), [](const BookMeta* a, const BookMeta* b) {
            return a->addedAt > b->addedAt;
        });
        for (const BookMeta* pm : ordered) {
            const BookMeta& m = *pm;
            std::string fn = BookFileName(m.file, m.id, m.type);
            if (existingFiles.find(fn) == existingFiles.end()) continue;
            std::string dedupKey = fn + "|" + std::to_string(m.size);
            if (!listed.insert(dedupKey).second) continue;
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

    if (path.rfind("/api/state", 0) == 0 && req.method == "GET") {
        std::vector<unsigned char> data;
        if (!ReadFileBinary(stateFile_, data)) {
            std::string def = "{\"version\":2,\"settings\":{},\"settingsUpdatedAt\":0,\"bookmarks\":{},\"progress\":{},\"deleted\":{},\"readmarks\":{},\"history\":[],\"lastBookId\":null,\"booksMeta\":{}}";
            data.assign(def.begin(), def.end());
        }
        // 分级同步：?light=1 只回传进度/书签/lastBookId 等小字段，
        // 不带上 734KB 的 readmarks，让高频档真正跑得动 333ms。
        std::string stateJson(data.begin(), data.end());
        if (QueryParam(path, "light") == "1") {
            auto items = JsonObjectItems(stateJson);
            const char* keep[] = { "version", "progress", "bookmarks", "deleted",
                                   "history", "bookSettings", "bookSettingsUpdatedAt",
                                   "settings", "settingsUpdatedAt", "infoBlocks", "lastBookId" };
            std::string slim = "{";
            bool first = true;
            for (const char* k : keep) {
                auto it = items.find(k);
                if (it == items.end()) continue;
                if (!first) slim += ",";
                first = false;
                slim += "\"" + std::string(k) + "\":" + it->second;
            }
            slim += "}";
            stateJson = slim;
        }
        std::string body = "{\"ok\":true,\"state\":" + stateJson + "}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path.rfind("/api/state", 0) == 0 && req.method == "PUT") {
        // 多台设备各自推整份快照，服务端按字段合并后再落盘：
        // 进度/书签/已读标记按书取 actAt 新的，历史/屏蔽按 id 去重，互不覆盖。
        std::vector<unsigned char> existing;
        std::string merged;
        if (ReadFileBinary(stateFile_, existing)) {
            std::string oldJson(existing.begin(), existing.end());
            merged = MergeStateJson(oldJson, jsonBody);
        } else {
            merged = jsonBody;
        }
        std::vector<unsigned char> data(merged.begin(), merged.end());
        WriteFileBinary(stateFile_, data);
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
        auto meta = LoadMeta();

        // 去重：同名 + 同大小视为同一本书。若磁盘上已有同名同大小的书，直接复用它的文件，
        // 只把 bookId 换成这次上传的 id（手机进度按自己的 id 连续），不重复写盘。
        // 这样从源头避免「一本书被存成几十个 UUID 副本」。
        std::string reusedFile;
        for (const auto& pair : meta) {
            const BookMeta& old = pair.second;
            if (pair.first == id) continue;
            if (old.name == name && old.size == req.body.size()) {
                std::string fn = BookFileName(old.file, old.id, old.type);
                if (!fn.empty()) {
                    std::wstring oldPath = booksDir_ + L"\\" + Utf8ToWide(fn);
                    std::vector<unsigned char> dummy;
                    if (ReadFileBinary(oldPath, dummy)) { reusedFile = fn; break; }
                }
            }
        }
        std::string fileName = reusedFile;
        if (fileName.empty()) {
            // 用原名当文件名，方便用户在文件夹里直接按书名管理。
            std::string base = name;
            size_t dot = base.find_last_of('.');
            if (dot != std::string::npos) base = base.substr(0, dot);
            if (base.empty()) base = "book";
            fileName = SafeName(base + "." + type);
            // 同名但不同书（大小不同）时加 id 短前缀，避免覆盖。
            for (const auto& pair : meta) {
                if (pair.first != id && BookFileName(pair.second.file, pair.second.id, pair.second.type) == fileName
                    && pair.second.size != req.body.size()) {
                    fileName = SafeName(base + "_" + id.substr(0, 8) + "." + type);
                    break;
                }
            }
            std::wstring target = booksDir_ + L"\\" + Utf8ToWide(fileName);
            if (!WriteFileBinary(target, req.body)) {
                res.status = 500;
                std::string body = "{\"error\":\"写入失败\"}";
                res.body.assign(body.begin(), body.end());
                return res;
            }
        }
        BookMeta m;
        m.id = id; m.name = name; m.type = type; m.size = req.body.size(); m.addedAt = NowMs();
        m.file = fileName;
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
            auto existing = meta.find(id);
            if (existing != meta.end()) {
                // 改名只改显示名：磁盘文件名和书序必须留在原记录里，
                // 否则 /api/library 找不到实体文件，另一端会把这本书当成不存在。
                m = existing->second;
            } else {
                m.id = id;
                m.addedAt = NowMs();
            }
            m.name = SafeName(JsonGetString(jsonBody, "name"));
            std::string type = JsonGetString(jsonBody, "type");
            if (!type.empty()) m.type = type;
            unsigned long long size = JsonGetNumber(jsonBody, "size");
            if (size) m.size = size;
            meta[id] = m;
            SaveMeta(meta);
        }
        std::string body = "{\"ok\":true}";
        res.body.assign(body.begin(), body.end());
        return res;
    }

    if (path.rfind("/api/book/", 0) == 0) {
        std::string id = SafeId(path.substr(10));
        auto meta = LoadMeta();
        std::string file = meta.count(id) ? BookFileName(meta[id].file, meta[id].id, meta[id].type) : (id + ".*");
        std::wstring target = booksDir_ + L"\\" + Utf8ToWide(file);
        if (req.method == "DELETE") {
            // 去重后多个 id 可能指向同一文件：只有没有其它条目引用它时才删文件。
            bool referenced = false;
            for (const auto& pair : meta) {
                if (pair.first != id && BookFileName(pair.second.file, pair.second.id, pair.second.type) == file) { referenced = true; break; }
            }
            if (!referenced) {
                std::vector<unsigned char> dummy;
                if (ReadFileBinary(target, dummy)) DeleteFileW(target.c_str());
            }
            meta.erase(id);
            SaveMeta(meta);
            std::string body = "{\"ok\":true}";
            res.body.assign(body.begin(), body.end());
            return res;
        }
        std::vector<unsigned char> data;
        if (!ReadFileBinary(target, data)) {
            // 老书兜底：按 id.* 找一次（兼容还没有 file 列的旧记录）。
            WIN32_FIND_DATAW fd = {};
            HANDLE h = FindFirstFileW((booksDir_ + L"\\" + Utf8ToWide(id) + L".*").c_str(), &fd);
            std::wstring found;
            if (h != INVALID_HANDLE_VALUE) {
                do {
                    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                    std::wstring fn(fd.cFileName);
                    if (WideToUtf8(fn.substr(0, fn.find_last_of(L'.'))) == id) { found = fn; break; }
                } while (FindNextFileW(h, &fd));
                FindClose(h);
            }
            if (found.empty()) {
                res.status = 404;
                std::string body = "{\"error\":\"书籍不存在\"}";
                res.body.assign(body.begin(), body.end());
                return res;
            }
            target = booksDir_ + L"\\" + found;
            ReadFileBinary(target, data);
        }
        if (req.method == "GET") {
            std::string ext = WideToUtf8(target.substr(target.find_last_of(L'.')));
            std::string name = meta.count(id) ? meta[id].name : WideToUtf8(target.substr(target.find_last_of(L'\\') + 1));
            res.contentType = GuessMime(ext);
            res.extraHeaders = "Content-Disposition: attachment; filename=\"" + JsonEscape(name) + "\"";
            res.body = data;
            return res;
        }
    }

    // ---- 预合成文件读取（脱离 8766 AI 服务：exe 自带的 8765 永远在）----
    // C++ 只做文件传输，JSON 解析/清单合并在前端做。
    std::wstring prebuiltDir = rootDir_ + L"\\tts\\cache\\prebuilt";
    if (path == "/api/prebuilt/manifests" && req.method == "GET") {
        std::vector<std::pair<std::wstring, std::wstring>> found;
        ScanPrebuilt(prebuiltDir, prebuiltDir, found, "", false);
        std::string json = "{\"ok\":true,\"manifests\":[";
        for (size_t i = 0; i < found.size(); ++i) {
            std::vector<unsigned char> data;
            if (!ReadFileBinary(found[i].second, data)) continue;
            if (i) json += ",";
            json += "{\"path\":\"" + JsonEscape(WideToUtf8(found[i].first)) +
                    "\",\"text\":\"" + JsonEscape(std::string(data.begin(), data.end())) + "\"}";
        }
        json += "]}";
        res.body.assign(json.begin(), json.end());
        return res;
    }
    if (path.rfind("/api/prebuilt/audio", 0) == 0 && req.method == "GET") {
        std::string h;
        size_t q = req.path.find('?');
        if (q != std::string::npos) {
            std::string qs = req.path.substr(q + 1);
            size_t p = qs.find("hash=");
            if (p != std::string::npos) {
                p += 5;
                size_t e = qs.find('&', p);
                h = UrlDecode(e == std::string::npos ? qs.substr(p) : qs.substr(p, e - p));
            }
        }
        h = SafeId(h);
        if (h.empty()) {
            res.status = 400;
            std::string b = "{\"error\":\"缺少 hash\"}";
            res.body.assign(b.begin(), b.end());
            return res;
        }
        std::vector<std::pair<std::wstring, std::wstring>> found;
        ScanPrebuilt(prebuiltDir, prebuiltDir, found, h, true);
        if (found.empty()) {
            res.status = 404;
            std::string b = "{\"error\":\"音频不存在\"}";
            res.body.assign(b.begin(), b.end());
            return res;
        }
        std::vector<unsigned char> data;
        if (!ReadFileBinary(found[0].second, data)) {
            res.status = 404;
            std::string b = "{\"error\":\"音频读取失败\"}";
            res.body.assign(b.begin(), b.end());
            return res;
        }
        res.contentType = AudioMime(data);
        res.body = data;
        return res;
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
