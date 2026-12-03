# GitHub 发布信息（助手预填）

> 你不用自己想这些，登录授权后我会按下面内容创建仓库并推送。若想改名或改简介，直接告诉我。

## 仓库标识

- 仓库名（repo name）：`local-cross-reader`
- 仓库显示名：LocalReader · 本地跨端阅读器
- 可见性：Public（公开）
- 默认分支：`main`

## About / 简介（填在 GitHub 仓库的 Description 框）

完全本地运行的跨端阅读器：Windows 与 Android 共用一套 Web 核心，支持 TXT/EPUB/PDF/MOBI、AI 预合成朗读、双端同步与局域网传书。模型不入库，附一键部署脚本。

## Topics / 标签

`reader` `epub` `pdf` `mobi` `tts` `gpt-sovits` `webview2` `android` `offline` `local-first`

## README 要点（已在根目录 README.md 中）

- 定位：完全本地、离线优先，Windows + Android 共用 `reader/` Web 核心。
- 格式：TXT / EPUB / PDF / MOBI / AZW3。
- 朗读：句子级 AI 语音、预合成、多音色、双端同步。
- 部署：仓库不含模型，双击 `部署模型.bat` 一键下载 Kokoro；GPT-SoVITS 可选部署见 `DEPLOY.md`。
- 构建：Windows 双击启动脚本；Android 用 Gradle 打包，详见 `DEPLOY.md`。

## 发布边界（已经按你的要求处理）

- 只发本体源码，不上传模型、书库、安装包、私钥、`.workbuddy/` 等本地数据。
- `.gitignore` 已排除 `ai-voice/`、`dist/`、`tts/models/`、`library/`、`.workbuddy/`、`*.apk`、`*.onnx`、`*.pth`、`*.ckpt`、`reader.keystore` 等。
- 本地已有一个初始提交（115 个文件，约 19.8 MB），等登录授权后直接加远端并推送。
