"""Build assets/workflow.gif, the README diagram, from index.html.

Run from the repository root (needs the impeccable skill and ImageMagick 7):

    impeccable font-fetch Manrope --out docs/readme-diagram/assets/fonts
    python3 -B docs/readme-diagram/build_gif.py

Each step in index.html's STATES is captured at 2x, held, then crossfaded into the next. The title row
cuts instantly, as real titles do, and the corners are rounded for GitHub's light theme.
"""
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SHOT = shutil.which("impeccable") or str(Path.home() / ".config/opencode/skills/impeccable/scripts/impeccable")
HOLD = [130, 190, 110, 130, 130, 190, 260]  # centiseconds per step; WAITING steps linger
W, H = 1600, 836

with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    frames = []
    for i in range(len(HOLD)):
        subprocess.run([SHOT, "shot", f"{(HERE / 'index.html').as_uri()}#{i}", "--viewport", f"{W}x{H}",
                        "--out", str(tmp / str(i))], check=True, capture_output=True)
        frames.append(tmp / str(i) / f"{W}x{H}.png")
    args = ["magick"]
    for i, src in enumerate(frames):
        nxt = frames[(i + 1) % len(frames)]
        args += ["-delay", str(HOLD[i]), str(src)]
        for k in (1, 2, 3):
            tween = tmp / f"tween-{i}-{k}.png"
            subprocess.run(["magick", src, nxt, "-compose", "blend", "-define", f"compose:args={k * 25}", "-composite",
                            "(", nxt, "-crop", f"{W}x210+0+0", ")", "-compose", "over", "-geometry", "+0+0", "-composite",
                            tween], check=True)
            args += ["-delay", "5", str(tween)]
    flat = tmp / "flat.gif"
    subprocess.run(args + ["-loop", "0", "-layers", "Optimize", str(flat)], check=True)
    mask = tmp / "mask.png"
    subprocess.run(["magick", "-size", f"{W}x{H}", "xc:black", "-fill", "white",
                    "-draw", f"roundrectangle 0,0 {W - 1},{H - 1} 36,36", mask], check=True)
    subprocess.run(["magick", flat, "-coalesce", "null:", mask, "-alpha", "off", "-compose", "CopyOpacity",
                    "-layers", "composite", "-layers", "Optimize", HERE.parents[1] / "assets/workflow.gif"], check=True)
