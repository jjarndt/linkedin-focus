#!/usr/bin/env python3
"""Validate the Xcode extension target's resource phase from a plist on stdin."""

import plistlib
import sys
from pathlib import Path


def resource_paths(objects, target):
    bundled = set()
    resource_sources = set()
    for phase_id in target["buildPhases"]:
        phase = objects[phase_id]
        if phase["isa"] != "PBXResourcesBuildPhase":
            continue
        for file_id in phase["files"]:
            reference = objects[objects[file_id]["fileRef"]]
            path = Path(reference["path"])
            bundled.add(path.name)
            if path.parts[:1] == ("Resources",):
                resource_sources.add(path.relative_to("Resources"))
    return bundled, resource_sources


def validate_resources(source, objects, target_name):
    target = next((
        obj for obj in objects.values()
        if obj["isa"] == "PBXNativeTarget" and obj["name"] == target_name
    ), None)
    if target is None:
        sys.exit(f"Error: Xcode target {target_name} not found.")

    bundled, resource_sources = resource_paths(objects, target)
    missing = sorted(
        path.name for path in source.iterdir()
        if not path.name.startswith(".") and path.name not in bundled
    )
    stale = sorted(str(path) for path in resource_sources if not (source / path).exists())
    if missing:
        print("Error: the Xcode project does not bundle these extension resources:", file=sys.stderr)
        print("  " + "\n  ".join(missing), file=sys.stderr)
    if stale:
        print("Error: the Xcode project still references removed resources:", file=sys.stderr)
        print("  " + "\n  ".join(stale), file=sys.stderr)
    if missing or stale:
        sys.exit(
            "Update the Copy Bundle Resources phase of the extension target "
            "or regenerate the Xcode project before syncing."
        )


if __name__ == "__main__":
    source, target_name = sys.argv[1:]
    objects = plistlib.loads(sys.stdin.buffer.read())["objects"]
    validate_resources(Path(source), objects, target_name)
