"""LocalReader public GPT-SoVITS v5 Turbo, launched by the reader."""
import argparse
import os
from pathlib import Path
import runpy
import sys
import traceback

base = Path(__file__).resolve().parent
os.chdir(base)
parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, choices=[9880, 9881, 9882], required=True)
port = parser.parse_args().port
sys.stdout = sys.stderr = open(base / "reader-gpt.log", "a", encoding="utf8", buffering=1)
os.environ["PATH"] = str(base / "runtime") + os.pathsep + os.environ.get("PATH", "")
sys.path.insert(0, str(base))
sys.argv = ["api.py", "-g", "GPT_SoVITS/pretrained_models/s1v3.ckpt",
            "-s", "GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2Gv5turbo.pth",
            "-d", "cuda", "-hp", "-a", "127.0.0.1", "-p", str(port)]
try:
    runpy.run_path(str(base / "api.py"), run_name="__main__")
except Exception:
    traceback.print_exc()
    raise
