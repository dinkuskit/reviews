import { appendFile, copyFile, lstat, mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_SCREENSHOTS = 8;
const SLUG = "dinkus-reviews";

function pathInside(root, target) {
  const rel = relative(root, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel;
}

async function boundedFile(root, path, maximum) {
  const base = await realpath(root);
  const file = await realpath(resolve(base, path));
  if (pathInside(base, file) === null) throw new Error("Artifact path leaves its allowed root");
  const rel = relative(base, file);
  const size = (await stat(file)).size;
  if (size < 1 || size > maximum) throw new Error("Artifact size is outside the supported range");
  const bytes = await readFile(file);
  if (bytes.length !== size) throw new Error("Artifact changed during read");
  return { path: file, rel, bytes };
}

// Listing trees are copied into the public release. A symlink may point at a
// file outside the repository; refuse that before anything is copied.
export async function assertConfinedDirectory(root, relativeDir) {
  if (typeof relativeDir !== "string" || relativeDir.length === 0 || relativeDir.includes("\0")) {
    throw new Error("Release listing path leaves the repository");
  }
  const base = await realpath(root);
  const source = resolve(base, relativeDir);
  const listed = await lstat(source).catch(() => null);
  if (!listed || (!listed.isDirectory() && !listed.isSymbolicLink())) {
    throw new Error("Release listing path leaves the repository");
  }
  const real = await realpath(source);
  if (pathInside(base, real) === null) throw new Error("Release listing path leaves the repository");
  await walkConfined(base, real, new Set());
}

async function walkConfined(base, dir, seen) {
  if (seen.has(dir)) return;
  seen.add(dir);
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await realpath(full).catch(() => null);
      if (!target || pathInside(base, target) === null) throw new Error("Release listing path leaves the repository");
      const targetStat = await lstat(target);
      if (targetStat.isDirectory()) await walkConfined(base, target, seen);
      continue;
    }
    if (entry.isDirectory()) await walkConfined(base, full, seen);
  }
}

async function rejectSymlinkComponents(rootReal, target) {
  const rel = pathInside(rootReal, target);
  if (rel === null) throw new Error("Listing image path leaves the manifest directory");
  let cursor = rootReal;
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part);
    const st = await lstat(cursor).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error)));
    if (!st) return;
    if (st.isSymbolicLink()) throw new Error("Listing image path leaves the manifest directory");
  }
}

function checkImage(path, bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return;
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return;
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return;
  throw new Error(`Unsupported image bytes: ${path}`);
}

// The pinned release-action (emdash-cms/emdash#4467) uploads release.artifacts images named
// by emdash-plugin.jsonc in its plugin-directory, relative to that manifest. The prepared
// manifest in .emdash-release carries the gated slug and version, so its images are copied
// beside it at the same relative paths, after the same checks the Action applies.
export async function prepareListingMedia({ root = ROOT, manifestFile, ref, githubOutput }) {
  const rootReal = await realpath(root);
  const manifestPath = resolve(rootReal, manifestFile);
  const manifestReal = await realpath(manifestPath).catch(() => null);
  if (!manifestReal || pathInside(rootReal, manifestReal) === null) throw new Error("Release manifest leaves the repository");
  const listingDirectory = dirname(manifestReal);
  const pluginDirectory = relative(rootReal, listingDirectory);
  if (pluginDirectory === ".." || pluginDirectory.startsWith(`..${sep}`) || isAbsolute(pluginDirectory) || /[\0\r\n]/.test(pluginDirectory)) {
    throw new Error("Invalid plugin directory");
  }
  const config = JSON.parse(await readFile(manifestReal, "utf8"));
  const version = config.version;
  if (!/^\d+\.\d+\.\d+$/.test(version) || ref !== `refs/tags/v${version}`) throw new Error("Release version does not match the gated tag");
  if (config.slug !== SLUG) throw new Error("Unexpected Reviews listing identity");
  const artifacts = config.release?.artifacts ?? {};
  const screenshots = artifacts.screenshots ?? [];
  if (!Array.isArray(screenshots) || screenshots.length > MAX_SCREENSHOTS) throw new Error("Too many listing screenshots");
  const entries = [artifacts.icon, artifacts.banner, ...screenshots].filter(Boolean);
  // Every image is read and checked before anything is copied.
  const images = [];
  for (const entry of entries) {
    const image = await boundedFile(rootReal, entry.file, MAX_IMAGE_BYTES);
    checkImage(image.rel, image.bytes);
    const dest = resolve(listingDirectory, entry.file);
    await rejectSymlinkComponents(listingDirectory, dest);
    images.push({ from: image.path, to: dest });
  }
  for (const { from, to } of images) {
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
  if (githubOutput) await appendFile(githubOutput, `plugin-directory=${pluginDirectory}\n`);
  return { pluginDirectory, images: images.map(({ to }) => relative(root, to)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await prepareListingMedia({ manifestFile: ".emdash-release/emdash-plugin.jsonc", ref: process.env.GITHUB_REF, githubOutput: process.env.GITHUB_OUTPUT });
}
