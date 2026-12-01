import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const registry = "https://registry.npmjs.org";

// Use the same package document and archive a public npm install needs.
export async function checkPublicPackage({ name, version, tagCommit }, request = fetch) {
  const metadata = await request(`${registry}/${encodeURIComponent(name)}`);
  if (!metadata.ok) return `npm package metadata returned HTTP ${metadata.status}`;
  const packument = await metadata.json();
  if (packument["dist-tags"]?.latest !== version) return `npm latest has not reached ${version}`;
  const release = packument.versions?.[version];
  if (release?.gitHead !== tagCommit) return `npm ${version} does not match the Git tag commit`;

  const filename = `${name.split("/").at(-1)}-${version}.tgz`;
  const tarball = `${registry}/${name}/-/${filename}`;
  if (release.dist?.tarball !== tarball || !release.dist.integrity?.startsWith("sha512-")) {
    return `npm ${version} has unexpected archive metadata`;
  }
  const archive = await request(tarball);
  if (!archive.ok) return `npm ${version} archive returned HTTP ${archive.status}`;
  const hash = createHash("sha512").update(Buffer.from(await archive.arrayBuffer())).digest("base64");
  return release.dist.integrity === `sha512-${hash}` ? null : `npm ${version} archive failed its integrity check`;
}

const request = (url, options) => fetch(url, {
  ...options,
  cache: "no-store",
  redirect: "error",
  signal: AbortSignal.timeout(10_000),
});

export async function resolveTagCommit(repo, version, token, lookup = request) {
  const github = `https://api.github.com/repos/${repo}/git`;
  const headers = {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const response = await lookup(`${github}/ref/tags/v${encodeURIComponent(version)}`, { headers });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub tag lookup returned HTTP ${response.status}`);
  let target = (await response.json()).object;
  while (target.type === "tag") {
    const annotated = await lookup(`${github}/tags/${target.sha}`, { headers });
    if (!annotated.ok) throw new Error(`GitHub annotated tag lookup returned HTTP ${annotated.status}`);
    target = (await annotated.json()).object;
  }
  if (target.type !== "commit") throw new Error(`Git tag v${version} does not point to a commit`);
  return target.sha;
}

async function main() {
  const { GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: repo, GITHUB_OUTPUT: output, GH_TOKEN: token, RELEASE_SHA: releaseSha } = process.env;
  const { name, version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const tag = `v${version}`;
  const tagCommit = await resolveTagCommit(repo, version, token);
  if (event === "workflow_run" && releaseSha !== tagCommit) {
    console.log(`Skipping Pages. The completed release does not match ${tag} on main.`);
    return;
  }
  if (!tagCommit) {
    if (event !== "push") throw new Error(`Git tag ${tag} is missing`);
    console.log(`Skipping Pages until Git tag ${tag} exists and its npm package is published.`);
    return;
  }

  const deadline = Date.now() + (event === "push" ? 0 : 9 * 60_000);
  let pending;
  do {
    try {
      pending = await checkPublicPackage({ name, version, tagCommit }, request);
    } catch (error) {
      pending = `npm request failed (${error.name})`;
    }
    if (!pending) {
      await appendFile(output, "ready=true\n");
      console.log(`Verified the public npm archive for ${tag}.`);
      return;
    }
    console.log(pending);
    if (Date.now() >= deadline) break;
    await setTimeout(15_000);
  } while (Date.now() < deadline);

  if (event !== "push") throw new Error(`Public npm package is not ready: ${pending}`);
  console.log(`Skipping Pages until the public npm package for ${tag} is ready.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
