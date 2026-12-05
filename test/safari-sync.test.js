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

const macOSOnly = { skip: process.platform !== "darwin" };
const manifest = '{"version":"1.3.2"}\n';

async function syncFixture(t, parent, contents = projectFile) {
  const temporary = await mkdtemp(join(tmpdir(), "linkedin-focus-sync-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const checkout = join(temporary, parent, "linkedin-focus");
  const source = join(checkout, "extension");
  const safariProject = join(checkout, "SafariProject");
  const resources = join(safariProject, "Focus", "Focus Extension", "Resources");
  const xcodeProject = join(safariProject, "Focus", "Focus.xcodeproj");
  const scripts = join(checkout, "scripts");
  const sync = join(checkout, "sync.sh");
  const destination = join(resources, "manifest.json");
  await mkdir(source, { recursive: true });
  await mkdir(resources, { recursive: true });
  await mkdir(xcodeProject, { recursive: true });
  await mkdir(scripts, { recursive: true });
  await copyFile(new URL("../sync.sh", import.meta.url), sync);
  await copyFile(new URL("../scripts/validate-safari-resources.py", import.meta.url),
    join(scripts, "validate-safari-resources.py"));
  await writeFile(join(source, "manifest.json"), manifest);
  await writeFile(destination, "{}");
  await writeFile(join(xcodeProject, "project.pbxproj"), contents);
  return {
    safariProject,
    destination,
    run: () => execFileSync("bash", [sync], { cwd: checkout, stdio: "pipe", encoding: "utf8" }),
  };
}

for (const parent of ["build", "DerivedData"]) {
  test(`Safari sync can run from a checkout under ${parent}`, macOSOnly, async (t) => {
    const fixture = await syncFixture(t, parent);
    for (const artifact of ["build", "DerivedData", "Focus.appex"]) {
      const artifactResources = join(fixture.safariProject, artifact, "Resources");
      await mkdir(artifactResources, { recursive: true });
      await writeFile(join(artifactResources, "manifest.json"), "{}");
    }

    fixture.run();
    assert.equal(await readFile(fixture.destination, "utf8"), manifest);
  });
}

test("Safari sync rejects missing and stale resource references before copying", macOSOnly, async (t) => {
  const invalidProject = projectFile.replace("Resources/manifest.json", "Resources/removed.json");
  const fixture = await syncFixture(t, "workspace", invalidProject);

  assert.throws(fixture.run, (error) => {
    assert.equal(error.status, 1);
    assert.match(error.stderr, /does not bundle these extension resources:\n  manifest\.json/);
    assert.match(error.stderr, /still references removed resources:\n  removed\.json/);
    return true;
  });
  assert.equal(await readFile(fixture.destination, "utf8"), "{}");
});
