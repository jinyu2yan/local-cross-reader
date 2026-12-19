# 已有模型与常见问题

普通用户请先看 [安装与音色下载](README.md)。Windows 压缩包和 GitHub 源码目录均从根目录的「启动阅读器.bat」启动。轻量版请先在「设置 → 下载语音与同步组件」安装通用组件。

## GPT-SoVITS 官方直链

如果内置下载不稳定，可以在浏览器里下载，文件保留原名，放到根目录的「模型下载」文件夹，打开下载管理器，点击对应任务的「校验并安装」。下载器会校验本地文件，再自动装配。两个 7z 文件二选一，安装完底座后再选大肥鱼。

- [GPT-SoVITS v5 · 标准版（含普通话解说男声）](https://huggingface.co/lj1995/GPT-SoVITS-windows-package/resolve/c8b61d4f627d1f02e74c1ba158a4844051d2289f/GPT-SoVITS-v5-20261005.7z) — <code>GPT-SoVITS-v5-20261005.7z</code>
- [GPT-SoVITS v5 · RTX 50 系专用（含普通话解说男声）](https://huggingface.co/lj1995/GPT-SoVITS-windows-package/resolve/c8b61d4f627d1f02e74c1ba158a4844051d2289f/GPT-SoVITS-v5-20261005nvidia50x0.7z) — <code>GPT-SoVITS-v5-20261005nvidia50x0.7z</code>
- [选装 · 大肥鱼（限非商业用途）](https://www.modelscope.cn/datasets/YinZilu/da-fei-yu-girl-voice-zh/resolve/master/train/audio/dwg_0002.mp3) — <code>dwg_0002.mp3</code>

大肥鱼样本由尹紫鹭幻想社（Bilibili）发布，限非商业用途，转换为 WAV 后配对使用。[来源、署名与许可](模型下载/音色来源.md)。解说男声采用 AISHELL-3 SSB00730202。此音色并非微软或 B 站提供的官方声音。

## 从旧版带回自己的 GPT-SoVITS 音色

仅适用于原来就在用本阅读器定制整合包、有权使用对应模型和参考声音的用户。建议复制到新目录测试，保留旧版备份。

1. 找到旧版的 <code>ai-voice/GPT-SoVITS-v5/GPT-SoVITS-v5-20261006</code>。确认里面有 <code>launch_api.py</code>、<code>runtime/python.exe</code>、底座模型、权重和 <code>refs</code>。
2. 在新版「启动阅读器.bat」旁保留相同的目录层级。复制完整的定制整合包，避免把包内文件直接散放在 ai-voice 下。不要覆盖普通话模型文件夹。
3. 重开阅读器，选择 AI 自然语音。服务会读取有参考音频的已配置音色。微调音色还需要与原启动器匹配的权重和端口配置。
4. 如果只有 .pth 和 .ckpt 两个文件，仍缺少运行环境、配对参考音频、准确的参考文本和模型启动配置。不要仅靠改文件名来替换音色。

[GPT-SoVITS 官方项目](https://github.com/RVC-Boss/GPT-SoVITS) 提供底座软件及说明。上游整合包没有本阅读器的定制启动器和个人音色，单独下载不会出现角色列表。这里不提供授权不明的角色包。

## 普通话包手动排错

安装后，根目录下应有 <code>ai-voice/vits-zh-aishell3/vits-aishell3.onnx</code>，同目录还应有 tokens.txt、lexicon.txt 和日期、数字、电话规则文件。如果出现两层同名目录，请检查解压位置。

官方文件大小为 146,922,607 字节。本版下载器检查的 SHA-256 为 <code>c476bd76d7a25171014bdc1e3a38422f5af2045f43852d90dc4df67660482e20</code>。文件不一致时会隔离并提示重下。

## 从源码构建 Android

Android 项目使用 JDK 17 和 Android SDK 35。将 reader 目录复制到 android/app/src/main/assets/reader。自建正式包需要自己的签名文件，设置环境变量 READER_SIGN_FILE、READER_SIGN_PASSWORD，密钥别名为 reader。使用别的签名不能覆盖官方 APK。仅体验请直接下载正式版。
