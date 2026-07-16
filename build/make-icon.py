"""Generate the app icon: a Shuffle-ish square with a click wheel.

Kept in-repo so the icon is reproducible rather than a mystery binary.
Run: python build/make-icon.py
"""
from PIL import Image, ImageDraw

SIZE = 1024
ACCENT = (37, 99, 235)      # same blue as the UI's --accent
WHEEL = (255, 255, 255)
CENTER = (37, 99, 235)


def rounded_square(size: int) -> Image.Image:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pad = size // 12
    d.rounded_rectangle(
        [pad, pad, size - pad, size - pad],
        radius=size // 6,
        fill=ACCENT,
    )

    # Click wheel: white ring with a hole, like a Shuffle's control pad.
    cx = cy = size // 2
    outer = size // 3
    inner = size // 9
    d.ellipse([cx - outer, cy - outer, cx + outer, cy + outer], fill=WHEEL)
    d.ellipse([cx - inner, cy - inner, cx + inner, cy + inner], fill=CENTER)
    return img


master = rounded_square(SIZE)

# .ico for Windows: several sizes so the taskbar, Start menu and Alt-Tab each
# get a crisp one rather than a smeared downscale.
master.save(
    "build/icon.ico",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)

# .png for electron-builder to derive the macOS .icns from.
master.resize((512, 512), Image.LANCZOS).save("build/icon.png")

print("wrote build/icon.ico and build/icon.png")
