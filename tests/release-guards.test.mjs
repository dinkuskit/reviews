import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertConfinedDirectory, prepareListingMedia } from "../scripts/registry-release-media.mjs";
import { resolveReleaseOutput } from "../.github/scripts/prepare-emdash-release.mjs";
import {
  computePackageChecksum,
  expectedListingMedia,
  planVerification,
  resolvePdsEndpoint,
} from "../.github/scripts/verify-registry-release.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

async function listingFixture() {
  const root = await mkdtemp(join(tmpdir(), "reviews-guard-"));
  await mkdir(join(root, "assets/listing"), { recursive: true });
  await writeFile(join(root, "assets/listing/icon.png"), PNG);
  await mkdir(join(root, ".emdash-release"), { recursive: true });
  await writeFile(join(root, ".emdash-release/emdash-plugin.jsonc"), JSON.stringify({
    slug: "dinkus-reviews",
    version: "1.2.3",
    release: { artifacts: { icon: { file: "assets/listing/icon.png" } } },
  }));
  return root;
}

test("listing images are not written through a symlink outside the manifest directory", async () => {
  const root = await listingFixture();
  const outside = await mkdtemp(join(tmpdir(), "reviews-outside-"));
  try {
    await symlink(outside, join(root, ".emdash-release/assets"));
    const output = join(root, "github-output.txt");
    await assert.rejects(
      () => prepareListingMedia({
        root,
        manifestFile: ".emdash-release/emdash-plugin.jsonc",
        ref: "refs/tags/v1.2.3",
        githubOutput: output,
      }),
      /manifest directory|allowed root/,
    );
    assert.equal(await readFile(join(outside, "listing/icon.png")).then(() => "leaked", () => "absent"), "absent");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("plugin-directory output cannot add another GitHub output line", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviews-guard-"));
  const weird = join(root, "rel\ninjected");
  await mkdir(weird, { recursive: true });
  await writeFile(join(weird, "emdash-plugin.jsonc"), JSON.stringify({
    slug: "dinkus-reviews",
    version: "1.2.3",
    release: { artifacts: {} },
  }));
  const output = join(root, "github-output.txt");
  try {
    await assert.rejects(
      () => prepareListingMedia({
        root,
        manifestFile: "rel\ninjected/emdash-plugin.jsonc",
        ref: "refs/tags/v1.2.3",
        githubOutput: output,
      }),
      /plugin directory|allowed root|manifest/,
    );
    const written = await readFile(output, "utf8").catch(() => "");
    assert.equal(written.includes("injected"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registry media checksums do not read outside the repository", async () => {
  const outside = await mkdtemp(join(tmpdir(), "reviews-secret-"));
  const secret = join(outside, "secret.bin");
  await writeFile(secret, Buffer.from("not-a-listing-image"));
  const root = await mkdtemp(join(REPO, ".tmp-release-guard-"));
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({
    release: { artifacts: { icon: { file: secret } } },
  }));
  try {
    await assert.rejects(() => expectedListingMedia(manifest), /allowed root/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a publisher DID cannot retarget resolution with a parent segment", async () => {
  let requested = null;
  await assert.rejects(
    () => resolvePdsEndpoint("did:plc:abc/../../../did:plc:zzzzzzzzzzzzzzzzzzzzzzzz", async (url) => {
      requested = String(url);
      return { ok: false, status: 599, json: async () => ({}) };
    }),
    /unsupported publisher DID/,
  );
  assert.equal(requested, null);
});

test("a publisher PDS endpoint must be https without credentials", async () => {
  const document = (serviceEndpoint) => async () => ({
    ok: true,
    status: 200,
    json: async () => ({ service: [{ id: "#atproto_pds", serviceEndpoint }] }),
  });
  await assert.rejects(
    () => resolvePdsEndpoint("did:plc:abc", document("file:///tmp/pds")),
    /https/,
  );
  await assert.rejects(
    () => resolvePdsEndpoint("did:plc:abc", document("http://127.0.0.1/pds")),
    /https/,
  );
  const userinfo = ["user", "pass"].join(":");
  await assert.rejects(
    () => resolvePdsEndpoint("did:plc:abc", document(`https://${userinfo}@pds.example/`)),
    /https/,
  );
});

test("listing images copy beside the manifest as one plugin-directory output line", async () => {
  const root = await listingFixture();
  const output = join(root, "github-output.txt");
  try {
    const result = await prepareListingMedia({
      root,
      manifestFile: ".emdash-release/emdash-plugin.jsonc",
      ref: "refs/tags/v1.2.3",
      githubOutput: output,
    });
    assert.equal(result.pluginDirectory, ".emdash-release");
    assert.deepEqual(await readFile(join(root, ".emdash-release/assets/listing/icon.png")), PNG);
    assert.equal(await readFile(output, "utf8"), "plugin-directory=.emdash-release\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a release manifest symlink cannot leave the repository", async () => {
  const root = await listingFixture();
  const outside = await mkdtemp(join(tmpdir(), "reviews-manifest-"));
  try {
    const planted = join(outside, "emdash-plugin.jsonc");
    await writeFile(planted, await readFile(join(root, ".emdash-release/emdash-plugin.jsonc")));
    await rm(join(root, ".emdash-release/emdash-plugin.jsonc"));
    await symlink(planted, join(root, ".emdash-release/emdash-plugin.jsonc"));
    await assert.rejects(
      () => prepareListingMedia({
        root,
        manifestFile: ".emdash-release/emdash-plugin.jsonc",
        ref: "refs/tags/v1.2.3",
      }),
      /manifest|allowed root/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("listing trees are not accepted when a symlink leaves the repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviews-list-"));
  const outside = await mkdtemp(join(tmpdir(), "reviews-list-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), Buffer.from("outside-listing-bytes"));
    await mkdir(join(root, "assets"), { recursive: true });
    await symlink(outside, join(root, "assets/listing"));
    await assert.rejects(() => assertConfinedDirectory(root, "assets/listing"), /leaves the repository/);
    await rm(join(root, "assets/listing"));
    await mkdir(join(root, "assets/listing"), { recursive: true });
    await symlink(join(outside, "secret.txt"), join(root, "assets/listing/icon.png"));
    await assert.rejects(() => assertConfinedDirectory(root, "assets/listing"), /leaves the repository/);
    await assertConfinedDirectory(REPO, "assets/listing");
    await assertConfinedDirectory(REPO, "docs/registry-listing");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("the release output directory stays inside the repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviews-out-"));
  const outside = await mkdtemp(join(tmpdir(), "reviews-out-outside-"));
  try {
    for (const outDir of ["", ".", "..", outside, join(root, "..", "escape")]) {
      await assert.rejects(() => resolveReleaseOutput(root, outDir), /inside the repository/);
    }
    await symlink(outside, join(root, ".emdash-release"));
    await assert.rejects(() => resolveReleaseOutput(root, ".emdash-release"), /inside the repository/);
    const marker = join(outside, "keep.txt");
    await writeFile(marker, Buffer.from("keep"));
    assert.equal(await readFile(marker, "utf8"), "keep");
    await rm(join(root, ".emdash-release"));
    await mkdir(join(root, "inside-out"));
    const base = await realpath(root);
    assert.equal(await resolveReleaseOutput(root, ".emdash-release"), join(base, ".emdash-release"));
    assert.equal(await resolveReleaseOutput(root, "inside-out"), join(base, "inside-out"));
    assert.equal(await resolveReleaseOutput(root, join(base, "inside-out")), join(base, "inside-out"));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("confined nested release output directories allow missing parents but reject symlink ancestors", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviews-nested-out-"));
  const outside = await mkdtemp(join(tmpdir(), "reviews-nested-outside-"));
  try {
    const base = await realpath(root);
    assert.equal(
      await resolveReleaseOutput(root, "release-output/v0.1.0"),
      join(base, "release-output/v0.1.0"),
    );
    await mkdir(join(root, "existing-parent"), { recursive: true });
    assert.equal(
      await resolveReleaseOutput(root, "existing-parent/nested/v0.1.0"),
      join(base, "existing-parent/nested/v0.1.0"),
    );
    await symlink(outside, join(root, "escape-parent"));
    await assert.rejects(
      () => resolveReleaseOutput(root, "escape-parent/v0.1.0"),
      /inside the repository/,
    );
    await mkdir(join(outside, "existing-child"), { recursive: true });
    await assert.rejects(
      () => resolveReleaseOutput(root, "escape-parent/existing-child/v0.1.0"),
      /inside the repository/,
    );
    await symlink(join(outside, "missing-target"), join(root, "dangling-parent"));
    await assert.rejects(
      () => resolveReleaseOutput(root, "dangling-parent/v0.1.0"),
      /inside the repository/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("bundle verification needs both the publisher DID and the bundle file", () => {
  const slug = "dinkus-reviews";
  const version = "1.2.3";
  assert.throws(
    () => planVerification({ publisherDid: "did:plc:abc", bundleFile: "", slug, version }),
    /publisher DID and the bundle file/,
  );
  assert.throws(
    () => planVerification({ publisherDid: " ", bundleFile: "bundle.tar.gz", slug, version }),
    /publisher DID and the bundle file/,
  );
  assert.throws(
    () => planVerification({ publisherDid: "did:plc:abc", bundleFile: "bundle.tar.gz", slug: "", version }),
    /slug and --version/,
  );
  assert.equal(planVerification({ publisherDid: "did:plc:abc", bundleFile: "bundle.tar.gz", slug, version }), "pds");
  assert.equal(planVerification({ publisherDid: "", bundleFile: "", slug, version }), "registry");
});

test("registry media checksums follow the in-repository listing icon", async () => {
  const icon = await readFile(join(REPO, "assets/listing/icon.png"));
  const media = await expectedListingMedia("emdash-plugin.jsonc");
  assert.equal(media.icon.length, 1);
  assert.equal(media.icon[0].contentType, "image/png");
  assert.equal(media.icon[0].size, icon.length);
  assert.equal(media.icon[0].checksum, computePackageChecksum(icon));
  assert.deepEqual(media.banner, []);
  assert.deepEqual(media.screenshots, []);
});

test("registry media checksums do not follow a symlink out of the repository", async () => {
  const outside = await mkdtemp(join(tmpdir(), "reviews-secret-"));
  const secret = join(outside, "secret.bin");
  await writeFile(secret, Buffer.from("outside-listing-bytes"));
  const root = await mkdtemp(join(REPO, ".tmp-release-guard-"));
  const link = join(root, "icon.png");
  await symlink(secret, link);
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({
    release: { artifacts: { icon: { file: relative(REPO, link) } } },
  }));
  try {
    await assert.rejects(() => expectedListingMedia(relative(REPO, manifest)), /allowed root/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a publisher DID document is fetched only for an https PDS", async () => {
  let requested = null;
  const endpoint = await resolvePdsEndpoint("did:plc:abc", async (url) => {
    requested = String(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({ service: [{ id: "#atproto_pds", serviceEndpoint: "https://pds.example/xrpc" }] }),
    };
  });
  assert.equal(requested, "https://plc.directory/did:plc:abc");
  assert.equal(endpoint, "https://pds.example/xrpc");

  requested = null;
  await assert.rejects(
    () => resolvePdsEndpoint("did:web:user@evil.example", async (url) => {
      requested = String(url);
      return { ok: false, status: 599, json: async () => ({}) };
    }),
    /unsupported publisher DID/,
  );
  assert.equal(requested, null);
});
