import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function stripFencedCodeBlocks(markdown) {
  return markdown.replace(/^```[\s\S]*?^```/gm, "");
}

// The guides use plain ATX headings. GitHub removes punctuation before
// replacing spaces, so "Theme presets & vertical branding" has two hyphens.
function markdownAnchors(markdown) {
  const text = stripFencedCodeBlocks(markdown).replace(/<!--[\s\S]*?-->/g, "");
  const anchors = [];
  for (const [, heading] of text.matchAll(/^#{1,6} +(.+)$/gm)) {
    anchors.push(heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-"));
  }
  for (const [, name] of text.matchAll(/<a\s+name="([^"]+)"><\/a>/g)) anchors.push(name);
  return anchors;
}

// Keep the fragments used by earlier README links even after sections move
// into guides. CI checks out only the current revision, without old tags.
for (const [file, fragments] of Object.entries({
  "README.md": [
    "install", "quickstart", "agent-skill", "try-the-bundled-demo", "record-your-own-app",
    "browser-setup", "commands", "theme-presets--vertical-branding", "example-stories",
    "-real-world-showcase-proven-on-production-open-source-apps", "how-it-works", "roadmap",
    "fullscreen-portrait-video", "use-an-existing-screen-recording",
  ],
  "docs/README.zh-CN.md": [
    "安装", "快速开始", "agent-skill", "先跑内置示例", "录自己的网页", "浏览器设置", "命令",
    "主题预设与竖屏品牌配置", "实际项目案例", "-真实开源项目实测展台-real-world-showcase",
    "工作原理", "路线图", "全屏竖屏视频", "用已有录屏",
  ],
})) {
  test(`${file} keeps published anchors unique and reachable`, async () => {
    const content = await readFile(path.join(root, file), "utf8");
    const anchors = markdownAnchors(content);
    assert.deepEqual(fragments.filter(id => anchors.filter(anchor => anchor === id).length !== 1), [],
      "Missing or duplicate README anchors");

    // GitHub can skip scrolling between file views if the hash stays the same.
    const guideLinks = extractRelativeTargets(content).filter(link => /(?:^|\/)guide(?:\.zh-CN)?\.md#/.test(link));
    assert.deepEqual(guideLinks.filter(link => anchors.includes(decodeURIComponent(link.split("#")[1]))), [],
      "Use a distinct guide anchor when linking from a README with the same fragment");
  });
}

function extractRelativeTargets(markdown) {
  const cleaned = stripFencedCodeBlocks(markdown);
  const targets = [];

  for (const match of cleaned.matchAll(/!?\[[^\]]*]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    targets.push(match[1]);
  }
  for (const match of cleaned.matchAll(/<(?:a|img|source|video)\b[^>]*\b(?:href|src|poster)="([^"]+)"/gi)) {
    targets.push(match[1]);
  }

  return targets.filter(
    (target) =>
      target &&
      !/^(?:https?:|mailto:|data:)/i.test(target),
  );
}

test("package, plugin, skill, docs and site pages stay on the same version", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
  const plugin = JSON.parse(await readFile(path.join(root, ".claude-plugin/plugin.json"), "utf8"));
  const skill = await readFile(path.join(root, "SKILL.md"), "utf8");
  const siteIndex = await readFile(path.join(root, "site/index.html"), "utf8");

  assert.equal(plugin.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.deepEqual(lock.packages[""].engines, pkg.engines);
  assert.match(skill, new RegExp(`^\\s*version:\\s*"${pkg.version.replace(/\./g, "\\.")}"`, "m"));
  assert.ok(siteIndex.includes(`"softwareVersion": "${pkg.version}"`));

  for (const relPath of [
    "README.md",
    "docs/README.zh-CN.md",
    "docs/guide.md",
    "docs/guide.zh-CN.md",
    "site/index.html",
    "site/retake-readme-gif/index.html",
    "site/vikunja/index.html",
    "site/memos/index.html",
    "site/daybreak/index.html",
    "site/todomvc/index.html",
  ]) {
    const content = await readFile(path.join(root, relPath), "utf8");
    assert.ok(
      content.includes(`@gnawbit/tabretake@${pkg.version}`),
      `${relPath} must reference @gnawbit/tabretake@${pkg.version}`,
    );
  }
});

test("first-run npm examples pin the release and keep registry overrides local", async () => {
  const { name, version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const spec = `${name}@${version}`;
  for (const file of ["README.md", "docs/README.zh-CN.md", "docs/guide.md", "docs/guide.zh-CN.md", "SKILL.md"]) {
    const text = await readFile(path.join(root, file), "utf8");
    const commands = [...text.matchAll(/\bnpm (?:install|exec) [^\r\n`]+/g)]
      .map(([command]) => command).filter(command => command.includes(name));
    assert.ok(commands.length, `Missing install command in ${file}`);
    for (const command of commands) {
      const args = command.split(/\s+/);
      assert.ok(args.includes(spec) || args.includes(`--package=${spec}`), `${file}: ${command}`);
      assert.ok(args.includes("--include=optional"), `${file}: ${command}`);
    }
    assert.doesNotMatch(text, /\bnpm config set registry\b/, file);
    if (file === "docs/README.zh-CN.md") {
      assert.ok(commands.some(command => command.startsWith("npm exec ") &&
        command.includes(`--package=${spec} -- tabretake demo`)), "Keep the pinned one-command demo");
    }
    if (file === "docs/guide.zh-CN.md") {
      for (const host of ["registry.npmmirror.com", "registry.npmjs.org"]) {
        assert.ok(commands.some(command => command.split(/\s+/).includes(`--registry=https://${host}`)),
          `Missing one-off install for ${host}`);
      }
    }
  }
});

test("internal documentation links resolve to files and Markdown fragments", async () => {
  const anchorsByFile = new Map();
  const docs = [
    "README.md",
    "docs/README.zh-CN.md",
    "docs/guide.md",
    "docs/guide.zh-CN.md",
    "SKILL.md",
    "docs/compatibility.md",
    "docs/adoption.md",
    "site/daybreak/index.html",
  ];
  for (const relDoc of docs) {
    const absDoc = path.join(root, relDoc);
    const content = await readFile(absDoc, "utf8");
    const docDir = path.dirname(absDoc);
    for (const rawTarget of extractRelativeTargets(content)) {
      const [target, fragment] = rawTarget.split("#");
      const cleanPath = target.split("?")[0];
      const resolved = cleanPath ? path.resolve(docDir, cleanPath) : absDoc;
      assert.ok(
        existsSync(resolved),
        `Broken relative link in ${relDoc}: ${rawTarget} (resolved to ${resolved})`,
      );
      if (fragment && resolved.endsWith(".md")) {
        if (!anchorsByFile.has(resolved)) {
          const dest = resolved === absDoc ? content : await readFile(resolved, "utf8");
          anchorsByFile.set(resolved, new Set(markdownAnchors(dest)));
        }
        assert.ok(anchorsByFile.get(resolved).has(decodeURIComponent(fragment)),
          `Broken fragment in ${relDoc}: ${rawTarget}`);
      }
    }
  }
});

test("no secondary root README file exists so npm packs only English README.md", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.ok(!pkg.files.some((entry) => /^README\./i.test(entry) && entry !== "README.md"));
  const rootReadmes = readdirSync(root).filter((name) => /^readme(?:\.|$)/i.test(name));
  assert.deepEqual(rootReadmes, ["README.md"]);
});
