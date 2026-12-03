#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
一键部署本地语音模型。

只做两件事：
  1. 检查/安装 AI 语音服务依赖（sherpa-onnx / numpy / soundfile）
  2. 从 k2-fsa 官方下载 Kokoro 多语言模型到 tts/models/

GPT-SoVITS（可选，18GB+ 整合包 + 独立音色）不在本脚本范围内，
部署方式见 DEPLOY.md。

用法： python deploy_model.py
"""
import os
import sys
import subprocess
import tarfile
import urllib.request
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(HERE, "tts", "models", "kokoro-multi-lang-v1_0")
MODEL_ARCHIVE = os.path.join(HERE, "tts", "models", "kokoro-multi-lang-v1_0.tar.bz2")
MODEL_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2"
REQUIRED = ["model.onnx", "voices.bin", "tokens.txt", "lexicon-zh.txt", "espeak-ng-data"]

# 需要的关键 Python 包（import 名 -> pip 包名）
DEPS = [("sherpa_onnx", "sherpa-onnx"), ("numpy", "numpy"), ("soundfile", "soundfile")]


def info(msg):
    print("[信息] " + msg, flush=True)


def warn(msg):
    print("[警告] " + msg, flush=True)


def ok(msg):
    print("[完成] " + msg, flush=True)


def run(cmd, **kw):
    return subprocess.run(cmd, check=False, **kw)


def check_deps():
    info("检查 AI 语音服务依赖 ...")
    missing = []
    for mod, pkg in DEPS:
        try:
            __import__(mod)
            info("已安装: " + pkg)
        except ImportError:
            missing.append(pkg)
    if not missing:
        ok("依赖齐全")
        return True
    info("缺少依赖，开始安装: " + ", ".join(missing))
    # 优先用项目自带 runtime 的 pip（若有），否则用当前 python
    pys = [os.path.join(HERE, "runtime", "python.exe"), sys.executable]
    py = next((p for p in pys if os.path.exists(p)), sys.executable)
    r = run([py, "-m", "pip", "install", "--disable-pip-version-check"] + missing)
    if r.returncode != 0:
        warn("自动安装依赖失败，请手动执行：")
        warn("  " + py + ' -m pip install "' + '" "'.join(missing) + '"')
        return False
    ok("依赖安装完成")
    return True


def model_complete():
    if not os.path.isdir(MODEL_DIR):
        return False
    # 关键文件齐全 + 主模型大小合理（> 200MB），避免半成品被当成完成
    try:
        if os.path.getsize(os.path.join(MODEL_DIR, "model.onnx")) < 200 * 1024 * 1024:
            return False
    except OSError:
        return False
    return all(os.path.exists(os.path.join(MODEL_DIR, x)) for x in REQUIRED)


def download_with_progress(url, path):
    info("下载 Kokoro 模型（约 350MB），请耐心等待 ...")
    info("来源: " + url)

    def hook(count, block, total):
        if total <= 0:
            return
        pct = min(100, count * block * 100 // total)
        if pct % 10 == 0 and pct != getattr(hook, "last", -1):
            hook.last = pct
            print("  进度 %d%%" % pct, flush=True)

    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=60) as resp, open(path, "wb") as f:
        shutil.copyfileobj(resp, f)
    ok("下载完成: " + os.path.basename(path))


def deploy_model():
    if model_complete():
        ok("Kokoro 模型已存在且完整，跳过下载")
        return True

    os.makedirs(os.path.dirname(MODEL_ARCHIVE), exist_ok=True)
    # 断点续传：已下载完整压缩包就直接用
    need_download = True
    if os.path.exists(MODEL_ARCHIVE) and os.path.getsize(MODEL_ARCHIVE) > 300 * 1024 * 1024:
        info("发现已下载的压缩包，直接使用")
        need_download = False
    if need_download:
        try:
            download_with_progress(MODEL_URL, MODEL_ARCHIVE)
        except Exception as e:
            warn("下载失败: " + str(e))
            warn("请手动下载后放到: " + MODEL_ARCHIVE)
            warn("  " + MODEL_URL)
            return False

    info("解压模型 ...")
    try:
        with tarfile.open(MODEL_ARCHIVE, "r:bz2") as tar:
            # 防目录穿越：只接受 kokoro-multi-lang-v1_0/ 下的相对路径
            safe = []
            for m in tar.getmembers():
                norm = os.path.normpath(m.name).replace("\\", "/")
                if norm.startswith("kokoro-multi-lang-v1_0/") and ".." not in norm:
                    safe.append(m)
            tar.extractall(os.path.dirname(MODEL_DIR), members=safe)
    except Exception as e:
        warn("解压失败: " + str(e))
        return False

    if not model_complete():
        warn("解压后文件不完整，请检查 " + MODEL_DIR)
        return False
    # 保留压缩包便于以后重装，不自动删（350MB，用户可自行清理）
    ok("Kokoro 模型部署完成: " + MODEL_DIR)
    return True


def main():
    print("=" * 60)
    print("本地阅读器 - AI 语音模型一键部署")
    print("=" * 60)
    dep_ok = check_deps()
    model_ok = deploy_model()
    print("-" * 60)
    if dep_ok and model_ok:
        ok("全部完成！现在可以启动阅读器使用 AI 朗读。")
        info("GPT-SoVITS（高级音色）为可选项，部署方法见 DEPLOY.md")
        return 0
    warn("部分步骤未完成，请按上面的提示处理后重试。")
    return 1


if __name__ == "__main__":
    sys.exit(main())
