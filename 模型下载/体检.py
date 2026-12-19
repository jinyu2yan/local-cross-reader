from pathlib import Path
import json
def run():
    base = Path(__file__).resolve().parents[1] / "ai-voice"
    root = base/"GPT-SoVITS-v5"/"GPT-SoVITS-v5-20261006"
    cpu = base/"vits-zh-aishell3"
    def ready(folder, files):
        return all((folder/name).is_file() and (folder/name).stat().st_size for name in files)
    def voice(vid):
        folder=root/"refs/voices"/vid
        try:
            rows=json.loads((folder/"manifest.json").read_text("utf-8-sig"))["refs"]
            return any(row.get("prompt") and ready(folder,[row["file"]]) for row in rows)
        except (OSError, ValueError, KeyError, TypeError):
            return False
    simple=ready(cpu,["vits-aishell3.onnx","tokens.txt","lexicon.txt","phone.fst","date.fst","number.fst"])
    gpt=ready(root,["runtime/python.exe","api.py","launch_api.py","GPT_SoVITS/pretrained_models/s1v3.ckpt","GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2Gv5turbo.pth","GPT_SoVITS/pretrained_models/gsv-v5-pretrained/vocoder.pth"])
    items=[]
    for name,ok in [("普通话 174 音色",simple),("GPT-SoVITS v5",gpt),("普通话解说男声",gpt and voice("gpt_bili_yunxi")),("大肥鱼",gpt and voice("gpt_dafeiyu"))]:
        items.append(dict(name=name,level="ok" if ok else "warn",detail="已安装" if ok else "可选，未就绪"))
    n=sum(it["level"]=="ok" for it in items)
    return dict(groups=[dict(title="本机语音文件",items=items)],summary=dict(ok=n,miss=0,warn=len(items)-n,conclusion="按需选择，无需全装。安装后重开阅读器，选择 AI 自然语音和对应音色。"),missing=[])
