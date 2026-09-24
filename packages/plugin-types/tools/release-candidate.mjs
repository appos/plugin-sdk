#!/usr/bin/env node

/**
 * Recoverable lockstep release helper for the AppOS plugin SDK.
 *
 * The frozen manifest is immutable. Publication observations are written to
 * separate receipts. Public mutation is never implicit: only the explicit
 * publish-candidate and promote-candidate commands call npm mutators.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const PACKAGE_ORDER = [
  "@appos.space/plugin-types",
  "@appos.space/plugin-utils",
  "@appos.space/view-builders",
];
const PACKAGE_DIRS = {
  "@appos.space/plugin-types": "packages/plugin-types",
  "@appos.space/plugin-utils": "packages/plugin-utils",
  "@appos.space/view-builders": "packages/view-builders",
};

const toolPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(toolPath), "../../..");

function fail(message) {
  throw new Error(message);
}

function command(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : "pipe",
    timeout: options.timeout,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    fail(`${command} ${args.join(" ")} failed (${result.status})${detail ? `:\n${detail}` : ""}`);
  }
  return result;
}

function commandBuffer(commandName, args, options = {}) {
  const result = spawnSync(commandName, args, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: null,
    stdio: "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    fail(`${commandName} ${args.join(" ")} failed (${result.status}): ${result.stderr.toString("utf8").trim()}`);
  }
  return result.stdout;
}

function output(commandName, args, options = {}) {
  return command(commandName, args, options).stdout.trim();
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sha256Buffer(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sha512SRI(path) {
  return `sha512-${createHash("sha512").update(readFileSync(path)).digest("base64")}`;
}

function sha512BufferSRI(value) {
  return `sha512-${createHash("sha512").update(value).digest("base64")}`;
}

function sha256Text(value) {
  return createHash("sha256").update(value).digest("hex");
}

function json(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) fail(`unexpected positional argument: ${token}`);
    if (token === "--dry-run") {
      flags.dryRun = true;
      continue;
    }
    const key = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = argv[++i];
    if (!value || value.startsWith("--")) fail(`${token} requires a value`);
    flags[key] = value;
  }
  return flags;
}

function rejectUnknownFlags(flags, allowed) {
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key)) fail(`unknown option: --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
}

function required(flags, key) {
  const value = flags[key];
  if (!value) fail(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required`);
  return value;
}

function reviewedDigest(flags) {
  const digest = required(flags, "manifestSha256");
  if (!/^[0-9a-f]{64}$/.test(digest)) fail("--manifest-sha256 must be 64 lowercase hex characters");
  return digest;
}

function absoluteInput(value, label) {
  if (!isAbsolute(value)) fail(`${label} must be absolute: ${value}`);
  return resolve(value);
}

function canonicalProspectivePath(path, label) {
  const missing = [];
  let cursor = resolve(path);
  while (true) {
    let entry;
    try {
      entry = lstatSync(cursor);
    } catch (error) {
      if (error?.code !== "ENOENT") fail(`${label} cannot be inspected: ${cursor}: ${error.message}`);
    }
    if (entry) {
      let existing;
      try {
        existing = realpathSync(cursor);
      } catch (error) {
        fail(`${label} contains an unresolvable path component: ${cursor}: ${error.message}`);
      }
      return resolve(existing, ...missing);
    }
    const parent = dirname(cursor);
    if (parent === cursor) fail(`${label} has no resolvable ancestor: ${path}`);
    missing.unshift(basename(cursor));
    cursor = parent;
  }
}

function containsPath(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function protectedGitRoots(gitRoot) {
  const anchor = realpathSync(gitRoot);
  const top = canonicalProspectivePath(
    output("git", ["rev-parse", "--show-toplevel"], { cwd: anchor }),
    "source checkout",
  );
  const commonRaw = output("git", ["rev-parse", "--git-common-dir"], { cwd: anchor });
  const common = canonicalProspectivePath(
    isAbsolute(commonRaw) ? commonRaw : resolve(anchor, commonRaw),
    "Git common directory",
  );
  const worktrees = command("git", ["worktree", "list", "--porcelain", "-z"], { cwd: anchor }).stdout
    .split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => canonicalProspectivePath(line.slice("worktree ".length), "registered worktree"));
  const roots = [
    { path: common, kind: "Git common directory", priority: 3 },
    { path: top, kind: "source checkout", priority: 2 },
    ...worktrees.map((path) => ({
      path,
      kind: path === top ? "source checkout" : "registered worktree",
      priority: path === top ? 2 : 1,
    })),
  ];
  const unique = [];
  for (const entry of roots.sort((a, b) => b.path.length - a.path.length || b.priority - a.priority)) {
    if (!unique.some(({ path }) => path === entry.path)) unique.push(entry);
  }
  return unique;
}

export function absoluteOutside(path, label, gitRoot = repoRoot) {
  if (!isAbsolute(path)) fail(`${label} must be absolute: ${path}`);
  const normalized = canonicalProspectivePath(path, label);
  const protectedRoot = protectedGitRoots(gitRoot).find(({ path: root }) => containsPath(root, normalized));
  if (protectedRoot) {
    fail(`${label} must be outside every ${protectedRoot.kind}: ${normalized}`);
  }
  return normalized;
}

function assertNewPath(path, label) {
  if (existsSync(path)) fail(`${label} already exists: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
}

function git(...args) {
  return output("git", args, { cwd: repoRoot });
}

function sourceIdentity() {
  return {
    commit: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    status: git("status", "--porcelain=v1", "--untracked-files=all"),
  };
}

function assertClean(identity = sourceIdentity()) {
  if (identity.status !== "") fail("source checkout must be clean before release work");
  return identity;
}

function assertUnchanged(before) {
  const after = assertClean();
  if (after.commit !== before.commit || after.tree !== before.tree) {
    fail("source HEAD/tree changed during candidate freeze");
  }
}

function npmArgs(registry) {
  return registry ? ["--registry", registry] : [];
}

function npmView(spec, field, registry, { absentOK = false, env = {} } = {}) {
  const args = ["view", spec];
  if (field) args.push(field);
  args.push("--json", ...npmArgs(registry));
  const result = command("npm", args, { allowFailure: true, env });
  if (result.status !== 0) {
    if (absentOK && /E404|404 Not Found|is not in this registry/.test(`${result.stdout}\n${result.stderr}`)) {
      return null;
    }
    fail(`npm registry read failed for ${spec}: ${(result.stderr || result.stdout).trim()}`);
  }
  const text = result.stdout.trim();
  return text ? JSON.parse(text) : null;
}

function normalizeTagMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

function exactTagMap(actual, expected) {
  return JSON.stringify(normalizeTagMap(actual)) === JSON.stringify(normalizeTagMap(expected));
}

export function classifyPromotionTagMap(manifest, name, actual) {
  const normalized = normalizeTagMap(actual);
  if (exactTagMap(normalized, manifest.expectedPostStageTagMaps[name])) return "staged";
  if (exactTagMap(normalized, manifest.expectedFinalTagMaps[name])) return "promoted";
  fail(`pre-promotion tag map conflicts with the reviewed candidate for ${name}`);
}

export function classifyPromotionTagMaps(manifest, maps) {
  return Object.fromEntries(manifest.packageOrder.map((name) => [
    name,
    classifyPromotionTagMap(manifest, name, maps[name]),
  ]));
}

function registrySnapshot(registry, version, env = {}) {
  const maps = {};
  for (const name of PACKAGE_ORDER) {
    const existing = npmView(`${name}@${version}`, "version", registry, { absentOK: true, env });
    if (existing !== null) fail(`${name}@${version} already exists; choose a new lockstep patch`);
    maps[name] = normalizeTagMap(npmView(name, "dist-tags", registry, { absentOK: true, env }));
  }
  return maps;
}

function assertLockstepInputs(version) {
  const lock = json(join(repoRoot, "package-lock.json"));
  if (lock.version !== version) fail("package-lock top-level version is not lockstep");
  const expected = {
    "": version,
    "packages/plugin-types": version,
    "packages/plugin-utils": version,
    "packages/view-builders": version,
  };
  for (const [path, wanted] of Object.entries(expected)) {
    if (lock.packages?.[path]?.version !== wanted) fail(`package-lock version mismatch at ${path || "root"}`);
  }
}

function assertNextPatch(version, maps, candidateTag) {
  const latest = [...new Set(PACKAGE_ORDER.map((name) => maps[name].latest))];
  if (latest.length !== 1 || !/^\d+\.\d+\.\d+$/.test(latest[0] ?? "")) {
    fail(`registry latest tags are not one lockstep semver: ${JSON.stringify(latest)}`);
  }
  const [major, minor, patch] = latest[0].split(".").map(Number);
  const next = `${major}.${minor}.${patch + 1}`;
  if (version !== next) fail(`workspace version ${version} is not the next unused patch after ${latest[0]} (${next})`);
  for (const name of PACKAGE_ORDER) {
    if (Object.hasOwn(maps[name], candidateTag)) fail(`${name} already has the reserved ${candidateTag} dist-tag`);
  }
}

function canonicalRemoteHead(remote = "origin") {
  const line = output("git", ["ls-remote", remote, "refs/heads/main"], { cwd: repoRoot });
  const [head] = line.split(/\s+/);
  if (!/^[0-9a-f]{40}$/.test(head ?? "")) fail("origin/main could not be resolved exactly");
  return head;
}

function assertRemoteAncestor(commit) {
  const remote = canonicalRemoteHead();
  command("git", ["merge-base", "--is-ancestor", remote, commit], { cwd: repoRoot });
  return remote;
}

export function packPackageWithGitHead({
  name,
  version,
  commit,
  packageDir,
  staged,
  source,
  scratch,
  env = {},
}) {
  const sourcePackageJson = readFileSync(join(packageDir, "package.json"));
  const packRoot = join(scratch, "pack-roots", name.replace("@appos.space/", ""));
  if (existsSync(packRoot)) fail(`external package staging root already exists: ${packRoot}`);
  mkdirSync(dirname(packRoot), { recursive: true });
  cpSync(packageDir, packRoot, { recursive: true });
  const stagedPackageJsonPath = join(packRoot, "package.json");
  const packageJson = json(stagedPackageJsonPath);
  packageJson.gitHead = commit;
  chmodSync(stagedPackageJsonPath, 0o644);
  writeFileSync(stagedPackageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
  if (!readFileSync(join(packageDir, "package.json")).equals(sourcePackageJson)) {
    fail(`source package.json changed while staging ${name}`);
  }
  const existingTarballs = new Set(readdirSync(staged));
  command("npm", ["pack", packRoot, "--pack-destination", staged, "--ignore-scripts"], {
    cwd: source,
    inherit: true,
    env,
  });
  const created = readdirSync(staged).filter((item) => item.endsWith(".tgz") && !existingTarballs.has(item));
  if (created.length !== 1) fail(`npm pack did not create exactly one tarball for ${name}`);
  const tarball = join(staged, created[0]);
  const packed = inspectTarball(tarball, scratch, { name, version, commit });
  if (!readFileSync(join(packageDir, "package.json")).equals(sourcePackageJson)) {
    fail(`source package.json changed while packing ${name}`);
  }
  return {
    name,
    version,
    expectedGitHead: commit,
    tarball: created[0],
    sha256: sha256File(tarball),
    integrity: sha512SRI(tarball),
    packageJsonSHA256: packed.packageJsonSHA256,
    packedContentSHA256: packed.packedContentSHA256,
    inventory: packed.inventory,
    declarations: packed.declarations,
  };
}

function walkFiles(root, current = root) {
  const found = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) found.push(...walkFiles(root, path));
    else if (entry.isFile()) found.push(relative(root, path).split(sep).join("/"));
    else fail(`packed content contains unsupported filesystem entry: ${path}`);
  }
  return found.sort();
}

export function inspectTarball(tarball, scratch, expected = {}) {
  const listing = output("tar", ["-tzf", tarball], { cwd: scratch }).split("\n").filter(Boolean);
  if (new Set(listing).size !== listing.length) fail(`duplicate packed path in ${basename(tarball)}`);
  for (const path of listing) {
    if (!path.startsWith("package/") || path.startsWith("/") || path.split("/").includes("..")) {
      fail(`unsafe packed path in ${basename(tarball)}: ${path}`);
    }
  }
  const verbose = output("tar", ["-tvzf", tarball], { cwd: scratch }).split("\n").filter(Boolean);
  if (verbose.length !== listing.length || verbose.some((line) => !["-", "d"].includes(line[0]))) {
    fail(`packed content contains a link, device, or unsupported entry type: ${basename(tarball)}`);
  }
  const unpack = join(scratch, `inspect-${basename(tarball, ".tgz")}-${Date.now()}`);
  mkdirSync(unpack, { recursive: true });
  try {
    command("tar", ["-xzf", tarball, "-C", unpack]);
    const packageRoot = join(unpack, "package");
    const packageJson = json(join(packageRoot, "package.json"));
    if (expected.name && packageJson.name !== expected.name) fail(`package name mismatch in ${tarball}`);
    if (expected.version && packageJson.version !== expected.version) fail(`package version mismatch in ${tarball}`);
    if (expected.commit && packageJson.gitHead !== expected.commit) {
      fail(`embedded gitHead mismatch in ${tarball}: ${packageJson.gitHead ?? "(missing)"}`);
    }
    const inventory = walkFiles(packageRoot).map((path) => ({
      path,
      sha256: sha256File(join(packageRoot, path)),
    }));
    const declarations = Object.fromEntries(
      inventory.filter(({ path }) => path.endsWith(".d.ts")).map(({ path, sha256 }) => [path, sha256]),
    );
    return {
      packageJson,
      packageJsonSHA256: sha256File(join(packageRoot, "package.json")),
      packedContentSHA256: sha256Text(JSON.stringify(inventory)),
      inventory,
      declarations,
    };
  } finally {
    rmSync(unpack, { recursive: true, force: true });
  }
}

function loadManifest(path) {
  const manifest = json(path);
  if (manifest.schema !== 1) fail(`unsupported manifest schema: ${manifest.schema}`);
  for (const field of ["version", "commit", "tree", "originMain", "originURL", "candidateTag", "stableTag"]) {
    if (typeof manifest[field] !== "string" || manifest[field] === "") fail(`manifest field is invalid: ${field}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) fail("manifest version is not semver");
  if (!/^[0-9a-f]{40}$/.test(manifest.commit) || !/^[0-9a-f]{40}$/.test(manifest.originMain)) fail("manifest commit identity is invalid");
  if (!/^[0-9a-f]{40}$/.test(manifest.tree)) fail("manifest tree identity is invalid");
  if (manifest.candidateTag !== `candidate-${manifest.version.replaceAll(".", "-")}` || manifest.stableTag !== "latest") {
    fail("manifest tag names do not match the fixed release policy");
  }
  if (JSON.stringify(manifest.packageOrder) !== JSON.stringify(PACKAGE_ORDER)) {
    fail("manifest package order is not the required dependency order");
  }
  if (JSON.stringify(Object.keys(manifest.packages ?? {}).sort()) !== JSON.stringify([...PACKAGE_ORDER].sort())) {
    fail("manifest package records differ from the required package set");
  }
  const tarballs = new Set();
  for (const mapField of ["preStageTagMaps", "expectedPostStageTagMaps", "expectedFinalTagMaps"]) {
    const maps = manifest[mapField];
    if (JSON.stringify(Object.keys(maps ?? {}).sort()) !== JSON.stringify([...PACKAGE_ORDER].sort())) {
      fail(`manifest ${mapField} differs from the required package set`);
    }
    for (const name of PACKAGE_ORDER) {
      if (!maps[name] || Array.isArray(maps[name]) || Object.values(maps[name]).some((value) => typeof value !== "string")) {
        fail(`manifest ${mapField} is invalid for ${name}`);
      }
    }
  }
  for (const name of PACKAGE_ORDER) {
    const record = manifest.packages[name];
    if (record.name !== name || record.version !== manifest.version || record.expectedGitHead !== manifest.commit) {
      fail(`manifest package identity is invalid for ${name}`);
    }
    if (basename(record.tarball) !== record.tarball || !/^[A-Za-z0-9._-]+\.tgz$/.test(record.tarball)) {
      fail(`manifest tarball path is unsafe for ${name}`);
    }
    if (tarballs.has(record.tarball)) fail(`manifest tarball name is duplicated: ${record.tarball}`);
    tarballs.add(record.tarball);
    for (const field of ["sha256", "packageJsonSHA256", "packedContentSHA256"]) {
      if (!/^[0-9a-f]{64}$/.test(record[field] ?? "")) fail(`manifest ${field} is invalid for ${name}`);
    }
    if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(record.integrity ?? "")) fail(`manifest integrity is invalid for ${name}`);
    if (!Array.isArray(record.inventory) || record.inventory.length === 0) fail(`manifest inventory is invalid for ${name}`);
  }
  return manifest;
}

export function verifyCandidate(manifestPath, candidateDir, expectedDigest) {
  const manifest = loadManifest(manifestPath);
  const digest = sha256File(manifestPath);
  if (expectedDigest && digest !== expectedDigest) fail("candidate manifest digest mismatch");
  const scratch = mkdtempSync(join(tmpdir(), "appos-sdk-verify-"));
  try {
    for (const name of manifest.packageOrder) {
      const record = manifest.packages[name];
      if (!record) fail(`manifest record missing for ${name}`);
      const tarball = join(candidateDir, record.tarball);
      if (!existsSync(tarball)) fail(`candidate tarball missing: ${tarball}`);
      if (sha256File(tarball) !== record.sha256) fail(`tarball sha256 mismatch for ${name}`);
      if (sha512SRI(tarball) !== record.integrity) fail(`tarball integrity mismatch for ${name}`);
      const packed = inspectTarball(tarball, scratch, {
        name,
        version: manifest.version,
        commit: manifest.commit,
      });
      if (packed.packageJsonSHA256 !== record.packageJsonSHA256) fail(`package.json hash mismatch for ${name}`);
      if (packed.packedContentSHA256 !== record.packedContentSHA256) fail(`packed content mismatch for ${name}`);
      if (JSON.stringify(packed.inventory) !== JSON.stringify(record.inventory)) fail(`inventory mismatch for ${name}`);
      if (JSON.stringify(packed.declarations) !== JSON.stringify(record.declarations)) fail(`declarations mismatch for ${name}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { manifest, digest };
}

function freezeCandidate(flags) {
  const scratchRoot = absoluteOutside(required(flags, "scratch"), "scratch root");
  const outputRoot = absoluteOutside(required(flags, "output"), "output root");
  const registry = flags.registry ?? "https://registry.npmjs.org";
  assertNewPath(scratchRoot, "scratch root");
  assertNewPath(outputRoot, "output root");

  const before = assertClean();
  if (command("git", ["symbolic-ref", "-q", "HEAD"], { cwd: repoRoot, allowFailure: true }).status === 0) {
    fail("freeze-candidate must run from a fresh detached checkout");
  }
  const originMain = assertRemoteAncestor(before.commit);
  const originURL = git("remote", "get-url", "origin");
  const versions = Object.fromEntries([
    ["root", json(join(repoRoot, "package.json")).version],
    ...PACKAGE_ORDER.map((name) => [name, json(join(repoRoot, PACKAGE_DIRS[name], "package.json")).version]),
  ]);
  const uniqueVersions = [...new Set(Object.values(versions))];
  if (uniqueVersions.length !== 1 || !/^\d+\.\d+\.\d+$/.test(uniqueVersions[0])) {
    fail(`workspace versions are not one lockstep semver: ${JSON.stringify(versions)}`);
  }
  const version = uniqueVersions[0];
  const candidateTag = `candidate-${version.replaceAll(".", "-")}`;
  assertLockstepInputs(version);
  mkdirSync(scratchRoot);
  const npmUserConfig = join(scratchRoot, "empty.npmrc");
  writeFileSync(npmUserConfig, "");
  const npmEnv = {
    npm_config_cache: join(scratchRoot, "npm-cache"),
    npm_config_userconfig: npmUserConfig,
  };
  const preStageTagMaps = registrySnapshot(registry, version, npmEnv);
  assertNextPatch(version, preStageTagMaps, candidateTag);

  const source = join(scratchRoot, "source");
  const staged = join(scratchRoot, "staged");
  mkdirSync(staged);
  command("git", ["clone", "--no-local", "--no-hardlinks", "--no-tags", repoRoot, source]);
  command("git", ["checkout", "--detach", before.commit], { cwd: source });
  if (output("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: source })) {
    fail("disposable freeze checkout is dirty before build");
  }
  command("npm", ["ci", "--ignore-scripts"], { cwd: source, inherit: true, env: npmEnv });
  command("npm", ["run", "build"], { cwd: source, inherit: true, env: npmEnv });
  command("npm", ["test"], { cwd: source, inherit: true, env: npmEnv });
  command("npm", ["run", "lint"], { cwd: source, inherit: true, env: npmEnv });
  command("npm", ["run", "validate-schema"], { cwd: source, inherit: true, env: npmEnv });

  const packages = {};
  for (const name of PACKAGE_ORDER) {
    const packageDir = join(source, PACKAGE_DIRS[name]);
    packages[name] = packPackageWithGitHead({
      name,
      version,
      commit: before.commit,
      packageDir,
      staged,
      source,
      scratch: scratchRoot,
      env: npmEnv,
    });
  }

  const expectedPostStageTagMaps = {};
  const expectedFinalTagMaps = {};
  for (const name of PACKAGE_ORDER) {
    expectedPostStageTagMaps[name] = normalizeTagMap({ ...preStageTagMaps[name], [candidateTag]: version });
    expectedFinalTagMaps[name] = normalizeTagMap({ ...expectedPostStageTagMaps[name], latest: version });
  }
  const manifest = {
    schema: 1,
    version,
    commit: before.commit,
    tree: before.tree,
    originMain,
    originURL,
    registry,
    packageOrder: PACKAGE_ORDER,
    candidateTag,
    stableTag: "latest",
    preStageTagMaps,
    expectedPostStageTagMaps,
    expectedFinalTagMaps,
    packages,
  };
  const manifestScratch = join(staged, "manifest.json");
  writeJson(manifestScratch, manifest);

  const remoteAfter = canonicalRemoteHead(originURL);
  if (remoteAfter !== originMain) fail("origin/main moved during freeze; discard and re-plan the candidate");
  const tagsAfter = registrySnapshot(registry, version, npmEnv);
  if (JSON.stringify(tagsAfter) !== JSON.stringify(preStageTagMaps)) {
    fail("registry version or dist-tags changed during freeze; discard the candidate");
  }
  if (
    output("git", ["rev-parse", "HEAD"], { cwd: source }) !== before.commit
    || output("git", ["rev-parse", "HEAD^{tree}"], { cwd: source }) !== before.tree
    || output("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: source }) !== ""
  ) {
    fail("disposable freeze checkout HEAD/tree/status changed during packing");
  }
  assertUnchanged(before);

  const temporaryOutput = `${outputRoot}.tmp-${process.pid}`;
  mkdirSync(temporaryOutput);
  for (const entry of readdirSync(staged)) cpSync(join(staged, entry), join(temporaryOutput, entry));
  renameSync(temporaryOutput, outputRoot);
  const digest = sha256File(join(outputRoot, "manifest.json"));
  process.stdout.write(`${JSON.stringify({ output: outputRoot, manifest: join(outputRoot, "manifest.json"), sha256: digest, commit: before.commit })}\n`);
}

function verifyCandidateCommand(flags) {
  const manifestPath = absoluteInput(required(flags, "manifest"), "manifest path");
  const candidateDir = absoluteInput(flags.candidateDir ?? dirname(manifestPath), "candidate directory");
  const result = verifyCandidate(manifestPath, candidateDir, flags.manifestSha256);
  process.stdout.write(`${JSON.stringify({ ok: true, sha256: result.digest, commit: result.manifest.commit })}\n`);
}

function gitDir(repo, args, options = {}) {
  return output("git", ["--git-dir", repo, ...args], options);
}

function escrowCandidate(flags) {
  const manifestPath = absoluteInput(required(flags, "manifest"), "manifest path");
  const candidateDir = absoluteInput(flags.candidateDir ?? dirname(manifestPath), "candidate directory");
  const escrowRepo = absoluteOutside(required(flags, "repo"), "escrow repository");
  const expectedDigest = reviewedDigest(flags);
  const { manifest, digest } = verifyCandidate(manifestPath, candidateDir, expectedDigest);
  const tag = `sdk-v${manifest.version}-candidate-${digest}`;

  if (!existsSync(escrowRepo)) {
    mkdirSync(dirname(escrowRepo), { recursive: true });
    command("git", ["init", "--bare", escrowRepo]);
  }
  command("git", ["--git-dir", escrowRepo, "fetch", "--no-tags", repoRoot, "+refs/heads/*:refs/appos-import/*"]);
  command("git", ["--git-dir", escrowRepo, "cat-file", "-e", `${manifest.commit}^{commit}`]);
  const importedRefs = gitDir(escrowRepo, ["for-each-ref", "--format=%(refname)", "refs/appos-import"]).split("\n").filter(Boolean);
  for (const ref of importedRefs) command("git", ["--git-dir", escrowRepo, "update-ref", "-d", ref]);
  const existing = command("git", ["--git-dir", escrowRepo, "rev-parse", "--verify", `refs/tags/${tag}^{tag}`], { allowFailure: true });
  if (existing.status === 0) {
    verifyEscrow(escrowRepo, tag, digest);
    process.stdout.write(`${JSON.stringify({ repo: escrowRepo, tag, sha256: digest, reconciled: true })}\n`);
    return;
  }

  const index = join(mkdtempSync(join(tmpdir(), "appos-sdk-index-")), "index");
  const env = { GIT_INDEX_FILE: index };
  command("git", ["--git-dir", escrowRepo, "read-tree", "--empty"], { env });
  const prefix = `release-escrow/${digest}`;
  const assets = [{ path: `${prefix}/manifest.json`, source: manifestPath }];
  for (const name of manifest.packageOrder) {
    const record = manifest.packages[name];
    assets.push({ path: `${prefix}/${record.tarball}`, source: join(candidateDir, record.tarball) });
  }
  for (const asset of assets) {
    const blob = output("git", ["--git-dir", escrowRepo, "hash-object", "-w", asset.source]);
    command("git", ["--git-dir", escrowRepo, "update-index", "--add", "--cacheinfo", `100644,${blob},${asset.path}`], { env });
  }
  const tree = output("git", ["--git-dir", escrowRepo, "write-tree"], { env });
  const authorEnv = {
    GIT_AUTHOR_NAME: "AppOS SDK Release",
    GIT_AUTHOR_EMAIL: "release@appos.space",
    GIT_COMMITTER_NAME: "AppOS SDK Release",
    GIT_COMMITTER_EMAIL: "release@appos.space",
  };
  const commitResult = spawnSync("git", ["--git-dir", escrowRepo, "commit-tree", tree, "-p", manifest.commit], {
    input: `Escrow AppOS plugin SDK ${manifest.version}\n\nManifest-SHA256: ${digest}\n`,
    encoding: "utf8",
    env: { ...process.env, ...authorEnv },
  });
  if (commitResult.status !== 0) fail(commitResult.stderr.trim());
  const escrowCommit = commitResult.stdout.trim();
  const annotation = [
    `version ${manifest.version}`,
    `source ${manifest.commit}`,
    `escrow ${escrowCommit}`,
    `tree ${tree}`,
    `manifest-sha256 ${digest}`,
  ].join("\n");
  command("git", ["--git-dir", escrowRepo, "-c", "user.name=AppOS SDK Release", "-c", "user.email=release@appos.space", "tag", "-a", "-m", annotation, tag, escrowCommit]);
  verifyEscrow(escrowRepo, tag, digest);
  process.stdout.write(`${JSON.stringify({ repo: escrowRepo, tag, escrowCommit, tree, sha256: digest })}\n`);
}

function tagMessage(repo, tag) {
  const raw = gitDir(repo, ["cat-file", "-p", `refs/tags/${tag}`]);
  return raw.slice(raw.indexOf("\n\n") + 2);
}

function verifyEscrow(repo, tag, expectedDigest) {
  if (gitDir(repo, ["cat-file", "-t", `refs/tags/${tag}`]) !== "tag") fail("candidate ref is not an annotated tag");
  const escrowCommit = gitDir(repo, ["rev-parse", `refs/tags/${tag}^{commit}`]);
  const parents = gitDir(repo, ["rev-list", "--parents", "-n", "1", escrowCommit]).split(/\s+/);
  if (parents.length !== 2) fail("escrow commit must have exactly one parent");
  const message = tagMessage(repo, tag);
  const digest = message.match(/^manifest-sha256 ([0-9a-f]{64})$/m)?.[1];
  if (!digest || (expectedDigest && digest !== expectedDigest)) fail("escrow annotation manifest digest mismatch");
  const prefix = `release-escrow/${digest}`;
  const manifestBytes = command("git", ["--git-dir", repo, "show", `${escrowCommit}:${prefix}/manifest.json`]).stdout;
  if (sha256Text(manifestBytes) !== digest) fail("escrowed manifest bytes do not match the annotation digest");
  const manifestScratch = mkdtempSync(join(tmpdir(), "appos-sdk-escrow-manifest-"));
  const manifestScratchPath = join(manifestScratch, "manifest.json");
  writeFileSync(manifestScratchPath, manifestBytes);
  let manifest;
  try {
    manifest = loadManifest(manifestScratchPath);
  } finally {
    rmSync(manifestScratch, { recursive: true, force: true });
  }
  if (parents[1] !== manifest.commit) fail("escrow parent is not manifest.commit");
  if (gitDir(repo, ["rev-parse", `${manifest.commit}^{tree}`]) !== manifest.tree) fail("escrow source tree is not manifest.tree");
  const tree = gitDir(repo, ["rev-parse", `${escrowCommit}^{tree}`]);
  for (const line of [`version ${manifest.version}`, `source ${manifest.commit}`, `escrow ${escrowCommit}`, `tree ${tree}`]) {
    if (!message.split("\n").includes(line)) fail(`escrow annotation missing ${line}`);
  }
  const expectedPaths = [
    `${prefix}/manifest.json`,
    ...manifest.packageOrder.map((name) => `${prefix}/${manifest.packages[name].tarball}`),
  ].sort();
  const treeEntries = gitDir(repo, ["ls-tree", "-r", escrowCommit]).split("\n").filter(Boolean);
  const parsedEntries = treeEntries.map((line) => {
    const match = line.match(/^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/);
    if (!match) fail(`unparseable escrow tree entry: ${line}`);
    return { mode: match[1], type: match[2], object: match[3], path: match[4] };
  });
  if (parsedEntries.some(({ mode, type }) => mode !== "100644" || type !== "blob")) {
    fail("escrow tree contains a non-100644 blob entry");
  }
  const actualPaths = parsedEntries.map(({ path }) => path).sort();
  if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths)) fail("escrow tree violates the exact allowlist");
  for (const name of manifest.packageOrder) {
    const record = manifest.packages[name];
    const bytes = commandBuffer("git", ["--git-dir", repo, "show", `${escrowCommit}:${prefix}/${record.tarball}`]);
    if (sha256Buffer(bytes) !== record.sha256 || sha512BufferSRI(bytes) !== record.integrity) {
      fail(`escrowed tarball bytes do not match the manifest for ${name}`);
    }
  }
  return { manifest, digest, prefix, escrowCommit, tree };
}

function recoverCandidate(flags) {
  const remote = required(flags, "remote");
  const tag = required(flags, "tag");
  const recoveryRoot = absoluteOutside(required(flags, "recoveryRoot"), "recovery root");
  const sourceRoot = absoluteOutside(required(flags, "sourceRoot"), "source worktree");
  const scratchRoot = absoluteOutside(required(flags, "scratch"), "recovery scratch");
  const expectedDigest = reviewedDigest(flags);
  assertNewPath(recoveryRoot, "recovery root");
  assertNewPath(sourceRoot, "source worktree");
  assertNewPath(scratchRoot, "recovery scratch");
  mkdirSync(recoveryRoot);
  mkdirSync(scratchRoot);
  const fetchRepo = join(scratchRoot, "fetch.git");
  command("git", ["init", "--bare", fetchRepo]);
  command("git", ["--git-dir", fetchRepo, "fetch", "--no-tags", remote, `+refs/tags/${tag}:refs/tags/${tag}`]);
  const verified = verifyEscrow(fetchRepo, tag, expectedDigest);
  const expectedTag = `sdk-v${verified.manifest.version}-candidate-${verified.digest}`;
  if (tag !== expectedTag) fail(`candidate tag name does not bind the manifest digest: ${tag}`);
  const manifestPath = join(recoveryRoot, "manifest.json");
  writeFileSync(manifestPath, command("git", ["--git-dir", fetchRepo, "show", `${verified.escrowCommit}:${verified.prefix}/manifest.json`]).stdout, { flag: "wx" });
  for (const name of verified.manifest.packageOrder) {
    const tarball = verified.manifest.packages[name].tarball;
    writeFileSync(
      join(recoveryRoot, tarball),
      commandBuffer("git", ["--git-dir", fetchRepo, "show", `${verified.escrowCommit}:${verified.prefix}/${tarball}`]),
      { flag: "wx" },
    );
  }
  verifyCandidate(manifestPath, recoveryRoot, verified.digest);
  command("git", ["--git-dir", fetchRepo, "worktree", "add", "--detach", sourceRoot, verified.manifest.commit], { inherit: true });
  const sourceHead = output("git", ["rev-parse", "HEAD"], { cwd: sourceRoot });
  const sourceStatus = output("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: sourceRoot });
  const symbolic = command("git", ["symbolic-ref", "-q", "HEAD"], { cwd: sourceRoot, allowFailure: true });
  if (sourceHead !== verified.manifest.commit || sourceStatus || symbolic.status === 0) {
    fail("recovered source worktree is not clean, detached, and exact at manifest.commit");
  }
  const recoveryReceipt = join(recoveryRoot, "recovery-receipt.json");
  writeJson(recoveryReceipt, {
    schema: 1,
    candidateTag: tag,
    manifestSHA256: verified.digest,
    sourceCommit: verified.manifest.commit,
    escrowCommit: verified.escrowCommit,
    escrowTree: verified.tree,
  });
  chmodSync(recoveryReceipt, 0o444);
  process.stdout.write(`${JSON.stringify({ tag, sha256: verified.digest, recoveryRoot, sourceRoot, commit: sourceHead })}\n`);
}

function assertRecoveryProvenance(manifest, digest, recoveryRoot) {
  const receiptPath = join(recoveryRoot, "recovery-receipt.json");
  if (!existsSync(receiptPath)) fail("recovery provenance receipt is missing");
  const receipt = json(receiptPath);
  const expectedTag = `sdk-v${manifest.version}-candidate-${digest}`;
  if (
    receipt.schema !== 1
    || receipt.candidateTag !== expectedTag
    || receipt.manifestSHA256 !== digest
    || receipt.sourceCommit !== manifest.commit
    || !/^[0-9a-f]{40}$/.test(receipt.escrowCommit ?? "")
    || !/^[0-9a-f]{40}$/.test(receipt.escrowTree ?? "")
  ) {
    fail("recovery provenance receipt does not bind this reviewed candidate");
  }
}

function assertPublicationCwd(manifest) {
  const cwd = realpathSync(process.cwd());
  const top = realpathSync(output("git", ["rev-parse", "--show-toplevel"], { cwd }));
  if (cwd !== top) fail("publication helper must run from the source-worktree root");
  if (realpathSync(repoRoot) !== cwd) fail("publication helper must be executed from inside the recovered source worktree");
  if (output("git", ["rev-parse", "HEAD"], { cwd }) !== manifest.commit) fail("publication cwd HEAD is not manifest.commit");
  if (output("git", ["rev-parse", "HEAD^{tree}"], { cwd }) !== manifest.tree) fail("publication cwd tree is not manifest.tree");
  if (output("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd })) fail("publication cwd is dirty");
  if (command("git", ["symbolic-ref", "-q", "HEAD"], { cwd, allowFailure: true }).status === 0) fail("publication cwd must be detached");
  return cwd;
}

function allowedStageMap(manifest, name, actual) {
  const prior = manifest.preStageTagMaps[name];
  for (const [tag, value] of Object.entries(prior)) {
    if (actual[tag] !== value) return false;
  }
  for (const tag of Object.keys(actual)) {
    if (!(tag in prior) && tag !== manifest.candidateTag) return false;
  }
  return actual[manifest.candidateTag] === undefined || actual[manifest.candidateTag] === manifest.version;
}

function verifyPublishedRecord(manifest, name, registry, recoveryRoot) {
  const record = manifest.packages[name];
  const metadata = npmView(`${name}@${manifest.version}`, null, registry, { absentOK: true });
  if (metadata === null) return false;
  if (metadata.name !== name || metadata.version !== manifest.version || metadata.gitHead !== manifest.commit) {
    fail(`registry identity/gitHead conflict for ${name}@${manifest.version}`);
  }
  if (metadata.dist?.integrity !== record.integrity) fail(`registry integrity conflict for ${name}`);
  const download = mkdtempSync(join(tmpdir(), "appos-sdk-readback-"));
  try {
    command("npm", ["pack", `${name}@${manifest.version}`, "--pack-destination", download, "--ignore-scripts", ...npmArgs(registry)]);
    const tarballs = readdirSync(download).filter((entry) => entry.endsWith(".tgz"));
    if (tarballs.length !== 1) fail(`independent readback produced no unique tarball for ${name}`);
    const path = join(download, tarballs[0]);
    if (sha512SRI(path) !== record.integrity || sha256File(path) !== record.sha256) fail(`readback bytes differ for ${name}`);
    const packed = inspectTarball(path, download, { name, version: manifest.version, commit: manifest.commit });
    if (packed.packedContentSHA256 !== record.packedContentSHA256) fail(`readback packed content differs for ${name}`);
  } finally {
    rmSync(download, { recursive: true, force: true });
  }
  const localTarball = join(recoveryRoot, record.tarball);
  if (sha256File(localTarball) !== record.sha256) fail(`recovered bytes changed for ${name}`);
  return true;
}

export function prepareReceiptSession(
  receiptsRoot,
  payload,
  { gitRoot = repoRoot, sessionID = `${Date.now()}-${process.pid}-${randomUUID()}` } = {},
) {
  if (!/^[A-Za-z0-9._-]+$/.test(payload.phase ?? "")) fail(`receipt phase is unsafe: ${payload.phase}`);
  if (!/^[A-Za-z0-9._-]+$/.test(sessionID)) fail(`receipt session id is unsafe: ${sessionID}`);
  let root = absoluteOutside(receiptsRoot, "receipt root", gitRoot);
  try {
    mkdirSync(root, { recursive: true });
  } catch (error) {
    fail(`receipt root is not writable: ${root}: ${error.message}`);
  }
  root = absoluteOutside(root, "receipt root", gitRoot);
  const session = join(root, `${payload.phase}-${sessionID}`);
  try {
    mkdirSync(session);
  } catch (error) {
    if (error?.code === "EEXIST") fail(`receipt session collision: ${session}`);
    fail(`receipt root is not writable: ${root}: ${error.message}`);
  }
  const preflight = join(session, "preflight.json");
  try {
    writeJson(preflight, { schema: 1, ...payload });
    chmodSync(preflight, 0o444);
  } catch (error) {
    fail(`receipt root is not writable: ${session}: ${error.message}`);
  }
  return {
    root: session,
    write(kind, body) {
      return writeReceipt(session, kind, body);
    },
  };
}

function writeReceipt(receiptSession, kind, payload) {
  if (!/^[A-Za-z0-9._-]+$/.test(kind)) fail(`receipt kind is unsafe: ${kind}`);
  const path = join(receiptSession, `${kind}.json`);
  writeJson(path, payload);
  chmodSync(path, 0o444);
  return path;
}

function classifyStageState(manifest, registry, recoveryRoot) {
  const state = [];
  for (const name of manifest.packageOrder) {
    const tags = normalizeTagMap(npmView(name, "dist-tags", registry, { absentOK: true }));
    if (!allowedStageMap(manifest, name, tags)) fail(`unexpected pre-stage dist-tag map for ${name}`);
    const exists = verifyPublishedRecord(manifest, name, registry, recoveryRoot);
    state.push({ name, tags, exists });
  }
  return state;
}

function reconcileMutation(operation, readback, description) {
  try {
    operation();
  } catch (error) {
    if (!readback()) throw error;
    process.stderr.write(`[release] ${description} returned an error after the registry committed it; exact readback reconciled the outcome\n`);
  }
}

function publishCandidate(flags) {
  if (flags.dryRun) fail("publish-candidate has no dry-run shortcut; freeze and verify the immutable candidate instead");
  const manifestPath = absoluteInput(required(flags, "manifest"), "manifest path");
  const recoveryRoot = absoluteInput(required(flags, "recoveryRoot"), "recovery root");
  const registry = required(flags, "registry");
  const receipts = required(flags, "receipts");
  const expectedDigest = reviewedDigest(flags);
  const { manifest, digest } = verifyCandidate(manifestPath, recoveryRoot, expectedDigest);
  assertRecoveryProvenance(manifest, digest, recoveryRoot);
  const cwd = assertPublicationCwd(manifest);
  const receiptSession = prepareReceiptSession(receipts, {
    phase: "publish",
    manifestSHA256: digest,
    commit: manifest.commit,
    registry,
  }, { gitRoot: cwd });
  const initial = classifyStageState(manifest, registry, recoveryRoot);
  if (!initial.some(({ exists }) => exists)) {
    const currentMain = canonicalRemoteHead(manifest.originURL);
    if (currentMain !== manifest.originMain) {
      fail("origin/main moved before publication-started; discard and re-freeze the candidate");
    }
  }
  const observed = [];
  let publicationReceiptWritten = false;
  for (const initialRecord of initial) {
    const { name } = initialRecord;
    const tagsBefore = normalizeTagMap(npmView(name, "dist-tags", registry, { absentOK: true }));
    if (!allowedStageMap(manifest, name, tagsBefore)) fail(`unexpected pre-mutation dist-tag map for ${name}`);
    const exists = verifyPublishedRecord(manifest, name, registry, recoveryRoot);
    if (!exists) {
      const tarball = realpathSync(join(recoveryRoot, manifest.packages[name].tarball));
      const rel = relative(realpathSync(recoveryRoot), tarball);
      if (rel.startsWith("..") || isAbsolute(rel)) fail(`tarball escapes recovery root: ${tarball}`);
      reconcileMutation(
        () => command("npm", ["publish", tarball, "--access", "public", "--tag", manifest.candidateTag, ...npmArgs(registry)], { cwd, inherit: true, timeout: 120_000 }),
        () => verifyPublishedRecord(manifest, name, registry, recoveryRoot),
        `publish of ${name}@${manifest.version}`,
      );
    } else if (tagsBefore[manifest.candidateTag] === undefined) {
      reconcileMutation(
        () => command("npm", ["dist-tag", "add", `${name}@${manifest.version}`, manifest.candidateTag, ...npmArgs(registry)], { cwd, inherit: true, timeout: 120_000 }),
        () => normalizeTagMap(npmView(name, "dist-tags", registry))[manifest.candidateTag] === manifest.version,
        `candidate tag update for ${name}@${manifest.version}`,
      );
    }
    if (!verifyPublishedRecord(manifest, name, registry, recoveryRoot)) fail(`published package disappeared: ${name}`);
    const tagsAfter = normalizeTagMap(npmView(name, "dist-tags", registry));
    if (!allowedStageMap(manifest, name, tagsAfter) || tagsAfter[manifest.candidateTag] !== manifest.version) {
      fail(`staging tag reconciliation failed for ${name}`);
    }
    observed.push({ name, existed: exists, tagsBefore, tagsAfter });
    if (!publicationReceiptWritten) {
      receiptSession.write("publication-started", {
        schema: 1,
        manifestSHA256: digest,
        commit: manifest.commit,
        registry,
        firstExactPackage: name,
      });
      publicationReceiptWritten = true;
    }
    receiptSession.write(`package-${name.replace("@appos.space/", "")}`, {
      schema: 1,
      manifestSHA256: digest,
      commit: manifest.commit,
      registry,
      name,
      version: manifest.version,
      tags: tagsAfter,
      integrity: manifest.packages[name].integrity,
    });
  }
  const receipt = receiptSession.write("post-stage", {
    schema: 1,
    manifestSHA256: digest,
    commit: manifest.commit,
    registry,
    publicationStarted: true,
    observed,
  });
  process.stdout.write(`${JSON.stringify({ ok: true, phase: "stage", receipt, manifestSHA256: digest })}\n`);
}

function promoteCandidate(flags) {
  const manifestPath = absoluteInput(required(flags, "manifest"), "manifest path");
  const recoveryRoot = absoluteInput(required(flags, "recoveryRoot"), "recovery root");
  const registry = required(flags, "registry");
  const receipts = required(flags, "receipts");
  const expectedDigest = reviewedDigest(flags);
  const { manifest, digest } = verifyCandidate(manifestPath, recoveryRoot, expectedDigest);
  assertRecoveryProvenance(manifest, digest, recoveryRoot);
  const cwd = assertPublicationCwd(manifest);
  const receiptSession = prepareReceiptSession(receipts, {
    phase: "promote",
    manifestSHA256: digest,
    commit: manifest.commit,
    registry,
  }, { gitRoot: cwd });
  const versionRef = `refs/tags/v${manifest.version}`;
  const remoteTagLines = output("git", ["ls-remote", manifest.originURL, versionRef, `${versionRef}^{}`], { cwd })
    .split("\n").filter(Boolean).map((line) => line.split(/\s+/));
  const peeled = remoteTagLines.find(([, ref]) => ref === `${versionRef}^{}`)?.[0]
    ?? remoteTagLines.find(([, ref]) => ref === versionRef)?.[0];
  if (peeled !== manifest.commit) fail(`canonical v${manifest.version} does not point to manifest.commit`);
  const preflightMaps = {};
  for (const name of manifest.packageOrder) {
    if (!verifyPublishedRecord(manifest, name, registry, recoveryRoot)) fail(`cannot promote absent package ${name}`);
    preflightMaps[name] = normalizeTagMap(npmView(name, "dist-tags", registry));
  }
  classifyPromotionTagMaps(manifest, preflightMaps);
  const observed = [];
  for (const name of manifest.packageOrder) {
    const before = normalizeTagMap(npmView(name, "dist-tags", registry));
    const state = classifyPromotionTagMap(manifest, name, before);
    if (state === "promoted") {
      // Resumable skip.
    } else {
      reconcileMutation(
        () => command("npm", ["dist-tag", "add", `${name}@${manifest.version}`, "latest", ...npmArgs(registry)], { cwd, inherit: true, timeout: 120_000 }),
        () => normalizeTagMap(npmView(name, "dist-tags", registry)).latest === manifest.version,
        `latest promotion for ${name}@${manifest.version}`,
      );
    }
    const after = normalizeTagMap(npmView(name, "dist-tags", registry));
    if (JSON.stringify(after) !== JSON.stringify(manifest.expectedFinalTagMaps[name])) fail(`final tag map mismatch for ${name}`);
    observed.push({ name, before, after });
  }
  const receipt = receiptSession.write("final", { schema: 1, manifestSHA256: digest, commit: manifest.commit, registry, observed });
  process.stdout.write(`${JSON.stringify({ ok: true, phase: "final", receipt, manifestSHA256: digest })}\n`);
}

function verifyRegistry(flags) {
  const manifestPath = absoluteInput(required(flags, "manifest"), "manifest path");
  const recoveryRoot = absoluteInput(required(flags, "recoveryRoot"), "recovery root");
  const registry = required(flags, "registry");
  const phase = flags.phase ?? "stage";
  if (!["stage", "final"].includes(phase)) fail("--phase must be stage or final");
  const expectedDigest = reviewedDigest(flags);
  const { manifest, digest } = verifyCandidate(manifestPath, recoveryRoot, expectedDigest);
  assertRecoveryProvenance(manifest, digest, recoveryRoot);
  const maps = {};
  for (const name of manifest.packageOrder) {
    if (!verifyPublishedRecord(manifest, name, registry, recoveryRoot)) fail(`registry package missing: ${name}`);
    maps[name] = normalizeTagMap(npmView(name, "dist-tags", registry));
    const expected = phase === "final" ? manifest.expectedFinalTagMaps[name] : manifest.expectedPostStageTagMaps[name];
    if (JSON.stringify(maps[name]) !== JSON.stringify(expected)) fail(`${phase} tag map mismatch for ${name}`);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, phase, manifestSHA256: digest, maps })}\n`);
}

function help() {
  process.stdout.write(`Usage: ./release.sh <command> [options]\n\nCommands:\n  freeze-candidate   Build immutable tarballs + manifest outside the checkout\n  verify-candidate   Verify manifest, identities, hashes, declarations, inventory\n  escrow-candidate   Create/reconcile a digest-addressed annotated tag in a repo\n  recover-candidate  Fetch only the escrow tag and reconstruct exact bytes/source\n  publish-candidate  Stage recovered tarballs sequentially under candidate-X-Y-Z\n  promote-candidate  Promote staged packages to latest after vX.Y.Z is exact\n  verify-registry    Independently verify stage/final registry state\n\nThere is no one-shot version, workspace publish, default-tag, or automatic push path.\n`);
}

function main(argv) {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "help" || subcommand === "--help") return help();
  if (/^\d+\.\d+\.\d+$/.test(subcommand)) fail("one-shot release-by-version is disabled; use the staged candidate workflow");
  const flags = parseFlags(rest);
  if (flags.dryRun) fail("release mutation has no dry-run shortcut; freeze and verify the immutable candidate instead");
  const commands = {
    "freeze-candidate": { handler: freezeCandidate, allowed: ["scratch", "output", "registry"] },
    "verify-candidate": { handler: verifyCandidateCommand, allowed: ["manifest", "candidateDir", "manifestSha256"] },
    "escrow-candidate": { handler: escrowCandidate, allowed: ["manifest", "candidateDir", "repo", "manifestSha256"] },
    "recover-candidate": { handler: recoverCandidate, allowed: ["remote", "tag", "recoveryRoot", "sourceRoot", "scratch", "manifestSha256"] },
    "publish-candidate": { handler: publishCandidate, allowed: ["manifest", "recoveryRoot", "registry", "receipts", "manifestSha256"] },
    "promote-candidate": { handler: promoteCandidate, allowed: ["manifest", "recoveryRoot", "registry", "receipts", "manifestSha256"] },
    "verify-registry": { handler: verifyRegistry, allowed: ["manifest", "recoveryRoot", "registry", "phase", "manifestSha256"] },
  };
  const specification = commands[subcommand];
  if (!specification) fail(`unknown release command: ${subcommand}`);
  rejectUnknownFlags(flags, specification.allowed);
  specification.handler(flags);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(toolPath)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[release] ERROR ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
