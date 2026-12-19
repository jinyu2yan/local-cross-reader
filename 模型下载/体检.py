from pathlib import Path

def run():
    folder = Path(__file__).resolve().parents[1] / "ai-voice" / "vits-zh-aishell3"
    required = ["vits-aishell3.onnx","tokens.txt","lexicon.txt","phone.fst","date.fst","number.fst"]
    missing = [name for name in required if not (folder/name).is_file() or not (folder/name).stat().st_size]
    ready = not missing
    tip = "重开阅读器，在朗读设置中选择 AI 自然语音，再选普通话 001 至 174。" if ready else "点击下方的开始。若已下载原压缩包，请放在模型下载目录后再点开始。"
    return dict(groups=[dict(title="中文离线朗读",items=[dict(name="AISHELL-3",level="ok" if ready else "miss",detail="174 个音色" if ready else "待安装")])],summary=dict(ok=int(ready),miss=int(not ready),warn=0,conclusion=tip),missing=missing)
