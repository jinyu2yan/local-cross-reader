#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从官方发行页下载并校验普通话多音色包。"""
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                      # 项目根（下载管理器放在根下的 模型下载/）
MANIFEST = os.path.join(HERE, "任务清单.json")
sys.path.insert(0, HERE)
from pathlib import Path
import gsv_install as gsv
PORT = 9897
CHUNK = 64 * 1024

_lock = threading.Lock()


def run_checkup():
    """调用同目录的 体检.py，返回本机朗读功能就绪状态。"""
    try:
        import importlib.util
        path = os.path.join(HERE, "体检.py")
        spec = importlib.util.spec_from_file_location("_reader_checkup", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.run()
    except Exception as e:
        return {"groups": [], "summary": {"ok": 0, "warn": 0, "miss": 0,
                "conclusion": "体检失败：" + str(e)[:200]}, "missing": []}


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
        if self.id != "aishell3" and gsv.installed(self.id):
            self.s.update(state="done", downloaded=self.size)
            self.s["extract"].update(state="done", text="已安装，共用一个 GPT 底座")
            return
        if self.path and os.path.isfile(self.path):
            self.s["downloaded"] = os.path.getsize(self.path)
            self.s["state"] = "idle"
            if self.id == "aishell3" and (Path(self.extract_to)/"vits-zh-aishell3/vits-aishell3.onnx").is_file():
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
            if self.id != "aishell3":
                gsv.preflight(self.id, Path(self.path))
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            existing = os.path.getsize(self.part) if os.path.isfile(self.part) else 0
            # 若已完成文件存在，直接跳过
            if not existing and os.path.isfile(self.path):
                self._set(state="done", downloaded=os.path.getsize(self.path))
                self._finish_extract()
                return

            headers = {"User-Agent": "Mozilla/5.0"}
            if existing == self.size and existing:
                os.replace(self.part, self.path)
                self._finish_extract()
                return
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
            if self.size and final != self.size:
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
        import hashlib, tempfile
        from pathlib import Path
        try:
            self._set_extract("正在验证 SHA-256…")
            with open(self.path, "rb") as src:
                digest = hashlib.file_digest(src, "sha256").hexdigest()
            if digest != self.cfg["sha256"]:
                os.replace(self.path, self.path + ".invalid." + str(time.time_ns()))
                raise ValueError("文件与官方包不一致，已隔离。请重新开始下载。")
            if self.id != "aishell3":
                gsv.install(self.id, Path(self.path), self._set_extract)
                self._set_extract("安装完成，重开阅读器即可选择音色", "done")
                self._set(state="done")
                return
            root = Path(self.extract_to)
            root.mkdir(exist_ok=True, parents=True)
            folder = "vits-zh-aishell3"
            self._set_extract("校验通过，正在解压…")
            with tempfile.TemporaryDirectory(dir=root) as stage:
                with tarfile.open(self.path, "r|bz2") as tf:
                    for m in tf:
                        if m.isfile():
                            tf.extract(m, stage, filter="data")
                model = Path(stage) / folder
                if not (root / folder).exists():
                    os.replace(model, root / folder)
                else:
                    for item in model.iterdir():
                        os.replace(item, root / folder / item.name)
            self._set_extract("安装完成，请重开阅读器选择音色", "done")
            self._set(state="done")
        except Exception as e:
            self._set_extract("安装失败", "error")
            self._set(state="error", error=str(e)[:200])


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
html,body{scrollbar-width:none;-ms-overflow-style:none}
html::-webkit-scrollbar,body::-webkit-scrollbar,*::-webkit-scrollbar{display:none;width:0;height:0}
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
.chk{font-size:13px}.chk .g{margin:10px 0 4px;color:#cbd2dd;font-weight:600}
.chk .row{display:flex;gap:8px;padding:3px 0;align-items:flex-start}
.chk .m{min-width:52px;font-size:11px;padding:2px 6px;border-radius:6px;text-align:center;white-space:nowrap}
.chk .m.ok{background:#1b4d2e;color:#7ee2a8}.chk .m.warn{background:#4a3a12;color:#ffd97a}
.chk .m.miss{background:#4a2020;color:#ff8a8a}
.chk .nm{color:#dfe4ec}.chk .dt{color:#9aa4b2;font-size:12px}
.chk .concl{margin-top:10px;padding:10px 12px;border-radius:8px;background:#233043;color:#bcd6ff;font-size:13px}
body{padding:20px;background:#14161c;color:#eceef2}.box{border:0;background:transparent;padding:0;margin:0}
h1{font-size:22px;letter-spacing:.02em;margin-bottom:8px}.sub{line-height:1.65;max-width:680px;color:#b3b8c4}
.card{background:#1c2028;border-color:#313541;border-radius:15px}
.card.idle{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:19px 20px}
.card.idle .btns{margin:0;flex-shrink:0}.idle b{font-size:16px;font-weight:600}
button.primary{background:#9293ff;border:0;color:#151531;font-weight:600;padding:10px 16px;border-radius:10px}
button.primary:hover{background:#afb0ff}#btn-check{background:#292a42;color:#b8b9ff}
.note{color:#adb3c3;font-size:13px;margin-top:5px;max-width:620px}
@media(max-width:600px){.card.idle{align-items:flex-start;flex-direction:column;gap:12px;padding:14px}.grid{grid-template-columns:1fr 1fr}body{padding:12px}}
</style></head><body>
<div class="wrap">
<div class="box">
<h1>选择要安装的声音</h1>
<div class="sub">没有独立显卡，选第一项即可。想用 GPT，按显卡型号选一份底座，装好后可再选大肥鱼。</div>
<div class="btns"><button class="primary" id="btn-check">一键体检（看还差什么）</button><span id="chk-tip" class="sub" style="margin:0"></span></div>
<div id="check" class="chk"></div>
<div id="list"></div>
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
  if (d.state==='idle') return '<div class="card idle" data-id="'+esc(d.id)+'"><div><b>'+esc(d.name)+'</b>'+note+'</div><div class="btns"><button class="primary" data-act="start">'+(d.downloaded?'校验并安装':'下载 · '+esc(d.sizeText))+'</button></div></div>';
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
    document.getElementById('list').innerHTML=d.tasks.map(card).join('')||'<div class="note">找不到任务清单，请重新解压完整安装包。</div>';
    document.querySelectorAll('.card button').forEach(b=>{
      b.onclick=async()=>{
        const id=b.closest('.card').dataset.id, act=b.dataset.act;
        const result=await fetch('/action',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({id:id,act:act})});
        const reply=await result.json(); if(!reply.ok)alert(reply.error);
      };
    });
  }catch(e){}
  setTimeout(tick,1200);
}
const M={ok:'就绪',warn:'待启动',miss:'缺失'};
function renderCheck(r){
  if(!r||!r.groups||!r.groups.length){document.getElementById('check').innerHTML='';return}
  let h='';
  for(const g of r.groups){
    h+='<div class="g">'+esc(g.title)+'</div>';
    for(const it of g.items){
      h+='<div class="row"><span class="m '+it.level+'">'+M[it.level]+'</span>'+
         '<span><span class="nm">'+esc(it.name)+'</span>'+(it.detail?' <span class="dt">— '+esc(it.detail)+'</span>':'')+'</span></div>';
    }
  }
  h+='<div class="concl">'+esc(r.summary.conclusion)+'</div>';
  document.getElementById('check').innerHTML=h;
}
document.getElementById('btn-check').onclick=async()=>{
  const tip=document.getElementById('chk-tip');tip.textContent='正在检查本机文件…';
  try{
    const r=await (await fetch('/checkup?t='+Date.now())).json();
    renderCheck(r);tip.textContent='检查完成 · '+r.summary.ok+' 就绪 / '+r.summary.warn+' 待启动 / '+r.summary.miss+' 缺失';
  }catch(e){tip.textContent='检查失败：'+e}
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
        if self.path.startswith("/checkup"):
            self._json(run_checkup())
        elif self.path.startswith("/api"):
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
            if act in ("start", "resume") and t.id in ("gsv", "gsv50") and any(
                    x is not t and x.id in ("gsv", "gsv50") and x.s["state"] in
                    ("downloading", "extracting", "paused") for x in _tasks.values()):
                self._json({"ok": False, "error": "两个底座只选一个，请先完成或取消上一个下载"})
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
