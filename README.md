# 本地跨端阅读器

在电脑上读到哪一段，拿起手机就能接着读。也可以先用电脑把几章书做好离线语音，出门前传到手机，路上断网也能听。

支持 Windows 64 位和 Android 7.0 及以上。书存在自己的设备上，不用注册账号。手机和电脑可以单独使用。

## 下载与安装

| 设备 | 下载正式版 | 第一次打开 |
| --- | --- | --- |
| Windows | [下载 Windows 压缩包](https://github.com/jinyu2yan/local-cross-reader/releases/download/v3.240-code350/LocalReader-win-x64-v3.240.zip) | **解压整个文件夹**到可写目录，双击「启动阅读器.bat」。不要单独拖出 exe。 |
| Android | [下载 Android 安装包](https://github.com/jinyu2yan/local-cross-reader/releases/download/v3.240-code350/Reader.apk) | 在手机上打开 Reader.apk，按系统提示安装。 |
| 其他版本 | [所有正式版和更新说明](https://github.com/jinyu2yan/local-cross-reader/releases) | 在 Assets 中选择上面对应的文件。Source code 是源码。 |

Windows 版自带语音运行环境。若打开后窗口空白，请先安装微软的 [WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)。

**已经在用旧版？** 先保留旧目录和手机数据。电脑端退出旧版，将新版解压到新目录试用。若要迁移，请先备份原目录中的书库和语音缓存。手机端优先覆盖安装，别为了更新先卸载。

## 先读一本书

1. 在书架点「导入第一本书」。Windows 也可以把书直接拖进窗口。
2. 打开书，调整字号、行距、背景和翻页方式。支持 TXT、EPUB、PDF、MOBI、AZW3、Markdown、HTML、DOCX。扫描版 PDF 没有可提取的文字时无法直接朗读。
3. 点耳机图标打开听书面板。只想听系统声音，在「朗读设置 → 语音引擎」选择 Windows 或安卓离线语音即可，无需下载模型。

## 在电脑上安装 174 个普通话音色

**一次下载约 147 MB，包含所有音色，无需独立显卡。** 解压后需要额外磁盘空间。下载完成后，朗读在电脑上离线运行。

1. 听书面板 → **朗读设置 → 安装 / 检查语音模型**。也可以在解压目录打开「模型下载」文件夹，双击「打开下载管理器.bat」。
2. 找到「普通话多音色 · AISHELL-3」，点 **开始**。等到显示安装完成。下载过程中可以暂停和继续，下载器会校验文件并自动解压。
3. 点 **一键体检**。看到「174 个音色」后，重新打开阅读器。
4. 在「朗读设置」选 **AI 自然语音**，再从「音色」中选「普通话 · 001」到「普通话 · 174」。用同一段文字试听，选喜欢的声音。
5. 换了音色仍听到原来的声音？勾选「已有离线语音也用当前新音色」，再播放这一段。

**下载器连不上 GitHub？** 用浏览器[下载同一个官方压缩包](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-zh-aishell3.tar.bz2)，保持文件名为 <code>vits-zh-aishell3.tar.bz2</code>，原样放入「模型下载」文件夹。再打开下载器点「开始」，就会校验并安装本地文件。

音色包由 [sherpa-onnx 项目](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models) 提供，下载前请查看来源及使用条件。发布包不含第三方角色录音、个人微调权重或私人书籍。174 个普通话音色与个人版的角色音色是两套不同的声音。已有兼容的 GPT-SoVITS 资源可看[进阶说明](DEPLOY.md)。

## 手机接着读，出门离线听

1. 手机和电脑连到同一个可信的 Wi-Fi。保持电脑阅读器打开，允许它在专用网络通信。
2. 在电脑打开命令提示符，输入 <code>ipconfig</code>，找到当前网络的 IPv4 地址，例如 <code>192.168.1.10</code>。
3. 手机找到「手机与电脑同步」中的「电脑地址」，填入自己电脑的 IP，点 **测试并应用**。开启自动同步后，进度和书签就能在两端同步。
4. 想在路上听电脑音色，先在电脑听书面板选书和章节，开始预合成。手机开启「自动下载新离线语音」，等需要的章节下载完成，再断网试播一段。

手机没有下载对应语音时，实时朗读用安卓系统语音。连接失败时，确认两台设备处于同一局域网、电脑没有休眠、防火墙允许专用网络访问。请勿将阅读器端口映射到公网。

遇到问题可到 [Issues](https://github.com/jinyu2yan/local-cross-reader/issues) 说明设备、版本、操作步骤和报错。截图前请遮住私人书名、正文和网络地址。
