#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地 AI 自然语音服务（基于 sherpa-onnx / Kokoro 多语言神经语音）
- 完全离线运行，不访问外网
- GET  /health          健康检查
- GET  /voices          音色列表
- GET  /prebuilt/config 电脑预合成参数（音色/模型、采样率、并行路数、语速范围），供手机远程选择
- POST /tts             合成语音，JSON {text, voice, rate, pitch}
                        返回 {audioUrl, audio(base64 wav), format, duration}
- GET  /audio/<name>.wav 读取合成结果
- POST /prebuilt/start  整本书批量预合成为 MP3，JSON {bookId, bookName, voice, rate, units:[text...]}
- GET  /prebuilt/status 查询预合成进度 {bookId, voice}
- GET  /prebuilt/audio  读取预合成音频 {bookId, voice, hash}
- GET  /prebuilt/list   已预合成的书籍列表
- POST /prebuilt/delete 删除某本书的全部预合成音频 {bookId, voice?}（voice 省略则删全部音色）
- /api/*                反向代理到桌面同步服务 127.0.0.1:8765，手机只需连本端口
- GET  /pc-info         返回本机局域网 IP，供手机端一键填入地址
默认端口 8766，监听 0.0.0.0 以便安卓端通过局域网访问。
"""

import argparse
import base64
import hashlib
import itertools
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.request
import urllib.error
from urllib.parse import urlparse, unquote, parse_qs

import numpy as np
import soundfile as sf
import sherpa_onnx

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_MODEL = os.path.join(HERE, "models", "kokoro-multi-lang-v1_0")
LOG_FILE = os.path.join(HERE, "server.log")

# 手机端「一键更新」用的 APK 路径。运行中的脚本位于 dist/windows/tts/，
# 源码位于 tts/；两处都向上回溯到项目根，再取 dist/android/Reader.apk。
def _apk_path():
    # 逐个候选都要试：运行脚本在 dist/windows/tts，源码在 tts/，
    # 部署目录布局可能不同，多给几层回溯避免漏掉。
    candidates = [
        os.path.join(HERE, "..", "..", "android", "Reader.apk"),
        os.path.join(HERE, "..", "..", "dist", "android", "Reader.apk"),
        os.path.join(HERE, "..", "..", "..", "dist", "android", "Reader.apk"),
        os.path.join(HERE, "..", "dist", "android", "Reader.apk")
    ]
    for p in candidates:
        p = os.path.abspath(p)
        if os.path.isfile(p):
            return p
    return None

# 8766 由 pythonw.exe 启动（本身没有控制台）。Windows 下若子进程不显式
# 指定 CREATE_NO_WINDOW，控制台程序会新建命令行窗口一闪而过——预合成每句
# 调用一次 ffmpeg，于是表现为“老是跳命令行窗口”。统一在此定义并应用到所有
# 子进程创建处。
NO_WINDOW_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0


def hidden_startupinfo():
    """再叠一层 SW_HIDE：有些机器只给 CREATE_NO_WINDOW 仍会闪出控制台。"""
    if os.name != "nt":
        return None
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = subprocess.SW_HIDE
    return si


# 全局兜底：本进程内任何 subprocess 创建（含 ffmpeg/ffmpy 等第三方库内部调用）
# 都强制补上 CREATE_NO_WINDOW + SW_HIDE。run/call/check_output 内部也走 Popen，
# 因此这一处 patch 覆盖全部调用路径，不必逐库去找漏网之鱼。
if os.name == "nt":
    _RealPopen = subprocess.Popen

    class _HiddenPopen(_RealPopen):
        def __init__(self, *args, **kwargs):
            kwargs["creationflags"] = (kwargs.get("creationflags") or 0) | NO_WINDOW_FLAGS
            si = kwargs.get("startupinfo")
            if si is None:
                si = hidden_startupinfo()
                if si is not None:
                    kwargs["startupinfo"] = si
            elif getattr(si, "dwFlags", None) is not None:
                si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
                si.wShowWindow = subprocess.SW_HIDE
            super().__init__(*args, **kwargs)

    subprocess.Popen = _HiddenPopen


def _find_gpt_package():
    """从源码 tts/ 或 dist/windows/tts/ 向上查找 GPT-SoVITS 整合包。"""
    cur = HERE
    for _ in range(5):
        parent = os.path.dirname(cur)
        if not parent or parent == cur:
            break
        cur = parent
        pkg = os.path.join(cur, "ai-voice", "GPT-SoVITS-v5", "GPT-SoVITS-v5-20261006")
        if (os.path.exists(os.path.join(pkg, "launch_api.py")) and
                os.path.exists(os.path.join(pkg, "runtime", "python.exe"))):
            return pkg
    return None


def _port_listening(port, timeout=0.3):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


_gpt_launch_lock = threading.Lock()
_gpt_launch_at = 0.0   # 上次拉起时间：并发合成线程不能各自启动一遍 launch_api


def ensure_gpt_sovits(wait_seconds=0):
    """exe 自启 8766 后由本服务拉起多个推理进程，用户无需单独点任何脚本。"""
    if any(_port_listening(p) for p in GPT_MANBO_PORTS):
        return True
    # 多个合成线程可能同时走到这里；60 秒内只允许拉起一次，
    # 否则 launch_api 被重复调用，同一端口起了六七个进程直接把显存挤爆。
    global _gpt_launch_at
    with _gpt_launch_lock:
        now = time.time()
        if now - _gpt_launch_at < 60:
            pass  # 近期已拉起，交给下面等待就绪
        else:
            _gpt_launch_at = now
            return _launch_gpt_locked(wait_seconds)
    if wait_seconds > 0:
        deadline = time.time() + wait_seconds
        while time.time() < deadline:
            if any(_port_listening(p) for p in GPT_MANBO_PORTS):
                return True
            time.sleep(1)
    return any(_port_listening(p) for p in GPT_MANBO_PORTS)


def _launch_gpt_locked(wait_seconds):
    """真正启动 launch_api（调用方已持锁）。"""
    pkg = _find_gpt_package()
    if not pkg:
        log("未找到 GPT-SoVITS 整合包，9880 不会自动启动", "WARN")
        return False
    # 用 pythonw.exe（GUI 子系统）启动整条推理链：不会创建控制台/conhost，
    # 这样即便某些第三方库漏了 CREATE_NO_WINDOW 也不会闪出命令行黑框。
    py = os.path.join(pkg, "runtime", "pythonw.exe")
    if not os.path.isfile(py):
        py = os.path.join(pkg, "runtime", "python.exe")
    launcher = os.path.join(pkg, "launch_api.py")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
    try:
        subprocess.Popen(
            [py, "-I", launcher], cwd=pkg, creationflags=flags,
            startupinfo=hidden_startupinfo(),
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, close_fds=True,
        )
        log("已自动拉起 GPT-SoVITS 多进程推理（模型加载约需 20 秒）")
    except Exception:
        log("自动拉起 GPT-SoVITS 失败:\n" + traceback.format_exc(), "ERR")
        return False
    if wait_seconds > 0:
        deadline = time.time() + wait_seconds
        while time.time() < deadline:
            ready = [p for p in GPT_MANBO_PORTS if _port_listening(p)]
            if ready:
                log("GPT-SoVITS 已就绪：" + ",".join(str(p) for p in ready))
                return True
            time.sleep(1)
    return any(_port_listening(p) for p in GPT_MANBO_PORTS)


def _warmup_gpt():
    """后台预热：等 9880 就绪后，用一句极短文本触发一次真实推理，
    把 BERT/GPT/SoVITS/BigVGAN 全部载入显存。这样用户第一次点朗读时模型已热，
    不必在朗读请求里等约 20 秒的首次加载。"""
    try:
        for _ in range(40):  # 最多等 120 秒
            if _port_listening(9880):
                break
            time.sleep(3)
        if not _port_listening(9880):
            log("预热跳过：9880 始终未就绪", "WARN")
            return
        cfg = GPT_VOICE_MAP.get(GPT_MANBO_ID)
        if not cfg:
            return
        t0 = time.time()
        # 直接走合成函数；结果写入缓存，之后同文本请求可秒回
        app = getattr(Handler, "app", None)
        if app is None:
            return
        # 每个推理进程都要单独预热一次（不同文本绕过缓存），否则首次请求会卡在加载模型
        warm_texts = ["你好。", "你好呀。", "你好吗。"]
        warmed = []
        for i, url in enumerate(GPT_MANBO_URLS):
            port = int(url.rsplit(":", 1)[1]) if url.rsplit(":", 1)[-1].isdigit() else 0
            if port and not _port_listening(port):
                continue
            app._synth_gpt(warm_texts[i % len(warm_texts)], 100, cfg, force_url=url)
            warmed.append(port or url)
        log("GPT-SoVITS 预热完成 [%s]，耗时 %.1fs" %
            (",".join(str(x) for x in warmed) or "无", time.time() - t0))
    except Exception:
        log("GPT-SoVITS 预热失败（不影响后续朗读）:\n" + traceback.format_exc(), "WARN")


def log(msg, level="INFO"):
    """写文件日志：pythonw 无控制台，启动失败也要能看到原因。"""
    line = "[%s][%s] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), level, msg)
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass
    try:
        print(line, end="", flush=True)
    except Exception:
        pass

# Kokoro 多语言常见音色顺序（sherpa-onnx 的 sid 与此一致）
VOICE_NAMES = [
    "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica",
    "af_kore", "af_nicole", "af_nova", "af_river", "af_sarah",
    "af_sky", "am_adam", "am_michael", "bf_emma", "bf_isabella",
    "bm_george", "bm_lewis", "af_heart_2", "zh_female", "zh_female_2",
    "zh_female_3", "zh_female_4", "zh_female_5", "zh_male", "zh_male_2",
]

# 只保留用户圈定的 GPT 音色；Kokoro 51-53 与其他普通话音色全部下架
KEEP_SIDS = []
# GPT-SoVITS 由 launch_api.py 按显存拉起多个独立进程：单进程内自回归推理被
# Python GIL 串行化，6 路请求也吃不满 GPU；轮询分发到不同进程才能真正并行。
_custom_gpt_url = os.environ.get("READER_GPT_SOVITS_URL", "").rstrip("/")
GPT_MANBO_URLS = ([_custom_gpt_url] if _custom_gpt_url else
                  ["http://127.0.0.1:%d" % p for p in (9880, 9881, 9882)])
GPT_MANBO_URL = GPT_MANBO_URLS[0]  # 兼容旧引用
GPT_MANBO_PORTS = tuple(int(u.rsplit(":", 1)[1]) for u in GPT_MANBO_URLS
                        if u.rsplit(":", 1)[-1].isdigit())
_gpt_rr = itertools.count()

# GPT-SoVITS 零样本音色注册表。
# 关键：发音口音由【模型权重】决定，参考音频只决定音色。统一使用官方中文预训练模型，
#       读中文才标准；赛马娘音色靠日语参考音频克隆音色，但发音同样走中文模型。
# 每个音色 = id, 显示名, 参考音频, 参考文本, 参考语言
# 参考音频素材来源：赛马娘日语(诗歌剧/米浴)、唐语歌中文(开源)、大肥鱼中文(魔搭 3 万下载)、
#                  AISHELL-3 开源中文普通话(男声/女声，5 万下载)。
# 当前 5 个 GPT 音色：大肥鱼甜美女声 / 曼波中文口播 / B 站云希风解说男声 / 巫师财经解说男声 / 诗歌剧。
# 云希风为「本地近似版」：只用开源参考音频克隆相近声线，不冒充微软/剪映官方原声。
# 依据：公开中文配音教程与 B 站/YouTube 配音插件说明都反复提到云希是解说类视频常见男声。
# 巫师财经音色来自用户提供的同名参考音频与配套文本，本地零样本克隆，不联网。
# 诗歌剧是用户提供的 v4 LoRA 微调模型（不是零样本克隆），权重头 04，须走独立的 9883 v4 进程。
# 元组第 6 项为专属推理端口：None=轮询 v2 进程；整数=固定路由到该端口。
GPT_VOICES = [
    # id, 显示名, 参考音频(相对整合包根目录), 参考文本, 参考语言, 专属端口
    ("gpt_dafeiyu",       "大肥鱼·甜美女声",     "refs/cn_dafeiyu.wav",     "什么嘛，这么简单的事情，你居然专门跑来问我。", "zh", None),
    ("gpt_cn_manbo",      "曼波·中文口播",       "refs/cn_manbo.wav",        "终于吃到北京烤鸭的兄弟们", "zh", None),
    ("gpt_bili_yunxi",    "B站·云希风解说男声",   "refs/cn_male_steady.wav",  "安徽六岁女童被伤案告破女童母亲及同居男子被拘", "zh", None),
    ("gpt_wushi",         "巫师财经·解说男声",   "refs/cn_wushi.wav",        "很多脏事儿，在东南亚，执法者是会亲自下场参与这门生意的，这为后面他的布局买下了伏笔。", "zh", None),
    ("gpt_shijuju",       "诗歌剧·v4微调模型",   "refs/cn_shijuju.wav",      "有些人见了面也不知该说些什么。", "zh", 9883),
]
GPT_VOICE_MAP = {v[0]: v for v in GPT_VOICES}
GPT_MANBO_ID = "gpt_cn_manbo"


def build_tts(model_dir):
    lexicon = os.path.join(model_dir, "lexicon-us-en.txt") + "," + os.path.join(model_dir, "lexicon-zh.txt")
    if not os.path.exists(lexicon.split(",")[0]):
        lexicon = os.path.join(model_dir, "lexicon-en-us.txt") + "," + os.path.join(model_dir, "lexicon-zh.txt")
    cfg = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                model=os.path.join(model_dir, "model.onnx"),
                voices=os.path.join(model_dir, "voices.bin"),
                tokens=os.path.join(model_dir, "tokens.txt"),
                lexicon=lexicon,
            ),
            num_threads=2,
            provider="cpu",
        ),
        max_num_sentences=1,
    )
    if not cfg.validate():
        raise RuntimeError("模型配置校验失败，请检查模型目录: " + model_dir)
    return sherpa_onnx.OfflineTts(cfg)


class TtsApp:
    def __init__(self, model_dir, cache_dir):
        self.model_dir = model_dir
        self.cache_dir = cache_dir
        os.makedirs(cache_dir, exist_ok=True)
        t0 = time.time()
        self.tts = build_tts(model_dir)
        self.load_seconds = round(time.time() - t0, 2)
        self.num_speakers = int(getattr(self.tts, "num_speakers", 0) or 0)
        self.sample_rate = int(self.tts.sample_rate)

    def voices(self):
        result = []
        # 只保留体验较好的 51-53 号音色
        for i in KEEP_SIDS:
            if i >= self.num_speakers:
                continue
            name = VOICE_NAMES[i] if i < len(VOICE_NAMES) else "音色 %d" % (i + 1)
            result.append({"id": str(i), "name": "%s（音色 %d）" % (name, i)})
        # GPT-SoVITS 角色音色（零样本克隆 + v4 微调，统一中文模型发音）
        for cfg in GPT_VOICES:
            result.append({"id": cfg[0], "name": cfg[1] + "（本地模型）"})
        return result

    def synth(self, text, voice, rate):
        text = (text or "").strip()
        if not text:
            raise ValueError("文本为空")
        voice = str(voice)
        if voice in GPT_VOICE_MAP:
            cfg = GPT_VOICE_MAP[voice]
            # 专属端口（诗歌剧 v4）固定路由；零样本音色轮询 v2 进程池。
            fixed_port = cfg[5] if len(cfg) > 5 else None
            force_url = ("http://127.0.0.1:%d" % fixed_port) if fixed_port else None
            return self._synth_gpt(text, rate, cfg, force_url=force_url)
        manbo = False
        if manbo:
            sid = MANBO_SID if self.num_speakers > MANBO_SID else 0
        else:
            try:
                sid = int(voice)
            except (TypeError, ValueError):
                sid = 18 if self.num_speakers > 18 else 0
        if self.num_speakers and sid >= self.num_speakers:
            sid = 0
        speed = max(0.5, min(2.0, float(rate) / 100.0))
        if manbo:
            speed = round(speed * MANBO_SPEED_RATE, 3)

        # 曼波音色单独缓存，且用较低采样率写出实现降调（浏览器按 header 播放即变低沉）
        key = hashlib.md5(("%s|%s|%s|%s" % (text, "manbo" if manbo else sid, sid, speed)).encode("utf-8")).hexdigest()
        wav_name = ("manbo_" if manbo else "") + key + ".wav"
        wav_path = os.path.join(self.cache_dir, wav_name)
        duration = None
        if not os.path.exists(wav_path):
            gen = sherpa_onnx.GenerationConfig()
            gen.sid = sid
            gen.speed = speed
            gen.silence_scale = 0.2
            audio = self.tts.generate(text, gen)
            if not audio or len(audio.samples) == 0:
                raise RuntimeError("语音生成失败")
            write_sr = int(audio.sample_rate * (MANBO_PITCH_RATE if manbo else 1.0))
            sf.write(wav_path, audio.samples, samplerate=write_sr, subtype="PCM_16")
            duration = round(len(audio.samples) / write_sr, 3)
        with open(wav_path, "rb") as f:
            data = f.read()
        if duration is None:
            try:
                info = sf.info(wav_path)
                duration = round(info.duration, 3)
            except Exception:
                duration = None
        return wav_name, data, duration, "audio/wav"

    def _synth_gpt(self, text, rate, voice_cfg, force_url=None):
        """GPT-SoVITS 零样本音色：按音色带参考音频参数调用本地整合包 API。
        每个请求自带 ref，音色之间互不干扰，也无需 change_refer 全局切换。
        voice_cfg = (id, 显示名, 参考音频相对路径, 参考文本, 参考语言)
        """
        import io
        import urllib.parse
        import urllib.request
        # 9880 应随本服务自动启动；若仍在加载模型，这里等待就绪而不是直接回退系统语音
        ensure_gpt_sovits(wait_seconds=75)
        # 专属端口（诗歌剧 v4 在 v2 之后串行加载）比 v2 晚就绪，额外等它监听。
        if force_url:
            fp = int(force_url.rsplit(":", 1)[1])
            deadline_wait = time.time() + 60
            while time.time() < deadline_wait and not _port_listening(fp):
                time.sleep(1)
        vid, vname, ref_rel, prompt, prompt_lang = voice_cfg[:5]
        try:
            speed = max(0.5, min(2.0, float(rate) / 100.0))
        except (TypeError, ValueError):
            speed = 1.0
        key = hashlib.md5(("%s|%s|%s" % (vid, text, speed)).encode("utf-8")).hexdigest()
        base = "gpt_" + key
        cached = None
        for ext in (".wav", ".mp3"):
            p = os.path.join(self.cache_dir, base + ext)
            if os.path.exists(p):
                cached = (p, ext)
                break
        if cached:
            wav_path, ext = cached
            with open(wav_path, "rb") as f:
                data = f.read()
        else:
            # 参考音频路径：优先用整合包工作目录下的相对路径；
            # 若本地 tts/refs 存在同名文件则改用绝对路径，兼容独立部署。
            ref = ref_rel
            local_ref = os.path.join(HERE, "refs", os.path.basename(ref_rel))
            if os.path.exists(local_ref):
                ref = local_ref
            params = {
                "text": text, "text_language": "zh", "speed": speed,
                "refer_wav_path": ref,
                "prompt_text": prompt,
                "prompt_language": prompt_lang,
            }
            log("GPT音色[%s] 请求 ref=%s" % (vname, os.path.basename(ref)), "INFO")
            # 轮询把并发请求分到不同推理进程；某个进程没起来/失败时自动回退到下一个
            if force_url:
                candidates = [force_url]
            else:
                # 只轮询当前真正在监听的推理进程：显存只够起 2 个时，第三个端口
                # 不存在，每次轮到它都要先失败一次再回退，拖慢并发。
                alive = [u for u in GPT_MANBO_URLS if _port_listening(
                    int(u.rsplit(":", 1)[1]) if u.rsplit(":", 1)[-1].isdigit() else 0
                )] or list(GPT_MANBO_URLS)
                start = next(_gpt_rr) % len(alive)
                candidates = [alive[(start + k) % len(alive)] for k in range(len(alive))]
            errors = []
            data = None
            for ci, base_url in enumerate(candidates):
                # 注意：不要复用 base 变量，它是上面的音频缓存文件名前缀
                # 方式一：GET 接口带 ref 参数（整合包 api.py 支持，按请求隔离）
                url = base_url + "/?" + urllib.parse.urlencode(params)
                try:
                    with urllib.request.urlopen(url, timeout=180) as resp:
                        data = resp.read()
                except Exception as e:
                    errors.append(base_url + " GET: " + str(e))
                # 方式二：标准 /tts_json 接口（备用，兼容其他整合包版本）
                if not data:
                    payload = {
                        "text": text, "text_lang": "zh",
                        "ref_audio_path": ref, "prompt_text": prompt, "prompt_lang": prompt_lang,
                        "top_k": 5, "top_p": 1, "temperature": 1,
                        "text_split_method": "cut5", "batch_size": 1,
                        "speed_factor": speed, "streaming_mode": False, "media_type": "wav"
                    }
                    req = urllib.request.Request(
                        base_url + "/tts_json",
                        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                        headers={"Content-Type": "application/json"}
                    )
                    try:
                        with urllib.request.urlopen(req, timeout=180) as resp:
                            data = resp.read()
                    except Exception as e:
                        errors.append(base_url + " POST: " + str(e))
                if data:
                    if ci:
                        log("GPT音色[%s] 主进程不可用，已切到 %s" % (vname, base_url), "INFO")
                    break
            if not data:
                raise RuntimeError("GPT-SoVITS 模型未启动或音色[%s]调用失败（%s）。服务已随阅读器自动启动，请稍候重试：%s" %
                                   (vname, "；".join(GPT_MANBO_URLS), "；".join(errors)))
            # 有些版本 /tts_json 返回 JSON（audio 为 base64），统一解成音频字节
            if data[:1] in (b"{", b"["):
                try:
                    obj = json.loads(data.decode("utf-8"))
                    encoded = obj.get("audio") or obj.get("data") or ""
                    if encoded:
                        data = base64.b64decode(str(encoded).split(",")[-1])
                except Exception:
                    pass
            # 不能用 len(data) < 100 粗暴判空：GPT-SoVITS 对极短句/静音段会返回
            # 只有 WAV 头+少量采样点的合法音频（如 b'RIFF$...WAVEfmt...'），
            # 字节数不足 100 就被误判成空音频、整句降级成系统语音。
            # 改为按音频格式头判断：有 RIFF/WAVE 或 MP3 帧头即为有效音频，
            # 只有真正空响应或错误文本（连音频头都没有）才报错。
            is_audio = (
                self._looks_wav(data)
                or data[:3] == b"ID3"
                or data[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2")
                or (len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0)
            )
            if not is_audio:
                raise RuntimeError("GPT-SoVITS 返回了空音频：" + str(data[:200]))
            ext = ".mp3" if (data[:3] == b"ID3" or data[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2")) else ".wav"
            wav_path = os.path.join(self.cache_dir, base + ext)
            with open(wav_path, "wb") as f:
                f.write(data)
        mime = "audio/mpeg" if ext == ".mp3" else "audio/wav"
        duration = None
        try:
            duration = round(sf.info(io.BytesIO(data)).duration, 3)
        except Exception:
            pass
        return os.path.basename(wav_path), data, duration, mime


class PrebuiltManager:
    """整本书预合成：批量调用 synth 生成 MP3，落盘 + manifest，供桌面/安卓端直接播放。

    新目录结构： cache/prebuilt/<书名>/<音色>/<章节标题>/第0001句_<hash>.mp3
    旧目录结构（继续兼容）： cache/prebuilt/<bookHash>/<manifest.json + <hash>.mp3>
    文件名末尾保留句子 hash，前端按清单里的原文定位，文件名只方便人工查看。
    manifest.json: {bookId, bookName, voice, rate, createdAt, total, done, chapters, entries:{hash:{duration,size,text,file,order,chapter,chapterTitle}}}
    """
    def __init__(self, app, root):
        self.app = app
        self.root = root
        os.makedirs(root, exist_ok=True)
        self.jobs = {}          # key -> {state,total,done,errors,startedAt,finishedAt,...}
        self.lock = threading.Lock()
        # GPT-SoVITS 推理吃显存，但 3090(24G) 单路仅占约 7G。
        # 默认 4 路并行把 GPU 吃满（实测 2 路时利用率仅 ~28%、风扇不转），
        # 最多 6 路，前端仍可手动下调；小显存卡选 1~2 路即可。
        self.default_workers = 4
        self.max_workers = 6

    @staticmethod
    def text_hash(text):
        return hashlib.md5((text or "").strip().encode("utf-8")).hexdigest()

    def book_dir(self, book_id, voice):
        key = hashlib.md5(("%s|%s" % (book_id or "", voice or "")).encode("utf-8")).hexdigest()[:16]
        return os.path.join(self.root, key), key

    def status_key(self, book_id, voice):
        return hashlib.md5(("%s|%s" % (book_id or "", voice or "")).encode("utf-8")).hexdigest()[:16]

    @staticmethod
    def safe_name(value, fallback):
        """把书名/章节名/音色变成 Windows + Android 都安全的文件夹名。"""
        s = str(value or "").strip()
        s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", s)
        s = re.sub(r"\s+", " ", s).strip(" .")
        if not s:
            s = str(fallback or "untitled").strip() or "untitled"
        return s[:80]

    def legacy_dir(self, book_id, voice):
        key = self.status_key(book_id, voice)
        return os.path.join(self.root, key), key

    def _index_path(self):
        return os.path.join(self.root, "index.json")

    def _load_index(self):
        try:
            with open(self._index_path(), "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _write_json(self, path, data):
        tmp = "%s.tmp.%d" % (path, threading.get_ident())
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            os.replace(tmp, path)
        except Exception:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except Exception:
                pass

    def _save_index(self, key, rel):
        idx = self._load_index()
        if idx.get(key) == rel:
            return
        idx[key] = rel
        self._write_json(self._index_path(), idx)

    def _scan_book_dir(self, book_id, voice):
        """兼容旧目录与手工移动：在 root 下找 manifest.json 匹配的目录。"""
        key = self.status_key(book_id, voice)
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            if "manifest.json" not in filenames:
                continue
            path = os.path.join(dirpath, "manifest.json")
            try:
                with open(path, "r", encoding="utf-8") as f:
                    m = json.load(f)
            except Exception:
                continue
            if (str(m.get("bookId") or "") == str(book_id or "") and
                    str(m.get("voice") or "") == str(voice or "")):
                rel = os.path.relpath(dirpath, self.root)
                self._save_index(key, rel)
                return dirpath, key
        return None, key

    def book_dir(self, book_id, voice, book_name=None):
        """新任务落盘到 书名/音色/ 目录；旧任务通过 index 或扫描继续可用。"""
        key = self.status_key(book_id, voice)
        idx = self._load_index().get(key)
        if idx and not os.path.isabs(idx):
            candidate = os.path.normpath(os.path.join(self.root, idx))
            if os.path.isdir(candidate):
                return candidate, key
        found, key = self._scan_book_dir(book_id, voice)
        if found:
            return found, key
        if book_name:
            rel = os.path.join(
                self.safe_name(book_name, book_id or "book"),
                self.safe_name(voice or "", "voice")
            )
            path = os.path.join(self.root, rel)
            os.makedirs(path, exist_ok=True)
            self._save_index(key, rel.replace("\\", "/"))
            return path, key
        return self.legacy_dir(book_id, voice)

    def manifest_path(self, book_id, voice, book_name=None):
        d, _ = self.book_dir(book_id, voice, book_name)
        return os.path.join(d, "manifest.json")

    def load_manifest(self, book_id, voice):
        path = self.manifest_path(book_id, voice)
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    @staticmethod
    def sniff_format(data_or_path):
        """按魔数识别真实音频格式，不信任易变的扩展名。

        传入 bytes 或文件路径都可以。返回 wav/mp3/ogg/flac/bin。
        ffmpeg 失败时曾把原始音频写成 .bin，浏览器/WebView 认不出；
        列表统计和取音频都按魔数判断，就能把这类文件也正常显示和播放。
        """
        try:
            if isinstance(data_or_path, (bytes, bytearray)):
                head = bytes(data_or_path[:16])
            else:
                with open(data_or_path, "rb") as f:
                    head = f.read(16)
        except Exception:
            head = b""
        if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WAVE":
            return "wav"
        if head[:3] == b"ID3" or (len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):
            return "mp3"
        if head[:4] == b"OggS":
            return "ogg"
        if head[:4] == b"fLaC":
            return "flac"
        if not isinstance(data_or_path, (bytes, bytearray)):
            low = str(data_or_path).lower()
            for ext, fmt in ((".wav", "wav"), (".mp3", "mp3"), (".ogg", "ogg"), (".flac", "flac")):
                if low.endswith(ext):
                    return fmt
        return "bin"

    @staticmethod
    def mime_for_format(fmt):
        return {
            "wav": "audio/wav", "mp3": "audio/mpeg", "ogg": "audio/ogg",
            "flac": "audio/flac"
        }.get(fmt, "application/octet-stream")

    def find_audio_by_hash(self, h):
        """书 ID / 音色对不上时按 hash 全局兜底，避免旧音频明明在却取不到。"""
        if not h:
            return None
        for dirpath, _dirs, files in os.walk(self.root):
            for name in files:
                base = os.path.splitext(name)[0]
                if base == h or name.startswith(h + "."):
                    return os.path.join(dirpath, name)
        return None

    @staticmethod
    def _entry_file_path(folder, entry, h):
        """清单里记录的是相对路径；兼容早期只放 <hash>.mp3 的旧目录。"""
        rel = str((entry or {}).get("file") or (h + ".mp3")).replace("\\", "/")
        parts = [p for p in rel.split("/") if p and p not in (".", "..")]
        path = os.path.join(folder, *parts)
        if os.path.exists(path):
            return path
        legacy = os.path.join(folder, h + ".mp3")
        if os.path.exists(legacy):
            return legacy
        # 音频被手工挪到章节子目录时，按 hash 递归找一次。
        for dirpath, _dirs, files in os.walk(folder):
            for name in files:
                base = os.path.splitext(name)[0]
                if base == h or name.startswith(h + "."):
                    return os.path.join(dirpath, name)
        return None

    def list_books(self):
        """列出所有已预合成的书，附带手机增量下载所需的 hash 集合/容量/更新时间。"""
        result = []
        try:
            # 新布局是 书名/音色/章节/第N句.mp3，manifest 可能嵌套两层，递归找。
            for folder, _dirs, files in os.walk(self.root):
                if "manifest.json" not in files:
                    continue
                path = os.path.join(folder, "manifest.json")
                try:
                    with open(path, "r", encoding="utf-8") as f:
                        m = json.load(f)
                except Exception:
                    continue
                entries = m.get("entries", {}) or {}
                # 只算磁盘上确实存在且非空的音频，避免清单残留导致手机反复下不到。
                # 必须按 entry.file 找，不能只认 <hash>.mp3，否则嵌套目录会被漏掉。
                hashes, total_bytes = [], 0
                formats = {}
                for h, e in entries.items():
                    fp = self._entry_file_path(folder, e, h)
                    if not fp:
                        continue
                    size = os.path.getsize(fp)
                    if size <= 100:
                        continue
                    hashes.append(h)
                    total_bytes += size
                    # 按魔数统计真实格式（mp3 可能被回退写成 .bin/.wav）
                    fmt = self.sniff_format(fp)
                    formats[fmt] = formats.get(fmt, 0) + 1
                result.append({
                    "bookId": m.get("bookId"), "bookName": m.get("bookName"),
                    "voice": m.get("voice"), "total": m.get("total", 0),
                    "done": len(hashes), "createdAt": m.get("createdAt", 0),
                    "updatedAt": m.get("updatedAt", 0) or m.get("createdAt", 0),
                    "bytes": total_bytes, "hashes": hashes,
                    "entryCount": len(entries), "missing": max(0, len(entries) - len(hashes)),
                    "formats": formats, "rate": m.get("rate", 100),
                    "chapters": m.get("chapters", [])
                })
        except Exception:
            pass
        return result

    def delete_book(self, book_id, voice=""):
        """删除某本书在电脑上的全部预合成目录、清单和索引。

        书可能按音色拆成多个目录，也可能位于旧版 hash 目录；统一按 manifest
        里的 bookId 扫描，不信任请求方传来的文件名。删除书籍时调用它，避免
        书删了但音频长期占用显存目录/磁盘。
        """
        book_id = str(book_id or "")
        voice = str(voice or "")
        if not book_id:
            return {"ok": False, "error": "缺少 bookId"}
        root_abs = os.path.abspath(self.root)

        def under_root(path):
            p = os.path.abspath(path)
            try:
                same = os.path.commonpath([root_abs, p]) == root_abs
            except ValueError:
                same = False
            return same and p != root_abs

        targets = []
        seen = set()
        keys = set()
        for folder, _dirs, files in os.walk(root_abs):
            if "manifest.json" not in files:
                continue
            manifest_path = os.path.join(folder, "manifest.json")
            try:
                with open(manifest_path, "r", encoding="utf-8") as f:
                    m = json.load(f)
            except Exception:
                continue
            if not isinstance(m, dict) or str(m.get("bookId") or "") != book_id:
                continue
            mv = str(m.get("voice") or "")
            if voice and mv != voice:
                continue
            norm = os.path.normcase(os.path.normpath(folder))
            if norm in seen:
                continue
            seen.add(norm)
            targets.append((folder, mv))
            keys.add(self.status_key(book_id, mv))

        # 清单损坏或不存在时，按 index 里的精确音色兜底一次。
        if voice:
            key = self.status_key(book_id, voice)
            idx = self._load_index()
            rel = idx.get(key)
            if rel and not os.path.isabs(rel):
                candidate = os.path.normpath(os.path.join(root_abs, rel))
                norm = os.path.normcase(candidate)
                if under_root(candidate) and os.path.isdir(candidate) and norm not in seen:
                    seen.add(norm)
                    targets.append((candidate, voice))
                    keys.add(key)

        with self.lock:
            for key in keys:
                job = self.jobs.get(key)
                if job and job.get("state") in ("running", "cancelling"):
                    job["state"] = "cancelled"
                    job["finishedAt"] = time.time()
                    job["lastSeen"] = 0

        deleted = 0
        total_bytes = 0
        voices = []
        errors = []
        removed_dirs = []
        for folder, mv in targets:
            if not under_root(folder):
                continue
            try:
                for dirpath, _dirs, files in os.walk(folder):
                    for name in files:
                        try:
                            total_bytes += os.path.getsize(os.path.join(dirpath, name))
                        except OSError:
                            pass
                shutil.rmtree(folder)
                deleted += 1
                removed_dirs.append(folder)
                if mv and mv not in voices:
                    voices.append(mv)
            except Exception as e:
                errors.append(str(e))

        # 清掉索引；顺便丢弃指向已删目录的残留项。
        idx = self._load_index()
        changed = False
        for key in keys:
            if key in idx:
                idx.pop(key, None)
                changed = True
        for key, rel in list(idx.items()):
            if rel and not os.path.isabs(rel):
                candidate = os.path.normpath(os.path.join(root_abs, rel))
                if not os.path.isdir(candidate):
                    idx.pop(key, None)
                    changed = True
        if changed:
            self._write_json(self._index_path(), idx)

        # 书名目录空了就一并删掉，避免留一堆空壳目录。
        for parent in sorted({os.path.dirname(d) for d in removed_dirs}, key=lambda p: p.count(os.sep), reverse=True):
            if not under_root(parent):
                continue
            try:
                if not os.listdir(parent):
                    os.rmdir(parent)
            except OSError:
                pass

        return {"ok": not errors, "deleted": deleted, "bytes": total_bytes,
                "voices": voices, "errors": errors}

    def status(self, book_id, voice):
        key = self.status_key(book_id, voice)
        with self.lock:
            job = self.jobs.get(key)
            if job:
                # 前端仍在轮询 = 页面还开着；用于看门狗判断“关闭浏览器”。
                job["lastSeen"] = time.time()
                # 只输出前端要用的字段：queue 是可追加的 deque、集合也不能 JSON 序列化，
                # 直接 dict(job) 会让 HTTP 响应用 json.dumps 失败，进度就一直刷不出来。
                result = {k: v for k, v in job.items()
                          if k not in ("queue", "enqueuedHashes", "allHashes", "extraChapters")}
                # 取消/失败时也告诉前端磁盘上真实存了多少句，
                # 避免只报本次任务的 done/total 让人误以为已合成的音频全丢了。
                try:
                    saved = 0
                    saved_bytes = 0
                    d, _ = self.book_dir(book_id, voice)
                    m = self.load_manifest(book_id, voice) or {}
                    for h, e in (m.get("entries") or {}).items():
                        fp = self._entry_file_path(d, e, h)
                        if fp and os.path.exists(fp):
                            sz = os.path.getsize(fp)
                            if sz > 100:
                                saved += 1
                                saved_bytes += sz
                    result["savedCount"] = saved
                    result["savedBytes"] = saved_bytes
                except Exception:
                    pass
                return result
        manifest = self.load_manifest(book_id, voice)
        if manifest:
            # 统计口径统一到「当前分句」：splitHashes 是最近一次提交的全书句子 hash，
            # 只要其中任一音色磁盘上有真实音频就算已合成；绝不拿累积的 entries 数当分子。
            split_total = int(manifest.get("splitTotal") or 0)
            split_hashes = manifest.get("splitHashes") or []
            if split_total or split_hashes:
                entries = manifest.get("entries") or {}
                covered = 0
                for h in split_hashes:
                    fp = self._entry_file_path(self.book_dir(book_id, voice)[0], entries.get(h) or {}, h)
                    if not fp:
                        fp = self.find_audio_by_hash(h)  # 其它音色已有也算
                    if fp:
                        try:
                            if os.path.getsize(fp) > 100:
                                covered += 1
                        except OSError:
                            pass
                return {
                    "state": "done", "total": split_total or len(split_hashes),
                    "done": min(covered, split_total or len(split_hashes)), "errors": 0,
                    "bookName": manifest.get("bookName"), "voice": manifest.get("voice")
                }
            # 旧 manifest 没有 splitTotal：退回当前音色磁盘真实条目数，封顶到 total，
            # 避免分子超分母（历史分句残留仍可能让数字偏大，但不会再出现 1767/702）。
            d, _ = self.book_dir(book_id, voice)
            real = 0
            for h, e in (manifest.get("entries") or {}).items():
                fp = self._entry_file_path(d, e or {}, h)
                if fp:
                    try:
                        if os.path.getsize(fp) > 100:
                            real += 1
                    except OSError:
                        pass
            total = int(manifest.get("total") or 0)
            return {
                "state": "done", "total": total,
                "done": min(real, total) if total else real, "errors": 0,
                "bookName": manifest.get("bookName"), "voice": manifest.get("voice")
            }
        return {"state": "idle", "total": 0, "done": 0, "errors": 0}

    def start(self, payload):
        book_id = str(payload.get("bookId", ""))
        book_name = str(payload.get("bookName", "") or book_id)
        voice = str(payload.get("voice", "") or GPT_MANBO_ID)
        rate = int(payload.get("rate", 100) or 100)
        # 默认永远走增量续跑：已经有音频的句子直接复用，不因为改了语速就整本重做。
        # 新句按当前语速合成，旧句保留原语速（条目里带自己的 rate）；确需重做时才由
        # 调用方显式传 force=true，或直接用"删除预合成"清掉后重建。
        force = bool(payload.get("force"))
        try:
            workers = int(payload.get("workers", self.default_workers) or self.default_workers)
        except (TypeError, ValueError):
            workers = self.default_workers
        workers = max(1, min(self.max_workers, workers))
        # 手机远程下达的任务：手机可能锁屏/切后台，不能因为没人轮询就被看门狗取消。
        # 这类任务只在用户显式点「取消」时才停，电脑独立跑完，手机回来再自动下载。
        persist = bool(payload.get("persist", False))
        units = payload.get("units") or []
        # 兼容纯文本数组与 {text,chapter,chapterTitle} 对象数组。
        # 章节信息写进 manifest，手机端下载时可直接看出哪些章节已有音频。
        texts = []
        chapter_of = []          # 与 texts 一一对应：(章索引, 章标题)
        chapter_map = {}
        for u in units:
            if isinstance(u, dict):
                t = str(u.get("text") or "").strip()
                ch = u.get("chapter")
                cht = str(u.get("chapterTitle") or "").strip()
            else:
                t = str(u or "").strip()
                ch = None
                cht = ""
            if not t:
                continue
            if ch is not None:
                try:
                    ch = int(ch)
                except (TypeError, ValueError):
                    ch = None
            texts.append(t)
            chapter_of.append((ch, cht))
            if ch is not None:
                info = chapter_map.setdefault(ch, {"index": ch, "title": cht, "total": 0})
                info["total"] += 1
                if cht and not info.get("title"):
                    info["title"] = cht
        chapters = [chapter_map[k] for k in sorted(chapter_map)]
        if not texts:
            raise ValueError("没有可预合成的句子")
        # 补做模式：先按 hash 统计本书在「任意音色」下已真实合成的句数。
        # 换音色时这些句子直接复用（朗读本来就是跨音色命中），不该当成从 0 开始重做；
        # 真正要用新音色整本重做请用「覆盖重做」(force=true)。
        reused = 0
        if not force:
            try:
                merged = self.merged_manifest(book_id, voice)
                done_hashes = set((merged.get("entries") or {}).keys())
                reused = sum(1 for t in texts if self.text_hash(t) in done_hashes)
            except Exception:
                reused = 0
        pending = max(0, len(texts) - reused)
        key = self.status_key(book_id, voice)
        with self.lock:
            cur = self.jobs.get(key)
            if cur and cur.get("state") == "running":
                # 运行中再次提交：把新勾选的句子追加进正在消费的队列，而不是整个拒绝。
                # 这样用户可以边合成边补选章节，不必等当前任务跑完再点一次。
                q = cur.get("queue")
                if q is None:
                    return {"started": False, "reason": "already running", "state": "running",
                            "total": cur.get("total", 0), "done": cur.get("done", 0)}
                enq = cur.setdefault("enqueuedHashes", set())
                done_hashes = set()
                if not force:
                    try:
                        merged = self.merged_manifest(book_id, voice)
                        done_hashes = set((merged.get("entries") or {}).keys())
                    except Exception:
                        done_hashes = set()
                added = 0
                added_hashes = []
                for i, text in enumerate(texts):
                    h = self.text_hash(text)
                    if h in enq or (not force and h in done_hashes):
                        continue
                    enq.add(h)
                    added_hashes.append(h)
                    ch, cht = chapter_of[i] if i < len(chapter_of) else (None, "")
                    chapter_name = self.safe_name(
                        cht or (("第%02d章" % (ch + 1)) if ch is not None else ""), "未分章节"
                    )
                    rel = os.path.join(chapter_name, "第%04d句_%s.mp3" % (i + 1, h)).replace("\\", "/")
                    q.append((i, text, h, ch, cht, rel))
                    added += 1
                if added:
                    cur["total"] = cur.get("total", 0) + added
                    cur["pending"] = cur.get("pending", 0) + added
                    cur.setdefault("allHashes", []).extend(added_hashes)
                    if chapters:
                        cur.setdefault("extraChapters", []).extend(chapters)
                return {"started": False, "reason": "appended" if added else "already running",
                        "appended": added, "state": "running",
                        "total": cur.get("total", 0), "done": cur.get("done", 0)}
            self.jobs[key] = {
                "state": "running", "bookId": book_id, "bookName": book_name,
                "voice": voice, "total": len(texts), "done": 0, "errors": 0,
                "reused": reused, "pending": pending,
                "workers": workers, "persist": persist,
                "startedAt": time.time(), "lastSeen": time.time(), "finishedAt": 0,
                "lastError": "", "currentText": "", "currentHash": ""
            }
        t = threading.Thread(target=self._run,
                             args=(key, book_id, book_name, voice, rate, texts, workers, chapters, chapter_of, force),
                             daemon=True)
        t.start()
        return {"started": True, "state": "running", "total": len(texts), "done": 0,
                "reused": reused, "pending": pending, "workers": workers}

    def _run(self, key, book_id, book_name, voice, rate, texts, workers=2, chapters=None, chapter_of=None, force=False):
        chapters = chapters or []
        chapter_of = chapter_of or []
        d, dirkey = self.book_dir(book_id, voice, book_name)
        os.makedirs(d, exist_ok=True)
        manifest_path = os.path.join(d, "manifest.json")
        manifest = None
        if os.path.exists(manifest_path):
            try:
                with open(manifest_path, "r", encoding="utf-8") as f:
                    manifest = json.load(f)
            except Exception:
                manifest = None
        if not manifest:
            manifest = {"bookId": book_id, "bookName": book_name, "voice": voice,
                        "rate": rate, "createdAt": time.time(), "total": len(texts), "entries": {}}
        # 语速变化后按新语速重做，清单也要同步成新值，否则下次又误判为无需重做
        manifest["rate"] = rate
        # 章节汇总随每次提交刷新，供手机端直接列出"哪些章节有预合成"
        if chapters:
            manifest["chapters"] = chapters
        entries = manifest.setdefault("entries", {})
        # splitTotal = 最近一次提交时的「当前分句全书句数」，是统计口径的唯一权威。
        # 旧实现用 max(len(entries), len(texts)) 当 total，但 entries 是跨音色/跨历史
        # 分句累积的（换音色、改断句后旧 hash 一直留着），越滚越大，导致前端出现
        # 「已预合成 1767/702」分子超分母的错乱数字。分开存，重启也在。
        manifest["splitTotal"] = len(texts)
        manifest["total"] = max(len(entries), len(texts))
        # 过滤掉已存在音频的重复句，支持断点续合成。
        # 补做模式（非 force）下跨音色复用：任意音色已有真实音频的句子直接跳过，
        # 不再因为换音色就把整本书当成从 0 开始重做。朗读端本来就按 hash 跨音色命中
        # 并播放其它音色的音频，因此跳过是安全的；真正要用新音色整本重做请用覆盖重做。
        todo = []
        reused = 0
        for i, text in enumerate(texts):
            h = self.text_hash(text)
            ch, cht = chapter_of[i] if i < len(chapter_of) else (None, "")
            chapter_name = self.safe_name(
                cht or (("第%02d章" % (ch + 1)) if ch is not None else ""), "未分章节"
            )
            rel = os.path.join(chapter_name, "第%04d句_%s.mp3" % (i + 1, h)).replace("\\", "/")
            old = self._entry_file_path(d, entries.get(h) or {}, h)
            if not force and h in entries and old and os.path.getsize(old) > 1000:
                # 旧清单可能没有章节字段，命中缓存时顺便补上；旧文件不强行搬家，
                # 继续用清单里的 file 读取，下次全量重合成才会换成新目录名。
                e = entries[h]
                if ch is not None and e.get("chapter") is None:
                    e["chapter"] = ch
                if cht and not e.get("chapterTitle"):
                    e["chapterTitle"] = cht
                if e.get("order") is None:
                    e["order"] = i + 1
                reused += 1
                continue
            # 当前音色没有，但其它音色已合成过这一句：跨音色复用，跳过重做。
            if not force and self.find_audio_by_hash(h):
                reused += 1
                continue
            todo.append((i, text, h, ch, cht, rel))

        def update(state=None, done_delta=0, err_delta=0, last_error=None, current=None, index=None):
            with self.lock:
                job = self.jobs.get(key)
                if not job:
                    return
                if state:
                    job["state"] = state
                job["done"] = min(job["total"], job["done"] + done_delta)
                job["errors"] += err_delta
                if last_error is not None:
                    job["lastError"] = last_error
                if current is not None:
                    job["currentText"] = current
                if index is not None:
                    job["currentIndex"] = index

        update(done_delta=(len(texts) - len(todo)))
        log("预合成开始 %s/%s 共 %d 句（复用已有 %d，待合成 %d，%d 路并行）" %
            (book_name, voice, len(texts), len(texts) - len(todo), len(todo), workers), "INFO")
        # 页面关闭/取消后必须停下：前端每 3 秒轮询一次并刷新 lastSeen，
        # 若长时间没有任何页面在查询（关了浏览器/切走），看门狗自动取消。
        # 手机远程下达的任务带 persist，不受看门狗约束，只在显式取消时停。
        WATCHDOG_SECONDS = 20
        def should_stop():
            with self.lock:
                job = self.jobs.get(key)
                if not job:
                    return True, "gone"
                if job.get("state") in ("cancelling", "cancelled"):
                    job["state"] = "cancelled"
                    return True, "cancelled"
                seen = float(job.get("lastSeen") or job.get("startedAt") or time.time())
                if not job.get("persist") and time.time() - seen > WATCHDOG_SECONDS:
                    job["state"] = "cancelled"
                    job["lastError"] = "页面已关闭或离开，预合成自动停止"
                    return True, "watchdog"
            return False, ""

        stopped_reason = ""

        def process_one(idx, text, h, ch=None, cht="", rel=""):
            """合成单句并落盘；返回 (是否成功, 停止原因)。"""
            # worker 真正开跑前再查一次，取消后不再发起新的 GPU 推理。
            stop, reason = should_stop()
            if stop:
                return False, reason
            # GPT 偶发返回空音频（显存竞争/模型未就绪），隔一小会儿重试一次，
            # 能救回绝大多数失败句，避免整本里零星缺句还要用户手动重跑。
            last_err = None
            for attempt in range(2):
                try:
                    _wav_name, data, duration, _mime = self.app.synth(text, voice, rate)
                    last_err = None
                    break
                except Exception as e:
                    last_err = e
                    if attempt == 0:
                        time.sleep(1.5)
            if last_err is not None:
                raise last_err
            # 合成耗时较长（GPT 每句数秒），写盘前再查一次取消/看门狗
            stop, reason = should_stop()
            if stop:
                return False, reason
            rel = rel or ("第%04d句_%s.mp3" % (idx + 1, h))
            mp3 = os.path.join(d, *[p for p in str(rel).split("/") if p])
            os.makedirs(os.path.dirname(mp3), exist_ok=True)
            ok = self._to_mp3(data, mp3)
            if not ok:
                # ffmpeg 不可用或失败时退回原始音频：按魔数写正确扩展名，
                # 不再一律 .bin（WebView 认不出 octet-stream 的 Blob，会静默不播）。
                fmt = self.sniff_format(data)
                mp3 = os.path.splitext(mp3)[0] + "." + fmt
                with open(mp3, "wb") as f:
                    f.write(data)
            else:
                fmt = "mp3"
            with self.lock:
                entry = {
                    "duration": duration, "size": os.path.getsize(mp3),
                    "file": os.path.relpath(mp3, d).replace("\\", "/"),
                    "format": fmt, "order": idx + 1, "text": text, "rate": rate
                }
                if ch is not None:
                    entry["chapter"] = ch
                if cht:
                    entry["chapterTitle"] = cht
                entries[h] = entry
            return True, ""

        # 有限并行的滑动窗口：始终保持最多 workers 句在合成，
        # 完成一句立刻补下一句；取消/看门狗触发后不再提交新任务。
        from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
        from collections import deque
        # 用可被 start() 追加的 deque 代替一次性 iterator：运行中再提交新章节时，
        # 句子直接进这个队列，worker 取完当前批次会接着取新加的。
        queue = deque(todo)
        with self.lock:
            job = self.jobs.get(key)
            if job:
                job["queue"] = queue
                job["enqueuedHashes"] = set(item[2] for item in todo)
                job["allHashes"] = [self.text_hash(t) for t in texts]
                job["extraChapters"] = []

        def next_item():
            with self.lock:
                return queue.popleft() if queue else None

        completed = 0
        failed = []          # 主批次里真正合成失败的句子收在这里，最后统一串行补做一次
        pending = {}
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for _ in range(workers):
                stop, stopped_reason = should_stop()
                if stop:
                    break
                item = next_item()
                if item is None:
                    break
                update(current=item[1], index=item[0])
                pending[pool.submit(process_one, *item)] = item
            while pending and not stopped_reason:
                done_set, _ = wait(pending, return_when=FIRST_COMPLETED)
                for fut in done_set:
                    item = pending.pop(fut)
                    try:
                        ok, reason = fut.result()
                        if ok:
                            update(done_delta=1)
                        if reason:
                            stopped_reason = reason
                    except Exception as e:
                        log("预合成第 %d 句失败: %s" % (item[0], str(e)), "ERR")
                        failed.append((item, str(e)))
                        update(err_delta=1, last_error=str(e)[:200])
                    completed += 1
                    # 每完成一句立即落盘：前端朗读时能立刻命中刚合成好的 MP3，
                    # 不会因清单滞后几步而回退到实时合成（表现为"偶尔要等一下"）。
                    # 写盘时锁住 entries，避免并行线程读到半写状态。
                    with self.lock:
                        self._save_manifest(manifest_path, manifest)
                    stop, reason = should_stop()
                    if stop:
                        stopped_reason = reason
                        break
                    nxt = next_item()
                    if nxt is not None:
                        update(current=nxt[1], index=nxt[0])
                        pending[pool.submit(process_one, *nxt)] = nxt

        # 主批次跑完后自动补做一次：并发时模型偶发空音频/显存竞争，改成串行且
        # 稍作停顿再试，命中率最高；这次仍失败就留到用户下次点开始，不再反复卡住。
        if failed and not stopped_reason:
            log("自动补做 %d 句失败句子（串行）" % len(failed), "INFO")
            still_failed = []
            for item, first_error in failed:
                stop, reason = should_stop()
                if stop:
                    stopped_reason = reason
                    break
                time.sleep(0.8)
                try:
                    ok, reason = process_one(*item)
                    if ok:
                        update(done_delta=1, err_delta=-1)
                        with self.lock:
                            self._save_manifest(manifest_path, manifest)
                    elif reason:
                        stopped_reason = reason
                        break
                except Exception as e:
                    log("自动补做第 %d 句仍失败: %s" % (item[0], str(e)), "WARN")
                    still_failed.append((item, str(e) or first_error))
                    update(last_error=str(e)[:200])
                    with self.lock:
                        self._save_manifest(manifest_path, manifest)
            if still_failed:
                with self.lock:
                    job = self.jobs.get(key)
                    if job:
                        job["lastError"] = "已自动补做一次，仍有 %d 句失败：%s" % (
                            len(still_failed), str(still_failed[0][1])[:120])
                log("自动补做后仍有 %d 句失败，留到下次续跑" % len(still_failed), "WARN")
            else:
                with self.lock:
                    job = self.jobs.get(key)
                    if job and not job.get("errors"):
                        job["lastError"] = ""
        with self.lock:
            job = self.jobs.get(key) or {}
            all_hashes = job.get("allHashes") or [self.text_hash(t) for t in texts]
            extra_chapters = job.get("extraChapters") or []
        # 统计口径含运行中追加的句子；否则追加的句数重启后会被算成历史条目。
        manifest["total"] = max(len(entries), len(all_hashes))
        manifest["splitTotal"] = len(all_hashes)
        manifest["splitHashes"] = list(all_hashes)
        if extra_chapters:
            merged = {c.get("index"): c for c in (manifest.get("chapters") or []) if c.get("index") is not None}
            for c in extra_chapters:
                idx = c.get("index")
                if idx is None:
                    continue
                if idx in merged:
                    merged[idx]["total"] = int(merged[idx].get("total") or 0) + int(c.get("total") or 0)
                else:
                    merged[idx] = dict(c)
            manifest["chapters"] = [merged[k] for k in sorted(merged)]
        manifest["finishedAt"] = time.time()
        self._save_manifest(manifest_path, manifest)
        with self.lock:
            job = self.jobs.get(key)
            if job:
                # 关键：不要把 cancelled 覆盖成 done，否则前端会误判“已完成”。
                if job.get("state") in ("cancelling", "cancelled"):
                    job["state"] = "cancelled"
                else:
                    job["state"] = "done"
                job["finishedAt"] = time.time()
                job["currentText"] = ""
                job["currentIndex"] = -1
        if stopped_reason:
            log("预合成已停止(%s) %s/%s 共 %d 句，已完成 %d 句保留" %
                (stopped_reason, book_name, voice, len(all_hashes), len(todo)), "INFO")
        else:
            log("预合成完成 %s/%s 共 %d 句" % (book_name, voice, len(all_hashes)), "INFO")

    @staticmethod
    def _save_manifest(path, manifest):
        # 并行线程 + 前端同时读取 manifest 时，Windows 上固定 .tmp 名会互相
        # 抢占导致 PermissionError（os.replace 失败、清单停在旧状态）。
        # 用线程独立临时名 + 重试规避；写入用临时文件再原子替换，避免半写。
        import threading as _threading
        # 每次落盘都刷新更新时间，手机端据此判断「有新预合成」并增量下载。
        manifest["updatedAt"] = time.time()
        tmp = "%s.tmp.%d" % (path, _threading.get_ident())
        data = json.dumps(manifest, ensure_ascii=False)
        last = None
        for attempt in range(6):
            try:
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(data)
                os.replace(tmp, path)
                return True
            except PermissionError as e:
                last = e
                time.sleep(0.05 * (attempt + 1))
            except Exception as e:
                last = e
                break
        log("写 manifest 失败: %s" % last, "WARN")
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass
        return False

    @staticmethod
    def _looks_wav(data):
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"

    @staticmethod
    def _to_mp3(data, out_path):
        """把合成音频（wav/mp3）统一转成 64k mp3，失败返回 False。"""
        import shutil
        ff = shutil.which("ffmpeg")
        if not ff:
            return False
        # 先写临时输入，按魔数决定扩展名
        ext = ".wav" if PrebuiltManager._looks_wav(data) else ".mp3"
        tmp_in = out_path + ".in" + ext
        with open(tmp_in, "wb") as f:
            f.write(data)
        tmp_out = out_path + ".tmp.mp3"
        try:
            cmd = [ff, "-y", "-loglevel", "error", "-i", tmp_in,
                   "-vn", "-ac", "1", "-ar", "24000", "-codec:a", "libmp3lame",
                   "-b:a", "64k", tmp_out]
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=120, creationflags=NO_WINDOW_FLAGS,
                           startupinfo=hidden_startupinfo())
            if os.path.exists(tmp_out) and os.path.getsize(tmp_out) > 1000:
                os.replace(tmp_out, out_path)
                return True
            return False
        except Exception:
            return False
        finally:
            for p in (tmp_in, tmp_out):
                try:
                    if os.path.exists(p):
                        os.remove(p)
                except Exception:
                    pass

    def audio_path(self, book_id, voice, h):
        """返回 (路径, MIME, 格式)。音色/书 ID 不匹配时按 hash 全局兜底。"""
        d, _ = self.book_dir(book_id, voice)
        manifest = self.load_manifest(book_id, voice)
        entry = ((manifest or {}).get("entries") or {}).get(h)
        path = self._entry_file_path(d, entry, h) if entry else None
        if not path:
            path = self.find_audio_by_hash(h)
        if not path:
            return None, None, None
        fmt = self.sniff_format(path)
        return path, self.mime_for_format(fmt), fmt

    def merged_manifest(self, book_id, preferred_voice=""):
        """把同一本书所有音色的清单合成一份（只收磁盘上真实存在的音频）。

        桌面端统计和朗读都用它：换音色后不该显示「没有预合成」，只要任意
        一种音色做过这本书，就能在章节/正文里看到并直接播放。取音频仍走
        /prebuilt/audio，服务端会按 hash 全局兜底，不受 voice key 影响。
        """
        merged = {"bookId": str(book_id or ""), "bookName": "", "voice": "*",
                  "entries": {}, "chapters": [], "total": 0}
        ranks = {}
        chapter_map = {}
        for folder, _dirs, files in os.walk(self.root):
            if "manifest.json" not in files:
                continue
            try:
                with open(os.path.join(folder, "manifest.json"), "r", encoding="utf-8") as f:
                    m = json.load(f)
            except Exception:
                continue
            if not isinstance(m, dict) or str(m.get("bookId") or "") != str(book_id or ""):
                continue
            voice = str(m.get("voice") or "")
            if not merged["bookName"]:
                merged["bookName"] = str(m.get("bookName") or "")
            try:
                merged["total"] = max(merged["total"], int(m.get("total") or 0))
            except Exception:
                pass
            for c in (m.get("chapters") or []):
                if not isinstance(c, dict) or c.get("index") is None:
                    continue
                idx = int(c.get("index") or 0)
                cur = chapter_map.setdefault(idx, {"index": idx, "title": "", "total": 0})
                if c.get("title") and not cur["title"]:
                    cur["title"] = str(c.get("title"))
                cur["total"] = max(cur["total"], int(c.get("total") or 0))
            for h, e in ((m.get("entries") or {}).items()):
                path = self._entry_file_path(folder, e or {}, h)
                if not path:
                    continue
                try:
                    if os.path.getsize(path) <= 100:
                        continue
                except OSError:
                    continue
                # 同一句（hash 相同）可能用多个音色合成过：每个音色的音频都存在，
                # 章节表要把它们都列出来，不能只保留一个。用 voices 数组记录全部。
                if h in merged["entries"]:
                    exist = merged["entries"][h]
                    vs = exist.setdefault("voices", [exist.get("voice", "")])
                    if voice and voice not in vs:
                        vs.append(voice)
                    # 当前音色优先作为默认 voice（播放时取它），其余音色仍在 voices 里
                    if voice == preferred_voice:
                        exist["voice"] = voice
                    continue
                item = dict(e or {})
                item["voice"] = voice
                item["voices"] = [voice] if voice else []
                merged["entries"][h] = item
        merged["chapters"] = [chapter_map[k] for k in sorted(chapter_map)]
        merged["total"] = max(merged["total"], len(merged["entries"]))
        merged["done"] = len(merged["entries"])
        return merged


class Handler(BaseHTTPRequestHandler):
    app = None  # type: TtsApp
    bind_host = "127.0.0.1"

    def log_message(self, fmt, *args):
        # 写文件日志，静默运行不弹窗口
        log(fmt % args, "REQ")

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        # 上传书籍用 X-Book-Id / X-File-Name / X-File-Type，预检必须放行，
        # 否则 POST 直接在浏览器侧报「Failed to fetch」，请求根本到不了代理。
        self.send_header("Access-Control-Allow-Headers",
                         "Content-Type, X-Book-Id, X-File-Name, X-File-Type, X-Voice, Authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Expose-Headers", "Content-Disposition")

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    @staticmethod
    def _local_ips():
        """列出本机局域网 IPv4（排除回环），供手机端填入地址。"""
        ips = []
        try:
            host = socket.gethostname()
            for info in socket.getaddrinfo(host, None, socket.AF_INET):
                ip = info[4][0]
                if ip and ip != "127.0.0.1" and ip not in ips:
                    ips.append(ip)
        except Exception:
            pass
        # 部分系统 gethostname 解析不到，再用 UDP connect 取出口地址
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            s.close()
            if ip and ip != "127.0.0.1" and ip not in ips:
                ips.append(ip)
        except Exception:
            pass
        return ips

    def _proxy_sync(self, method, body=None):
        """把 /api/* 转发到桌面 C++ 同步服务（它只绑 127.0.0.1）。

        手机端连本服务的 0.0.0.0:8766 即可访问同步，无需改动或重编译桌面 exe。
        """
        target = "http://127.0.0.1:8765" + self.path
        headers = {}
        if body is not None:
            for name in ("Content-Type", "X-Book-Id", "X-File-Name", "X-File-Type"):
                val = self.headers.get(name)
                if val:
                    headers[name] = val
        req = urllib.request.Request(target, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                data = resp.read()
                ctype = resp.headers.get("Content-Type", "application/json")
                status = resp.status
        except urllib.error.HTTPError as e:
            data = e.read()
            ctype = "application/json"
            status = e.code
        except Exception as e:
            self._json({"error": "桌面同步服务不可用: " + str(e)}, 502)
            return
        # /api/info 里的端口是 8765，手机必须走 8766 代理，改掉避免误连
        if urlparse(self.path).path == "/api/info":
            try:
                info = json.loads(data.decode("utf-8"))
                info["port"] = 8766
                ips = self._local_ips()
                if ips:
                    info["addresses"] = ips
                data = json.dumps(info, ensure_ascii=False).encode("utf-8")
            except Exception:
                pass
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def do_DELETE(self):
        # 手机端通过 8766 代理删除电脑书库里的书（含只剩元数据、文件缺失的旧记录）
        if urlparse(self.path).path.startswith("/api/"):
            self._proxy_sync("DELETE")
            return
        self._json({"error": "未找到"}, 404)

    def do_PUT(self):
        path = urlparse(self.path).path
        if path.startswith("/api/"):
            length = int(self.headers.get("Content-Length", "0"))
            self._proxy_sync("PUT", self.rfile.read(length) if length else None)
            return
        self._json({"error": "未找到"}, 404)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/prebuilt/cancel":
            # 页面卸载时 sendBeacon/图片请求可能用 GET，支持同样的取消语义
            qs = parse_qs(urlparse(self.path).query)
            book_id = (qs.get("bookId") or [""])[0]
            voice = (qs.get("voice") or [""])[0]
            key = self.app.prebuilt.status_key(book_id, voice)
            with self.app.prebuilt.lock:
                job = self.app.prebuilt.jobs.get(key)
                if job and job.get("state") in ("running", "cancelling"):
                    job["state"] = "cancelling"
                    job["lastSeen"] = 0
            self._json({"ok": True})
            return
        if path == "/health":
            self._json({
                "ok": True,
                "engine": "sherpa-onnx",
                "model": os.path.basename(self.app.model_dir),
                "sampleRate": self.app.sample_rate,
                "speakers": self.app.num_speakers,
                "loadSeconds": self.app.load_seconds,
                "gptReady": _port_listening(9880)
            })
            return
        if path == "/voices":
            self._json(self.app.voices())
            return
        if path == "/prebuilt/config":
            # 手机远程预合成时直接从电脑读真实参数，不再靠手机本地设置猜音色。
            self._json({
                "ok": True,
                "model": os.path.basename(self.app.model_dir),
                "sampleRate": self.app.sample_rate,
                "speakers": self.app.num_speakers,
                "voices": self.app.voices(),
                "workers": {"default": self.app.prebuilt.default_workers,
                            "max": self.app.prebuilt.max_workers},
                "rate": {"min": 50, "max": 200, "default": 100},
                "gptReady": any(_port_listening(p) for p in GPT_MANBO_PORTS),
                "gptPorts": list(GPT_MANBO_PORTS)
            })
            return
        if path.startswith("/audio/"):
            name = os.path.basename(unquote(path[len("/audio/"):]))
            wav_path = os.path.join(self.app.cache_dir, name)
            if not name.endswith(".wav") or not os.path.exists(wav_path):
                self._json({"error": "音频不存在"}, 404)
                return
            with open(wav_path, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=86400")
            self._cors()
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/prebuilt/list":
            self._json({"ok": True, "books": self.app.prebuilt.list_books()})
            return
        if path == "/prebuilt/status":
            qs = parse_qs(urlparse(self.path).query)
            book_id = (qs.get("bookId") or [""])[0]
            voice = (qs.get("voice") or [""])[0]
            self._json({"ok": True, **self.app.prebuilt.status(book_id, voice)})
            return
        if path == "/prebuilt/audio":
            qs = parse_qs(urlparse(self.path).query)
            book_id = (qs.get("bookId") or [""])[0]
            voice = (qs.get("voice") or [""])[0]
            h = (qs.get("hash") or [""])[0]
            audio_path, mime, fmt = self.app.prebuilt.audio_path(book_id, voice, h)
            if not audio_path:
                self._json({"error": "预合成音频不存在"}, 404)
                return
            with open(audio_path, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("X-Audio-Format", fmt or "bin")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=86400")
            self._cors()
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/prebuilt/manifest-all":
            qs = parse_qs(urlparse(self.path).query)
            book_id = (qs.get("bookId") or [""])[0]
            voice = (qs.get("voice") or [""])[0]
            self._json({"ok": True,
                        "manifest": self.app.prebuilt.merged_manifest(book_id, voice)})
            return
        if path == "/prebuilt/manifest":
            qs = parse_qs(urlparse(self.path).query)
            book_id = (qs.get("bookId") or [""])[0]
            voice = (qs.get("voice") or [""])[0]
            manifest = self.app.prebuilt.load_manifest(book_id, voice)
            if not manifest:
                self._json({"error": "未找到预合成清单"}, 404)
                return
            self._json({"ok": True, "manifest": manifest})
            return
        if path == "/pc-info":
            self._json({"ok": True, "addresses": self._local_ips(), "port": 8766})
            return
        if path == "/app-version":
            apk = _apk_path()
            version_code = 0
            version_name = ""
            gradle = None
            if apk:
                # 从 android/app/build.gradle 读取版本，避免维护独立版本号。
                # 源码 build.gradle 在项目根 android/app/，部署目录里不存在；
                # 从 HERE 逐级向上找，覆盖 dist/windows/tts 与 tts/ 两种运行位置。
                base = HERE
                for _ in range(5):
                    g = os.path.join(base, "android", "app", "build.gradle")
                    if os.path.isfile(g):
                        gradle = g
                        break
                    g2 = os.path.join(base, "app", "build.gradle")
                    if os.path.isfile(g2):
                        gradle = g2
                        break
                    base = os.path.dirname(base)
            if gradle:
                try:
                    with open(gradle, "r", encoding="utf-8", errors="ignore") as f:
                        text = f.read()
                    import re
                    m = re.search(r"versionCode\s+(\d+)", text)
                    if m: version_code = int(m.group(1))
                    m = re.search(r'versionName\s+"([^"]+)"', text)
                    if m: version_name = m.group(1)
                except Exception:
                    pass
            self._json({"ok": bool(apk), "versionCode": version_code,
                        "versionName": version_name,
                        "size": os.path.getsize(apk) if apk else 0})
            return
        if path == "/app.apk":
            apk = _apk_path()
            if not apk:
                self._json({"error": "未找到 APK，请先在电脑上导出"}, 404)
                return
            try:
                with open(apk, "rb") as f:
                    data = f.read()
            except Exception as e:
                self._json({"error": "读取 APK 失败：" + str(e)}, 500)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.android.package-archive")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Content-Disposition", 'attachment; filename="Reader.apk"')
            self.send_header("Cache-Control", "no-store")
            self._cors()
            self.end_headers()
            self.wfile.write(data)
            return
        if path.startswith("/api/"):
            self._proxy_sync("GET")
            return
        self._json({"error": "未找到"}, 404)

    def do_POST(self):
        path = urlparse(self.path).path
        length = int(self.headers.get("Content-Length", "0"))
        if path == "/prebuilt/start":
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                result = self.app.prebuilt.start(payload)
                self._json({"ok": True, **result})
            except Exception as e:
                log("预合成启动失败: " + traceback.format_exc(), "ERR")
                self._json({"error": str(e)}, 400)
            return
        if path == "/prebuilt/delete":
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            except Exception:
                payload = {}
            book_id = str(payload.get("bookId") or self.headers.get("X-Book-Id", ""))
            voice = str(payload.get("voice") or self.headers.get("X-Voice", "") or "")
            if not book_id:
                self._json({"error": "缺少 bookId"}, 400)
                return
            result = self.app.prebuilt.delete_book(book_id, voice)
            self._json({"ok": True, **result})
            return
        if path == "/prebuilt/cancel":
            # 停止当前预合成任务。POST 用 header / JSON，GET 用 query，
            # 便于页面关闭时用 sendBeacon 或 img.src 可靠发出。
            qs = parse_qs(urlparse(self.path).query)
            book_id = self.headers.get("X-Book-Id", "") or (qs.get("bookId") or [""])[0]
            voice = self.headers.get("X-Voice", "") or (qs.get("voice") or [""])[0]
            if length:
                try:
                    payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                    book_id = payload.get("bookId", book_id)
                    voice = payload.get("voice", voice)
                except Exception:
                    pass
            key = self.app.prebuilt.status_key(str(book_id), str(voice))
            with self.app.prebuilt.lock:
                job = self.app.prebuilt.jobs.get(key)
                if job and job.get("state") in ("running", "cancelling"):
                    job["state"] = "cancelling"
                    job["lastSeen"] = 0  # 触发看门狗立即停，不必等当前句合成完
            self._json({"ok": True})
            return
        if path.startswith("/api/"):
            self._proxy_sync("POST", self.rfile.read(length) if length else None)
            return
        if path != "/tts":
            self._json({"error": "未找到"}, 404)
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            wav_name, data, duration, mime = self.app.synth(
                payload.get("text", ""),
                payload.get("voice", ""),
                payload.get("rate", 100)
            )
            host = self.headers.get("Host", "%s:8766" % self.bind_host)
            # 非 wav（如 GPT-SoVITS 返回 mp3）只用 data URL，按真实 MIME 播放
            audio_url = "http://%s/audio/%s" % (host, wav_name) if mime == "audio/wav" else ""
            self._json({
                "ok": True,
                "audioUrl": audio_url,
                "audio": base64.b64encode(data).decode("ascii"),
                "mime": mime,
                "format": "mp3" if mime == "audio/mpeg" else "wav",
                "duration": duration
            })
        except Exception as e:
            log("合成失败: " + traceback.format_exc(), "ERR")
            self._json({"error": str(e)}, 400)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--host", default="0.0.0.0")
    args = parser.parse_args()

    cache_dir = os.path.join(HERE, "cache")
    log("服务启动中 python=%s 模型=%s 端口=%d" % (sys.executable, args.model, args.port))
    if not os.path.exists(os.path.join(args.model, "model.onnx")):
        log("模型文件不存在: " + os.path.join(args.model, "model.onnx"), "ERR")
    try:
        app = TtsApp(args.model, cache_dir)
    except Exception:
        log("模型加载失败:\n" + traceback.format_exc(), "ERR")
        raise
    # 整本书预合成：音频落在 cache/prebuilt，供桌面与安卓端直接播放
    app.prebuilt = PrebuiltManager(app, os.path.join(cache_dir, "prebuilt"))
    Handler.app = app
    Handler.bind_host = args.host
    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except Exception:
        log("端口绑定失败:\n" + traceback.format_exc(), "ERR")
        raise
    log("AI TTS 就绪 http://%s:%d  speakers=%d sampleRate=%d 加载耗时=%ss" %
        (args.host, args.port, app.num_speakers, app.sample_rate, app.load_seconds))
    # 双击 exe 时会自动拉起本服务；由本服务再拉起 GPT-SoVITS，整条链无需用户手动操作
    ensure_gpt_sovits()
    # 后台预热 GPT-SoVITS：模型首次加载约 20 秒，放到软件启动阶段完成，
    # 用户第一次点朗读时模型已就绪，不会撞上加载等待。
    threading.Thread(target=_warmup_gpt, name="gpt-warmup", daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
