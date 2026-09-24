import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  absoluteOutside,
  classifyPromotionTagMap,
  classifyPromotionTagMaps,
  inspectTarball,
  packPackageWithGitHead,
  prepareReceiptSession,
  verifyCandidate,
} from "./release-candidate.mjs";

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

function trackedSnapshot(cwd) {
  const paths = gitIn(cwd, ["ls-files", "-z"]).split("\0").filter(Boolean);
  return Object.fromEntries(paths.map((path) => [path, sha256(join(cwd, path))]));
}

function makeLinkedWorktreeFixture(scratch) {
  const primary = join(scratch, "primary");
  const linked = join(scratch, "linked");
  mkdirSync(primary);
  gitIn(primary, ["init"]);
  gitIn(primary, ["config", "user.name", "Release Test"]);
  gitIn(primary, ["config", "user.email", "release-test@appos.space"]);
  writeFileSync(join(primary, "README.md"), "fixture\n");
  gitIn(primary, ["add", "."]);
  gitIn(primary, ["commit", "-m", "fixture"]);
  gitIn(primary, ["worktree", "add", "--detach", linked, "HEAD"]);
  return { primary, linked };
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

test("packing injects gitHead only in an external package copy", () => {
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
    const tree = gitIn(source, ["rev-parse", "HEAD^{tree}"]);
    const original = readFileSync(packageJsonPath);
    chmodSync(packageJsonPath, 0o444);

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
    assert.equal(statSync(packageJsonPath).mode & 0o777, 0o444);
    assert.equal(gitIn(source, ["rev-parse", "HEAD"]), commit);
    assert.equal(gitIn(source, ["rev-parse", "HEAD^{tree}"]), tree);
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
  assert.match(nested.stderr, /scratch root must be outside every source checkout/);
});

test("external path guards resolve symlinks and protect every Git-owned root", () => {
  const scratch = mkdtempSync(join(tmpdir(), "appos-sdk-path-guard-"));
  try {
    const { primary, linked } = makeLinkedWorktreeFixture(scratch);
    const commonRaw = gitIn(linked, ["rev-parse", "--git-common-dir"]);
    const common = realpathSync(isAbsolute(commonRaw) ? commonRaw : resolve(linked, commonRaw));

    assert.throws(
      () => absoluteOutside(join(linked, "new"), "probe", linked),
      /outside every source checkout/,
    );
    assert.throws(
      () => absoluteOutside(join(primary, "new"), "probe", linked),
      /outside every registered worktree/,
    );
    assert.throws(
      () => absoluteOutside(join(common, "new"), "probe", linked),
      /outside every Git common directory/,
    );

    const sourceLink = join(scratch, "source-link");
    symlinkSync(linked, sourceLink);
    assert.throws(
      () => absoluteOutside(join(sourceLink, "new"), "probe", linked),
      /outside every source checkout/,
    );

    const safeTarget = join(scratch, "safe-target");
    const safeLink = join(scratch, "safe-link");
    mkdirSync(safeTarget);
    symlinkSync(safeTarget, safeLink);
    assert.equal(
      absoluteOutside(join(safeLink, "new"), "probe", linked),
      join(realpathSync(safeTarget), "new"),
    );

    const dangling = join(scratch, "dangling");
    symlinkSync(join(scratch, "missing-target"), dangling);
    assert.throws(
      () => absoluteOutside(join(dangling, "new"), "probe", linked),
      /unresolvable path component/,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("promotion admission supports exact partial resume and rejects all drift", () => {
  const names = [
    "@appos.space/plugin-types",
    "@appos.space/plugin-utils",
    "@appos.space/view-builders",
  ];
  const version = "3.0.3";
  const candidateTag = "candidate-3-0-3";
  const prior = { beta: "2.9.0", latest: "3.0.2" };
  const staged = { beta: "2.9.0", [candidateTag]: version, latest: "3.0.2" };
  const promoted = { beta: "2.9.0", [candidateTag]: version, latest: version };
  const manifest = {
    version,
    candidateTag,
    packageOrder: names,
    preStageTagMaps: Object.fromEntries(names.map((name) => [name, prior])),
    expectedPostStageTagMaps: Object.fromEntries(names.map((name) => [name, staged])),
    expectedFinalTagMaps: Object.fromEntries(names.map((name) => [name, promoted])),
  };

  assert.equal(classifyPromotionTagMap(manifest, names[0], staged), "staged");
  assert.equal(classifyPromotionTagMap(manifest, names[0], promoted), "promoted");
  assert.deepEqual(classifyPromotionTagMaps(manifest, {
    [names[0]]: promoted,
    [names[1]]: staged,
    [names[2]]: staged,
  }), {
    [names[0]]: "promoted",
    [names[1]]: "staged",
    [names[2]]: "staged",
  });

  for (const drift of [
    { ...staged, latest: "3.0.4" },
    { ...staged, [candidateTag]: "3.0.4" },
    { beta: "2.9.0", latest: "3.0.2" },
    { ...staged, surprise: "1.0.0" },
    { ...staged, beta: "2.9.1" },
  ]) {
    assert.throws(
      () => classifyPromotionTagMaps(manifest, {
        [names[0]]: promoted,
        [names[1]]: staged,
        [names[2]]: drift,
      }),
      /conflicts with the reviewed candidate/,
    );
  }
});

test("receipt sessions preflight external writable append-only storage", () => {
  const scratch = mkdtempSync(join(tmpdir(), "appos-sdk-receipts-"));
  const payload = {
    phase: "publish",
    manifestSHA256: "a".repeat(64),
    commit: "b".repeat(40),
    registry: "https://registry.invalid",
  };
  try {
    assert.throws(
      () => prepareReceiptSession("relative", payload, { gitRoot: root, sessionID: "relative" }),
      /must be absolute/,
    );
    const inSource = join(root, ".receipt-test-never-created");
    assert.throws(
      () => prepareReceiptSession(inSource, payload, { gitRoot: root, sessionID: "in-source" }),
      /outside every source checkout/,
    );
    assert.equal(existsSync(inSource), false);

    const receiptRoot = join(scratch, "receipts");
    const session = prepareReceiptSession(receiptRoot, payload, { gitRoot: root, sessionID: "fixed" });
    const preflight = join(session.root, "preflight.json");
    assert.equal(statSync(preflight).mode & 0o777, 0o444);
    const first = session.write("final", { ok: true });
    const firstBytes = readFileSync(first);
    assert.throws(() => session.write("final", { ok: false }), /EEXIST|file already exists/);
    assert.deepEqual(readFileSync(first), firstBytes);
    assert.throws(
      () => prepareReceiptSession(receiptRoot, payload, { gitRoot: root, sessionID: "fixed" }),
      /receipt session collision/,
    );

    const unwritable = join(scratch, "unwritable");
    mkdirSync(unwritable);
    chmodSync(unwritable, 0o555);
    try {
      assert.throws(
        () => prepareReceiptSession(unwritable, payload, { gitRoot: root, sessionID: "blocked" }),
        /receipt root is not writable/,
      );
    } finally {
      chmodSync(unwritable, 0o755);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("annotation docs pin thenable, field, render, and per-registration breaker limits", () => {
  const declarations = readFileSync(join(root, "packages/plugin-types/src/namespaces.ts"), "utf8");
  const readme = readFileSync(join(root, "packages/plugin-types/README.md"), "utf8");
  for (const text of [declarations, readme]) {
    const prose = text.replace(/\s*\*\s*/g, " ").replace(/\s+/g, " ");
    assert.match(prose, /reserves? the entire `then` key/);
    assert.match(prose, /128 characters? for `icon`/);
    assert.match(prose, /16 for `badge`/);
    assert.match(prose, /32 for `color`/);
    assert.match(prose, /256 for `tooltip`/);
    assert.match(prose, /three annotations render on (?:one|a) file row/);
    assert.match(prose, /Strikes are tracked per registration/);
    assert.match(prose, /same registration resets its count/);
    assert.match(prose, /third consecutive qualifying timeout/);
    assert.match(prose, /latches? the breaker until (?:its|that plugin) runtime reloads/);
  }
  assert.match(declarations, /then\?: never/);
});

test("successful freeze never rewrites either source checkout while packing", { timeout: 120_000 }, () => {
  const scratch = mkdtempSync(join(tmpdir(), "appos-sdk-freeze-success-"));
  try {
    const fixture = join(scratch, "fixture");
    const helperPath = join(fixture, "packages/plugin-types/tools/release-candidate.mjs");
    mkdirSync(dirname(helperPath), { recursive: true });
    cpSync(join(root, "packages/plugin-types/tools/release-candidate.mjs"), helperPath);
    writeFileSync(join(fixture, ".gitignore"), "node_modules/\n");
    writeFileSync(join(fixture, "package.json"), `${JSON.stringify({
      name: "freeze-fixture",
      private: true,
      version: "3.0.3",
      workspaces: ["packages/*"],
      scripts: {
        build: "node -e \"\"",
        test: "node -e \"\"",
        lint: "node -e \"\"",
        "validate-schema": "node -e \"\"",
      },
    }, null, 2)}\n`);

    const packageNames = [
      "@appos.space/plugin-types",
      "@appos.space/plugin-utils",
      "@appos.space/view-builders",
    ];
    for (const name of packageNames) {
      const short = name.split("/")[1];
      const packageRoot = join(fixture, "packages", short);
      mkdirSync(join(packageRoot, "dist"), { recursive: true });
      writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify({
        name,
        version: "3.0.3",
        files: ["dist"],
      }, null, 2)}\n`);
      writeFileSync(join(packageRoot, "dist", "index.d.ts"), `export type PackageName = ${JSON.stringify(name)};\n`);
    }

    const realNpm = spawnSync("which", ["npm"], { encoding: "utf8" }).stdout.trim();
    assert.ok(realNpm, "npm must be available for the freeze regression");
    const lock = spawnSync(realNpm, ["install", "--package-lock-only", "--ignore-scripts", "--offline"], {
      cwd: fixture,
      encoding: "utf8",
    });
    assert.equal(lock.status, 0, lock.stderr);

    gitIn(fixture, ["init"]);
    gitIn(fixture, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    gitIn(fixture, ["config", "user.name", "Release Test"]);
    gitIn(fixture, ["config", "user.email", "release-test@appos.space"]);
    gitIn(fixture, ["add", "."]);
    gitIn(fixture, ["commit", "-m", "fixture"]);
    const origin = join(scratch, "origin.git");
    const cloneOrigin = spawnSync("git", ["clone", "--bare", fixture, origin], { encoding: "utf8" });
    assert.equal(cloneOrigin.status, 0, cloneOrigin.stderr);
    gitIn(fixture, ["remote", "add", "origin", origin]);
    const commit = gitIn(fixture, ["rev-parse", "HEAD"]);
    const tree = gitIn(fixture, ["rev-parse", "HEAD^{tree}"]);
    gitIn(fixture, ["checkout", "--detach", commit]);
    const before = trackedSnapshot(fixture);

    const shimDir = join(scratch, "shim");
    const packLog = join(scratch, "packs.jsonl");
    mkdirSync(shimDir);
    const npmShim = join(shimDir, "npm");
    writeFileSync(npmShim, `#!/usr/bin/env node
const { appendFileSync, readFileSync, realpathSync } = require("node:fs");
const { basename, join, resolve, sep } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
function stop(message) { process.stderr.write(message + "\\n"); process.exit(97); }
if (args[0] === "view") {
  const spec = args[1];
  const field = args[2];
  if (field === "version" && spec.endsWith("@3.0.3")) {
    process.stderr.write("npm ERR! code E404\\n404 Not Found\\n");
    process.exit(1);
  }
  if (field === "dist-tags") {
    process.stdout.write(JSON.stringify({ latest: "3.0.2" }) + "\\n");
    process.exit(0);
  }
  stop("unexpected npm view: " + args.join(" "));
}
if (args[0] === "pack") {
  const source = realpathSync(process.env.FIXTURE_CLONE);
  if (realpathSync(process.cwd()) !== source) stop("npm pack cwd is not the detached clone");
  const packageRoot = realpathSync(resolve(args[1]));
  const packBase = realpathSync(process.env.FIXTURE_PACK_ROOT);
  if (!(packageRoot.startsWith(packBase + sep))) stop("npm pack input is not an external package copy");
  const short = basename(packageRoot);
  const sourceManifestPath = join(source, "packages", short, "package.json");
  const sourceBytes = readFileSync(sourceManifestPath);
  const sourceManifest = JSON.parse(sourceBytes);
  if (Object.hasOwn(sourceManifest, "gitHead")) stop("detached clone was rewritten before npm pack");
  const tracked = spawnSync("git", ["show", "HEAD:packages/" + short + "/package.json"], { cwd: source });
  if (tracked.status !== 0 || !sourceBytes.equals(tracked.stdout)) stop("detached clone manifest differs from HEAD during npm pack");
  const stagedManifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  if (stagedManifest.gitHead !== process.env.FIXTURE_COMMIT) stop("external package copy lacks the exact gitHead");
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).stdout.trim();
  const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: source, encoding: "utf8" }).stdout.trim();
  const status = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: source, encoding: "utf8" }).stdout.trim();
  if (head !== process.env.FIXTURE_COMMIT || tree !== process.env.FIXTURE_TREE || status) stop("detached clone identity changed during npm pack");
  appendFileSync(process.env.FIXTURE_PACK_LOG, JSON.stringify({ name: stagedManifest.name, packageRoot }) + "\\n");
}
const result = spawnSync(process.env.REAL_NPM, args, { cwd: process.cwd(), env: process.env, stdio: "inherit" });
process.exit(result.status == null ? 98 : result.status);
`);
    chmodSync(npmShim, 0o755);

    const freezeScratch = join(scratch, "freeze-scratch");
    const output = join(scratch, "candidate");
    const result = spawnSync(process.execPath, [
      helperPath,
      "freeze-candidate",
      "--scratch", freezeScratch,
      "--output", output,
      "--registry", "http://127.0.0.1:9",
    ], {
      cwd: fixture,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH}`,
        REAL_NPM: realNpm,
        FIXTURE_COMMIT: commit,
        FIXTURE_TREE: tree,
        FIXTURE_CLONE: join(freezeScratch, "source"),
        FIXTURE_PACK_ROOT: join(freezeScratch, "pack-roots"),
        FIXTURE_PACK_LOG: packLog,
      },
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const completed = JSON.parse(result.stdout.trim().split("\n").at(-1));
    assert.equal(completed.commit, commit);
    const verified = verifyCandidate(join(output, "manifest.json"), output, completed.sha256);
    assert.equal(verified.manifest.commit, commit);
    assert.deepEqual(verified.manifest.packageOrder, packageNames);

    assert.equal(gitIn(fixture, ["rev-parse", "HEAD"]), commit);
    assert.equal(gitIn(fixture, ["rev-parse", "HEAD^{tree}"]), tree);
    assert.equal(gitIn(fixture, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    assert.deepEqual(trackedSnapshot(fixture), before);

    const detached = join(freezeScratch, "source");
    assert.equal(gitIn(detached, ["rev-parse", "HEAD"]), commit);
    assert.equal(gitIn(detached, ["rev-parse", "HEAD^{tree}"]), tree);
    assert.equal(gitIn(detached, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    assert.deepEqual(trackedSnapshot(detached), before);
    const symbolic = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: detached, encoding: "utf8" });
    assert.notEqual(symbolic.status, 0);

    const packed = readFileSync(packLog, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(packed.map(({ name }) => name), packageNames);
    const canonicalPackRoot = realpathSync(join(freezeScratch, "pack-roots"));
    for (const { name, packageRoot } of packed) {
      assert.equal(JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).gitHead, commit);
      assert.equal(packageRoot.startsWith(`${canonicalPackRoot}/`), true, name);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
