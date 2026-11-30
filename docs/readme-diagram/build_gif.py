"""Build the README's animated diagrams and the social preview in assets/ from the HTML pages beside this script.

Run from the repository root (needs the impeccable skill and ImageMagick 7):

    impeccable font-fetch Manrope --out docs/readme-diagram/assets/fonts
    python3 -B docs/readme-diagram/build_gif.py            # every diagram
    python3 -B docs/readme-diagram/build_gif.py partners   # one diagram
    python3 -B docs/readme-diagram/build_gif.py social     # assets/social-preview.png (upload it in GitHub settings)

Each step in a page's STATES is captured at 2x and held. workflow.gif and router.gif crossfade between steps, with
their top row cutting instantly as real titles do; partners.gif cuts like real check output. Corners are rounded for GitHub's
light theme.
"""
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SHOT = shutil.which("impeccable") or str(Path.home() / ".config/opencode/skills/impeccable/scripts/impeccable")
W = 1600
DIAGRAMS = {
    # page: (height, hold per step in centiseconds, crossfade frames, height of the row that cuts instantly)
    "workflow": (836, [130, 190, 110, 130, 130, 190, 260], 3, 210),
    "partners": (872, [90, 70, 70, 240, 280], 0, 0),
    "router": (932, [220, 240, 260, 280, 280], 1, 200),
}


def build(name):
    height, hold, tweens, cut = DIAGRAMS[name]
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        frames = []
        for i in range(len(hold)):
            subprocess.run([SHOT, "shot", f"{(HERE / f'{name}.html').as_uri()}#{i}", "--viewport", f"{W}x{height}",
                            "--out", str(tmp / str(i))], check=True, capture_output=True)
            frames.append(tmp / str(i) / f"{W}x{height}.png")
        args = ["magick"]
        for i, src in enumerate(frames):
            nxt = frames[(i + 1) % len(frames)]
            args += ["-delay", str(hold[i]), str(src)]
            for k in range(1, tweens + 1):
                tween = tmp / f"tween-{i}-{k}.png"
                blend = ["magick", src, nxt, "-compose", "blend", "-define",
                         f"compose:args={k * 100 // (tweens + 1)}", "-composite"]
                if cut:
                    blend += ["(", nxt, "-crop", f"{W}x{cut}+0+0", ")", "-compose", "over", "-geometry", "+0+0",
                              "-composite"]
                subprocess.run(blend + [tween], check=True)
                args += ["-delay", "5", str(tween)]
        # One palette built from every frame keeps the dark panels true to the design instead of drifting per frame.
        palette = tmp / "palette.png"
        sources = sorted(str(path) for path in tmp.rglob("*.png"))
        subprocess.run(["magick", *sources, "-append", "+dither", "-colors", "255", "-unique-colors", palette], check=True)
        flat = tmp / "flat.gif"
        subprocess.run(args + ["+dither", "-remap", str(palette), "-loop", "0", "-layers", "Optimize", str(flat)], check=True)
        mask = tmp / "mask.png"
        subprocess.run(["magick", "-size", f"{W}x{height}", "xc:black", "-fill", "white",
                        "-draw", f"roundrectangle 0,0 {W - 1},{height - 1} 36,36", mask], check=True)
        subprocess.run(["magick", flat, "-coalesce", "null:", mask, "-alpha", "off", "-compose", "CopyOpacity",
                        "-layers", "composite", "-layers", "Optimize", HERE.parents[1] / f"assets/{name}.gif"],
                       check=True)


def social():
    """The 1280x640 link preview, captured at 2x; GitHub has no API for it, so it is uploaded by hand."""
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run([SHOT, "shot", (HERE / "social.html").as_uri(), "--viewport", "2560x1280", "--out", tmp],
                       check=True, capture_output=True)
        shutil.copyfile(Path(tmp) / "2560x1280.png", HERE.parents[1] / "assets/social-preview.png")


for name in sys.argv[1:] or [*DIAGRAMS, "social"]:
    social() if name == "social" else build(name)
