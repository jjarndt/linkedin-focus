import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const projectFile = `{
  objects = {
    extension = { isa = PBXNativeTarget; name = "Focus Extension"; buildPhases = (resources); };
    resources = { isa = PBXResourcesBuildPhase; files = (manifestFile); };
    manifestFile = { isa = PBXBuildFile; fileRef = manifestReference; };
    manifestReference = { isa = PBXFileReference; path = "Resources/manifest.json"; };
  };
}`;

for (const parent of ["build", "DerivedData"]) {
  test(`Safari sync can run from a checkout under ${parent}`, { skip: process.platform !== "darwin" }, async (t) => {
    const temporary = await mkdtemp(join(tmpdir(), "linkedin-focus-sync-"));
    t.after(() => rm(temporary, { recursive: true, force: true }));
    const checkout = join(temporary, parent, "linkedin-focus");
    const source = join(checkout, "extension");
    const safariProject = join(checkout, "SafariProject");
    const resources = join(safariProject, "Focus", "Focus Extension", "Resources");
    const xcodeProject = join(safariProject, "Focus", "Focus.xcodeproj");
    const sync = join(checkout, "sync.sh");
    const manifest = '{"version":"1.3.2"}\n';
    await mkdir(source, { recursive: true });
    await mkdir(resources, { recursive: true });
    await mkdir(xcodeProject, { recursive: true });
    await copyFile(new URL("../sync.sh", import.meta.url), sync);
    await writeFile(join(source, "manifest.json"), manifest);
    await writeFile(join(resources, "manifest.json"), "{}");
    await writeFile(join(xcodeProject, "project.pbxproj"), projectFile);

    for (const artifact of ["build", "DerivedData", "Focus.appex"]) {
      const artifactResources = join(safariProject, artifact, "Resources");
      await mkdir(artifactResources, { recursive: true });
      await writeFile(join(artifactResources, "manifest.json"), "{}");
    }

    execFileSync("bash", [sync], { cwd: checkout });
    assert.equal(await readFile(join(resources, "manifest.json"), "utf8"), manifest);
  });
}
