#!/usr/bin/env python3
"""Validate the Xcode extension target's resource phase from a plist on stdin."""

import plistlib
import sys
from pathlib import Path


def project_path(objects, parents, file_id, project_dir):
    # The converter puts file references in a group rooted at SOURCE_ROOT.
    path = Path()
    visited = set()
    while file_id is not None:
        if file_id in visited:
            sys.exit("Error: cyclic Xcode group reference.")
        visited.add(file_id)
        reference = objects[file_id]
        path = Path(reference.get("path", "")) / path
        tree = reference.get("sourceTree", "<group>")
        if tree == "SOURCE_ROOT" or path.is_absolute():
            break
        if tree != "<group>":
            return None
        file_id = parents.get(file_id)
    return (project_dir / path).resolve()


def resource_paths(objects, target, project_dir):
    parents = {
        child: group_id
        for group_id, group in objects.items() if group["isa"] == "PBXGroup"
        for child in group["children"]
    }
    destination = (project_dir / target["name"] / "Resources").resolve()
    resource_sources = set()
    for phase_id in target["buildPhases"]:
        phase = objects[phase_id]
        if phase["isa"] != "PBXResourcesBuildPhase":
            continue
        for file_id in phase["files"]:
            path = project_path(objects, parents, objects[file_id]["fileRef"], project_dir)
            if path and path.is_relative_to(destination):
                resource_sources.add(path.relative_to(destination))
    return resource_sources


def validate_resources(source, objects, target_name, project_dir):
    target = next((
        obj for obj in objects.values()
        if obj["isa"] == "PBXNativeTarget" and obj["name"] == target_name
    ), None)
    if target is None:
        sys.exit(f"Error: Xcode target {target_name} not found.")

    resource_sources = resource_paths(objects, target, project_dir)
    missing = sorted(
        path.name for path in source.iterdir()
        if not path.name.startswith(".") and Path(path.name) not in resource_sources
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
    source, target_name, project_dir = sys.argv[1:]
    objects = plistlib.loads(sys.stdin.buffer.read())["objects"]
    validate_resources(Path(source), objects, target_name, Path(project_dir))
