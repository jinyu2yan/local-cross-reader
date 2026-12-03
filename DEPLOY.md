# 部署说明

本项目是**本地阅读器**：Windows（WebView2 C++）＋ Android（WebView）＋ 一套共享 Web 前端。
支持 TXT / EPUB / PDF / MOBI / AZW3、朗读、预合成、同步、繁简转换、标记。

**仓库只含源码**，模型与构建产物不在这里——按本文一键部署即可。

---

## 一、快速开始（只用阅读功能，不要 AI 朗读）

阅读器本身不需要模型。AI 朗读是可选增强，随时可补装。

| 端 | 方式 |
|---|---|
| 开发调试 | 根目录执行 `node server.js`，浏览器打开 `http://127.0.0.1:8765` |
| Windows | 用 VS2022 C++ Build Tools 跑 `win/一键构建.bat`，产物在 `dist/windows/` |
| Android | Android Studio 打开 `android/`，构建 APK（见下文签名说明） |

Windows 编译依赖 WebView2 SDK，仓库已自带 `win/third_party/webview2/build/native/` 下的 x64 头文件与库，无需额外下载。

---

## 二、部署 AI 语音模型（推荐，一键）

AI 朗读走本地 `sherpa-onnx + Kokoro` 多语言模型，纯 CPU 可跑，不联网、不上传文本。

**Windows 上双击根目录 `部署模型.bat`**，它会自动：

1. 检查并安装 Python 依赖（`sherpa-onnx` / `numpy` / `soundfile`）
2. 从 k2-fsa 官方下载 Kokoro 多语言模型（约 350MB）到 `tts/models/kokoro-multi-lang-v1_0/`
3. 校验模型文件完整性，已有则跳过

也可命令行执行：

```bash
python deploy_model.py
```

模型来源（官方 release，可信）：
`https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2`

也可以用带界面的下载管理器：双击 `模型下载/打开下载管理器.bat`，在网页里一键下载 Kokoro（自动解压），还能随时暂停/继续；GPT-SoVITS 整合包填自己的直链即可，多个任务可分开控制。详情见 [DETAILS.md](DETAILS.md)。

部署完成后启动语音服务：

```bash
python tts/tts_server.py
```

服务默认监听 `8766`（同时给 Windows 端和局域网内的手机用）。Windows 端 exe 会自动拉起它，无需手动。

### 可选：GPT-SoVITS 高级音色

项目内置的「大肥鱼 / 曼波 / 云希风 / 巫师财经 / 诗歌剧」等音色依赖 **GPT-SoVITS 整合包**（约 18GB，含 GPU 推理权重），体积太大不进仓库。要用这些音色：

1. 自行准备 Python 3.10 + PyTorch CUDA 环境（N 卡，显存建议 ≥12GB）
2. 下载 GPT-SoVITS v5 整合包，解压到 `ai-voice/GPT-SoVITS-v5/GPT-SoVITS-v5-20261006/`
3. 准备参考音频（放到整合包 `refs/`）与对应文本；「诗歌剧」是独立的 v4 LoRA 微调权重，需放在 `weights_shijuju/`
4. 复制 `launch_api.py` 配置并按你的实际权重路径调整，8766 服务会自动拉起 9880/9881/9883 推理进程

只用 Kokoro 自然音色的读者**完全不需要**这一步。

---

## 三、Android 签名说明

仓库**不含签名私钥** `android/reader.keystore`（避免公开仓库泄露签名密钥）。首次构建前自己生成：

```bash
keytool -genkeypair -v -keystore android/reader.keystore -alias reader \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -storepass reader123 -keypass reader123 \
  -dname "CN=LocalReader, OU=Local, O=Local, L=Local, ST=Local, C=CN"
```

`android/app/build.gradle` 里默认密码是 `reader123`、别名 `reader`，与上面命令一致；改密码请同步改 build.gradle。

构建 / 安装到手机：

- `android/一键安装到手机.bat`（USB 或已配对无线设备）
- `android/一键安装到手机_无线.bat`（Android 11+ 纯无线配对）
- 根目录 `一键生成APK并安装.bat`（构建 + 安装一条龙）

---

## 四、目录结构

| 路径 | 说明 |
|---|---|
| `reader/` | Web 核心（前端三端共用） |
| `win/` | Windows C++/WebView2 壳（含 WebView2 x64 SDK） |
| `android/` | Android Kotlin/WebView 壳 |
| `tts/tts_server.py` | 本地 AI 语音服务（8766） |
| `tts/models/` | Kokoro 模型（**部署脚本下载**，不进仓库） |
| `ai-voice/` | GPT-SoVITS 整合包（**自备**，不进仓库） |
| `deploy_model.py` / `部署模型.bat` | 一键部署 AI 语音模型 |
| `dist/` | Windows / Android 构建产物（不进仓库） |
| `更新记录.md` | 按版本倒序的更新摘要 |

---

## 五、已知限制

- AI 朗读为本地合成，首次加载模型需几秒预热。
- GPT-SoVITS 高级音色依赖 N 卡；无 GPU 时建议只用 Kokoro 音色或系统语音。
- 手机端的 AI 朗读通过局域网连 Windows 的 8766 服务，需同一 Wi-Fi；不连电脑时可用安卓系统自带语音（离线）。
