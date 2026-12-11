# 功能与技术细节（索引）

只看怎么用请回 [README.md](README.md)。本页是模块索引：详细功能与实现按模块拆到 `docs/`，只写「现在是怎么工作的」；每个设计「为什么这么做」见 [设计说明.md](设计说明.md)；部署与构建见 [DEPLOY.md](DEPLOY.md)；版本变更见 [更新记录.md](更新记录.md)（更早版本在 [更新记录归档/](更新记录归档/)）。

## 模块手册

- [阅读与界面](docs/reading-ui.md)：支持格式（TXT / EPUB / PDF / MOBI / AZW3）、分页与滚动排版、固定书页版式、书架/封面/书名探测/缓存、续读与阅读历史、桌面与手机界面差异、「跳到最后已读」。
- [AI 朗读与音色](docs/tts-voice.md)：朗读来源与命中优先级、预合成与队列、已读黄标与「之后设为未读」、倍速、GPT-SoVITS 与 v2pp 角色音色、显存释放策略、模型下载器、软件内安装入口。
- [双端同步与构建发版](docs/sync-build.md)：Wi-Fi 同步机制与仲裁、三端 `reader/` 同步与 SHA256 校验、进程生命周期日志、服务管理器、构建与发版流程。

## 核心维护约定

- 每次改动 `reader/` 后同步到 `dist/windows/reader/` 与 `android/app/src/main/assets/reader/`，校验三端 SHA256 一致；纯前端改动不用重编 exe。
- 改 `win/*.cpp` 后重编 exe 并同步到 `dist/windows/`；改 `tts_server.py` 后同步并 `py_compile` 校验。
- 每次改动在 [更新记录.md](更新记录.md) 顶部加一条精简结果，版本号与 `android/app/build.gradle` 一致。
- Git 默认分支 main、开发在 master，推送时同步两者，避免默认分支落后。
