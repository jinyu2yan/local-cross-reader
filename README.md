# 本地跨端阅读器

在电脑上读到哪一段，拿起手机就能接着读。也可以先用电脑把几章书做好离线语音，出门前传到手机，路上断网也能听。

支持 Windows 64 位和 Android 7.0 及以上。书存在自己的设备上，不用注册账号。手机和电脑可以单独使用。

## 下载与安装

| 设备 | 下载正式版 | 第一次打开 |
| --- | --- | --- |
| Windows | [下载 Windows 轻量版](https://github.com/jinyu2yan/local-cross-reader/releases/download/v3.240-code350/LocalReader-win-x64-v3.240-lite.zip) | **解压整个文件夹**到可写目录，双击「启动阅读器.bat」。不要单独拖出 exe。 |
| Android | [下载 Android 安装包](https://github.com/jinyu2yan/local-cross-reader/releases/download/v3.240-code350/Reader.apk) | 在手机上打开 Reader.apk，按系统提示安装。 |
| 其他版本 | [所有正式版和更新说明](https://github.com/jinyu2yan/local-cross-reader/releases) | 在 Assets 中选择上面对应的文件。Source code 是源码。 |

**只看书或用系统朗读，下载轻量版就够了。** 需要手机同步或 AI 朗读时，再按下图安装。也可以选[已含通用组件的 Windows 版](https://github.com/jinyu2yan/local-cross-reader/releases/download/v3.240-code350/LocalReader-win-x64-v3.240-voices.zip)，音色模型仍需另下。

若打开后窗口空白，请先安装微软的 [WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)。

**已经在用旧版？** 先保留旧目录和手机数据。电脑端退出旧版，将新版解压到新目录试用。若要迁移，请先备份原目录中的书库和语音缓存。手机端优先覆盖安装，别为了更新先卸载。

## 先读一本书

1. 在书架点「导入第一本书」。Windows 也可以把书直接拖进窗口。
2. 打开书，调整字号、行距、背景和翻页方式。支持 TXT、EPUB、PDF、MOBI、AZW3、Markdown、HTML、DOCX。扫描版 PDF 没有可提取的文字时无法直接朗读。
3. 点耳机图标打开听书面板。只想听系统声音，在「高级 → 语音引擎」选择 Windows 或安卓离线语音即可，无需下载模型。

## Windows 图解 · 从安装到听见第一句

### 1　找到下载入口

点窗口左下角的 **设置**，再点面板最上面的 **下载语音与同步组件**。两个位置都用紫框标出来了。

![书架左下角的设置和面板顶部的下载入口](docs/guide/settings.png)

### 2　安装通用组件

点 **下载并安装 · 38.3 MB**，等下载和校验完成。只想同步书籍和进度的话，装到这里就够了，关掉音色列表，跳到[手机同步](#手机接着读出门离线听)。

<img src="docs/guide/install.png" width="460" alt="首次安装时点击底部紫色的下载并安装按钮">

下载中断可以重试。也可以[单独下载通用组件](https://github.com/jinyu2yan/local-cross-reader/releases/download/v3.240-code350/LocalReader-runtime-x64-3.240.zip)，保留压缩包原名，放在「启动阅读器.bat」旁边，再点一次「下载并安装」。

### 3　选一种声音下载

**第一次试用，建议只点第一行右侧的「下载」。** 一次装好 174 个普通话音色，不需要独立显卡。装好后点上方的 **一键体检**，确认识别到音色，再重开阅读器。

![音色下载列表，第一行是普通话，第二和第三行是二选一的 GPT 底座，最后一行是选装女声](docs/guide/models.png)

想用 **GPT-SoVITS**，请先留出 33 GB 空间，再按显卡选择。

- **RTX 50 系**点第三行，其他受支持的 NVIDIA 显卡点第二行。两份选一份即可，都带「云希风解说男声」。
- 想听 **大肥鱼**，先装好上面的 GPT 底座，再下载最后一行。该录音仅限非商业使用，来自尹紫鹭幻想社（Bilibili）的[大肥鱼语音数据集](https://www.modelscope.cn/datasets/YinZilu/da-fei-yu-girl-voice-zh)，按 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/) 授权，安装时由 MP3 转为 WAV。[录音来源及许可](模型下载/音色来源.md)

### 4　回到书里试听

打开一本书，点 **听书 → 高级**。把「语音引擎」切到 **AI 自然语音**，在下一栏选「普通话 · 001」或刚装好的 GPT 音色，再点播放。第一次播放需要等模型加载。

<img src="docs/guide/voice.png" width="352" alt="听书高级设置中选择 AI 自然语音和普通话 001">

换了声音却还听到旧录音？勾选「已有离线语音也用当前新音色」再播放。以后想加音色，点上图的 **安装 / 检查语音模型** 就能回到下载列表。

## 下载遇到问题

**下载器连不上 GitHub？** 用浏览器[下载同一个官方压缩包](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-zh-aishell3.tar.bz2)，保持文件名为 <code>vits-zh-aishell3.tar.bz2</code>，原样放入「模型下载」文件夹。再打开下载器点「校验并安装」，就会校验并安装本地文件。

音色包由 [sherpa-onnx 项目](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models) 提供，下载前请查看来源及使用条件。发布包包含一条有开放许可的普通话参考录音，不含私人微调权重、个人书籍或未经确认的角色语音包。174 个普通话音色与个人版的角色音色是两套不同的声音。已有兼容的 GPT-SoVITS 资源可看[进阶说明](DEPLOY.md)。

## 手机接着读，出门离线听

1. 电脑先装好第 2 步的通用组件。手机和电脑连到同一个可信的 Wi-Fi。保持电脑阅读器打开，允许它在专用网络通信。
2. 在电脑打开命令提示符，输入 <code>ipconfig</code>，找到当前网络的 IPv4 地址，例如 <code>192.168.1.10</code>。
3. 手机找到「手机与电脑同步」中的「电脑地址」，填入自己电脑的 IP，点 **测试并应用**。开启自动同步后，进度和书签就能在两端同步。
4. 想在路上听电脑音色，先在电脑听书面板选书和章节，开始预合成。手机开启「自动下载新离线语音」，等需要的章节下载完成，再断网试播一段。

手机没有下载对应语音时，实时朗读用安卓系统语音。连接失败时，确认两台设备处于同一局域网、电脑没有休眠、防火墙允许专用网络访问。请勿将阅读器端口映射到公网。

遇到问题可到 [Issues](https://github.com/jinyu2yan/local-cross-reader/issues) 说明设备、版本、操作步骤和报错。截图前请遮住私人书名、正文和网络地址。
