import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { commandOptions } from "../scripts/lib/options.mjs";

const exec = promisify(execFile);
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
  const changelog = await readFile(path.join(root, "CHANGELOG.md"), "utf8");

  assert.equal(plugin.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.deepEqual(lock.packages[""].engines, pkg.engines);
  assert.match(skill, new RegExp(`^\\s*version:\\s*"${pkg.version.replace(/\./g, "\\.")}"`, "m"));
  assert.ok(siteIndex.includes(`"softwareVersion": "${pkg.version}"`));
  assert.match(changelog, new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")}$`, "m"));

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

test("Marketplace examples use the same pinned action and required story", async () => {
  const [en, zh, site, skill] = await Promise.all(
    ["README.md", "docs/README.zh-CN.md", "site/index.html", "SKILL.md"].map(file => readFile(path.join(root, file), "utf8")),
  );
  for (const page of [en, zh, site, skill]) {
    assert.ok(page.includes("https://github.com/marketplace/actions/tabretake-web-demo"));
  }
  const workflow = page => page.split("## GitHub Actions\n")[1].split("```yaml\n")[1].split("\n```")[0];
  const yaml = workflow(en);
  assert.match(yaml, /uses: gnawbit\/tabretake-action@[a-f0-9]{40}\b/);
  assert.match(yaml, /with:\n +story: examples\/story\.json\n/);
  assert.equal(workflow(zh), yaml);
  const snippet = site.match(/<code id="action-workflow">([\s\S]*?)<\/code>/)[1];
  assert.equal(snippet.replaceAll("&gt;", ">").replaceAll("&amp;", "&"), yaml);
});

test("all sitemaps list every canonical site page exactly once", async () => {
  const site = path.join(root, "site");
  const pages = readdirSync(site, { recursive: true }).filter(file => path.basename(file) === "index.html");
  const expected = [];
  for (const file of pages) {
    const route = file.split(path.sep).join("/").replace(/index\.html$/, "");
    const url = new URL(route, "https://gnawbit.github.io/tabretake/").href;
    const html = await readFile(path.join(site, file), "utf8");
    assert.equal(html.match(/<link rel="canonical" href="([^"]+)"/)?.[1], url, file);
    expected.push(url);
  }

  const xml = await readFile(path.join(site, "sitemap.xml"), "utf8");
  const urls = Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g), match => match[1]);
  assert.deepEqual([...urls].sort(), expected.sort());
  assert.equal(await readFile(path.join(site, "sitemap-tabretake.xml"), "utf8"), xml);
  assert.equal(await readFile(path.join(site, "sitemap.txt"), "utf8"), urls.join("\n") + "\n");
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
    "CHANGELOG.md",
    "examples/README.md",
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

test("CLI help stays aligned with commandOptions (--json and --save-state)", async () => {
  const { stdout: help } = await exec(process.execPath, [path.join(root, "bin/tabretake.mjs"), "--help"], {
    cwd: root, windowsHide: true,
  });
  const jsonOptionLine = help.split(/\r?\n/).find((line) => /^\s*--json\s+/.test(line));
  assert.ok(jsonOptionLine, "HELP must document --json");
  const match = /\(([^)]+)\)/.exec(jsonOptionLine);
  assert.ok(match, "HELP --json line must list supported commands in parentheses");
  const listed = match[1].split(",").map((name) => name.trim()).filter(Boolean).sort();
  const actual = Object.entries(commandOptions)
    .filter(([, opts]) => Boolean(opts.json))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(listed, actual, "HELP --json command list must match commandOptions");
  assert.match(help, /tabretake setup[^\r\n]*--json/);
  assert.match(help, /tabretake plan[^\r\n]*--save-state/);
  assert.match(help, /^\s*--save-state\s+/m);
  for (const command of ["plan", "record", "run", "preview", "capture"]) {
    assert.equal(commandOptions[command]["save-state"]?.type, "string", `${command} must accept --save-state`);
  }
});

test("public docs stay aligned with recovery boundaries, error codes, placeholders, and caption timing", async () => {
  const [readmeEn, readmeZh, guideEn, guideZh, skill, storyRef, renderRef] = await Promise.all([
    readFile(path.join(root, "README.md"), "utf8"),
    readFile(path.join(root, "docs/README.zh-CN.md"), "utf8"),
    readFile(path.join(root, "docs/guide.md"), "utf8"),
    readFile(path.join(root, "docs/guide.zh-CN.md"), "utf8"),
    readFile(path.join(root, "SKILL.md"), "utf8"),
    readFile(path.join(root, "references/story.md"), "utf8"),
    readFile(path.join(root, "references/rendering.md"), "utf8"),
  ]);

  const recoveryCodes = [
    "CAPTURE_INCOMPLETE",
    "OUTPUT_CONFLICT",
    "OUTPUT_BUSY",
    "RECORD_SAVE_FAILED",
    "PUBLISH_ROLLBACK_FAILED",
    "OUTPUT_CLEANUP_FAILED",
    "INVALID_VIDEO_OFFSET",
  ];

  // Both READMEs note incomplete capture preflight (including unresolved iframes) concisely.
  for (const [name, content] of [["README.md", readmeEn], ["docs/README.zh-CN.md", readmeZh]]) {
    assert.ok(content.includes("CAPTURE_INCOMPLETE"), `${name} must mention CAPTURE_INCOMPLETE`);
    assert.match(content, /unresolved iframes|未解析的 iframe/i, `${name} must mention unresolved iframe placeholders`);
  }

  // Guides, SKILL, and story reference document unresolved iframe placeholders and safe handling (frame or mark, never blind top-doc fallback).
  for (const [name, content] of [
    ["SKILL.md", skill],
    ["references/story.md", storyRef],
    ["docs/guide.md", guideEn],
  ]) {
    assert.match(content, /unresolved iframe/i, `${name} must document unresolved iframe placeholders`);
    assert.match(content, /top[- ]document/i, `${name} must warn against falling back to the top document for unresolved iframes`);
  }
  assert.match(guideZh, /未解析.*iframe/i, "docs/guide.zh-CN.md must document unresolved iframe placeholders");
  assert.match(guideZh, /顶层文档/, "docs/guide.zh-CN.md must warn against falling back to the top document for unresolved iframes");

  // Guides and SKILL cover setup --json, --save-state, all recovery codes, and safe non-rerun guidance.
  for (const [name, content] of [
    ["docs/guide.md", guideEn],
    ["docs/guide.zh-CN.md", guideZh],
    ["SKILL.md", skill],
  ]) {
    assert.ok(content.includes("--save-state"), `${name} must document --save-state`);
    assert.match(content, /setup[^\r\n]*--json|`setup`[^\r\n]*--json/, `${name} must document setup --json`);
    for (const code of recoveryCodes) {
      assert.ok(content.includes(code), `${name} must document ${code}`);
    }
    assert.ok(content.includes("actionsExecuted"), `${name} must document actionsExecuted recovery semantics`);
    assert.ok(content.includes("actionsMayHaveExecuted"), `${name} must document actionsMayHaveExecuted recovery semantics`);
    assert.match(content, /published.*true|`error\.published`/i, `${name} must explain OUTPUT_CLEANUP_FAILED published state`);
    assert.ok(content.includes("Manual step required:"), `${name} must document Manual step required: placeholders`);
  }

  // Never encourage blindly copying error.recovery.command on arbitrary failures,
  // and never claim actionsExecuted:true always omits command/args (render-only recovery can still apply).
  assert.doesNotMatch(
    skill,
    /On failure,\s*use `error\.recovery\.command` and `error\.recovery\.args`/i,
    "SKILL.md must not instruct unconditional replay of error.recovery.command",
  );
  for (const [name, content] of [
    ["SKILL.md", skill],
    ["docs/guide.md", guideEn],
    ["docs/guide.zh-CN.md", guideZh],
    ["references/story.md", storyRef],
  ]) {
    assert.doesNotMatch(
      content,
      /omits\s+`command`\/`args`\s+and\s+sets\s+`actionsExecuted: true`|不含\s+`command`\/`args`，而是标记\s+`actionsExecuted: true`/i,
      `${name} must not claim actionsExecuted:true always omits command/args`,
    );
    assert.match(
      content,
      /`li`\/`tr :nth-of-type`/,
      `${name} must document legacy unscoped li/tr positional selector preflight`,
    );
  }

  // Rollback failures must never advise retrying/rerunning and must point to outputDir + stageDir.
  for (const [name, content] of [
    ["SKILL.md", skill],
    ["docs/guide.md", guideEn],
    ["docs/guide.zh-CN.md", guideZh],
    ["references/rendering.md", renderRef],
  ]) {
    const rollbackIdx = content.indexOf("PUBLISH_ROLLBACK_FAILED");
    assert.ok(rollbackIdx >= 0, `${name} must mention PUBLISH_ROLLBACK_FAILED`);
    const snippet = content.slice(rollbackIdx, rollbackIdx + 320);
    assert.doesNotMatch(snippet, /before\s+retrying/i, `${name} PUBLISH_ROLLBACK_FAILED must not suggest retrying`);
    assert.ok(snippet.includes("outputDir"), `${name} PUBLISH_ROLLBACK_FAILED must reference outputDir`);
    assert.ok(snippet.includes("stageDir"), `${name} PUBLISH_ROLLBACK_FAILED must reference stageDir`);
    assert.ok(content.includes("targetOutputDir"), `${name} must document targetOutputDir for save-stage recovery`);
    assert.match(content, /--readme[\s\S]{0,120}(?:recovery subdirectory|独立恢复子目录)|(?:recovery subdirectory|独立恢复子目录)[\s\S]{0,120}--readme/i, `${name} must document isolated recovery outputDir for --readme conflicts`);
  }

  // references/story.md matches captions.mjs timing (up to 0.6s lead) and preflight contract.
  assert.doesNotMatch(
    storyRef,
    /they\s+begin\s+after\s+the\s+interaction/i,
    "references/story.md must not claim all captions begin after the interaction",
  );
  assert.match(storyRef, /0\.6 seconds before completion/i);
  assert.ok(storyRef.includes("CAPTURE_INCOMPLETE"));
  assert.ok(storyRef.includes("Manual step required:"));
  assert.ok(storyRef.includes("actionsExecuted"));
  assert.match(storyRef, /command:\s*"render"/);

  // references/rendering.md documents videoOffset and publish recovery codes.
  for (const code of ["INVALID_VIDEO_OFFSET", "OUTPUT_CLEANUP_FAILED", "PUBLISH_ROLLBACK_FAILED", "OUTPUT_BUSY", "RECORD_SAVE_FAILED"]) {
    assert.ok(renderRef.includes(code), `references/rendering.md must document ${code}`);
  }

  // Keep guide headings unique to prevent duplicate sections.
  for (const [name, content] of [["docs/guide.md", guideEn], ["docs/guide.zh-CN.md", guideZh]]) {
    const headings = [...stripFencedCodeBlocks(content).matchAll(/^#{2,3} +(.+)$/gm)].map((m) => m[1].trim());
    const dupes = headings.filter((h, i) => headings.indexOf(h) !== i);
    assert.deepEqual(dupes, [], `${name} must not have duplicate section headings`);
  }

  // Guard against re-introducing duplicate parent-dir checks in plan.mjs or duplicate JSON serialization in setup.mjs.
  const [planSrc, setupSrc] = await Promise.all([
    readFile(path.join(root, "scripts/plan.mjs"), "utf8"),
    readFile(path.join(root, "scripts/setup.mjs"), "utf8"),
  ]);
  assert.equal(planSrc.includes("assertParentDirsUsable"), false, "plan.mjs must rely on preflightOutputConflicts without duplicating parent checks");
  assert.equal(setupSrc.includes("JSON.stringify"), false, "setup.mjs must use createReporter instead of duplicating JSON serialization");

  // 0.8 retake workflow docs stay synchronized across SKILL, guides, and references without claiming unverified native auto-triggering.
  for (const [name, content] of [
    ["SKILL.md", skill],
    ["docs/guide.md", guideEn],
    ["docs/guide.zh-CN.md", guideZh],
    ["references/story.md", storyRef],
  ]) {
    assert.ok(content.includes("changed"), `${name} must document waitFor changed state-transition checks`);
    assert.ok(content.includes("targetField"), `${name} must document diagnostics.targetField`);
    assert.ok(content.includes("--cursor"), `${name} must document --cursor modes`);
  }
  for (const [name, content] of [
    ["SKILL.md", skill],
    ["docs/guide.md", guideEn],
    ["docs/guide.zh-CN.md", guideZh],
    ["references/rendering.md", renderRef],
  ]) {
    assert.ok(content.includes("RESULT_HOLD_TOO_SHORT"), `${name} must document RESULT_HOLD_TOO_SHORT`);
    assert.ok(content.includes("resultFrames"), `${name} must document resultFrames review mapping`);
  }

  const [changelog, compat, examplesReadme] = await Promise.all([
    readFile(path.join(root, "CHANGELOG.md"), "utf8"),
    readFile(path.join(root, "docs/compatibility.md"), "utf8"),
    readFile(path.join(root, "examples/README.md"), "utf8"),
  ]);
  const tagPipelineUrl = "https://github.com/gnawbit/tabretake/tree/v0.8.0/examples/video-pipeline";
  for (const [name, content] of [
    ["CHANGELOG.md", changelog],
    ["docs/guide.md", guideEn],
    ["docs/guide.zh-CN.md", guideZh],
    ["docs/compatibility.md", compat],
    ["examples/README.md", examplesReadme],
    ["SKILL.md", skill],
  ]) {
    assert.ok(content.includes(tagPipelineUrl), `${name} must link to the v0.8.0 source tag for video-pipeline`);
    assert.match(content, /0\.8\.0`?\s+npm|@gnawbit\/tabretake@0\.8\.0`?\s+npm/i,
      `${name} must note the published 0.8.0 npm package omission`);
  }
  for (const [name, content] of [
    ["docs/guide.md", guideEn],
    ["docs/guide.zh-CN.md", guideZh],
    ["examples/README.md", examplesReadme],
    ["SKILL.md", skill],
  ]) {
    assert.ok(
      content.includes("node_modules/@gnawbit/tabretake/examples/video-pipeline/demo.mjs"),
      `${name} must show the project-local video-pipeline path`,
    );
    assert.ok(
      content.includes("node_modules/@gnawbit/tabretake/bin/tabretake.mjs doctor"),
      `${name} must show browser readiness check via the project-local CLI`,
    );
    assert.match(content, /--global/, `${name} must contrast --global with project-local installation`);
  }
  assert.doesNotMatch(compat, /variable bindings[\s\S]{0,160}0\.7\.4 and earlier reject/i,
    "docs/compatibility.md must not claim 0.7.4 rejects top-level variables");
  assert.match(compat, /0\.7\.4 already accepts `variables`/);
  assert.match(compat, /steps without `id` keep non-strict matching/);
});
