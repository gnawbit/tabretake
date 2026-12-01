import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkPublicPackage, resolveTagCommit } from "../tools/check-pages-release.mjs";

const name = "@gnawbit/tabretake";
const version = "0.5.7";
const tagCommit = "candidate";
const archive = "test archive";
const root = "https://registry.npmjs.org";
const packageUrl = `${root}/${encodeURIComponent(name)}`;
const tarball = `${root}/${name}/-/tabretake-${version}.tgz`;
const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
const manifest = {
  "dist-tags": { latest: version },
  versions: { [version]: { gitHead: tagCommit, dist: { tarball, integrity } } },
};

test("Pages waits while npm latest still serves the previous version", async () => {
  const old = { ...manifest, "dist-tags": { latest: "0.5.6" } };
  const result = await checkPublicPackage({ name, version, tagCommit }, async (url) => {
    assert.equal(url, packageUrl);
    return Response.json(old);
  });
  assert.match(result, /latest has not reached/);
});

test("Pages verifies the real npm archive before publishing install links", async () => {
  const verify = (body, status) => checkPublicPackage({ name, version, tagCommit }, async (url) => {
    if (url === packageUrl) return Response.json(manifest);
    assert.equal(url, tarball);
    return new Response(body, { status });
  });
  assert.match(await verify(null, 404), /archive returned HTTP 404/);
  assert.match(await verify("corrupt", 200), /failed its integrity check/);
  assert.equal(await verify(archive, 200), null);
});

test("Pages rejects an npm version from a different commit", async () => {
  const result = await checkPublicPackage({ name, version, tagCommit: "different" }, async (url) => {
    assert.equal(url, packageUrl);
    return Response.json(manifest);
  });
  assert.match(result, /does not match the Git tag/);
});

test("Pages distinguishes a missing tag and resolves an annotated tag to its commit", async () => {
  const repo = "gnawbit/tabretake";
  const tagUrl = `https://api.github.com/repos/${repo}/git/ref/tags/v${version}`;
  assert.equal(await resolveTagCommit(repo, version, "", async (url) => {
    assert.equal(url, tagUrl);
    return new Response(null, { status: 404 });
  }), null);

  assert.equal(await resolveTagCommit(repo, version, "", async (url) => {
    if (url === tagUrl) return Response.json({ object: { type: "tag", sha: "signed-tag" } });
    assert.equal(url, `https://api.github.com/repos/${repo}/git/tags/signed-tag`);
    return Response.json({ object: { type: "commit", sha: tagCommit } });
  }), tagCommit);
});
