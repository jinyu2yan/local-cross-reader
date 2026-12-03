#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""通用模型下载管理器：多任务、可暂停/继续、断点续传、真实进度、下载后可选解压。

别人克隆仓库后，双击「打开下载管理器.bat」即可打开本地网页：
  - 内置任务（Kokoro 官方模型等）一键下载
  - 可自行添加任意直链任务，填名字/网址/保存位置即可
  - 每个任务独立「开始 / 暂停 / 继续 / 取消」，暂停后字节不再增长，继续从断点续传
  - 支持 .tar.bz2 / .tar.gz / .zip / .7z 下载后自动解压（7z 需本机有 7-Zip 或 py7zr）
  - 进度、速度、剩余时间实时显示；全部在本机 127.0.0.1:9897，不联网上传任何东西

设计要点：下载在独立线程用 HTTP Range 分段写 .part 文件，暂停=停止读取并保留 .part，
继续=从已下载字节数发 Range 请求接上；取消=删 .part。清单保存在 任务清单.json。
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                      # 项目根（下载管理器放在根下的 模型下载/）
MANIFEST = os.path.join(HERE, "任务清单.json")
PORT = 9897
CHUNK = 64 * 1024

_lock = threading.Lock()


def human(n):
    try:
        n = float(n)
    except Exception:
        return str(n)
    for u in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024:
            return "%.1f %s" % (n, u)
        n /= 1024
    return "%.1f PB" % n


def resolve(path):
    """清单里的路径：绝对路径直接用；相对路径按项目根解析。"""
    if not path:
        return ""
    p = os.path.expandvars(os.path.expanduser(path))
    return p if os.path.isabs(p) else os.path.join(ROOT, p)


def load_manifest():
    if not os.path.exists(MANIFEST):
        return {"tasks": []}
    try:
        with open(MANIFEST, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict) or not isinstance(data.get("tasks"), list):
            return {"tasks": []}
        return data
    except Exception:
        return {"tasks": []}


def save_manifest(data):
    tmp = MANIFEST + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, MANIFEST)


class Task:
    """单个下载任务。所有可变状态在 self.s 字典里，读时拷贝，避免锁竞争。"""

    def __init__(self, cfg):
        self.cfg = cfg                          # id/name/url/path/size/extract/extract_to/note
        self.id = str(cfg.get("id", ""))
        self.url = cfg.get("url", "")
        self.path = resolve(cfg.get("path", ""))
        self.size = int(cfg.get("size", 0) or 0)  # 预期总字节，0=从响应头读取
        self.extract = bool(cfg.get("extract", False))
        self.extract_to = resolve(cfg.get("extract_to", ""))
        self.part = self.path + ".part" if self.path else ""
        self.stop = threading.Event()
        self.pause = threading.Event()
        self.s = {
            "state": "idle",        # idle/downloading/paused/extracting/done/error/canceled
            "downloaded": 0,
            "total": self.size,
            "speed": 0.0,
            "eta": "",
            "error": "",
            "extract": {"state": "idle", "text": ""},
        }
        self.thread = None
        self._samples = []
        self._probe_total()

    def _probe_total(self):
        """启动时按已有文件推断进度（续传友好）。"""
        if self.path and os.path.isfile(self.path):
            self.s["downloaded"] = os.path.getsize(self.path)
            self.s["state"] = "done"
        elif self.part and os.path.isfile(self.part):
            self.s["downloaded"] = os.path.getsize(self.part)
            self.s["state"] = "paused"
        if self.cfg.get("extract"):
            d = self.extract_to
            if d and os.path.isdir(d):
                self.s["extract"]["state"] = "done"

    def snapshot(self):
        with _lock:
            s = dict(self.s)
            s["extract"] = dict(self.s["extract"])
        s.update({
            "id": self.id,
            "name": self.cfg.get("name", self.id),
            "url": self.url,
            "path": self.cfg.get("path", ""),
            "note": self.cfg.get("note", ""),
            "extract": s["extract"],
            "sizeText": human(s["total"]) if s["total"] else "未知",
            "downloadedText": human(s["downloaded"]),
            "percent": round(s["downloaded"] / s["total"] * 100, 1) if s["total"] else 0,
            "speedText": (human(s["speed"]) + "/s") if s["speed"] > 0 else "0 /s",
        })
        return s

    def _set(self, **kw):
        with _lock:
            self.s.update(kw)

    def start(self):
        if self.s["state"] in ("downloading", "extracting", "paused"):
            return
        if not self.url or not self.path:
            self._set(state="error", error="缺少下载地址或保存路径")
            return
        self.stop.clear()
        self.pause.clear()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def do_pause(self):
        if self.s["state"] == "downloading":
            self.pause.set()

    def do_resume(self):
        if self.s["state"] == "paused":
            self._set(state="idle")
            self.start()

    def _remove_part(self):
        try:
            if self.part and os.path.isfile(self.part):
                os.remove(self.part)
        except OSError:
            pass

    def do_cancel(self):
        self.stop.set()
        self.pause.clear()
        # 等下载线程退出并关闭文件句柄（Windows 上句柄未关时删不掉），再兜底删除
        th = self.thread
        if th and th.is_alive():
            try:
                th.join(timeout=1.5)
            except Exception:
                pass
        self._remove_part()
        self._set(state="canceled", downloaded=0, speed=0, eta="", error="")

    def _eta(self, downloaded, total, speed):
        if speed <= 0 or total <= 0 or downloaded >= total:
            return ""
        sec = (total - downloaded) / speed
        if sec < 60:
            return "约 %d 秒" % int(sec)
        if sec < 3600:
            return "约 %d 分钟" % int(sec / 60)
        return "约 %.1f 小时" % (sec / 3600)

    def _run(self):
        self._set(state="downloading", error="", speed=0, eta="")
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            existing = os.path.getsize(self.part) if os.path.isfile(self.part) else 0
            # 若已完成文件存在，直接跳过
            if not existing and os.path.isfile(self.path):
                self._set(state="done", downloaded=os.path.getsize(self.path))
                self._finish_extract()
                return

            headers = {"User-Agent": "Mozilla/5.0"}
            if existing > 0:
                headers["Range"] = "bytes=%d-" % existing
            req = urllib.request.Request(self.url, headers=headers)
            with urllib.request.urlopen(req, timeout=60) as resp:
                status = getattr(resp, "status", 200)
                length = resp.headers.get("Content-Length")
                length = int(length) if length and length.isdigit() else 0
                # 服务器不支持 Range：从头写，丢弃半成品
                if existing > 0 and status != 206:
                    existing = 0
                total = self.size or (length + existing)
                self._set(total=total, downloaded=existing)
                mode = "ab" if existing else "wb"
                with open(self.part, mode) as f:
                    downloaded = existing
                    self._samples = [(time.time(), downloaded)]
                    while True:
                        if self.stop.is_set():
                            break
                        if self.pause.is_set():
                            self._set(state="paused", speed=0, eta="")
                            return
                        chunk = resp.read(CHUNK)
                        if not chunk:
                            break
                        f.write(chunk)
                        downloaded += len(chunk)
                        now = time.time()
                        self._samples.append((now, downloaded))
                        self._samples = [x for x in self._samples if now - x[0] <= 5]
                        if len(self._samples) >= 2:
                            t0, d0 = self._samples[0]
                            dt = now - t0
                            speed = (downloaded - d0) / dt if dt > 0 else 0
                            self._set(downloaded=downloaded, speed=speed,
                                      eta=self._eta(downloaded, total, speed))
                        else:
                            self._set(downloaded=downloaded)
            # 文件句柄已关闭，此时取消可安全删除 .part
            if self.stop.is_set():
                self._remove_part()
                self._set(state="canceled", downloaded=0, speed=0, eta="")
                return
            # 下载流读完：校验大小
            final = os.path.getsize(self.part) if os.path.isfile(self.part) else 0
            if self.size and final < self.size * 0.98:
                self._set(state="error", downloaded=final,
                          error="下载不完整（%s / %s），点「继续」可重试" % (human(final), human(self.size)))
                return
            os.replace(self.part, self.path)
            self._set(state="done", downloaded=final, speed=0, eta="")
            self._finish_extract()
        except Exception as e:
            if self.stop.is_set():
                self._remove_part()
                self._set(state="canceled", downloaded=0, speed=0, eta="")
            else:
                self._set(state="error", error=str(e)[:300], speed=0, eta="")

    def _finish_extract(self):
        if not self.extract or not self.extract_to:
            return
        self._set(state="extracting")
        self._set_extract("解压中…")
        threading.Thread(target=self._extract_run, daemon=True).start()

    def _set_extract(self, text, state=None):
        with _lock:
            if state:
                self.s["extract"]["state"] = state
            self.s["extract"]["text"] = text

    def _extract_run(self):
        try:
            ext = self.path.lower()
            os.makedirs(self.extract_to, exist_ok=True)
            if ext.endswith((".tar.bz2", ".tbz2")):
                mode = "r:bz2"
            elif ext.endswith((".tar.gz", ".tgz")):
                mode = "r:gz"
            elif ext.endswith(".tar"):
                mode = "r:"
            elif ext.endswith(".zip"):
                self._unzip()
                return
            elif ext.endswith(".7z"):
                self._un7z()
                return
            else:
                self._set_extract("无需解压（未知格式，文件已就位）", "done")
                self._set(state="done")
                return
            with tarfile.open(self.path, mode) as tf:
                members = tf.getmembers()
                for i, m in enumerate(members, 1):
                    # 防目录穿越
                    norm = os.path.normpath(m.name).replace("\\", "/")
                    if norm.startswith("/") or ".." in norm.split("/"):
                        continue
                    tf.extract(m, self.extract_to)
                    if i % 20 == 0 or i == len(members):
                        self._set_extract("已解压 %d / %d 个文件" % (i, len(members)))
            self._set_extract("解压完成", "done")
            self._set(state="done")
        except Exception as e:
            self._set_extract("解压失败：" + str(e)[:200], "error")
            self._set(state="done", error="下载完成但解压失败：" + str(e)[:200])

    def _unzip(self):
        with zipfile.ZipFile(self.path) as z:
            names = z.namelist()
            for i, name in enumerate(names, 1):
                norm = os.path.normpath(name).replace("\\", "/")
                if norm.startswith("/") or ".." in norm.split("/"):
                    continue
                z.extract(name, self.extract_to)
                if i % 20 == 0 or i == len(names):
                    self._set_extract("已解压 %d / %d 个文件" % (i, len(names)))
        self._set_extract("解压完成", "done")
        self._set(state="done")

    def _un7z(self):
        try:
            import py7zr  # type: ignore
            with py7zr.SevenZipFile(self.path, "r") as z:
                z.extractall(self.extract_to)
            self._set_extract("解压完成", "done")
            self._set(state="done")
            return
        except ImportError:
            pass
        exe = shutil.which("7z") or shutil.which("7za")
        if not exe:
            for p in (r"C:\Program Files\7-Zip\7z.exe", r"C:\Program Files (x86)\7-Zip\7z.exe"):
                if os.path.isfile(p):
                    exe = p
                    break
        if not exe:
            self._set_extract("需安装 7-Zip 或 pip install py7zr 才能解压", "error")
            self._set(state="done", error="文件已下载，但本机无法解压 .7z")
            return
        r = subprocess.run([exe, "x", self.path, "-o" + self.extract_to, "-y"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            self._set_extract("7z 解压失败：" + (r.stderr or "")[:150], "error")
            self._set(state="done")
        else:
            self._set_extract("解压完成", "done")
            self._set(state="done")


# ---------- 任务表 ----------
_tasks = {}


def rebuild_tasks():
    global _tasks
    data = load_manifest()
    old = _tasks
    fresh = {}
    for cfg in data.get("tasks", []):
        tid = str(cfg.get("id", ""))
        if not tid:
            continue
        if tid in old and old[tid].cfg == cfg:      # 配置没变，复用实例（保留进度/线程）
            fresh[tid] = old[tid]
        else:
            fresh[tid] = Task(cfg)
    _tasks = fresh


rebuild_tasks()


def find_task(tid):
    return _tasks.get(str(tid))


# ---------- Web UI ----------
HTML = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>模型下载管理器</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#14161a;color:#fff;font-family:"Microsoft YaHei",system-ui,sans-serif;padding:24px}
.wrap{max-width:900px;margin:0 auto}
.box{background:#1e2127;border:1px solid #343a44;border-radius:12px;padding:22px;margin-bottom:18px}
h1{font-size:21px;margin:0 0 4px}.sub{color:#b9c0cb;font-size:13px;margin-bottom:6px}
.card{background:#23272e;border:1px solid #343a44;border-radius:10px;padding:16px;margin-top:14px}
.src{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.src b{font-size:16px}
.badge{font-size:12px;padding:3px 10px;border-radius:12px;background:#2c313a;color:#cbd2dd;white-space:nowrap}
.badge.on{background:#1b4d2e;color:#7ee2a8}.badge.done{background:#4a3a12;color:#ffd97a}
.badge.pause{background:#4a2a2a;color:#ff9a9a}.badge.err{background:#4a2020;color:#ff8a8a}
.bar{height:12px;background:#2c313a;border-radius:8px;overflow:hidden;margin:11px 0 8px}
.fill{height:100%;width:0;transition:width .4s;background:linear-gradient(90deg,#4a8cff,#6ea8ff)}
.fill.paused{background:linear-gradient(90deg,#a55,#d88)}.fill.done{background:linear-gradient(90deg,#37b58a,#7ee2a8)}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:9px;margin-top:8px}
.kv{background:#2c313a;border-radius:8px;padding:9px 11px}
.kv .l{color:#aab2bf;font-size:11px}.kv .v{font-size:15px;margin-top:3px;font-weight:600}
.btns{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
button{background:#3a4250;color:#fff;border:1px solid #4a5464;border-radius:8px;padding:8px 16px;font-size:14px;cursor:pointer}
button:hover{background:#4a5464}button.primary{background:#2563eb;border-color:#2563eb}
button:disabled{opacity:.45;cursor:not-allowed}
.note{color:#9aa4b2;font-size:12px;margin-top:9px;line-height:1.6}
input,select{background:#2c313a;color:#fff;border:1px solid #454f5e;border-radius:8px;padding:9px 11px;font-size:14px;outline:none}
input:focus{border-color:#2563eb}
.form{display:grid;grid-template-columns:1fr 2fr;gap:10px;margin-top:12px}
.form label{font-size:12px;color:#b9c0cb;display:block;margin-bottom:4px}
.form .full{grid-column:1/-1}
.msg{color:#7ee2a8;font-size:13px;min-height:18px;margin-top:8px}
.extract{margin-top:10px;padding-top:10px;border-top:1px dashed #3a4250;color:#e0a0f0;font-size:13px}
</style></head><body>
<div class="wrap">
<div class="box">
<h1>模型下载管理器</h1>
<div class="sub">每个任务可单独「开始 / 暂停 / 继续 / 取消」；暂停后不再下载，继续从断点接上。全部在本机运行。</div>
<div id="list"></div>
</div>
<div class="box">
<h1 style="font-size:18px">添加下载任务</h1>
<div class="sub">填入任意直链即可下载，支持断点续传。保存路径相对项目根目录填写。</div>
<div class="form">
<div><label>任务名称</label><input id="f-name" style="width:100%" placeholder="例如：某模型"></div>
<div><label>下载网址（直链）</label><input id="f-url" style="width:100%" placeholder="https://..."></div>
<div class="full"><label>保存路径（相对项目根，含文件名）</label><input id="f-path" style="width:100%" placeholder="tts/models/xxx.tar.bz2"></div>
<div><label>预期大小 MB（可留 0，自动识别）</label><input id="f-size" style="width:100%" type="number" value="0"></div>
<div><label>下载后解压</label><select id="f-extract" style="width:100%"><option value="0">不解压</option><option value="1">解压到同目录</option></select></div>
</div>
<div class="btns"><button class="primary" id="btn-add">添加任务</button></div>
<div class="msg" id="msg"></div>
</div>
</div>
<script>
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
const B={idle:'待开始',downloading:'下载中',paused:'已暂停',extracting:'解压中',done:'已完成',error:'出错',canceled:'已取消'};
function stateCls(s){return s==='downloading'||s==='extracting'?'on':s==='done'?'done':s==='paused'?'pause':s==='error'?'err':''}
function card(d){
  const pct=d.percent||0;
  const fillCls=d.state==='paused'?'paused':d.state==='done'?'done':'';
  let btns='';
  if(d.state==='idle'||d.state==='canceled'||d.state==='error')btns='<button class="primary" data-act="start">开始</button>';
  if(d.state==='downloading')btns='<button data-act="pause">暂停</button><button data-act="cancel">取消</button>';
  if(d.state==='paused')btns='<button class="primary" data-act="resume">继续</button><button data-act="cancel">取消</button>';
  if(d.state==='done')btns='<button data-act="open">打开所在目录</button>';
  const note=d.note?'<div class="note">'+esc(d.note)+'</div>':'';
  const err=d.error?'<div class="note" style="color:#ff9a9a">'+esc(d.error)+'</div>':'';
  const ex=d.extract&&d.extract.state!=='idle'?('<div class="extract">解压：'+esc(d.extract.text)+'</div>'):'';
  return '<div class="card" data-id="'+esc(d.id)+'">'+
   '<div class="src"><b>'+esc(d.name)+'</b><span class="badge '+stateCls(d.state)+'">'+(B[d.state]||d.state)+'</span></div>'+
   '<div class="bar"><div class="fill '+fillCls+'" style="width:'+pct+'%"></div></div>'+
   '<div class="grid">'+
    '<div class="kv"><div class="l">已下载</div><div class="v">'+esc(d.downloadedText)+'</div></div>'+
    '<div class="kv"><div class="l">总大小</div><div class="v">'+esc(d.sizeText)+'</div></div>'+
    '<div class="kv"><div class="l">速度</div><div class="v">'+esc(d.speedText)+'</div></div>'+
    '<div class="kv"><div class="l">剩余</div><div class="v">'+esc(d.eta||'—')+'</div></div>'+
   '</div>'+ex+note+err+
   '<div class="btns">'+btns+'</div></div>';
}
async function tick(){
  try{
    const d=await (await fetch('/api?t='+Date.now())).json();
    document.getElementById('list').innerHTML=d.tasks.map(card).join('')||'<div class="note">还没有任务，在下面添加。</div>';
    document.querySelectorAll('.card button').forEach(b=>{
      b.onclick=async()=>{
        const id=b.closest('.card').dataset.id, act=b.dataset.act;
        await fetch('/action',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({id:id,act:act})});
        tick();
      };
    });
  }catch(e){}
  setTimeout(tick,1200);
}
document.getElementById('btn-add').onclick=async()=>{
  const body={name:document.getElementById('f-name').value.trim(),
    url:document.getElementById('f-url').value.trim(),
    path:document.getElementById('f-path').value.trim(),
    size:parseInt(document.getElementById('f-size').value||'0'),
    extract:document.getElementById('f-extract').value==='1'};
  if(!body.name||!body.url||!body.path){document.getElementById('msg').textContent='名称、网址、保存路径都要填。';return}
  const r=await (await fetch('/add',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).json();
  document.getElementById('msg').textContent=r.ok?('已添加：'+body.name):('失败：'+(r.error||''));
  if(r.ok){['f-name','f-url','f-path'].forEach(i=>document.getElementById(i).value='');tick()}
};
tick();
</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api"):
            self._json({"tasks": [_tasks[k].snapshot() for k in _tasks]})
        elif self.path.startswith("/open"):
            tid = ""
            if "?" in self.path:
                q = self.path.split("?", 1)[1]
                for kv in q.split("&"):
                    if kv.startswith("id="):
                        tid = kv[3:]
            t = find_task(tid)
            if t and t.path:
                d = os.path.dirname(t.path)
                if os.path.isdir(d):
                    try:
                        if sys.platform == "win32":
                            os.startfile(d)
                        else:
                            subprocess.Popen(["xdg-open", d])
                    except Exception:
                        pass
            self._json({"ok": True})
        else:
            data = HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        except Exception:
            body = {}
        if self.path.startswith("/action"):
            t = find_task(body.get("id", ""))
            act = body.get("act", "")
            if not t:
                self._json({"ok": False, "error": "任务不存在"})
                return
            if act == "start":
                t.start()
            elif act == "pause":
                t.do_pause()
            elif act == "resume":
                t.do_resume()
            elif act == "cancel":
                t.do_cancel()
            self._json({"ok": True, "state": t.snapshot()["state"]})
        elif self.path.startswith("/add"):
            name = str(body.get("name", "")).strip()
            url = str(body.get("url", "")).strip()
            path = str(body.get("path", "")).strip()
            if not name or not url or not path:
                self._json({"ok": False, "error": "信息不全"})
                return
            tid = "u_" + re.sub(r"[^a-zA-Z0-9]", "", str(int(time.time() * 1000)))[-10:]
            cfg = {"id": tid, "name": name, "url": url, "path": path,
                   "size": int(body.get("size", 0) or 0),
                   "extract": bool(body.get("extract", False)),
                   "extract_to": os.path.splitext(path)[0] if body.get("extract") else "",
                   "note": "自定义任务"}
            data = load_manifest()
            data.setdefault("tasks", []).append(cfg)
            save_manifest(data)
            rebuild_tasks()
            self._json({"ok": True, "id": tid})
        else:
            self._json({"ok": False, "error": "未知操作"})


def main():
    print("=" * 56)
    print("模型下载管理器已启动")
    print("请用浏览器打开：http://127.0.0.1:%d" % PORT)
    print("关闭这个窗口即停止服务（下载任务也会停止）")
    print("=" * 56)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
