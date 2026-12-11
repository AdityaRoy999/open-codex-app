"""Generate SideStore release metadata from the app actually packaged in an IPA."""

import argparse
import datetime
import json
import os
from pathlib import Path
import plistlib
import re
import zipfile


def update_source(ipa_path, source_path, repository):
    with zipfile.ZipFile(ipa_path) as archive:
        plists = [
            name for name in archive.namelist()
            if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)
        ]
        if len(plists) != 1:
            raise ValueError("Expected exactly one main application Info.plist in IPA")
        info = plistlib.loads(archive.read(plists[0]))

    version = info["CFBundleShortVersionString"]
    if not re.fullmatch(r"\d+(?:\.\d+){0,2}", version):
        raise ValueError(f"Invalid packaged version: {version!r}")
    data = json.loads(source_path.read_text(encoding="utf-8"))
    app = next(app for app in data["apps"] if app["bundleIdentifier"] == info["CFBundleIdentifier"])
    tag = f"v{version}"
    release = app["versions"][0]
    release.update(
        version=version,
        size=ipa_path.stat().st_size,
        date=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        downloadURL=f"https://github.com/{repository}/releases/download/{tag}/{ipa_path.name}",
        minOSVersion=info["MinimumOSVersion"],
        localizedDescription="Native Expo / React Native app with durable chat state, native image attachments, chat and project controls, and Apple Liquid Glass on supported iOS versions. Requires the updated desktop host for synchronization.",
    )
    # SideStore also verifies privacy declarations against the packaged app.
    app.setdefault("appPermissions", {})["privacy"] = {
        key: value for key, value in info.items()
        if key.startswith("NS") and key.endswith("UsageDescription")
    }
    source_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return version, tag


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ipa", type=Path)
    parser.add_argument("--source", type=Path, default=Path("apps.json"))
    parser.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY"))
    args = parser.parse_args()
    if not args.repository:
        parser.error("--repository or GITHUB_REPOSITORY is required")
    version, tag = update_source(args.ipa, args.source, args.repository)
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(f"version={version}\ntag={tag}\n")
    print(f"Verified IPA version {version}; prepared source for {tag}")
