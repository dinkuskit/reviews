import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const releaseWorkflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const ciWorkflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const clawsweeperWorkflow = readFileSync(
  new URL("../.github/workflows/clawsweeper-dispatch.yml", import.meta.url),
  "utf8",
);
const manifest = JSON.parse(
  readFileSync(new URL("../emdash-plugin.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gmu, ""),
);

const BANNED_LOCAL_SCRIPTS = [
  ".github/scripts/prepare-emdash-release.mjs",
  ".github/scripts/verify-registry-release.mjs",
  "scripts/registry-release-media.mjs",
  "plugin/scripts/bundle-and-verify.mjs",
  "plugin/scripts/verify-pds-release.mjs",
];

function jobBody(workflow, job) {
  const body = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z-]+:\n/u)[0];
  assert.ok(body, `missing job ${job}`);
  return body;
}

test("banned local release script copies do not exist", () => {
  for (const rel of BANNED_LOCAL_SCRIPTS) {
    assert.equal(
      existsSync(new URL(`../${rel}`, import.meta.url)),
      false,
      `banned local release script copy must not exist: ${rel} (root=${ROOT})`,
    );
  }
});

test("release workflow uses canonical read-only pack, clean-runner EmDash publish, and npm OIDC", () => {
  const active = releaseWorkflow.replace(/^\s*#.*$/gmu, "");
  assert.match(active, /^permissions: \{\}$/mu);
  assert.doesNotMatch(active, /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./u);

  const pack = jobBody(releaseWorkflow, "pack-emdash");
  const publishEmdash = jobBody(releaseWorkflow, "publish-emdash");
  const publishNpm = jobBody(releaseWorkflow, "publish-npm");

  assert.match(pack, /contents: read/u);
  assert.doesNotMatch(pack, /id-token:|attestations:/u);
  assert.match(pack, new RegExp(`slug:\\s*${manifest.slug}\\b`, "u"));
  assert.match(pack, /dinkuskit\/\.github\/\.github\/actions\/emdash-pack@[0-9a-f]{40}/u);

  assert.match(publishEmdash, /needs: \[pack-emdash\]/u);
  assert.match(publishEmdash, /id-token: write/u);
  assert.match(publishEmdash, /attestations: write/u);
  assert.doesNotMatch(publishEmdash, /actions\/checkout/u);
  assert.match(publishEmdash, new RegExp(`publisher-did:\\s*${manifest.publisher}\\b`, "u"));
  assert.match(publishEmdash, /dinkuskit\/\.github\/\.github\/actions\/emdash-publish@[0-9a-f]{40}/u);

  assert.match(publishNpm, /needs: \[pack-emdash, publish-emdash\]/u);
  assert.match(publishNpm, /id-token: write/u);
  assert.match(publishNpm, /dinkuskit\/\.github\/\.github\/workflows\/npm-publish\.yml@[0-9a-f]{40}/u);
});

test("CI wires release-drift-check pinned to the same dinkuskit/.github SHA as release.yml", () => {
  const releasePins = new Set(
    [...releaseWorkflow.matchAll(/uses:\s*dinkuskit\/\.github\/[^\s@]+@([0-9a-f]{40})/gu)].map((m) => m[1]),
  );
  assert.equal(releasePins.size, 1, `expected one pinned dinkuskit/.github SHA in release.yml, got ${[...releasePins]}`);
  const [toolkitSha] = releasePins;

  const driftJob = jobBody(ciWorkflow, "release-drift");
  assert.match(
    driftJob,
    new RegExp(`uses:\\s*dinkuskit/\\.github/\\.github/actions/release-drift-check@${toolkitSha}\\b`, "u"),
  );
  assert.match(driftJob, new RegExp(`toolkit-sha:\\s*${toolkitSha}\\b`, "u"));
});

test("every workflow pins GitHub Actions and reusable workflows to 40-char commit SHAs", () => {
  for (const [name, content] of [
    ["ci.yml", ciWorkflow],
    ["release.yml", releaseWorkflow],
    ["clawsweeper-dispatch.yml", clawsweeperWorkflow],
  ]) {
    const uses = [...content.matchAll(/uses:\s+([^\s#]+)/gu)].map((m) => m[1]);
    assert.ok(uses.length >= 1, `expected pinned actions in ${name}`);
    for (const ref of uses) {
      assert.match(ref, /@[0-9a-f]{40}$/u, `${name}: ref must be pinned to 40-char SHA: ${ref}`);
    }
  }
});
