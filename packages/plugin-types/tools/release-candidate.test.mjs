import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { inspectTarball, packPackageWithGitHead } from "./release-candidate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const release = join(root, "release.sh");

function run(args, cwd = root) {
  return spawnSync(release, args, { cwd, encoding: "utf8" });
}

function git(args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function gitIn(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function integrity(path) {
  return `sha512-${createHash("sha512").update(readFileSync(path)).digest("base64")}`;
}

test("one-shot and dry-run publication shortcuts fail closed", () => {
  const legacy = run(["3.0.3"]);
  assert.notEqual(legacy.status, 0);
  assert.match(legacy.stderr, /one-shot release-by-version is disabled/);

  const dry = run(["publish-candidate", "--dry-run"]);
  assert.notEqual(dry.status, 0);
  assert.match(dry.stderr, /no dry-run shortcut/);

  const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(rootPackage.scripts["publish:all"], undefined);
  assert.equal(rootPackage.scripts["publish:dry"], undefined);
  assert.equal(rootPackage.scripts["version:bump"], undefined);
  assert.doesNotMatch(readFileSync(release, "utf8"), /publish --workspaces|push --follow-tags/);
});

test("every package blocks direct directory publication", () => {
  for (const path of [
    "packages/plugin-types/package.json",
    "packages/plugin-utils/package.json",
    "packages/view-builders/package.json",
  ]) {
    const packageJson = JSON.parse(readFileSync(join(root, path), "utf8"));
    assert.match(packageJson.scripts.prepublishOnly, /Direct publish is disabled/);
  }
});

test("packed package identity includes the source commit binding", () => {
  const scratch = mkdtempSync(join(tmpdir(), "appos-sdk-helper-test-"));
  try {
    const packageRoot = join(scratch, "package");
    mkdirSync(join(packageRoot, "dist"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify({
      name: "@appos.space/plugin-types",
      version: "3.0.3",
      gitHead: "a".repeat(40),
    })}\n`);
    writeFileSync(join(packageRoot, "dist", "index.d.ts"), "export type Probe = true;\n");
    const tarball = join(scratch, "candidate.tgz");
    const packed = spawnSync("tar", ["-czf", tarball, "package"], { cwd: scratch, encoding: "utf8" });
    assert.equal(packed.status, 0, packed.stderr);
    const inspected = inspectTarball(tarball, scratch, {
      name: "@appos.space/plugin-types",
      version: "3.0.3",
      commit: "a".repeat(40),
    });
    assert.equal(inspected.packageJson.gitHead, "a".repeat(40));
    assert.deepEqual(Object.keys(inspected.declarations), ["dist/index.d.ts"]);
    assert.throws(
      () => inspectTarball(tarball, scratch, { commit: "b".repeat(40) }),
      /embedded gitHead mismatch/,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("packing injects gitHead but restores the disposable checkout byte-for-byte", () => {
  const scratch = mkdtempSync(join(tmpdir(), "appos-sdk-pack-restore-"));
  try {
    const source = join(scratch, "source");
    const packageDir = join(source, "packages", "probe");
    const staged = join(scratch, "staged");
    mkdirSync(join(packageDir, "dist"), { recursive: true });
    mkdirSync(staged);
    const packageJsonPath = join(packageDir, "package.json");
    writeFileSync(packageJsonPath, `${JSON.stringify({
      name: "@appos.space/probe",
      version: "3.0.3",
      files: ["dist"],
    }, null, 2)}\n`);
    writeFileSync(join(packageDir, "dist", "index.d.ts"), "export type Probe = true;\n");
    gitIn(source, ["init"]);
    gitIn(source, ["config", "user.name", "Release Test"]);
    gitIn(source, ["config", "user.email", "release-test@appos.space"]);
    gitIn(source, ["add", "."]);
    gitIn(source, ["commit", "-m", "fixture"]);
    const commit = gitIn(source, ["rev-parse", "HEAD"]);
    const original = readFileSync(packageJsonPath);

    const record = packPackageWithGitHead({
      name: "@appos.space/probe",
      version: "3.0.3",
      commit,
      packageDir,
      staged,
      source,
      scratch,
    });

    assert.deepEqual(readFileSync(packageJsonPath), original);
    assert.equal(gitIn(source, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    const packed = inspectTarball(join(staged, record.tarball), scratch, {
      name: "@appos.space/probe",
      version: "3.0.3",
      commit,
    });
    assert.equal(packed.packageJson.gitHead, commit);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("freeze roots must be absolute and outside the source checkout", () => {
  const relativePath = run(["freeze-candidate", "--scratch", "scratch", "--output", "output"]);
  assert.notEqual(relativePath.status, 0);
  assert.match(relativePath.stderr, /scratch root must be absolute/);

  const nested = run([
    "freeze-candidate",
    "--scratch", join(root, ".candidate-scratch"),
    "--output", join(tmpdir(), `appos-sdk-output-${process.pid}`),
  ]);
  assert.notEqual(nested.status, 0);
  assert.match(nested.stderr, /scratch root must be outside the source checkout/);
});

test("unknown options and missing reviewed digests fail closed", () => {
  const unknown = run(["verify-candidate", "--surprise", "yes"]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown option/);

  const missingDigest = run([
    "escrow-candidate",
    "--manifest", join(tmpdir(), "does-not-exist-manifest.json"),
    "--repo", join(tmpdir(), `does-not-exist-escrow-${process.pid}.git`),
  ]);
  assert.notEqual(missingDigest.status, 0);
});

test("escrow and recovery preserve every frozen tarball byte", () => {
  const scratch = mkdtempSync(join(tmpdir(), "appos-sdk-escrow-test-"));
  try {
    const candidate = join(scratch, "candidate");
    mkdirSync(candidate);
    const commit = git(["rev-parse", "HEAD"]);
    const tree = git(["rev-parse", "HEAD^{tree}"]);
    const originURL = git(["remote", "get-url", "origin"]);
    const packages = {};
    const names = [
      "@appos.space/plugin-types",
      "@appos.space/plugin-utils",
      "@appos.space/view-builders",
    ];
    for (const name of names) {
      const assembly = join(scratch, `assembly-${name.split("/")[1]}`);
      const packageRoot = join(assembly, "package");
      mkdirSync(join(packageRoot, "dist"), { recursive: true });
      writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify({ name, version: "3.0.3", gitHead: commit })}\n`);
      writeFileSync(join(packageRoot, "dist", "index.d.ts"), `export type PackageName = ${JSON.stringify(name)};\n`);
      const tarballName = `${name.replace("@", "").replace("/", "-")}-3.0.3.tgz`;
      const tarball = join(candidate, tarballName);
      const packedResult = spawnSync("tar", ["-czf", tarball, "package"], { cwd: assembly, encoding: "utf8" });
      assert.equal(packedResult.status, 0, packedResult.stderr);
      const inspected = inspectTarball(tarball, scratch, { name, version: "3.0.3", commit });
      packages[name] = {
        name,
        version: "3.0.3",
        expectedGitHead: commit,
        tarball: tarballName,
        sha256: sha256(tarball),
        integrity: integrity(tarball),
        packageJsonSHA256: inspected.packageJsonSHA256,
        packedContentSHA256: inspected.packedContentSHA256,
        inventory: inspected.inventory,
        declarations: inspected.declarations,
      };
    }
    const preStageTagMaps = Object.fromEntries(names.map((name) => [name, { latest: "3.0.2" }]));
    const expectedPostStageTagMaps = Object.fromEntries(names.map((name) => [name, { "candidate-3-0-3": "3.0.3", latest: "3.0.2" }]));
    const expectedFinalTagMaps = Object.fromEntries(names.map((name) => [name, { "candidate-3-0-3": "3.0.3", latest: "3.0.3" }]));
    const manifestPath = join(candidate, "manifest.json");
    writeFileSync(manifestPath, `${JSON.stringify({
      schema: 1,
      version: "3.0.3",
      commit,
      tree,
      originMain: commit,
      originURL,
      registry: "https://registry.npmjs.org",
      packageOrder: names,
      candidateTag: "candidate-3-0-3",
      stableTag: "latest",
      preStageTagMaps,
      expectedPostStageTagMaps,
      expectedFinalTagMaps,
      packages,
    }, null, 2)}\n`);
    const manifestSHA256 = sha256(manifestPath);
    const escrowRepo = join(scratch, "escrow.git");
    const escrow = run([
      "escrow-candidate",
      "--manifest", manifestPath,
      "--repo", escrowRepo,
      "--manifest-sha256", manifestSHA256,
    ]);
    assert.equal(escrow.status, 0, escrow.stderr);
    const { tag } = JSON.parse(escrow.stdout);

    const recoveryRoot = join(scratch, "recovered");
    const sourceRoot = join(scratch, "source");
    const recoveryScratch = join(scratch, "fetch");
    const recovered = run([
      "recover-candidate",
      "--remote", escrowRepo,
      "--tag", tag,
      "--recovery-root", recoveryRoot,
      "--source-root", sourceRoot,
      "--scratch", recoveryScratch,
      "--manifest-sha256", manifestSHA256,
    ]);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.ok(existsSync(join(recoveryRoot, "recovery-receipt.json")));
    assert.equal(sha256(join(recoveryRoot, "manifest.json")), manifestSHA256);
    for (const record of Object.values(packages)) {
      assert.deepEqual(readFileSync(join(recoveryRoot, record.tarball)), readFileSync(join(candidate, record.tarball)));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
