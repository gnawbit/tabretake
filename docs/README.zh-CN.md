# TabRetake

**在浏览器里操作一遍，生成 README 动图和 9:16 竖屏视频。** 界面改版后，重放步骤就能更新成片。

[English](../README.md) · [快速开始](#快速开始) · [GitHub Marketplace](https://github.com/marketplace/actions/tabretake-web-demo) · [Agent Skill](#agent-skill) · [使用指南](guide.zh-CN.md)

<img src="examples/orbit/orbit.gif" alt="在 Rybbit 中将地球从非洲转向美洲，把统计间隔从一小时切换到 30 分钟。播放时间轴时，访客位置和会话数随之更新。" width="100%">

**Orbit** · [Rybbit](https://demo.rybbit.com/81/globe) · [横屏 MP4](examples/orbit/orbit-16x9.mp4) · [竖屏 MP4](examples/orbit/orbit-9x16.mp4) · [故事文件](guide.zh-CN.md#orbit)

## 快速开始

<a name="安装"></a><a name="先跑内置示例"></a>

推荐使用 **Node.js 22 或 24**，搭配本机的 Chrome 或 Edge。没有可用浏览器时，先安装下方的 CLI，再<a name="浏览器设置"></a>[配置 Chromium](guide.zh-CN.md#guide-browser-setup)。

想先看效果？在空目录运行这一条命令，**无需全局安装**。

```bash
npm exec --yes --include=optional --package=@gnawbit/tabretake@0.8.1 -- tabretake demo --preset daylight
```

打开 `demo/demo.gif` 看动图，打开 `demo/demo-9x16.mp4` 看竖屏视频。

**录自己的应用前**，全局安装并检查浏览器、渲染组件和字体。

```bash
npm install --global --include=optional @gnawbit/tabretake@0.8.1
tabretake doctor
```

遇到问题时可[临时切换国内镜像或官方源](guide.zh-CN.md#guide-registry)，或[按检查结果排查](guide.zh-CN.md#guide-install-checks)。检查通过后即可[录自己的网页](#录自己的网页)。

### Agent Skill

> 用 TabRetake 演示在 `http://localhost:3000` 创建任务并拖到 Doing 列的过程。导出 README 动图和竖屏视频，保存操作步骤，方便下次改版后重拍。

装好 CLI 后，在项目目录为 **Claude Code、Codex 或 Cursor** 安装 Skill。使用 Node.js 22.x 时需要 22.20 或更高版本，也可以直接用 Node.js 24。

```bash
npx skills@1.9.0 add "https://github.com/gnawbit/tabretake.git#v0.8.1" --skill tabretake
```

[Claude Code 插件与客户端选择](guide.zh-CN.md#配置编程助手) · [SKILL.md](../SKILL.md)

### 录自己的网页

启动应用，把下面的网址换成你的应用地址，在新的空目录中运行命令。请使用可重复操作的演示数据，`--run` 会在保存后立即再执行一遍操作。

```bash
tabretake capture --url http://localhost:3000 --out demo.json --run --readme --vertical
```

在浏览器里完成操作，点击 **Save & Finish**。TabRetake 会把步骤保存到 `demo.json`，把成片写入 `demo/`。如果草稿包含手工占位步骤（如文件上传、原生日期/时间选择器或未解析的 iframe）或未解析/按位置匹配的列表选择器，重放会先以 `CAPTURE_INCOMPLETE` 停止，供你补齐 `demo.json` 后再运行。确认动图中没有隐私信息后，按 README 所在目录[调整嵌入代码中的路径](guide.zh-CN.md#发布-readme-动图)。

应用需要登录时，可用 `tabretake plan --url http://localhost:3000 --login --save-state auth.json` 保存登录态。请把登录文件放在成片目录外，切勿提交或分享。

在自己的项目上试过了？[告诉我们效果如何，或在哪一步遇到了困难](https://github.com/gnawbit/tabretake/issues/new?template=first-demo.yml)。

## 界面改版后重拍

2048 的 **New Game** 按钮从说明下方移到了右侧。[同一份故事](examples/2048/story.json)在两个版本中都找到了按钮，点击后还检查了棋盘是否只剩两块数字砖、分数是否归零。

<img src="examples/2048/comparison.gif" alt="两个版本的 2048 并排播放。同一组步骤在不同位置点击 New Game，确认两边都成功重置。" width="100%">

[改版前](examples/2048/before.mp4) · [改版后](examples/2048/after.mp4) · [在线教程](https://gnawbit.github.io/tabretake/retake-readme-gif/) · [复现两次录制](examples/2048/README.md)

如果旧故事使用了每次刷新都会变化的 UUID，请重新捕获或改用稳定的名称或标签。重拍自己的应用时，在原地址启动新版本，重置演示数据。如果控件改了名，先更新引用它的步骤。带 `strictTarget: true` 的步骤要求精确匹配唯一可见目标，出现同名重复项时会以 `TARGET_AMBIGUOUS` 停止。新捕获会自动生成不含输入数据的稳定步骤 `id` 并关联已核实的新输入变量；有 `id` 的控件操作默认启用 `strictTarget`，带 ID 或 `changed: true` 的 `waitFor` 要求唯一可见结果（并在 `--readme` 报告中映射到横竖屏审阅帧），录制还支持 `--cursor touch|none` 触点与隐藏指针。用新目录保存成片，即可保留上一版。

```bash
tabretake run --config demo.json --readme --vertical --out take-2
```

只想换主题或调整缩放？直接[用已有录像重新渲染](guide.zh-CN.md#改动后要重跑哪一步)，无需再启动应用。

## 实际项目案例

<a name="-真实开源项目实测展台-real-world-showcase"></a>以下演示由维护者录制。每个开源应用都附有故事文件和搭建步骤。

| [Vikunja](https://gnawbit.github.io/tabretake/vikunja/) | [Memos](https://gnawbit.github.io/tabretake/memos/) | [Daybreak](https://gnawbit.github.io/tabretake/daybreak/) |
|:---:|:---:|:---:|
| <a href="https://gnawbit.github.io/tabretake/vikunja/"><img src="poster.png" alt="Vikunja 看板拖拽" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/memos/"><img src="examples/memos.png" alt="Memos 富文本与搜索" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/daybreak/"><img src="examples/daybreak.png" alt="Daybreak 竖屏演示，橙色渐变日出图标" width="100%"></a> |
| 把任务拖入 Doing 列 | 写一条笔记，保存后搜索 | 用 Ray.so 制作日出图标 |
| [故事](../site/vikunja/story.json) · [复现](https://gnawbit.github.io/tabretake/vikunja/) | [故事](../site/memos/story.json) · [复现](https://gnawbit.github.io/tabretake/memos/) | [9:16 MP4](https://gnawbit.github.io/tabretake/daybreak/daybreak.mp4) · [故事](../site/daybreak/story.json) · [复现](https://gnawbit.github.io/tabretake/daybreak/) |

更多案例 · TodoMVC（[故事](../site/todomvc/story.json) · [复现](https://gnawbit.github.io/tabretake/todomvc/)）

## GitHub Actions

用 [GitHub Marketplace 上的 TabRetake](https://github.com/marketplace/actions/tabretake-web-demo) 按需更新 README 动图。下面的工作流会取回示例网站和[故事文件](../examples/story.json)，仓库里还没有 Web 应用也能试跑。

将以下内容保存为 `.github/workflows/tabretake.yml`，提交到默认分支。打开 **Actions → Record a README GIF → Run workflow**。运行结束后，在本次运行的 **Artifacts** 中下载 **readme-preview**。工作流只上传 `demo.gif`，保留一天。

```yaml
name: Record a README GIF
on: workflow_dispatch

permissions:
  contents: read

jobs:
  demo:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          repository: gnawbit/tabretake
          ref: 7f14c2c40f9bebb3343ed45394d882458736ab13
          sparse-checkout: |
            examples/site
            examples/story.json
          sparse-checkout-cone-mode: false
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: "24"
          package-manager-cache: false
      - name: Serve the example at the URL in the story
        run: |
          python3 -m http.server 4173 --bind 127.0.0.1 --directory examples/site > "$RUNNER_TEMP/site.log" 2>&1 &
          curl -fsS --retry 10 --retry-connrefused --retry-delay 1 http://127.0.0.1:4173/ -o /dev/null
      - uses: gnawbit/tabretake-action@2da6ae80d01e3afca08027a189ef979ddf08ca03 # v1.0.0
        id: demo
        with:
          story: examples/story.json
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: readme-preview
          path: ${{ steps.demo.outputs.gif }}
          if-no-files-found: error
          retention-days: 1
```

换成自己的应用时，删除 `repository`、`ref` 和两项稀疏检出设置，再替换启动服务和检查就绪状态的命令。必填参数 `story` 指向工作区内可信的 JSON 文件，使用相对路径。故事中的网址要与运行中的应用一致。

请用虚构数据，分享前检查动图。`steps.demo.outputs.directory` 包含原始录像和时间线，请勿公开。默认设置为 `readme: "true"` 和 `vertical: "false"`。设为 `vertical: "true"` 可额外生成 9:16 竖屏 MP4 和 GIF。

## 功能与指南

TabRetake 在 Windows、macOS 和 Linux 上本地录制与渲染，可导出 16:9 横屏和 9:16 竖屏的静音 MP4、GIF 和 PNG 封面。

| 想做什么 | 查看指南 |
|---|---|
| 把动图放进 README | [限制文件大小、检查关键帧、复制嵌入代码](guide.zh-CN.md#发布-readme-动图) |
| 演示手机端流程 | <a name="全屏竖屏视频"></a>[全屏竖屏、字幕与片尾卡](guide.zh-CN.md#guide-portrait) |
| 突出操作结果 | [聚焦、缩放与字幕时长 `captionDuration`](guide.zh-CN.md#预览与聚焦) · <a name="主题预设与竖屏品牌配置"></a>[主题与边框](guide.zh-CN.md#guide-themes) |
| 重拍后沿用剪辑点 | [步骤 ID、结果时间与 FFmpeg 示例](guide.zh-CN.md#retake-timing) |
| 复用操作流程 | [变量与动态行定位](guide.zh-CN.md#用新数据重拍同一个故事) · [登录](guide.zh-CN.md#登录和受保护页面) · [上传文件](guide.zh-CN.md#上传文件) |
| 剪辑已有 MP4 或 WebM | <a name="用已有录屏"></a>[在录屏上标出放大位置和字幕](guide.zh-CN.md#guide-existing-recording) |

<a name="命令"></a>[命令速查](guide.zh-CN.md#guide-commands) · <a name="工作原理"></a>[工作原理](guide.zh-CN.md#guide-how-it-works) · [常见问题](guide.zh-CN.md#常见问题) · <a name="路线图"></a>[路线图](guide.zh-CN.md#guide-roadmap)

[参与贡献](../CONTRIBUTING.md) · [npm](https://www.npmjs.com/package/@gnawbit/tabretake) · [CI](https://github.com/gnawbit/tabretake/actions/workflows/ci.yml) · [项目页](https://gnawbit.github.io/tabretake/) · [MIT](../LICENSE)

收录于[阮一峰《科技爱好者周刊》第 421 期](https://www.ruanyifeng.com/blog/2026/11/weekly-issue-421.html)。

[Awesome Agent Skills](https://github.com/Sagargupta16/awesome-skills) · [Claude Code Marketplace](https://www.claudemarketplace.net/skills/tabretake)
