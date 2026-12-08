"""Generate the iOS home icon from the locally installed Codex brand asset.

Requires Pillow: python -m pip install pillow
Run from any directory: python ios/generate_app_icon.py

Source: OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0, installed locally.
Package: app/resources/webview.asar
Asset: webview/assets/codex-home-hero-dark-still.f796a6dd82.png
The same Codex mark is used in codex-app-ga-logo.dfddfb85d7.png and selected
by the app's branding component for Codex (rather than ChatGPT).
The source PNG is preserved unmodified in icon-source/codex-mark.png.
"""

from pathlib import Path

from PIL import Image


def main() -> None:
    root = Path(__file__).resolve().parent
    source = root / "icon-source" / "codex-mark.png"
    output = root / "CodexRemote" / "Assets.xcassets" / "AppIcon.appiconset" / "AppIcon-1024.png"
    mark = Image.open(source).convert("RGBA")
    mark = mark.resize((1024, 1024), Image.Resampling.LANCZOS)
    # iOS supplies the home-screen corner mask. Fill the full square and remove
    # alpha for App Store / asset-catalog compatibility; no second rounded tile.
    icon = Image.new("RGB", (1024, 1024), (18, 18, 21))
    icon.paste(mark, (0, 0), mark)
    icon.save(output, optimize=True)
    print(output)


if __name__ == "__main__":
    main()
