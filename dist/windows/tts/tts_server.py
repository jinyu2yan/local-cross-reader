#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地 AI 自然语音服务（基于 GPT-SoVITS 角色音色）
- 完全离线运行，不访问外网
- GET  /health          健康检查
- GET  /live/status     实时朗读合成看板（队列/当前句/请求状态），供前端看门狗与管理器
- POST /live/queue      前端上报朗读队列快照 {queue:[text...]}
- GET  /prebuilt/jobs   预合成任务列表，供「服务管理界面」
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
import concurrent.futures
import hashlib
import itertools
import json
import os
import random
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

import soundfile as sf
import sherpa_onnx

HERE = os.path.dirname(os.path.abspath(__file__))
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
        if os.path.isfile(os.path.join(cur, "模型下载", "任务清单.json")):
            break
    return None


def _port_listening(port, timeout=0.3):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


_gpt_launch_lock = threading.Lock()
_gpt_launch_at = {}      # port -> 上次拉起时间：并发合成线程不能各自启动一遍 launch_api
_gpt_loading_until = {}  # port -> 预计加载完成时间，供 /health 给前端显示「正在加载语音引擎」
_gpt_last_used = {}      # port -> 最后一次真正用到该音色的时间，供空闲回收
_gpt_pid_owner = {}      # 由本服务拉起的 PID -> port；只回收自己起的进程，绝不误杀用户手动启动的

GPT_IDLE_SECONDS = 600   # 空闲 10 分钟释放 GPT 音色进程（数 GB 显存），下次用到会自动重新拉起

# 关窗后的延迟关闭：8765 文件服务随窗口立即停；8766 + GPT 等宽限期到再关。
# 期间 8765 回来（更新重启）就取消，避免重启后重新加载模型等半天。
CLIENT_GRACE_SECONDS = int(os.environ.get("READER_TTS_GRACE_SECONDS", "600") or 600)
MAIN_SERVICE_PORT = int(os.environ.get("READER_MAIN_PORT", "8765") or 8765)
_client_was_up = False       # 是否见过 8765 在线；独立启动的语音服务从未见过则一直常驻
_client_gone_since = 0.0

# 显存回收策略：决定权在服务手上，写进配置文件后与客户端是否在线无关。
GPT_POLICY_FILE = os.path.join(HERE, "gpt_policy.json")
_gpt_policy_lock = threading.Lock()
GPT_AUTO_RELEASE = True  # 默认空闲自动释放；实际值由 load_gpt_policy() 从文件读入


def load_gpt_policy():
    """启动时从配置文件读入显存策略；文件不存在/损坏则保持默认。"""
    global GPT_AUTO_RELEASE
    try:
        with open(GPT_POLICY_FILE, "r", encoding="utf-8") as f:
            GPT_AUTO_RELEASE = bool(json.load(f).get("autoRelease", True))
    except Exception:
        GPT_AUTO_RELEASE = True
    return GPT_AUTO_RELEASE


def save_gpt_policy(auto_release):
    """同时改内存值（回收线程读它，当场生效）和配置文件（重启后仍记得）。"""
    global GPT_AUTO_RELEASE
    auto_release = bool(auto_release)
    with _gpt_policy_lock:
        GPT_AUTO_RELEASE = auto_release
        tmp = GPT_POLICY_FILE + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"autoRelease": auto_release}, f, ensure_ascii=False)
            os.replace(tmp, GPT_POLICY_FILE)
        except Exception:
            try:
                os.remove(tmp)
            except Exception:
                pass
    return auto_release


def gpt_touch(port):
    """每次真正用到某 GPT 音色时调用，刷新空闲计时。"""
    _gpt_last_used[int(port or 9880)] = time.time()


def _port_pids(port):
    """查监听某端口的 PID 集合（Windows netstat；失败返回空）。"""
    pids = set()
    try:
        out = subprocess.run(["netstat", "-ano", "-p", "tcp"], capture_output=True,
                             text=True, errors="ignore", timeout=5,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
        needle = ":%d" % int(port)
        for line in out.splitlines():
            if needle not in line or "LISTENING" not in line.upper():
                continue
            parts = line.split()
            if parts and parts[-1].isdigit():
                pids.add(int(parts[-1]))
    except Exception:
        pass
    return pids


def gpt_release(port=None, force=False):
    """停掉 GPT-SoVITS 推理进程，释放显存。

    只停两类：本服务亲自拉起并记录在案的 PID；或 force 时用端口反查到的 PID。
    绝不按进程名批量杀，避免误杀用户自己开的 Python/GPT 进程。
    返回被停掉的 PID 列表。
    """
    global _gpt_pid_owner
    targets = set()
    with _gpt_launch_lock:
        if port is None:
            targets.update(_gpt_pid_owner.keys())
            ports = set(_gpt_pid_owner.values()) | set(GPT_MANBO_PORTS) | set(V4_PORTS)
        else:
            port = int(port)
            ports = {port}
            targets.update(p for p, pp in _gpt_pid_owner.items() if pp == port)
        # force/管理器全释放：端口反查兜底，覆盖并非本服务拉起但确在占端口的进程
        if force:
            for pp in ports:
                targets.update(_port_pids(pp))
        if not targets:
            return []
        stopped = []
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        for pid in list(targets):
            try:
                # /T 连子进程一起停：launch_api 会派生真正吃显存的 api.py
                subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                               capture_output=True, timeout=8, creationflags=flags)
                stopped.append(pid)
            except Exception:
                pass
            owned_port = _gpt_pid_owner.pop(pid, None)
            if owned_port is not None:
                _gpt_launch_at.pop(owned_port, None)
        for pp in ports:
            _gpt_loading_until.pop(pp, None)
        log("已释放 GPT 进程，显存回收: PIDs=%s" % stopped)
        return stopped


V4_MAX_RESIDENT = 4    # v2pp 微调模型实测约 4G/套，24G 卡的兜底驻留上限；实际由空闲显存决定
V4_NEED_MB = 5500      # 再装一套 v2pp 所需最低空闲显存（实测权重约 4G，留余量）
_gpt_trim_lock = threading.Lock()  # 并发合成线程可能同时切音色，淘汰决策要串行


def _gpu_free_mb():
    """当前显卡空闲显存 MB；读不到返回 -1，此时退回按数量策略。"""
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=5)
        return int(out.decode("utf-8", "ignore").strip().splitlines()[0].strip())
    except Exception:
        return -1


def _trim_v4_for(target_port):
    """给目标微调端口腾位置：显存够就保留其它音色，只有真装不下才淘汰最久未用的。

    判据只看真实空闲显存，不再用「驻留套数 >= N」这种与显存无关的条件——
    v2pp 微调实测约 4G/套，旧代码却在还剩 14G 空闲时就因为已驻留 2 套强行
    淘汰一套，导致切回偶尔用的音色（如喵梦）总要多等 20~90 秒重新加载。
    """
    if target_port not in V4_PORTS or _port_listening(target_port):
        return  # 非微调音色，或目标已就绪：什么都不用释放
    with _gpt_trim_lock:
        if _port_listening(target_port):
            return  # 等锁期间已被别的线程拉起
        others = [p for p in V4_PORTS if p != target_port and _port_listening(p)]
        free = _gpu_free_mb()
        while others:
            need_evict = False
            if free >= 0 and free < V4_NEED_MB:
                need_evict = True  # 真实空闲装不下目标音色
            elif free < 0 and len(others) >= V4_MAX_RESIDENT:
                need_evict = True  # 探测不到显存时按套数兜底，避免无限驻留
            if not need_evict:
                break
            victim = min(others, key=lambda p: _gpt_last_used.get(p, 0))
            log("微调音色 %d 需要显存，释放最久未用的端口 %d（当前空闲 %d MB）" %
                (target_port, victim, free), "INFO")
            gpt_release(port=victim, force=True)
            others.remove(victim)
            if free >= 0:
                free += 4000  # 一套约 4G，粗估避免循环里反复查 nvidia-smi


def gpt_idle_reaper_loop():
    """后台守护：超过 GPT_IDLE_SECONDS 没用到、且没有在跑的预合成任务时释放进程。"""
    while True:
        time.sleep(30)
        try:
            if not GPT_AUTO_RELEASE:
                continue  # 用户明确要求音色常驻，不做任何空闲回收
            prebuilt = getattr(Handler.app, "prebuilt", None) if getattr(Handler, "app", None) else None
            # 有任务在跑/排队就别回收，正在用的音色被停会直接合成失败
            if prebuilt:
                with prebuilt.lock:
                    busy = any(j.get("state") in ("running", "queued", "cancelling")
                               for j in prebuilt.jobs.values())
                if busy:
                    continue
            now = time.time()
            for port in list(_gpt_last_used):
                if now - _gpt_last_used.get(port, 0) < GPT_IDLE_SECONDS:
                    continue
                if not _port_listening(port):
                    continue
                gpt_release(port)
        except Exception:
            pass


def note_client_close():
    """关窗请求：8765 已停时进入延迟关闭；返回 True 表示已接手（不立即释放）。"""
    global _client_was_up, _client_gone_since
    if _port_listening(MAIN_SERVICE_PORT, timeout=0.3):
        return False  # 8765 还在 = 管理器手动点「释放显存」，照旧立即释放
    _client_was_up = True
    if not _client_gone_since:
        _client_gone_since = time.time()
        log("主程序已关闭，%d 秒后关闭语音服务；期间重开主程序会取消" % CLIENT_GRACE_SECONDS)
    return True


def client_exit_watchdog_loop(server):
    """盯 8765：关窗后等宽限期再关语音服务；期间 8765 回来（更新重启）就取消。"""
    global _client_was_up, _client_gone_since
    while True:
        time.sleep(2)
        try:
            if _port_listening(MAIN_SERVICE_PORT, timeout=0.3):
                _client_was_up = True
                _client_gone_since = 0.0
                continue
            if not _client_was_up:
                continue  # 独立启动的语音服务：主程序从未在线，保持常驻
            now = time.time()
            if not _client_gone_since:
                _client_gone_since = now
                log("主程序已关闭，%d 秒后关闭语音服务；期间重开主程序会取消" % CLIENT_GRACE_SECONDS)
                continue
            if now - _client_gone_since < CLIENT_GRACE_SECONDS:
                continue
            # 还有任务在跑就先别关，避免打断预合成/实时合成
            prebuilt = getattr(Handler.app, "prebuilt", None) if getattr(Handler, "app", None) else None
            if prebuilt:
                with prebuilt.lock:
                    if any(j.get("state") in ("running", "queued", "cancelling")
                           for j in prebuilt.jobs.values()):
                        continue
            live = getattr(Handler.app, "live", None) if getattr(Handler, "app", None) else None
            if live and live.get("state") in ("synthesizing", "queued"):
                continue
            log("宽限期到，释放 GPT 并关闭语音服务")
            try:
                gpt_release(force=True)
            except Exception:
                pass
            server.shutdown()
            return
        except Exception:
            pass


def ensure_gpt_sovits(wait_seconds=0, port=9880):
    """按需启动：只有真的用到某个 GPT 音色时，才加载它对应的那套模型。

    不再在软件启动时预热全部底座：v2 与 v4 各占数 GB 显存，不用却一直挂着很浪费。
    同一端口 60 秒内只允许拉起一次，否则并发合成线程会把显存挤爆。
    """
    port = int(port or 9880)
    gpt_touch(port)  # 用到即刷新空闲计时，空闲回收据此判断
    if _port_listening(port):
        return True
    global _gpt_launch_at
    with _gpt_launch_lock:
        now = time.time()
        if now - _gpt_launch_at.get(port, 0) >= 60:
            _gpt_launch_at[port] = now
            _gpt_loading_until[port] = now + 180
            _launch_gpt_locked(port)
    if wait_seconds > 0:
        deadline = time.time() + wait_seconds
        while time.time() < deadline:
            if _port_listening(port):
                _gpt_loading_until[port] = 0
                return True
            time.sleep(1)
    ready = _port_listening(port)
    if ready:
        _gpt_loading_until[port] = 0
    return ready


def gpt_loading():
    """任一被请求端口仍在加载模型。"""
    now = time.time()
    return any(now < until for until in _gpt_loading_until.values())


def gpt_loading_info():
    """正在加载的端口反查到音色，区分「专属音色加载」和「通用引擎加载」。

    微调音色各走独立端口（GPT_VOICES 第 6 项），能报出具体音色名；
    公共池端口（GPT_MANBO_PORTS）加载的是通用底座，只能报「引擎加载」。
    """
    now = time.time()
    ports = {p for p, until in _gpt_loading_until.items() if now < until}
    voices = []
    dedicated = set()
    for vid, cfg in GPT_VOICE_MAP.items():
        if len(cfg) > 5 and cfg[5]:
            port = int(cfg[5])
            dedicated.add(port)
            if port in ports:
                voices.append({'id': vid, 'name': cfg[1], 'port': port})
    engine = any(p in GPT_MANBO_PORTS or p not in dedicated for p in ports)
    return {'voices': voices, 'engine': engine, 'any': bool(ports)}


def _launch_gpt_locked(port):
    """真正启动 launch_api --port（调用方已持锁）。"""
    pkg = _find_gpt_package()
    if not pkg:
        log("未找到 GPT-SoVITS 整合包，%d 不会启动" % port, "WARN")
        return False
    # 用 pythonw.exe（GUI 子系统）启动整条推理链：不会创建控制台/conhost，
    # 这样即便某些第三方库漏了 CREATE_NO_WINDOW 也不会闪出命令行黑框。
    py = os.path.join(pkg, "runtime", "pythonw.exe")
    if not os.path.isfile(py):
        py = os.path.join(pkg, "runtime", "python.exe")
    launcher = os.path.join(pkg, "launch_api.py")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
    try:
        proc = subprocess.Popen(
            [py, "-I", launcher, "--port", str(port)], cwd=pkg, creationflags=flags,
            startupinfo=hidden_startupinfo(),
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, close_fds=True,
        )
        # 记下我们亲自拉起的 supervisor PID；释放时只停这些，绝不误杀用户自启的进程。
        _gpt_pid_owner[int(proc.pid)] = int(port)
        log("按需拉起 GPT-SoVITS 端口 %d（模型加载约需 20 秒，supervisor PID=%d）" % (port, proc.pid))
        return True
    except Exception:
        log("按需拉起 GPT-SoVITS %d 失败:\n" % port + traceback.format_exc(), "ERR")
        return False


def log(msg, level="INFO"):
    """写文件日志：pythonw 无控制台，启动失败也要能看到原因。超过 8 MB 自动截断保留尾部。"""
    line = "[%s][%s] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), level, msg)
    try:
        # 日志无限追加会堆到几十 MB，每次写前检查一次大小，超了保留最后 4 MB
        try:
            if os.path.getsize(LOG_FILE) > 8 * 1024 * 1024:
                with open(LOG_FILE, "rb") as f:
                    f.seek(-4 * 1024 * 1024, os.SEEK_END)
                    tail = f.read()
                with open(LOG_FILE, "wb") as f:
                    f.write(tail)
        except (OSError, ValueError):
            pass
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass
    try:
        print(line, end="", flush=True)
    except Exception:
        pass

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
# 当前 8 个 GPT 音色：大肥鱼 / 曼波 / 云希 / 巫师财经 / 诗歌剧 / 高松灯 / 千早爱音 / 丰川祥子（白祥）。
# 云希风为「本地近似版」：只用开源参考音频克隆相近声线，不冒充微软/剪映官方原声。
# 依据：公开中文配音教程与 B 站/YouTube 配音插件说明都反复提到云希是解说类视频常见男声。
# 巫师财经音色来自用户提供的同名参考音频与配套文本，本地零样本克隆，不联网。
# 诗歌剧 / 高松灯 / 千早爱音是 v4 LoRA 微调模型（权重头 04），各走独立端口；
# 丰川祥子（白祥）、三角初华是用户提供的 v2ProPlus 微调模型（权重头 06），各走独立 9886 / 9887 端口。
# 元组第 6 项为专属推理端口：None=轮询 v2 进程；整数=固定路由到该端口。
GPT_VOICES = [
    # id, 显示名, 参考音频(相对整合包根目录), 参考文本, 参考语言, 专属端口
    ("gpt_dafeiyu",       "大肥鱼·甜美女声",     "refs/cn_dafeiyu.wav",     "什么嘛，这么简单的事情，你居然专门跑来问我。", "zh", None),
    ("gpt_cn_manbo",      "曼波·中文口播",       "refs/cn_manbo.wav",        "终于吃到北京烤鸭的兄弟们", "zh", None),
    ("gpt_bili_yunxi",    "B站·云希风解说男声",   "refs/cn_male_steady.wav",  "安徽六岁女童被伤案告破女童母亲及同居男子被拘", "zh", None),
    ("gpt_wushi",         "巫师财经·解说男声",   "refs/cn_wushi.wav",        "很多脏事儿，在东南亚，执法者是会亲自下场参与这门生意的，这为后面他的布局买下了伏笔。", "zh", None),
    ("gpt_qihai",         "七海·中文女声", "refs/voices/gpt_qihai/ref_01.wav", "哦，哎，我今天用这个身体乳好香啊，我，我前几天用的是我之前买的那个试用装，给我涂得晕车了。", "zh", None),
    ("gpt_xingtong",      "星瞳·中文女声", "refs/voices/gpt_xingtong/ref_01.wav", "就是我很害怕别人触碰我的，尤其是脚什么的，我还没有做过足浴呢，虽然说我在这里打工。", "zh", None),
    ("gpt_shijuju",       "诗歌剧·v4微调模型",   "refs/cn_shijuju.wav",      "有些人见了面也不知该说些什么。", "zh", 9883),
    ("gpt_xiangzi",       "丰川祥子（白祥）·v2ProPlus", "refs/cn_xiangzi.wav", "あなたと空を見上げるのは、いつも夏でしたわね。", "ja", 9886),
    ("gpt_uhika",         "三角初华·v2ProPlus", "refs/cn_uhika.wav", "ういかは、ひとりで食べるには少し多めのお菓子をつかんで。", "ja", 9887),
    ("gpt_ano_v2pp", "千早爱音·v2pp微调", "refs/gpt_ano_v2pp/ref_01.wav", "だから朝の時間を大切にして、１日をもっと充実させるんだ！どう、いいと思わない？", "ja", 9889),
    ("gpt_kuro_xiangzi", "丰川祥子（黑祥）·v2pp微调", "refs/gpt_kuro_xiangzi/ref_01.wav", "今後は発言にプロとしての自覚をお持ちになって", "ja", 9894),
    ("gpt_mortis", "墨提斯·v2pp微调", "refs/gpt_mortis/ref_01.wav", "なんで？解散なんて話になってなかったじゃない、どうしてそうなるの？", "ja", 9899),
    ("gpt_mutsumi", "若叶睦·v2pp微调", "refs/gpt_mutsumi/ref_01.wav", "そよたちのライブの日なら会えると思う", "ja", 9895),
    ("gpt_nina", "井芹仁菜·v2pp微调", "refs/gpt_nina/ref_01.wav", "ただし、お酒を控えること、次のライブまでビールは1日1本までとします", "ja", 9893),
    ("gpt_nyamu_angry", "喵梦（哈气）·v2pp微调", "refs/gpt_nyamu_angry/ref_01.wav", "みんなあべむじかのライブを楽しみに一生懸命働いたり、お小遣いためて来てくれてんのに、裏切る気？", "ja", 9898),
    ("gpt_nyamu_cute", "喵梦（乖猫）·v2pp微调", "refs/gpt_nyamu_cute/ref_01.wav", "そんなおびえないでよ。あたし、ムーコと仲良くなりたいんだ", "ja", 9897),
    ("gpt_ran", "要乐奈·v2pp微调", "refs/gpt_ran/ref_01.wav", "りっきーも、わたしも。欲しいもの、一緒だから", "ja", 9890),
    ("gpt_soyo", "长崎素世·v2pp微调", "refs/gpt_soyo/ref_01.wav", "なんていうか、いつもむき出しでしょう？祥ちゃんは、燈ちゃんの叫びだって言ってたけど……", "ja", 9892),
    ("gpt_soyo_clip", "长崎素世（夹）·v2pp微调", "refs/gpt_soyo_clip/ref_01.wav", "えっと……部屋、間違えてない？この時間は私たちが予約してたと思うんだけど……", "ja", 9891),
    ("gpt_tomori_v2pp", "高松灯·v2pp微调", "refs/gpt_tomori_v2pp/ref_01.wav", "今日は……楽奈ちゃんが、来てくれました。……それから、そよちゃんとお喋り、しました", "ja", 9888),
    ("gpt_umiri", "八幡海铃·v2pp微调", "refs/gpt_umiri/ref_01.wav", "世界観という意味では、若葉さんが独自のアプローチでの表現に、成功しているのではないでしょうか", "ja", 9896),
    ("gpt_rupa", "Rupa·V2.5微调", "refs/gpt_rupa/ref_01.wav", "このメロディーラインはともちゃんのいいところだと思うから", "ja", 9900),
    ("gpt_tomo", "海老冢智·V2.5微调", "refs/gpt_tomo/ref_01.wav", "ボカロでメロディ作ると無駄に歌が難しくなるのよね。", "ja", 9901),
    ("gpt_mmk", "河源沐桃香·V2微调", "refs/gpt_mmk/ref_01.wav", "今のダイダスはまがい者です。私たちこそが正しいから応援してくださいって。", "ja", 9902),
    ("gpt_486", "安和昴(486)·V2.5微调", "refs/gpt_486/ref_01.wav", "私はキムチ豚丼にキムチセットを追加してキムチを上乗せ", "ja", 9903),
    ("gpt_hina", "日奈·微调(句号断句)", "refs/gpt_hina/ref_01.wav", "久しぶり。別にそこまで有名じゃないよ。", "ja", 9904),
]
GPT_VOICE_MAP = {v[0]: v for v in GPT_VOICES}


_gpt_port_scan = {"at": 0.0, "set": set(), "lock": threading.Lock()}


def _gpt_listening_set(ttl=0.8):
    """并发扫描全部 GPT 端口，返回在监听的集合。

    本机逐个 socket 探测固定耗 ~0.3s，串行扫 17 个端口要 5 秒，
    会把 /health 拖到超时、8765 聚合接口误判成「引擎空闲」。并发扫一次只要 0.3s，
    并缓存 0.8s 避免管理器 2s 轮询反复扫。只读，不触发任何加载。
    """
    now = time.time()
    with _gpt_port_scan["lock"]:
        if now - _gpt_port_scan["at"] <= ttl:
            return set(_gpt_port_scan["set"])
        ports = tuple(dict.fromkeys(list(GPT_MANBO_PORTS) +
                                    [v[5] for v in GPT_VOICES if len(v) > 5 and v[5]]))
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(24, len(ports) or 1)) as ex:
            found = ex.map(lambda p: (p, _port_listening(p, timeout=0.25)), ports)
            listening = {p for p, ok in found if ok}
        _gpt_port_scan["at"] = time.time()
        _gpt_port_scan["set"] = listening
        return set(listening)


def _gpt_voice_ready_map(listening=None):
    """按音色给出模型是否已就绪（专属端口在监听）。只读，不触发加载。"""
    if listening is None:
        listening = _gpt_listening_set()
    return {vid: int(cfg[5]) in listening
            for vid, cfg in GPT_VOICE_MAP.items() if len(cfg) > 5 and cfg[5]}


def _gpt_health_state():
    """/health 与 /prebuilt/config 共用的 GPT 状态，一次扫描算齐。"""
    listening = _gpt_listening_set()
    ports = tuple(dict.fromkeys(list(GPT_MANBO_PORTS) +
                                [v[5] for v in GPT_VOICES if len(v) > 5 and v[5]]))
    loading = gpt_loading_info()
    return {
        "gptReady": any(p in listening for p in GPT_MANBO_PORTS),
        "gptV4Ready": any(v[5] in listening for v in GPT_VOICES if len(v) > 5 and v[5]),
        "gptVoiceReady": _gpt_voice_ready_map(listening),
        "gptPortsReady": {str(p): p in listening for p in ports},
        "gptVoicePorts": {vid: int(cfg[5]) for vid, cfg in GPT_VOICE_MAP.items()
                          if len(cfg) > 5 and cfg[5]},
        "gptVoiceNames": {vid: cfg[1] for vid, cfg in GPT_VOICE_MAP.items()
                          if len(cfg) > 1},
        "gptLoading": loading['any'],
        # 区分「哪个专属音色在加载」与「通用引擎在加载」，前端据此给正确文案
        "gptLoadingVoices": loading['voices'],
        "gptLoadingEngine": loading['engine'],
    }
# 全部 v4 专属端口：物理显存一次只装得下 1 套（约 9G），换音色时互斥释放。
V4_PORTS = tuple(sorted({v[5] for v in GPT_VOICES if len(v) > 5 and v[5]}))
def gpt_port_for_voice(voice):
    cfg = GPT_VOICE_MAP.get(str(voice))
    if cfg and len(cfg) > 5 and cfg[5]:
        return int(cfg[5])
    return GPT_MANBO_PORTS[0] if GPT_MANBO_PORTS else 9880
GPT_MANBO_ID = "gpt_cn_manbo"


def _gpt_ref_pool(voice_id):
    """从整合包 refs/voices/<音色id>/manifest.json 取参考音频候选。
    每条候选自带 prompt/lang，必须与对应 wav 成套使用，否则会串音。
    返回 [(wav绝对路径, prompt, lang), ...]；清单缺失/损坏时返回空列表由调用方回退旧配置。
    """
    pkg = _find_gpt_package()
    if not pkg:
        return []
    folder = os.path.join(pkg, "refs", "voices", str(voice_id))
    mpath = os.path.join(folder, "manifest.json")
    if not os.path.exists(mpath):
        return []
    try:
        with open(mpath, "r", encoding="utf-8") as f:
            data = json.load(f)
        pool = []
        for item in data.get("refs", []):
            fname = str(item.get("file") or "").strip()
            if not fname or os.path.basename(fname) != fname:
                continue
            wav = os.path.join(folder, fname)
            if not os.path.exists(wav):
                continue
            prompt = str(item.get("prompt") or "").strip()
            lang = str(item.get("lang") or "zh").strip() or "zh"
            if not prompt:
                continue
            pool.append((wav, prompt, lang))
        return pool
    except Exception as e:
        log("读取音色 %s 参考音频清单失败: %s" % (voice_id, e), "WARN")
        return []


def pick_gpt_ref(voice_cfg):
    """给一次合成挑参考音频：清单里多条时随机一条，只有一条时就是它（与旧行为一致）。
    返回 (ref路径, prompt, lang)。清单没有可用条目时回退到 GPT_VOICES 内置的那一条。
    """
    vid, _vname, ref_rel, prompt, lang = voice_cfg[:5]
    pool = _gpt_ref_pool(vid)
    return random.choice(pool) if pool else (ref_rel, prompt, lang)


def realtime_source(payload):
    """旧客户端可能把一小段的音频标成整段，只允许注释和空白差异。"""
    spoken = (payload.get("text") or "").strip()
    raw = (payload.get("prebuiltText") or "").strip()
    clean = re.sub(r"[①-⑳⑴-⒇❶-❿]", "", raw)
    clean = re.sub(r"[\[【〔]\s*注\s*[0-9]{1,3}\s*[\]】〕]", "", clean)
    clean = re.sub(r"(?<=[一-鿿，。！？；：、”’》）】])(?:\[[0-9]{1,3}\]|〔[0-9]{1,3}〕)", "", clean)
    return raw if clean.split() == spoken.split() else spoken


def gpt_input(text):
    """本机 api.py 按换行推理。长中文优先在接近中间的标点处切开。"""
    def split_line(line):
        if len(line) <= 50 or not re.search(r"[一-鿿]", line):
            return [line]
        mid = len(line) // 2
        breaks = [m.end() for m in re.finditer(r'[。！？；，：、,;!?]+[”’」』）》]*', line)
                  if len(line) // 3 <= m.end() <= len(line) * 2 // 3]
        pos = min(breaks, key=lambda n: abs(n - mid), default=mid)
        return split_line(line[:pos]) + split_line(line[pos:])
    return "\n".join(part for line in text.split("\n") for part in split_line(line))


class TtsApp:
    @staticmethod
    def _looks_wav(data):
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"

    def __init__(self, cache_dir):
        self.cache_dir = cache_dir
        self.aishell_lock = threading.Lock()
        self.aishell_model = None
        os.makedirs(cache_dir, exist_ok=True)
        # 实时朗读散装 wav 缓存上限：超过就按最旧优先删，防止几天堆到几个 GB。
        # prebuilt/ 子目录是用户的预合成成果，绝对不碰。
        self._cache_max_bytes = 1.5 * 1024 * 1024 * 1024
        self._cache_last_prune = 0.0

    def prune_audio_cache(self, force=False):
        """散装 wav 超过上限时删最旧的，保留最近使用的。低频调用（每 5 分钟一次）。"""
        now = time.time()
        if not force and now - self._cache_last_prune < 300:
            return
        self._cache_last_prune = now
        try:
            # 只扫根目录散装 wav；prebuilt 是有用成果，跳过
            items = []
            total = 0
            for name in os.listdir(self.cache_dir):
                p = os.path.join(self.cache_dir, name)
                if not os.path.isfile(p) or not name.lower().endswith(".wav"):
                    continue
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                total += st.st_size
                items.append((st.st_mtime, st.st_size, p))
            if total <= self._cache_max_bytes:
                return
            # 最旧优先删，降到上限的 70% 就停（留余量避免每次合成都触发）
            target = self._cache_max_bytes * 0.7
            items.sort()
            removed = 0
            freed = 0
            for mtime, size, p in items:
                if total - freed <= target:
                    break
                try:
                    os.remove(p)
                    freed += size
                    removed += 1
                except OSError:
                    pass
            if removed:
                log("实时音频缓存超限，清理 %d 个旧文件释放 %.1f MB" %
                    (removed, freed / (1024 * 1024)))
        except Exception as e:
            log("清理音频缓存失败: %s" % e, "WARN")

    def aishell_dir(self):
        from pathlib import Path
        for base in Path(HERE).parents:
            if (base / "模型下载" / "任务清单.json").is_file():
                folder = base / "ai-voice" / "vits-zh-aishell3"
                if all((folder / name).is_file() for name in
                       ("vits-aishell3.onnx", "tokens.txt", "lexicon.txt",
                        "phone.fst", "date.fst", "number.fst")):
                    return folder
                break
        return None

    def voices(self):
        result = []
        if self.aishell_dir():
            result.extend({"id": "aishell_%d" % i, "name": "普通话 · %03d" % (i+1)}
                          for i in range(174))
        pkg = _find_gpt_package()
        if pkg:
            for cfg in GPT_VOICES:
                if _gpt_ref_pool(cfg[0]) or os.path.isfile(os.path.join(pkg, cfg[2])):
                    result.append({"id": cfg[0], "name": cfg[1] + "（本地模型）"})
        return result

    def _aishell(self, text, voice, rate, fresh):
        import io
        from pathlib import Path
        folder = self.aishell_dir()
        if not folder:
            raise ValueError("请先在朗读设置中安装普通话多音色包，或选择系统语音")
        sid = int(voice.split("_")[1])
        if not 0 <= sid < 174:
            raise ValueError("音色编号超出范围")
        speed = max(0.5, min(2.0, float(rate or 100) / 100))
        key = hashlib.sha256(f"{voice}|{speed}|{text}".encode()).hexdigest()
        path = Path(self.cache_dir) / ("aishell_" + key + ".wav")
        with self.aishell_lock:
            if not fresh and path.is_file():
                data = path.read_bytes()
            else:
                if self.aishell_model is None:
                    # sherpa 的 FST 加载器在 Windows 下需要不含中文的相对路径。
                    d = Path(os.path.relpath(folder))
                    vits = sherpa_onnx.OfflineTtsVitsModelConfig(
                        model=str(d/"vits-aishell3.onnx"), tokens=str(d/"tokens.txt"),
                        lexicon=str(d/"lexicon.txt"))
                    config = sherpa_onnx.OfflineTtsConfig(
                        model=sherpa_onnx.OfflineTtsModelConfig(vits=vits, num_threads=3),
                        rule_fsts=",".join(str(d/f) for f in ("phone.fst","date.fst","number.fst")))
                    if not config.validate():
                        raise RuntimeError("普通话模型文件不完整，请重新安装")
                    self.aishell_model = sherpa_onnx.OfflineTts(config)
                audio = self.aishell_model.generate(text, sid=sid, speed=speed)
                if not len(audio.samples):
                    raise ValueError("没有可朗读的内容")
                buf = io.BytesIO()
                sf.write(buf, audio.samples, audio.sample_rate, format="WAV", subtype="PCM_16")
                data = buf.getvalue()
                temp = path.with_suffix(".tmp")
                temp.write_bytes(data)
                os.replace(temp, path)
        return path.name, data, sf.info(io.BytesIO(data)).duration, "audio/wav"

    def synth(self, text, voice, rate, fresh=False):
        text = (text or "").strip()
        if not text:
            raise ValueError("文本为空")
        voice = str(voice or "")
        if re.fullmatch(r"aishell_[0-9]{1,3}", voice):
            return self._aishell(text, voice, rate, fresh)
        if not _find_gpt_package():
            return self._aishell(text, "aishell_0", rate, fresh)
        # 已移除 Kokoro 系统音色：非 GPT 音色（旧设置里的数字、空值等）统一回退到
        # 零样本中文口播音色，避免老设备/重置后的默认音色朗读失败。
        if voice not in GPT_VOICE_MAP:
            voice = "gpt_cn_manbo"
        cfg = GPT_VOICE_MAP[voice]
        # 专属端口（微调音色）固定路由；零样本音色轮询 v2 进程池。
        fixed_port = cfg[5] if len(cfg) > 5 else None
        force_url = ("http://127.0.0.1:%d" % fixed_port) if fixed_port else None
        return self._synth_gpt(text, rate, cfg, force_url=force_url, fresh=fresh)

    def _synth_gpt(self, text, rate, voice_cfg, force_url=None, fresh=False):
        """GPT-SoVITS 零样本音色：按音色带参考音频参数调用本地整合包 API。
        每个请求自带 ref，音色之间互不干扰，也无需 change_refer 全局切换。
        voice_cfg = (id, 显示名, 参考音频相对路径, 参考文本, 参考语言)
        """
        import io
        import urllib.parse
        import urllib.request
        # 只加载当前音色需要的那套模型：零样本音色走 v2(9880)，微调音色走各自专属端口。
        # 模型首次加载约 20 秒，这里等待就绪而不是直接回退系统语音。
        target_port = (int(force_url.rsplit(":", 1)[1]) if force_url
                       else (GPT_MANBO_PORTS[0] if GPT_MANBO_PORTS else 9880))
        # 微调模型按需腾显存：装得下就保留其它音色，装不下才淘汰最久未用的。
        # 目标端口已在监听时直接复用，A/B 音色来回切不再每次白等 20~40 秒。
        _trim_v4_for(target_port)
        # 微调模型首次加载实测约 86 秒（含显存清理），75 秒会在模型就绪前就放弃。
        ensure_gpt_sovits(wait_seconds=150, port=target_port)
        vid, vname, ref_rel, prompt, prompt_lang = voice_cfg[:5]
        try:
            speed = max(0.5, min(2.0, float(rate) / 100.0))
        except (TypeError, ValueError):
            speed = 1.0
        text = gpt_input(text)
        key = hashlib.md5(("%s|%s|%s" % (vid, text, speed)).encode("utf-8")).hexdigest()
        base = "gpt_" + key
        cached = None
        for ext in (() if fresh else (".wav", ".mp3")):
            p = os.path.join(self.cache_dir, base + ext)
            if os.path.exists(p):
                cached = (p, ext)
                break
        if cached:
            wav_path, ext = cached
            with open(wav_path, "rb") as f:
                data = f.read()
        else:
            # 参考音频：从音色文件夹清单里随机挑一条（自带配对 prompt/lang）；
            # 清单不可用时回退到 GPT_VOICES 内置的那一条。
            # 清单给的是绝对路径直接用；回退的相对路径再尝试本地 tts/refs 同名文件，兼容独立部署。
            ref, prompt, prompt_lang = pick_gpt_ref(voice_cfg)
            if not os.path.isabs(ref):
                local_ref = os.path.join(HERE, "refs", os.path.basename(ref))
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
                raise RuntimeError("GPT-SoVITS 模型未就绪或音色[%s]调用失败（%s）。语音引擎正在按需加载，请稍候重试：%s" %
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
            tmp_audio = wav_path + ".tmp." + str(threading.get_ident())
            try:
                with open(tmp_audio, "wb") as f:
                    f.write(data)
                os.replace(tmp_audio, wav_path)
            finally:
                if os.path.isfile(tmp_audio):
                    os.remove(tmp_audio)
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
        self._deleting = set()
        # 独立锁让进度查询不必排在持有清单锁的删除任务后面。
        self._progress_lock = threading.Lock()
        self._index_lock = threading.Lock()
        self._delete_progress = {}
        self._workers_by_key = {}
        self._delete_epoch = {}
        self.jobs = {}          # key -> {state,total,done,errors,startedAt,finishedAt,...}
        self.lock = threading.Lock()
        # /prebuilt/list 的扫描缓存：全盘 os.walk + 逐文件 getsize/sniff_format 很慢
        # （实测 900ms / 200KB），而进朗读面板/轮询会连调几次。用 manifest 目录
        # 签名命中复用，预合成写入或删书时签名变化自动失效，另有 2 秒 TTL 兜底。
        self._list_cache = None
        self._list_cache_lock = threading.Lock()
        # 状态栏专用的轻量清单：只数"磁盘上确实存在的音频条数/音色/字节"，
        # 不逐句 sniff_format（完整 list 扫 3.9 万文件要 7 秒，手机 1.5 秒必超时）。
        self._summary_cache = None
        self._summary_cache_lock = threading.Lock()
        # 覆盖重做时多个 worker 会并发清理同一批「其它音色」清单，
        # 读-改-写必须串行，否则后落盘的会覆盖掉前面已删的条目。
        self._other_clean_lock = threading.Lock()
        # GPT-SoVITS 推理吃显存，但 3090(24G) 单路仅占约 7G。
        # 默认 4 路并行把 GPU 吃满（实测 2 路时利用率仅 ~28%、风扇不转），
        # 最多 6 路，前端仍可手动下调；小显存卡选 1~2 路即可。
        self.default_workers = 4
        self.max_workers = 6

    @staticmethod
    def text_hash(text):
        return hashlib.md5((text or "").strip().encode("utf-8")).hexdigest()

    # ---- 简繁双口径命中：旧清单多是简体原文算的 hash，新提交用繁体原文，
    # 单看一个口径会让「已合成」的句子被判成待做、排到队头重复合成。 ----
    _simp_dict = None
    _simp_dict_loaded = False

    @classmethod
    def _load_simp_dict(cls):
        if cls._simp_dict_loaded:
            return cls._simp_dict
        cls._simp_dict_loaded = True
        d = {}
        try:
            here = os.path.dirname(os.path.abspath(__file__))
            # 运行版在 dist/windows/tts，源码版在 tts/，都向上找 reader/js/zhconv.js
            for base in (here, os.path.dirname(here), os.path.dirname(os.path.dirname(here))):
                p = os.path.join(base, "reader", "js", "zhconv.js")
                if os.path.exists(p):
                    with open(p, "r", encoding="utf-8") as f:
                        m = re.search(r"const DICT = (\{.*?\});", f.read(), re.S)
                    if m:
                        d = json.loads(m.group(1))
                    break
        except Exception:
            d = {}
        cls._simp_dict = d
        return d

    @classmethod
    def to_simplified(cls, text):
        d = cls._load_simp_dict()
        if not d:
            return str(text or "")
        s = str(text or "")
        out, i = [], 0
        while i < len(s):
            matched = False
            for L in range(min(6, len(s) - i), 0, -1):
                v = d.get(s[i:i + L])
                if v:
                    out.append(v); i += L; matched = True; break
            if not matched:
                out.append(s[i]); i += 1
        return "".join(out)

    @classmethod
    def text_hashes(cls, text):
        """返回文本的原文 hash + 简体 hash 两个口径（去重）。"""
        out = [cls.text_hash(text)]
        hs = cls.text_hash(cls.to_simplified(text))
        if hs not in out:
            out.append(hs)
        return out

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
        with self._index_lock:
            idx = self._load_index()
            if idx.get(key) == rel:
                return
            idx[key] = rel
            self._write_json(self._index_path(), idx)

    def _manifest_dirs(self):
        """语音清单位于音色目录或旧版哈希目录，下面只有章节和音频。"""
        for folder, dirs, files in os.walk(os.path.abspath(self.root)):
            if "manifest.json" in files:
                dirs.clear()
                yield folder
            else:
                dirs.sort()

    def _scan_book_dir(self, book_id, voice):
        """兼容旧目录与手工移动：在 root 下找 manifest.json 匹配的目录。"""
        key = self.status_key(book_id, voice)
        for dirpath in self._manifest_dirs():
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

    @staticmethod
    def _name_has_hash(name, h):
        """文件名是否含完整 hash：兼容纯 <hash>.mp3 与真实书的 第N句_<hash>.mp3。"""
        if not h:
            return False
        base = os.path.splitext(name)[0]
        return (base == h or base.startswith(h + ".") or
                base.endswith("_" + h) or base.endswith("-" + h))

    # 按书缓存的 hash -> 路径索引：只在「同一本书」的音色目录里找，一次性建好复用。
    # 旧实现每句都 os.walk 整个音频库（几万文件 × 几千句 = 启动扫描卡死），
    # 目录改成按书分家后，跨书兜底早已没有意义，这里一并收窄到本书范围。
    _book_hash_index = None

    @staticmethod
    def _hash_from_name(name):
        base = os.path.splitext(name)[0]
        parts = [base]
        for sep in ("_", "-", "."):
            if sep in base:
                parts.append(base.rsplit(sep, 1)[-1])
        for cand in parts:
            if len(cand) == 32 and all(ch in "0123456789abcdefABCDEF" for ch in cand):
                return cand.lower()
        return None

    def _build_book_hash_index(self, book_id):
        """一次性扫描本书所有音色目录（含章节子目录）建 hash 索引，结果缓存。
        只认 manifest 里 bookId 匹配的目录，不跨书乱找。"""
        with self.lock:
            if self._book_hash_index is None:
                self._book_hash_index = {}
            cached = self._book_hash_index.get(book_id)
            if cached is not None:
                return cached
        bid = str(book_id or "")
        book_dirs = []
        for dirpath in self._manifest_dirs():
            try:
                with open(os.path.join(dirpath, "manifest.json"), "r", encoding="utf-8") as f:
                    m = json.load(f)
            except Exception:
                continue
            if str(m.get("bookId") or "") == bid:
                book_dirs.append(dirpath)
        idx = {}
        for base_dir in book_dirs:
            for dirpath, _dirs, files in os.walk(base_dir):
                for name in files:
                    hh = self._hash_from_name(name)
                    if hh:
                        idx.setdefault(hh, os.path.join(dirpath, name))
        with self.lock:
            self._book_hash_index[book_id] = idx
        return idx

    def find_audio_by_hash(self, h, book_id=None):
        """按 hash 找音频：只查同一本书，走一次性索引，不再全库逐句遍历。"""
        if not h or book_id is None:
            return None
        return self._build_book_hash_index(book_id).get(h)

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
        if h:
            for dirpath, _dirs, files in os.walk(folder):
                for name in files:
                    base = os.path.splitext(name)[0]
                    if (base == h or base.startswith(h + ".") or
                            base.endswith("_" + h) or base.endswith("-" + h)):
                        return os.path.join(dirpath, name)
        return None

    def own_audio_hashes(self, book_id, voice, book_name=None):
        """当前音色目录里已有「真实音频」的 hash 集合，供覆盖续合/补做共用。

        只看「是不是自己」：别的音色有不算，语速变没变也不看——只要当前音色
        目录里这句有 >1000 字节的音频文件，就认定已合成，覆盖时直接跳过。
        """
        out = set()
        try:
            d, _ = self.book_dir(book_id, voice, book_name)
            mf = os.path.join(d, "manifest.json")
            entries = {}
            if os.path.exists(mf):
                with open(mf, "r", encoding="utf-8") as f:
                    entries = (json.load(f).get("entries") or {})
            for h, e in entries.items():
                fp = self._entry_file_path(d, e, h)
                if fp and os.path.getsize(fp) > 1000:
                    out.add(h)
        except Exception:
            pass
        return out

    def remove_other_voice_copies(self, book_id, voice, hashes, keep_voice=None):
        """覆盖合成专用：删掉同一本书在「其它音色」目录下这些句子的音频。

        覆盖的语义是「一句只留当前音色一份」：当前音色已落地的句子，若在
        别的音色目录里还有副本，要把那些副本连同清单条目一起删掉。
        只动传入的 hash（调用方传 text_hashes 双口径），只动同一本书，
        且永不删 keep_voice（当前音色）目录——正常朗读/补做路径不调本方法，
        所以「先预合成、再实时读各存一条」的多音色并存不受影响。

        返回 (删掉的音频数, 清掉条目的音色数)。
        """
        hashes = set(h for h in (hashes or []) if h)
        if not hashes:
            return 0, 0
        book_id = str(book_id or "")
        keep_voice = str(keep_voice if keep_voice is not None else voice or "")
        root_abs = os.path.abspath(self.root)
        deleted = 0
        voices_touched = 0
        for folder in self._manifest_dirs():
            mf = os.path.join(folder, "manifest.json")
            try:
                with open(mf, "r", encoding="utf-8") as f:
                    m = json.load(f)
            except Exception:
                continue
            if not isinstance(m, dict) or str(m.get("bookId") or "") != book_id:
                continue
            # 当前音色目录一个字节都不动，只清别的音色
            mv = str(m.get("voice") or "")
            if mv == keep_voice:
                continue
            entries = m.get("entries") or {}
            changed = False
            for h in list(entries.keys()):
                if h not in hashes:
                    continue
                fp = self._entry_file_path(folder, entries[h] or {}, h)
                if fp:
                    try:
                        os.remove(fp)
                        deleted += 1
                    except OSError:
                        pass
                del entries[h]
                changed = True
            if changed:
                m["entries"] = entries
                m["total"] = len(entries)
                m["done"] = len(entries)
                self._save_manifest(mf, m)
                voices_touched += 1
        if voices_touched:
            # 取音索引和列表缓存都指向刚删的文件，必须失效重建
            with self.lock:
                self._book_hash_index = None
                self._list_cache = None
        return deleted, voices_touched

    def _list_signature(self):
        """list_books 缓存签名：manifest 文件 + 音频目录的结构指纹。

        预合成会不断往章节目录写音频并重写 manifest；删除书籍会删目录。
        这些操作都会改变 manifest 的 mtime 或目录集合，签名随之变化，缓存自动失效。
        os.walk 只读目录项、stat 只取元数据，不打开音频文件，远快于逐句 sniff_format。
        """
        sig = []
        try:
            for folder, dirs, files in os.walk(self.root):
                dirs.sort()
                # 章节目录的 mtime 覆盖音频新增/删除（manifest 可能晚于音频写入）
                dstat = None
                try:
                    ds = os.stat(folder)
                    dstat = (ds.st_mtime_ns, len(files))
                except OSError:
                    pass
                sig.append((os.path.relpath(folder, self.root), dstat))
                if "manifest.json" in files:
                    p = os.path.join(folder, "manifest.json")
                    try:
                        st = os.stat(p)
                        sig.append(("manifest", os.path.relpath(p, self.root),
                                    st.st_mtime_ns, st.st_size))
                    except OSError:
                        pass
        except Exception:
            pass
        return tuple(sig)

    def list_books(self):
        """列出所有已预合成的书，附带手机增量下载所需的 hash 集合/容量/更新时间。"""
        now = time.time()
        sig = self._list_signature()
        with self._list_cache_lock:
            if (self._list_cache and self._list_cache[0] == sig
                    and now - self._list_cache[1] < 2.0):
                return self._list_cache[2]
        result = []
        try:
            # 新布局是 书名/音色/章节/第N句.mp3，manifest 可能嵌套两层，递归找。
            for folder in self._manifest_dirs():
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
        with self._list_cache_lock:
            self._list_cache = (sig, now, result)
        return result

    def summary_books(self, book_id=""):
        """轻量状态清单：只给状态栏用，字段与 list_books 中状态相关的保持一致。

        与 list_books 的区别：不逐文件 sniff_format 魔数（3.9 万次 open+read16
        实测要 7 秒），也不返回 hashes/chapters/formats 这些下载才需要的大数组。
        格式直接沿用清单里记录的 format（缺省按扩展名推断），音频是否真实存在
        仍用 getsize 校验，残留条目不计数。实测 0.8 秒、响应几 KB，手机 1.5 秒
        超时内稳稳拿到。签名变化（预合成写入/删书）自动失效，另有 10 秒 TTL。
        """
        want = str(book_id or "")
        sig = self._list_signature()
        now = time.time()
        with self._summary_cache_lock:
            cached = self._summary_cache
            if cached and cached[0] == sig and now - cached[1] < 10.0:
                books = cached[2]
                return [b for b in books if not want or str(b.get("bookId") or "") == want] if want else books
        # 缓存里必须始终放「全部书」： bookId 过滤只在返回时做。
        # 若把过滤后的结果直接缓存，下一本书记就会命中上一本的残缺缓存而查不到。
        result = []
        try:
            for folder in self._manifest_dirs():
                path = os.path.join(folder, "manifest.json")
                try:
                    with open(path, "r", encoding="utf-8") as f:
                        m = json.load(f)
                except Exception:
                    continue
                entries = m.get("entries", {}) or {}
                done, total_bytes = 0, 0
                for h, e in entries.items():
                    fp = self._entry_file_path(folder, e, h)
                    if not fp:
                        continue
                    try:
                        size = os.path.getsize(fp)
                    except OSError:
                        continue
                    if size > 100:
                        done += 1
                        total_bytes += size
                result.append({
                    "bookId": m.get("bookId"), "bookName": m.get("bookName"),
                    "voice": m.get("voice"), "total": m.get("total", 0),
                    "done": done, "createdAt": m.get("createdAt", 0),
                    "updatedAt": m.get("updatedAt", 0) or m.get("createdAt", 0),
                    "bytes": total_bytes, "entryCount": len(entries),
                    "missing": max(0, len(entries) - done),
                })
        except Exception:
            pass
        with self._summary_cache_lock:
            self._summary_cache = (sig, now, list(result))
        return [b for b in result if not want or str(b.get("bookId") or "") == want]

    def delete_progress(self, book_id):
        with self._progress_lock:
            return self._delete_progress.get(book_id, {"stage": "idle"})

    def _report_delete(self, book_id, stage, done=0, total=0):
        with self._progress_lock:
            if stage == "idle":
                self._delete_progress.pop(book_id, None)
            else:
                self._delete_progress[book_id] = {"stage": stage, "done": done, "total": total}

    def _stop_and_delete(self, book_id, voice, remove):
        # cancelled 只表示已经收到取消信号。必须等线程池及最后一次清单写入结束。
        with self.lock:
            if book_id in self._deleting:
                raise ValueError("本书离线语音正在删除中")
            self._deleting.add(book_id)
            self._report_delete(book_id, "stopping")
            self._delete_epoch[book_id] = self._delete_epoch.get(book_id, 0) + 1
            workers = [t for bid, v, t in self._workers_by_key.values()
                       if bid == book_id and (not voice or voice == v)]
            for job in self.jobs.values():
                if (job.get("bookId") == book_id and (not voice or job.get("voice") == voice)
                        and job.get("state") in ("running", "queued", "cancelling")):
                    job["state"] = "cancelling"
        try:
            for worker in workers:
                worker.join()
            with self.lock:
                for key, job in list(self.jobs.items()):
                    if job.get("bookId") == book_id and (not voice or job.get("voice") == voice):
                        del self.jobs[key]
            self._report_delete(book_id, "scanning")
            result = remove()
            # 即使请求在首次轮询前结束，客户端仍能显示实际删除条数。
            result["audioDeleted"] = self.delete_progress(book_id).get("done", 0)
            return result
        finally:
            with self.lock:
                self._report_delete(book_id, "idle")
                self._deleting.discard(book_id)
                self._book_hash_index = self._list_cache = self._summary_cache = None

    def delete_chapter(self, book_id, chapter, texts, shared):
        indices = chapter if isinstance(chapter, list) else [chapter]
        if not book_id or not indices or any(type(i) is not int or i < 0 for i in indices):
            raise ValueError("请选择有效章节")
        selected = {str(i) for i in indices}
        if not all(isinstance(a, list) and all(isinstance(t, str) for t in a)
                   for a in (texts, shared)):
            raise ValueError("章节信息不完整")
        return self._stop_and_delete(book_id, "", lambda: self._delete_selected(
            book_id, selected, set(texts), set(shared)))

    def _delete_selected(self, book_id, selected, wanted, protected):
        root = os.path.realpath(self.root)
        plans = []
        deleted = 0
        with self.lock:
            for folder in self._manifest_dirs():
                path = os.path.join(folder, "manifest.json")
                if os.path.commonpath([root, os.path.realpath(path)]) != root or os.path.islink(path):
                    continue
                with open(path, encoding="utf-8-sig") as f:
                    m = json.load(f)
                if m.get("bookId") != book_id:
                    continue
                entries = m.get("entries", {})
                remove = set()
                for h, e in entries.items():
                    text = (e.get("text") or "").strip()
                    ch = e.get("chapter")
                    if text not in protected and (str(ch) in selected or
                                                 (ch is None and text in wanted)):
                        remove.add(h)
                if not remove:
                    continue
                paths, keep = set(), set()
                for h, e in entries.items():
                    if not re.fullmatch(r"[a-fA-F0-9]{32}", h):
                        continue
                    audio = self._entry_file_path(folder, e, h)
                    if audio:
                        real = os.path.realpath(audio)
                        if (os.path.commonpath([os.path.realpath(folder), real]) == os.path.realpath(folder)
                                and real.lower().endswith((".mp3", ".wav", ".ogg", ".bin"))
                                and h in os.path.basename(real)):
                            (paths if h in remove else keep).add(real)
                for h in remove:
                    del entries[h]
                m["chapters"] = [c for c in m.get("chapters", []) if str(c.get("index")) not in selected]
                m["done"] = len(entries)
                m["total"] = max(len(entries), sum(c.get("total", 0) for c in m["chapters"]))
                plans.append((path, m, paths - keep, len(remove)))
            total = sum(len(files) for _, _, files, _ in plans)
            done = 0
            self._report_delete(book_id, "deleting", done, total)
            for path, m, files, count in plans:
                if not self._save_manifest(path, m):
                    raise OSError("无法更新语音清单，已停止删除")
                deleted += count
                for audio in files:
                    os.remove(audio)
                    done += 1
                    self._report_delete(book_id, "deleting", done, total)
        return {"ok": True, "deleted": deleted}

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
        return self._stop_and_delete(book_id, voice, lambda: self._delete_files(book_id, voice))

    def _delete_files(self, book_id, voice):
        root_abs = os.path.abspath(self.root)

        root_real = os.path.realpath(root_abs)

        def under_root(path):
            p = os.path.abspath(path)
            try:
                if p == root_abs or os.path.commonpath([root_abs, p]) != root_abs:
                    return False
                expected = os.path.join(root_real, os.path.relpath(p, root_abs))
                return os.path.normcase(os.path.realpath(p)) == os.path.normcase(expected)
            except (ValueError, OSError):
                return False

        targets = []
        seen = set()
        keys = set()
        # 同一本书的音频会散落在多个音色目录，其中一部分目录可能没有 manifest.json
        # （index 指向的旧目录 / 中途写失败只落了音频的目录）。先记下本书在 manifest
        # 里出现的全部音色，删整本时按这些音色的 index key 兜底，确保一句话的多个
        # 音频副本都被清掉——只靠 manifest 扫描会漏掉无清单的目录。
        book_voices = set()
        for folder in self._manifest_dirs():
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
            book_voices.add(mv)
            norm = os.path.normcase(os.path.normpath(folder))
            if norm in seen:
                continue
            seen.add(norm)
            targets.append((folder, mv))
            keys.add(self.status_key(book_id, mv))

        # 清单损坏或不存在、或音频目录没有 manifest 时，按 index 兜底：
        # 指定音色只兜底该音色；删整本则兜底本书 manifest 里出现的全部音色。
        # 只兜底 book_voices 而非 index 全部 key，避免误删其它书的音频目录。
        if voice:
            idx_keys = [self.status_key(book_id, voice)]
        else:
            idx_keys = [self.status_key(book_id, v) for v in book_voices]
        idx = self._load_index()
        for key in idx_keys:
            rel = idx.get(key)
            if rel and not os.path.isabs(rel):
                candidate = os.path.normpath(os.path.join(root_abs, rel))
                norm = os.path.normcase(candidate)
                if under_root(candidate) and os.path.isdir(candidate) and norm not in seen:
                    seen.add(norm)
                    targets.append((candidate, str(voice or "")))
                    keys.add(key)

        deleted = 0
        total_bytes = 0
        voices = []
        errors = []
        removed_dirs = []
        plans = []
        scanned = 0
        for folder, mv in targets:
            if not under_root(folder) or os.path.islink(folder):
                continue
            audio = []
            pending = [folder]
            while pending:
                with os.scandir(pending.pop()) as entries:
                    for entry in entries:
                        if entry.is_dir(follow_symlinks=False):
                            if under_root(entry.path):
                                pending.append(entry.path)
                            continue
                        try:
                            # Windows 目录枚举已带大小，不再为每句重新打开文件查询。
                            total_bytes += entry.stat(follow_symlinks=False).st_size
                        except OSError:
                            pass
                        if entry.name.lower().endswith((".mp3", ".wav", ".ogg", ".bin", ".m4a", ".flac", ".opus")):
                            audio.append(entry.path)
                            scanned += 1
                            if scanned % 128 == 0:
                                self._report_delete(book_id, "scanning", total=scanned)
            plans.append((folder, mv, audio))
        total = sum(len(files) for _, _, files in plans)
        done = 0
        self._report_delete(book_id, "deleting", done, total)
        for folder, mv, audio in plans:
            try:
                for path in audio:
                    os.remove(path)
                    done += 1
                    self._report_delete(book_id, "deleting", done, total)
                shutil.rmtree(folder)
                deleted += 1
                removed_dirs.append(folder)
                if mv and mv not in voices:
                    voices.append(mv)
            except Exception as e:
                errors.append(str(e))

        # 清掉索引；顺便丢弃指向已删目录的残留项。
        with self._index_lock:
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

        # 删完必须失效所有派生缓存，否则刚删的音频路径还留在哈希索引里，
        # 朗读会继续命中已不存在的 MP3；列表/状态缓存也会短暂显示「已合成」。
        with self.lock:
            self._book_hash_index = None
            self._list_cache = None
            self._summary_cache = None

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
                          if k not in ("queue", "enqueuedHashes", "allHashes", "extraChapters", "activeItems")}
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
                d, _ = self.book_dir(book_id, voice)
                entries = manifest.get("entries") or {}
                covered = 0
                for h in split_hashes:
                    e = entries.get(h)
                    fp = self._entry_file_path(d, e, h) if e else None
                    if not fp:
                        fp = self.find_audio_by_hash(h, book_id)  # 同书其它音色已有也算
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
        with self.lock:
            if book_id in self._deleting:
                raise ValueError("本书离线语音正在删除中")
            epoch = self._delete_epoch.get(book_id, 0)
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
        # 用户临时点了某一章的预合成时，若书上已有整本任务在跑，新的句子要插队，
        # 否则这一章会被排到整本书队列末尾，用户会以为"点了没反应/只做了一小段"。
        priority = bool(payload.get("priority", False))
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
        # 已真实合成的句数（决定进度条起点和「复用 X 句」提示）：
        # - 补做模式：按「任意音色」统计，换音色时跨音色复用，朗读本来就跨音色命中；
        # 覆盖重做强制重新推理，不复用同音色音频。
        reused = 0
        try:
            if force:
                done_hashes = set()
            else:
                merged = self.merged_manifest(book_id, voice)
                done_hashes = set((merged.get("entries") or {}).keys())
            # 简繁双口径：旧清单的 key 可能是简体 hash，新提交是繁体原文，
            # 单口径会漏判，导致已合成的句子被排到队头重复做。
            reused = sum(1 for t in texts
                         if any(h in done_hashes for h in self.text_hashes(t)))
        except Exception:
            reused = 0
        pending = max(0, len(texts) - reused)
        key = self.status_key(book_id, voice)
        with self.lock:
            if book_id in self._deleting or epoch != self._delete_epoch.get(book_id, 0):
                raise ValueError("已取消提交，本书正在删除或已删除离线语音")
            active = self.jobs.get(key)
            previous = self._workers_by_key.get(key)
            if previous and previous[2].is_alive() and (not active or active.get("state") != "running"):
                raise ValueError("上一批合成正在收尾，请稍后再试")
            if active and active.get("state") in ("running", "cancelling") and (
                    active["state"] == "cancelling" or bool(active.get("force")) != force):
                raise ValueError("请先结束当前任务，再切换补做或覆盖模式")
            # 选一个音色就只合成一个：启动本书新音色任务前，先把这本书其它音色的
            # 在跑任务取消掉。用户实测「只点了新音色，结果新旧两个音色一起合成」，
            # 根因就是旧音色任务没被挤掉、一直在后台跑。切音色=明确只要这一种声音，
            # 这里把同书其它 running 任务统一置 cancelling，看门狗会立即停。
            for ok, oj in list(self.jobs.items()):
                if ok == key:
                    continue
                if oj.get("state") not in ("running", "cancelling"):
                    continue
                if str(oj.get("bookId", "")) != str(book_id):
                    continue
                oj["state"] = "cancelling"
                oj["lastSeen"] = 0
                log("预合成切音色：取消本书其它音色 %s 的在跑任务" % oj.get("voice", ""))
            cur = self.jobs.get(key)
            if cur and cur.get("state") == "running":
                # 运行中再次提交：把新勾选的句子追加进正在消费的队列，而不是整个拒绝。
                # 这样用户可以边合成边补选章节，不必等当前任务跑完再点一次。
                q = cur.get("queue")
                if q is None:
                    # 任务刚启动、_run 还没建好 queue。把这次提交的句子暂存，
                    # 等 queue 就绪后并入，绝不能像以前那样直接丢弃（用户点第二次加章节没反应）。
                    enq0 = cur.setdefault("enqueuedHashes", set())
                    done0 = set()
                    try:
                        if force:
                            done0 = set()
                        else:
                            merged0 = self.merged_manifest(book_id, voice)
                            done0 = set((merged0.get("entries") or {}).keys())
                    except Exception:
                        done0 = set()
                    stash = cur.setdefault("pendingAdd", [])
                    added0 = 0
                    for i0, text0 in enumerate(texts):
                        hs0 = self.text_hashes(text0)
                        if any(x in enq0 for x in hs0) or any(x in done0 for x in hs0):
                            continue
                        h0 = self.text_hash(text0)
                        enq0.add(h0)
                        ch0, cht0 = chapter_of[i0] if i0 < len(chapter_of) else (None, "")
                        cname0 = self.safe_name(
                            cht0 or (("第%02d章" % (ch0 + 1)) if ch0 is not None else ""), "未分章节"
                        )
                        rel0 = os.path.join(cname0, "第%04d句_%s.mp3" % (i0 + 1, h0)).replace("\\", "/")
                        stash.append((i0, text0, h0, ch0, cht0, rel0))
                        added0 += 1
                    if added0:
                        cur["total"] = cur.get("total", 0) + added0
                        cur["pending"] = cur.get("pending", 0) + added0
                        cur.setdefault("allHashes", []).extend([self.text_hash(t) for t in texts])
                        cur["priority"] = bool(cur.get("priority")) or priority
                        if chapters:
                            cur.setdefault("extraChapters", []).extend(chapters)
                    return {"started": False, "reason": "appended" if added0 else "already running",
                            "appended": added0, "priority": bool(priority and added0), "state": "running",
                            "total": cur.get("total", 0), "done": cur.get("done", 0)}
                enq = cur.setdefault("enqueuedHashes", set())
                done_hashes = set()
                try:
                    if force:
                        done_hashes = set()
                    else:
                        merged = self.merged_manifest(book_id, voice)
                        done_hashes = set((merged.get("entries") or {}).keys())
                except Exception:
                    done_hashes = set()
                added = 0
                added_hashes = []
                added_items = []
                for i, text in enumerate(texts):
                    h = self.text_hash(text)
                    hashes = self.text_hashes(text)
                    if any(x in enq for x in hashes) or any(x in done_hashes for x in hashes):
                        continue
                    enq.add(h)
                    added_hashes.append(h)
                    ch, cht = chapter_of[i] if i < len(chapter_of) else (None, "")
                    chapter_name = self.safe_name(
                        cht or (("第%02d章" % (ch + 1)) if ch is not None else ""), "未分章节"
                    )
                    rel = os.path.join(chapter_name, "第%04d句_%s.mp3" % (i + 1, h)).replace("\\", "/")
                    added_items.append((i, text, h, ch, cht, rel))
                    added += 1
                if added:
                    # 新勾选的章节优先：放在队首，当前正在合成的几句跑完后立刻接着做。
                    # extendleft 会翻转顺序，这里先 reverse 一次保持原文顺序。
                    if priority:
                        q.extendleft(reversed(added_items))
                    else:
                        q.extend(added_items)
                    cur["total"] = cur.get("total", 0) + added
                    cur["pending"] = cur.get("pending", 0) + added
                    cur.setdefault("allHashes", []).extend(added_hashes)
                    cur["priority"] = bool(cur.get("priority")) or priority
                    if chapters:
                        cur.setdefault("extraChapters", []).extend(chapters)
                return {"started": False, "reason": "appended" if added else "already running",
                        "appended": added, "priority": bool(priority and added), "state": "running",
                        "total": cur.get("total", 0), "done": cur.get("done", 0)}
            self.jobs[key] = {
                "state": "running", "bookId": book_id, "bookName": book_name,
                "voice": voice, "total": len(texts), "done": 0, "errors": 0,
                "reused": reused, "pending": pending,
                "workers": workers, "persist": persist, "force": force,
                "startedAt": time.time(), "lastSeen": time.time(), "finishedAt": 0,
                "lastError": "", "currentText": "", "currentHash": ""
            }
            t = threading.Thread(target=self._run,
                                 args=(key, book_id, book_name, voice, rate, texts, workers, chapters, chapter_of, force),
                                 daemon=True)
            t.start()
            self._workers_by_key[key] = (book_id, voice, t)
        return {"started": True, "state": "running", "total": len(texts), "done": 0,
                "reused": reused, "pending": pending, "workers": workers}

    def _run(self, key, book_id, book_name, voice, rate, texts, workers=2, chapters=None, chapter_of=None, force=False):
        try:
            self._run_inner(key, book_id, book_name, voice, rate, texts, workers, chapters, chapter_of, force)
        except Exception as e:
            log("预合成任务异常终止 %s/%s: %s\n%s" % (book_name, voice, e, traceback.format_exc()), "ERR")
            with self.lock:
                job = self.jobs.get(key)
                if job and job.get("state") in ("running", "cancelling"):
                    job["state"] = "failed"
                    job["finishedAt"] = time.time()
                    job["lastError"] = str(e)[:200]
                    job["currentText"] = ""
                    job["currentIndex"] = -1
        finally:
            with self.lock:
                current = self._workers_by_key.get(key)
                if current and current[2] is threading.current_thread():
                    del self._workers_by_key[key]

    def _run_inner(self, key, book_id, book_name, voice, rate, texts, workers=2, chapters=None, chapter_of=None, force=False):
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

        def merge_extra_chapters(locked=False):
            """运行中追加的章节也要写进清单，否则章节页看不到新做的内容。"""
            try:
                if locked:
                    extras = list((self.jobs.get(key) or {}).get("extraChapters") or [])
                else:
                    with self.lock:
                        extras = list((self.jobs.get(key) or {}).get("extraChapters") or [])
                if not extras:
                    return
                by_index = {}
                for c in (manifest.get("chapters") or []):
                    if isinstance(c, dict) and c.get("index") is not None:
                        by_index[int(c.get("index"))] = dict(c)
                for c in extras:
                    if not isinstance(c, dict) or c.get("index") is None:
                        continue
                    idx = int(c.get("index"))
                    cur = by_index.setdefault(idx, {"index": idx, "title": "", "total": 0})
                    if c.get("title") and not cur.get("title"):
                        cur["title"] = str(c.get("title"))
                    cur["total"] = max(int(cur.get("total") or 0), int(c.get("total") or 0))
                manifest["chapters"] = [by_index[k] for k in sorted(by_index)]
            except Exception:
                pass

        def save_manifest(locked=False):
            merge_extra_chapters(locked)
            self._save_manifest(manifest_path, manifest)

        # 语速变化后按新语速重做，清单也要同步成新值，否则下次又误判为无需重做
        manifest["rate"] = rate
        # 章节汇总随每次提交刷新，供手机端直接列出"哪些章节有预合成"
        if chapters:
            manifest["chapters"] = chapters
        merge_extra_chapters()
        entries = manifest.setdefault("entries", {})
        # splitTotal = 最近一次提交时的「当前分句全书句数」，是统计口径的唯一权威。
        # 旧实现用 max(len(entries), len(texts)) 当 total，但 entries 是跨音色/跨历史
        # 分句累积的（换音色、改断句后旧 hash 一直留着），越滚越大，导致前端出现
        # 「已预合成 1767/702」分子超分母的错乱数字。分开存，重启也在。
        try:
            with self.lock:
                submitted_hashes = len((self.jobs.get(key) or {}).get("allHashes") or [])
        except Exception:
            submitted_hashes = len(texts)
        submitted_hashes = max(len(texts), submitted_hashes)
        manifest["splitTotal"] = submitted_hashes
        manifest["total"] = max(len(entries), submitted_hashes)
        # 过滤掉已存在音频的重复句，支持断点续合成。
        # 补做模式（非 force）额外跨音色复用：任意音色已有真实音频的句子也跳过，
        # 朗读端本来就按 hash 跨音色命中，因此跳过是安全的。
        todo = []
        reused = 0
        # 简繁双口径：一句的原文 hash 与简体 hash 都算「同一句」，
        # 旧清单(简体)与新提交(繁体)能互相命中，已合成的句子不再被当成待做
        # 排到队头——这正是「补做先做真正缺的」的前提。
        def audio_exists_for(hs):
            """只查当前音色目录里是否已有真实音频（覆盖/补做都据此跳过）。"""
            for hh in hs:
                entry = entries.get(hh)
                if not entry:
                    continue
                old = self._entry_file_path(d, entry, hh)
                if old:
                    try:
                        if os.path.getsize(old) > 1000:
                            return hh
                    except OSError:
                        pass
            return None
        for i, text in enumerate(texts):
            if (i & 255) == 0:
                with self.lock:
                    cur_job = self.jobs.get(key)
                    if not cur_job or cur_job.get("state") in ("cancelling", "cancelled"):
                        if cur_job:
                            cur_job["state"] = "cancelled"
                            cur_job["finishedAt"] = time.time()
                            cur_job["currentText"] = ""
                            cur_job["currentIndex"] = -1
                        log("预合成在准备阶段已取消 %s/%s" % (book_name, voice), "INFO")
                        return
            h = self.text_hash(text)
            ch, cht = chapter_of[i] if i < len(chapter_of) else (None, "")
            chapter_name = self.safe_name(
                cht or (("第%02d章" % (ch + 1)) if ch is not None else ""), "未分章节"
            )
            rel = os.path.join(chapter_name, "第%04d句_%s.mp3" % (i + 1, h)).replace("\\", "/")
            hit = None if force else audio_exists_for(self.text_hashes(text))
            if hit:
                # 补做时复用当前音色已有的真实音频。
                # 旧清单可能没有章节字段，命中缓存时顺便补上；旧文件不强行搬家，
                # 继续用清单里的 file 读取，下次全量重合成才会换成新目录名。
                e = entries.get(hit) or {}
                if ch is not None and e.get("chapter") is None:
                    e["chapter"] = ch
                if cht and not e.get("chapterTitle"):
                    e["chapterTitle"] = cht
                if e.get("order") is None:
                    e["order"] = i + 1
                reused += 1
                continue
            # 覆盖模式不允许跨音色复用（上面 audio_exists_for 只查当前音色目录，
            # 这里的 find_audio_by_hash 只查同一本书的索引，补做模式才生效）。
            if not force and any(self.find_audio_by_hash(hh, book_id) for hh in self.text_hashes(text)):
                reused += 1
                continue
            todo.append((i, text, h, ch, cht, rel))

        def update(state=None, done_delta=0, err_delta=0, last_error=None, current=None, index=None, chapter=None):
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
                    job["currentChapter"] = chapter
                if index is not None:
                    job["currentIndex"] = index

        update(done_delta=(len(texts) - len(todo)))
        log("预合成开始 %s/%s 共 %d 句（复用已有 %d，待合成 %d，%d 路并行）" %
            (book_name, voice, len(texts), len(texts) - len(todo), len(todo), workers), "INFO")

        # 覆盖重做：旧音色副本不再等全本跑完才删，改成「边合成边清」。
        # 统计写进 job["otherCleaned"]，前端轮询能立刻看到「已清理 N 句旧音色」。
        # 只清「当前音色确实已有真实音频」的句子：复用句现在就清，新句合成落地后清。
        # 永不删当前音色目录（keep_voice=voice），失败/取消的句子没有新音频兜底就不清。
        # 其它音色目录只在开始时扫一次并缓存，每句清理只改这几个小清单，不做全盘 walk。
        other_cleaned = [0]
        other_dirs = []
        def scan_other_dirs():
            found = []
            for folder in self._manifest_dirs():
                mf = os.path.join(folder, "manifest.json")
                try:
                    with open(mf, "r", encoding="utf-8") as f:
                        m = json.load(f)
                except Exception:
                    continue
                if not isinstance(m, dict) or str(m.get("bookId") or "") != str(book_id):
                    continue
                if str(m.get("voice") or "") == str(voice):
                    continue
                found.append((folder, mf))
            return found

        def clean_other_for(text, landed_hashes=None):
            if not force:
                return
            hs = set(h for h in self.text_hashes(text) if h)
            if not hs:
                return
            if landed_hashes is not None:
                # 新句刚落盘、清单还没 save 到磁盘：调用方明确知道它已落地，
                # 直接用传入的 hash，不再读盘确认（读盘会漏判、拖到末尾才清）。
                safe = hs & set(landed_hashes)
            else:
                safe = hs & self.own_audio_hashes(book_id, voice, book_name)
            if not safe:
                return
            nfile = 0
            with self._other_clean_lock:
                for folder, mf in other_dirs:
                    try:
                        with open(mf, "r", encoding="utf-8") as f:
                            m = json.load(f)
                    except Exception:
                        continue
                    entries = m.get("entries") or {}
                    changed = False
                    for h in list(entries.keys()):
                        if h not in safe:
                            continue
                        fp = self._entry_file_path(folder, entries[h] or {}, h)
                        if fp:
                            try:
                                os.remove(fp)
                                nfile += 1
                            except OSError:
                                pass
                        del entries[h]
                        changed = True
                    if changed:
                        m["entries"] = entries
                        m["total"] = len(entries)
                        m["done"] = len(entries)
                        self._save_manifest(mf, m)
            if nfile:
                other_cleaned[0] += nfile
                with self.lock:
                    job = self.jobs.get(key)
                    if job:
                        job["otherCleaned"] = other_cleaned[0]
                    self._book_hash_index = None
                    self._list_cache = None
                    self._summary_cache = None

        if force:
            with self.lock:
                job = self.jobs.get(key)
                if job:
                    job["otherCleaned"] = 0
            other_dirs = scan_other_dirs()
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
                    _wav_name, data, duration, _mime = self.app.synth(text, voice, rate, fresh=force)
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
                tmp = mp3 + ".tmp." + str(threading.get_ident())
                with open(tmp, "wb") as f:
                    f.write(data)
                os.replace(tmp, mp3)
            else:
                fmt = "mp3"
            with self.lock:
                entry = {
                    "duration": duration, "size": os.path.getsize(mp3),
                    "file": os.path.relpath(mp3, d).replace("\\", "/"),
                    "format": fmt, "order": idx + 1, "text": text, "rate": rate,
                    # 音频真正落盘的时间：手机下载时按它判断"电脑上最后出现的那条"，
                    # 也是本机缓存判断"和电脑那条不一样、需要替换"的版本号。
                    "at": time.time()
                }
                if ch is not None:
                    entry["chapter"] = ch
                if cht:
                    entry["chapterTitle"] = cht
                entries[h] = entry
                # 索引建好后本轮新合成的句要即时补进去，后续查重/取音才认得。
                if self._book_hash_index is not None and book_id in self._book_hash_index:
                    for hh in self.text_hashes(text):
                        self._book_hash_index[book_id][hh] = mp3
            # 新句已落盘：立刻清掉它在其它音色的旧副本（覆盖重做边合成边清）。
            # 必须在 self.lock 外调用（内部还会拿锁），避免重入死锁。
            # text_hash 是刚写进 entries 的 key，用它当落地凭据，不等 save_manifest。
            clean_other_for(text, landed_hashes=[h])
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
                # 任务刚启动时就点第二次补做：那时 queue 还没建好，句子暂存在 pendingAdd，
                # 现在 queue 就绪，把它们并入（优先放在队首，跟运行中追加的行为一致）。
                stash_items = job.pop("pendingAdd", None)
                if stash_items:
                    queue.extendleft(reversed(stash_items))
                job["queue"] = queue
                job["enqueuedHashes"] = set(item[2] for item in todo)
                if stash_items:
                    job["enqueuedHashes"].update(item[2] for item in stash_items)
                job["allHashes"] = [self.text_hash(t) for t in texts]
                job["extraChapters"] = []
                job["activeItems"] = {}

        def mark_active(item, add=True):
            with self.lock:
                job = self.jobs.get(key)
                if not job:
                    return
                act = job.setdefault("activeItems", {})
                if add:
                    act[item[2]] = {
                        "text": str(item[1] or "")[:160],
                        "chapter": item[3],
                        "chapterTitle": str(item[4] or "")
                    }
                else:
                    act.pop(item[2], None)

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
                update(current=item[1], index=item[0], chapter=item[3])
                mark_active(item, True)
                pending[pool.submit(process_one, *item)] = item
            while pending and not stopped_reason:
                done_set, _ = wait(pending, return_when=FIRST_COMPLETED)
                for fut in done_set:
                    item = pending.pop(fut)
                    mark_active(item, False)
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
                        save_manifest(True)
                    stop, reason = should_stop()
                    if stop:
                        stopped_reason = reason
                        break
                    nxt = next_item()
                    if nxt is not None:
                        update(current=nxt[1], index=nxt[0], chapter=nxt[3])
                        mark_active(nxt, True)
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
                            save_manifest(True)
                    elif reason:
                        stopped_reason = reason
                        break
                except Exception as e:
                    log("自动补做第 %d 句仍失败: %s" % (item[0], str(e)), "WARN")
                    still_failed.append((item, str(e) or first_error))
                    update(last_error=str(e)[:200])
                    with self.lock:
                        save_manifest(True)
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
        # 统计口径含运行中追加的句子；否则追加的句数重启后会被算成历史条目。
        manifest["total"] = max(len(entries), len(all_hashes))
        manifest["splitTotal"] = len(all_hashes)
        manifest["splitHashes"] = list(all_hashes)
        manifest["finishedAt"] = time.time()
        # save_manifest 内部会把 job.extraChapters 合并进章节汇总（按 index 取 max，重复提交不叠加）。
        save_manifest()
        # 仅在 process_one 成功后清理对应旧音色，失败或取消的句子保留原音频。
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
                job["activeItems"] = {}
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

    def save_realtime_audio(self, book_id, book_name, voice, text, data, fmt, duration):
        with self.lock:
            if book_id in self._deleting:
                return {"saved": False, "hash": ""}
            return self._save_realtime_audio(book_id, book_name, voice, text, data, fmt, duration)

    def _save_realtime_audio(self, book_id, book_name, voice, text, data, fmt, duration):
        """实时合成的句子也落进预合成清单，下次同句直接命中本地音频。"""
        try:
            h = self.text_hash(text)
            d, _ = self.book_dir(book_id, voice, book_name)
            os.makedirs(d, exist_ok=True)
            mpath = os.path.join(d, "manifest.json")
            manifest = None
            if os.path.exists(mpath):
                try:
                    with open(mpath, "r", encoding="utf-8") as f:
                        manifest = json.load(f)
                except Exception:
                    manifest = None
            if not manifest:
                manifest = {"bookId": str(book_id or ""), "bookName": book_name or "",
                            "voice": voice, "rate": 100, "createdAt": time.time(),
                            "total": 0, "entries": {}}
            entries = manifest.setdefault("entries", {})
            if (entries.get(h) or {}).get("text"):
                return {"saved": False, "hash": h}
            ext = "mp3" if fmt == "mp3" else "wav"
            rel = "realtime/" + h + "." + ext
            out = os.path.join(d, "realtime", h + "." + ext)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with open(out, "wb") as f:
                f.write(data)
            entries[h] = {"duration": duration, "size": len(data), "file": rel,
                          "format": ext, "text": text, "rate": 100,
                          "voice": voice, "voices": [voice], "at": time.time()}
            manifest["total"] = len(entries)
            self._save_manifest(mpath, manifest)
            if self._book_hash_index is not None and book_id in self._book_hash_index:
                for hh in self.text_hashes(text):
                    self._book_hash_index[book_id].setdefault(hh, out)
            log("实时合成存入预合成 %s/%s %s" % (book_name or book_id, voice, h[:10]), "INFO")
            return {"saved": True, "hash": h}
        except Exception:
            log("实时合成写入预合成失败: " + traceback.format_exc(), "WARN")
            return {"saved": False, "hash": ""}

    def audio_path(self, book_id, voice, h):
        """返回 (路径, MIME, 格式)。音色/书 ID 不匹配时按 hash 全局兜底。"""
        d, _ = self.book_dir(book_id, voice)
        manifest = self.load_manifest(book_id, voice)
        entry = ((manifest or {}).get("entries") or {}).get(h)
        path = self._entry_file_path(d, entry, h) if entry else None
        if not path:
            path = self.find_audio_by_hash(h, book_id)
        if not path:
            return None, None, None
        fmt = self.sniff_format(path)
        return path, self.mime_for_format(fmt), fmt

    def backfill_audio_times(self, book_id):
        """把老音频清单里缺 at 的条目按文件创建时间补上并写回，一次性固化。

        不删任何文件、不改音频和清单其它字段；只给缺 at 的 entry 加一个 at。
        由 /prebuilt/manifest-all 在返回前调用，不能放进 merged_manifest——
        后者会在 start() 持有 self.lock 时被调用，内部再拿锁会死锁。
        """
        with self.lock:
            if book_id in self._deleting:
                return False
            epoch = self._delete_epoch.get(book_id, 0)
        changed_any = False
        for folder in self._manifest_dirs():
            mpath = os.path.join(folder, "manifest.json")
            try:
                with open(mpath, "r", encoding="utf-8") as f:
                    m = json.load(f)
            except Exception:
                continue
            if not isinstance(m, dict) or str(m.get("bookId") or "") != str(book_id or ""):
                continue
            changed = False
            for h, e in ((m.get("entries") or {}).items()):
                if not isinstance(e, dict) or float(e.get("at") or 0) > 0:
                    continue
                path = self._entry_file_path(folder, e, h)
                if not path:
                    continue
                try:
                    at = os.path.getctime(path) or os.path.getmtime(path)
                except OSError:
                    try:
                        at = os.path.getmtime(path)
                    except OSError:
                        continue
                if at > 0:
                    e["at"] = at
                    changed = True
            if changed:
                with self.lock:
                    if book_id in self._deleting or epoch != self._delete_epoch.get(book_id, 0):
                        return changed_any
                    self._save_manifest(mpath, m)
                changed_any = True
        return changed_any

    def merged_manifest(self, book_id, preferred_voice="", latest_first=False):
        """把同一本书所有音色的清单合成一份（只收磁盘上真实存在的音频）。

        桌面端统计和朗读都用它：换音色后不该显示「没有预合成」，只要任意
        一种音色做过这本书，就能在章节/正文里看到并直接播放。取音频仍走
        /prebuilt/audio，服务端会按 hash 全局兜底，不受 voice key 影响。

        latest_first=True（手机下载用）：同一句有多个音色时，以音频写入时间
        最晚的那条为代表，voices 也按时间从新到旧排；老数据没有 at 字段时
        回退用磁盘文件 mtime。桌面端默认 False，保持"当前音色优先"不变。
        """
        merged = {"bookId": str(book_id or ""), "bookName": "", "voice": "*",
                  "entries": {}, "chapters": [], "total": 0}
        ranks = {}
        chapter_map = {}
        for folder in self._manifest_dirs():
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
                item = dict(e or {})
                # 写入时间优先取清单里的 at；老数据没有时用文件 mtime 回退，
                # 保证手机端也能比出"电脑上最新那条"和本机缓存的版本差异。
                at = 0.0
                try:
                    at = float(item.get("at") or 0)
                except (TypeError, ValueError):
                    at = 0.0
                if at <= 0:
                    # 老音频没时间戳：按文件创建时间（Windows 取 ctime，回退 mtime）
                    # 回退一个，不删任何老文件；清单的持久化由 backfill_audio_times 做。
                    try:
                        at = os.path.getctime(path) or os.path.getmtime(path)
                    except OSError:
                        try:
                            at = os.path.getmtime(path)
                        except OSError:
                            at = 0.0
                item["at"] = at
                # 同一句（hash 相同）可能用多个音色合成过：每个音色的音频都存在，
                # 章节表要把它们都列出来，不能只保留一个。用 voices 数组记录全部。
                if h in merged["entries"]:
                    exist = merged["entries"][h]
                    vs = exist.setdefault("voices", [exist.get("voice", "")])
                    if voice and voice not in vs:
                        vs.append(voice)
                    # 当前音色优先作为默认 voice（播放时取它），其余音色仍在 voices 里
                    if voice == preferred_voice and not latest_first:
                        exist["voice"] = voice
                    if latest_first:
                        va = exist.setdefault("_voiceAt", {voice: float(exist.get("at") or 0)})
                        if voice:
                            va[voice] = max(va.get(voice, 0), at)
                        # 按写入时间选出代表：voice/file/at 都换成最新那条，
                        # 其余音色仍留在 voices 里（取音频走 hash 全局兜底）。
                        if at > float(exist.get("at") or 0):
                            saved_voices = exist.get("voices") or []
                            saved_va = dict(va)
                            exist.clear()
                            exist.update(item)
                            exist["voice"] = voice
                            exist["voices"] = saved_voices
                            exist["_voiceAt"] = saved_va
                    continue
                item["voice"] = voice
                item["voices"] = [voice] if voice else []
                if latest_first:
                    item["_voiceAt"] = {voice: at} if voice else {}
                merged["entries"][h] = item
        if latest_first:
            for e in merged["entries"].values():
                va = e.pop("_voiceAt", None) or {}
                if va:
                    # voices 按时间从新到旧：下载时第一个就是"最后出现的那条"
                    e["voices"] = [v for v, _ in sorted(va.items(), key=lambda kv: -kv[1])]
        merged["chapters"] = [chapter_map[k] for k in sorted(chapter_map)]
        merged["total"] = max(merged["total"], len(merged["entries"]))
        merged["done"] = len(merged["entries"])
        return merged


class LiveSynthState:
    """实时朗读的合成状态看板：给前端看门狗和「服务管理界面」提供真实状态。

    前端每 1.2 秒轮询 /live/status 判断某句请求是已完成、在做还是失败，
    服务端必须维护 requestId 的生命周期，否则看门狗只能靠 120 秒硬超时兜底。
    历史请求只保留短窗口，避免无限增长。
    """
    KEEP_SECONDS = 300

    def __init__(self):
        self.lock = threading.Lock()
        self.active = {}     # reqId -> {"voice", "startedAt", "text"}
        self.done = {}       # reqId -> {"at", "duration"}
        self.failed = {}     # reqId -> {"at", "error"}
        self.queue = []      # 前端上报的待合成文本快照
        self.total = 0
        self.lastDuration = 0
        self.doneSince = 0
        self.error = ""

    def start(self, req_id, voice, text):
        if not req_id:
            return
        now = time.time()
        with self.lock:
            self.active[req_id] = {"voice": str(voice or ""), "startedAt": now,
                                   "text": str(text or "")[:120]}
            self.total += 1
            self.error = ""
            self._prune(now)

    def finish(self, req_id, duration):
        if not req_id:
            return
        now = time.time()
        with self.lock:
            self.active.pop(req_id, None)
            self.done[req_id] = {"at": now, "duration": duration or 0}
            self.lastDuration = duration or 0
            self.doneSince = now

    def fail(self, req_id, error):
        if not req_id:
            return
        now = time.time()
        with self.lock:
            self.active.pop(req_id, None)
            self.failed[req_id] = {"at": now, "error": str(error or "")[:300]}
            self.doneSince = now
            self.error = str(error or "")[:300]

    def set_queue(self, queue):
        with self.lock:
            self.queue = [str(x) for x in (queue or [])][:8]

    def snapshot(self):
        now = time.time()
        with self.lock:
            self._prune(now)
            active_id = next(iter(self.active), "")
            active_info = self.active.get(active_id) or {}
            return {
                "ok": True,
                "state": "synthesizing" if self.active else "idle",
                "voice": active_info.get("voice", ""),
                "startedAt": active_info.get("startedAt", 0),
                "activeReqId": active_id,
                "doneReqIds": list(self.done.keys()),
                "failedReqIds": list(self.failed.keys()),
                "queuedReqIds": [k for k in self.active if k != active_id],
                "queue": list(self.queue),
                "totalCount": self.total,
                "lastDuration": self.lastDuration,
                "doneSince": self.doneSince,
                "error": self.error,
            }

    def _prune(self, now):
        """只在加锁上下文里调用，清掉过期的完成/失败记录。"""
        cutoff = now - self.KEEP_SECONDS
        for d in (self.done, self.failed):
            for k in [k for k, v in d.items() if v.get("at", 0) < cutoff]:
                d.pop(k, None)


class Handler(BaseHTTPRequestHandler):
    app = None  # type: TtsApp
    live = None  # type: LiveSynthState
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
        if path == "/live/status":
            # 实时朗读合成看板：前端每 1.2 秒据此判断请求是否还活着，
            # 「服务管理界面」也用它显示当前句/队列。必须在 /api 代理之前处理。
            self._json(self.live.snapshot() if self.live else {"ok": True, "state": "idle"})
            return
        if path == "/prebuilt/jobs":
            # 管理器任务列表：复用预合成作业表，摘出 UI 需要的字段。
            jobs = []
            loading_now = gpt_loading_info()
            loading_by_id = {v['id']: v['name'] for v in loading_now['voices']}
            try:
                with self.app.prebuilt.lock:
                    for job in self.app.prebuilt.jobs.values():
                        q_obj = job.get("queue")
                        q_len = len(q_obj) if q_obj is not None else 0
                        q_preview = []
                        if q_obj is not None and job.get("state") in ("running", "cancelling"):
                            for it in list(q_obj)[:8]:
                                q_preview.append({
                                    "text": str(it[1] or "")[:160],
                                    "chapter": it[3],
                                    "chapterTitle": str(it[4] or ""),
                                })
                        act_map = job.get("activeItems") or {}
                        act_list = list(act_map.values()) if isinstance(act_map, dict) else []
                        jobs.append({
                            "bookId": job.get("bookId", ""),
                            "bookName": job.get("bookName", ""),
                            "voice": job.get("voice", ""),
                            "voiceName": next((cfg[1] for vid, cfg in GPT_VOICE_MAP.items()
                                               if vid == job.get("voice", "") and len(cfg) > 1),
                                              job.get("voice", "")),
                            "state": job.get("state", ""),
                            "currentText": job.get("currentText", ""),
                            "currentChapter": job.get("currentChapter"),
                            "total": job.get("total", 0),
                            "done": job.get("done", 0),
                            "reused": job.get("reused", 0),
                            "workers": job.get("workers", 1),
                            "errors": job.get("errors", 0),
                            "lastError": job.get("lastError", ""),
                            "startedAt": job.get("startedAt", 0),
                            "finishedAt": job.get("finishedAt", 0),
                            "activeItems": act_list,
                            "queuePreview": q_preview,
                            "queueLen": q_len,
                            # 该任务音色专属端口正在加载 → 报音色名；通用底座加载 → 报引擎
                            "loadingVoice": loading_by_id.get(job.get("voice", ""), ''),
                            "engineLoading": bool(loading_now['any']),
                        })
            except Exception:
                pass
            self._json({"ok": True, "jobs": jobs})
            return
        if path == "/gpt/policy":
            self._json({"ok": True, "autoRelease": GPT_AUTO_RELEASE})
            return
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
            # 这里只读状态，绝不触发加载：打开阅读器不应该把模型拉进显存。
            self._json({
                "ok": True,
                "engine": "sherpa-onnx" if self.app.aishell_dir() else "gpt-sovits",
                "voiceAvailable": bool(self.app.aishell_dir() or _find_gpt_package()),
                **_gpt_health_state()
            })
            return
        if path == "/voices":
            self._json(self.app.voices())
            return
        if path == "/prebuilt/config":
            # 手机远程预合成时直接从电脑读真实参数，不再靠手机本地设置猜音色。
            self._json({
                "ok": True,
                "voices": self.app.voices(),
                "workers": {"default": self.app.prebuilt.default_workers,
                            "max": self.app.prebuilt.max_workers},
                "rate": {"min": 50, "max": 200, "default": 100},
                **_gpt_health_state(),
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
        if path == "/prebuilt/summary":
            # 状态栏专用：只读 manifest + getsize，不 sniff_format，几 KB 秒回。
            qs = parse_qs(urlparse(self.path).query)
            book_id = (qs.get("bookId") or [""])[0]
            self._json({"ok": True, "books": self.app.prebuilt.summary_books(book_id)})
            return
        if path == "/prebuilt/list":
            self._json({"ok": True, "books": self.app.prebuilt.list_books()})
            return
        if path == "/prebuilt/delete-progress":
            book_id = (parse_qs(urlparse(self.path).query).get("bookId") or [""])[0]
            self._json(self.app.prebuilt.delete_progress(book_id))
            return
        if path == "/prebuilt/status":
            qs = parse_qs(urlparse(self.path).query)
            book_id = (qs.get("bookId") or [""])[0]
            voice = (qs.get("voice") or [""])[0]
            st = self.app.prebuilt.status(book_id, voice)
            # 任务刚提交、模型还在加载时，前端优先显示「正在加载语音引擎」，
            # 而不是让用户看着 0/N 的进度以为卡死。
            need_port = gpt_port_for_voice(voice)
            st["engineLoading"] = bool(voice.startswith("gpt_") and
                                       st.get("state") in ("running", "cancelling") and
                                       not _port_listening(need_port))
            st["loadingVoice"] = next((v['name'] for v in gpt_loading_info()['voices']
                                       if v['id'] == voice), '')
            self._json({"ok": True, **st})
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
            # 先给老音频按文件创建时间补时间戳并写回清单（只加 at、不删文件），
            # 再合并返回，手机端才能比出"电脑上最后那条"和新旧版本。
            self.app.prebuilt.backfill_audio_times(book_id)
            self._json({"ok": True,
                        "manifest": self.app.prebuilt.merged_manifest(book_id, voice, latest_first=True)})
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
            if apk:
                # 版本以导出时写下的 version.json 为准：它和这个 APK 是同一次构建。
                # 没有该文件（老版本导出的 APK）才回退读 build.gradle。
                side = os.path.join(os.path.dirname(apk), "version.json")
                try:
                    with open(side, "r", encoding="utf-8") as f:
                        info = json.load(f)
                    version_code = int(info.get("versionCode") or 0)
                    version_name = str(info.get("versionName") or "")
                except Exception:
                    pass
                if not version_code:
                    gradle = None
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
        if path == "/live/queue":
            # 前端朗读队列快照：只记录文本供管理器展示，不影响合成链路。
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
            except Exception:
                payload = {}
            if self.live:
                self.live.set_queue(payload.get("queue") or [])
            self._json({"ok": True})
            return
        if path == "/gpt/warm":
            # 前端点朗读时的轻量预热：按音色把对应模型后台拉起，不阻塞本次请求。
            voice = self.headers.get("X-Voice", "")
            cfg = GPT_VOICE_MAP.get(str(voice or ""))
            if not cfg:
                self._json({"ok": False, "error": "未知音色"})
                return
            port = (cfg[5] if len(cfg) > 5 and cfg[5] else
                    (GPT_MANBO_PORTS[0] if GPT_MANBO_PORTS else 9880))
            if port in V4_PORTS and not _port_listening(port):
                _trim_v4_for(port)
            started = ensure_gpt_sovits(wait_seconds=0, port=port)
            self._json({"ok": True, "voice": voice, "port": port, "ready": started})
            return
        if path == "/gpt/policy":
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
            except Exception:
                payload = {}
            auto = save_gpt_policy(payload.get("autoRelease", True))
            self._json({"ok": True, "autoRelease": auto})
            return
        if path == "/gpt/release":
            # 释放 GPT 音色进程回收显存。管理器「释放显存」按钮、主程序关窗都调这里。
            # port 省略=全释放；force=true=连端口反查到的进程一起停（覆盖历史遗留进程）。
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
            except Exception:
                payload = {}
            port = payload.get("port")
            force = bool(payload.get("force", True))
            # 主程序关窗走这条（8765 已停）：延后到宽限期再关，重启不用重新加载模型。
            # 管理器手动点「释放显存」时 8765 仍在线，仍然立即释放。
            if force and note_client_close():
                self._json({"ok": True, "stopped": [], "deferred": True})
                return
            stopped = gpt_release(port, force=force)
            self._json({"ok": True, "stopped": stopped})
            return
        if path == "/prebuilt/start":
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                result = self.app.prebuilt.start(payload)
                self._json({"ok": True, **result})
            except Exception as e:
                log("预合成启动失败: " + traceback.format_exc(), "ERR")
                self._json({"error": str(e)}, 400)
            return
        if path == "/prebuilt/delete-chapter":
            try:
                data = json.loads(self.rfile.read(length).decode("utf-8"))
                result = self.app.prebuilt.delete_chapter(data.get("bookId"), data.get("chapter"),
                                                          data.get("texts"), data.get("shared"))
                self._json(result)
            except Exception as exc:
                self._json({"error": str(exc)}, 400)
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
            try:
                result = self.app.prebuilt.delete_book(book_id, voice)
            except ValueError as exc:
                self._json({"error": str(exc)}, 409)
                return
            self._json({"ok": True, **result})
            return
        if path == "/prebuilt/jobs/clear":
            removed = 0
            with self.app.prebuilt.lock:
                for k in list(self.app.prebuilt.jobs.keys()):
                    if self.app.prebuilt.jobs[k].get("state") not in ("running", "cancelling"):
                        del self.app.prebuilt.jobs[k]
                        removed += 1
            self._json({"ok": True, "removed": removed})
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
            with self.app.prebuilt.lock:
                if not voice or voice == '*':
                    # 取消这本书所有音色的在跑任务：点「取消」时用户未必记得
                    # 当初选的是哪个音色，按书统一取消，避免「点了取消另一个还在跑」。
                    for k, job in self.app.prebuilt.jobs.items():
                        if str(job.get("bookId", "")) != str(book_id):
                            continue
                        if job.get("state") in ("running", "cancelling"):
                            job["state"] = "cancelling"
                            job["lastSeen"] = 0
                else:
                    key = self.app.prebuilt.status_key(str(book_id), str(voice))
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
        req_id = ""
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            req_id = str(payload.get("requestId") or "")
            if self.live:
                self.live.start(req_id, payload.get("voice", ""), payload.get("text", ""))
            wav_name, data, duration, mime = self.app.synth(
                payload.get("text", ""),
                payload.get("voice", ""),
                payload.get("rate", 100)
            )
            if self.live:
                self.live.finish(req_id, duration)
            # 合成完顺手检查缓存上限（内部 5 分钟节流，不会每次都扫盘）
            self.app.prune_audio_cache()
            # 实时合成也按预合成口径落盘：下次同句命中本地音频，手机可一并下载。
            saved = {"saved": False, "hash": ""}
            if payload.get("bookId"):
                saved = self.app.prebuilt.save_realtime_audio(
                    payload.get("bookId"), payload.get("bookName", ""),
                    payload.get("voice", ""),
                    realtime_source(payload),
                    data, "mp3" if mime == "audio/mpeg" else "wav", duration)
            host = self.headers.get("Host", "%s:8766" % self.bind_host)
            # 非 wav（如 GPT-SoVITS 返回 mp3）只用 data URL，按真实 MIME 播放
            audio_url = "http://%s/audio/%s" % (host, wav_name) if mime == "audio/wav" else ""
            self._json({
                "ok": True,
                "audioUrl": audio_url,
                "audio": base64.b64encode(data).decode("ascii"),
                "mime": mime,
                "format": "mp3" if mime == "audio/mpeg" else "wav",
                "duration": duration,
                "prebuiltSaved": saved.get("saved", False),
                "prebuiltHash": saved.get("hash", "")
            })
        except Exception as e:
            if self.live:
                self.live.fail(req_id, str(e))
            log("合成失败: " + traceback.format_exc(), "ERR")
            self._json({"error": str(e)}, 400)


def main():
    os.chdir(HERE)
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--host", default="0.0.0.0")
    args = parser.parse_args()

    cache_dir = os.path.join(HERE, "cache")
    load_gpt_policy()  # 显存策略从配置文件读入，与客户端是否在线无关
    log("服务启动中 python=%s 端口=%d（本地语音）" % (sys.executable, args.port))
    try:
        app = TtsApp(cache_dir)
    except Exception:
        log("服务初始化失败:\n" + traceback.format_exc(), "ERR")
        raise
    # 整本书预合成：音频落在 cache/prebuilt，供桌面与安卓端直接播放
    app.prebuilt = PrebuiltManager(app, os.path.join(cache_dir, "prebuilt"))
    Handler.app = app
    Handler.live = LiveSynthState()
    Handler.bind_host = args.host
    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except Exception:
        log("端口绑定失败:\n" + traceback.format_exc(), "ERR")
        raise
    log("AI TTS 就绪 http://%s:%d（GPT-SoVITS 音色，模型按需加载）" % (args.host, args.port))
    # 不再开机预热 GPT-SoVITS：v2/v4 各占数 GB 显存，不用就别加载。
    # 第一次真正使用 GPT 音色时由 _synth_gpt -> ensure_gpt_sovits 按需拉起，
    # 前端同时显示「正在加载语音引擎…」。
    # 空闲回收守护线程：10 分钟没用到且没有在跑的预合成任务就释放 GPT 进程。
    threading.Thread(target=gpt_idle_reaper_loop, daemon=True).start()
    threading.Thread(target=client_exit_watchdog_loop, args=(server,), daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
