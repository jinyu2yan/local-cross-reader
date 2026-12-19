"""Only install the pinned public v5 archives and the two attributed references."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading

INSTALL_LOCK = threading.Lock()
HERE = Path(__file__).resolve().parent
NAME = "GPT-SoVITS-v5-20261006"
TARGET = HERE.parent / "ai-voice" / "GPT-SoVITS-v5" / NAME
REQUIRED = ("api.py", "runtime/python.exe", "runtime/pythonw.exe", "runtime/ffmpeg.exe",
            "GPT_SoVITS/pretrained_models/s1v3.ckpt",
            "GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2Gv5turbo.pth",
            "GPT_SoVITS/pretrained_models/gsv-v5-pretrained/vocoder.pth")
SPEAKER = "refs/voices/gpt_bili_yunxi"
GIRL = "refs/voices/gpt_dafeiyu"

def present(path=TARGET):
    return all((path/x).is_file() for x in (*REQUIRED, "launch_api.py"))

def installed(kind):
    if not present():
        return False
    ref = GIRL if kind == "dafeiyu" else SPEAKER
    return (TARGET/ref/"manifest.json").is_file()

def save_reference(folder, female, audio):
    folder.mkdir(parents=True, exist_ok=True)
    if female:
        import soundfile as sf
        samples, rate = sf.read(str(audio))
        if samples.ndim != 1 or rate != 44100 or not 3 < len(samples)/rate < 10:
            raise ValueError("参考录音格式异常")
        filename = "cn_dafeiyu.wav"
        sf.write(str(folder/filename), samples, rate, subtype="PCM_16")
        text = "什么嘛，这么简单的事情，你居然专门跑来问我。"
        voice = "gpt_dafeiyu"
    else:
        with audio.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != "923a215b81d7cc8a3d708fd9e711ae232b160ef3128fd0a24a694c61b0e5c69c":
                raise ValueError("SSB00730202.wav 校验失败，请重新解压扩展包")
        filename = "cn_male_steady.wav"
        shutil.copyfile(audio, folder/filename)
        text = "安徽六岁女童被伤案告破女童母亲及同居男子被拘"
        voice = "gpt_bili_yunxi"
    for name in ("音色来源.md", "APACHE-2.0.txt"):
        shutil.copyfile(HERE/name, folder/name)
    data = dict(voice=voice, refs=[dict(file=filename, prompt=text, lang="zh")])
    (folder/"manifest.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf8")

def preflight(kind, archive):
    if kind == "dafeiyu":
        if not present():
            raise ValueError("请先安装 GPT-SoVITS v5 底座，标准版和 50 系版二选一")
        if (TARGET/GIRL).exists() and not installed(kind):
            raise ValueError("发现已有的大肥鱼音色目录，已停止以保留原文件")
        return
    if TARGET.exists():
        raise ValueError("已有 GPT-SoVITS 目录，为保护原配置不重复安装。请使用全新目录。")
    if shutil.disk_usage(HERE).free < (21000000000 if archive.exists() else 33000000000):
        raise ValueError("磁盘空间不足，请预留至少 33 GB")

def install(kind, archive, status):
    with INSTALL_LOCK:
        preflight(kind, archive)
        if kind == "dafeiyu":
            dst = TARGET/GIRL
            if dst.exists():
                raise ValueError("已有音色，保留原文件")
            dst.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=dst.parent) as tmp:
                src = Path(tmp)/"voice"
                save_reference(src, True, archive)
                src.rename(dst)
            return
        import py7zr
        TARGET.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=TARGET.parent) as tmp:
            status("校验通过，正在解压约 18 GB 的底座，请保持窗口打开…")
            with py7zr.SevenZipFile(archive, "r") as z:
                z.extractall(path=tmp)
            src = Path(tmp)/(NAME + ("nvidia50x0" if kind == "gsv50" else ""))
            if not all((src/x).is_file() for x in REQUIRED):
                raise ValueError("整合包缺少运行文件")
            shutil.copyfile(HERE/"launch_api.py", src/"launch_api.py")
            save_reference(src/SPEAKER, False, HERE/"SSB00730202.wav")
            src.rename(TARGET)
