# TabRetake

**在浏览器里操作一遍，生成 README 动图和 9:16 竖屏视频。** 界面改版后，重放步骤就能更新成片。

[English](../README.md) · [快速开始](#快速开始) · [Agent Skill](#agent-skill) · [使用指南](guide.zh-CN.md)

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

检出含 [action.yml](../action.yml) 的仓库后，先启动应用并等待服务就绪。使用已安装 Node.js 22 或 24 和 Chrome 的 Ubuntu 运行器。下例要求示例网站监听 4173 端口。

```yaml
- uses: ./
  id: demo
  with:
    story: examples/story.json
    readme: "true"
    vertical: "true"
```

在其他仓库中使用时，把 `./` 换成 `gnawbit/tabretake@` 加上包含该操作的完整提交 SHA。v0.8.1 标签尚未包含此操作。

此操作在运行器临时目录安装正式版 CLI。仅使用工作区内可信的相对路径故事和虚构数据。`readme` 默认开启，`vertical` 默认关闭。分享前检查 `steps.demo.outputs.gif`。输出 `directory` 含原始录像和时间线，应保密。操作不会自动上传或提交文件。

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
