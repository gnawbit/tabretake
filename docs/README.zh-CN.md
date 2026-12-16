# TabRetake — 可重复生成的 Web 应用演示

[English](../README.md) · 简体中文

在浏览器里操作一遍，就能把网页演示做成 README 动图和竖屏视频。界面改版后，重跑保存的步骤就能更新两份成片。

[先跑内置示例](#先跑内置示例) · [录自己的网页](#录自己的网页)

<img src="examples/2048/comparison.gif" alt="同一份故事重拍 2048。左侧的 New Game 按钮在说明下方居中，右侧的按钮和说明并排。两边点击后都回到两块数字砖。" width="100%">

**同一份故事，两个版本的 2048。** 「New Game」按钮原本在说明下方居中，改版后移到了说明右侧。同一组步骤先移动数字砖，再点击重新开局，并检查棋盘回到两块砖、分数归零。

[改版前 MP4](examples/2048/before.mp4) · [改版后 MP4](examples/2048/after.mp4) · [故事 JSON](examples/2048/story.json) · [复现两次录制](examples/2048/README.md)

## 快速开始

### 先跑内置示例

推荐使用 Node.js 22 或 24，在一个空目录打开终端。已有 Chrome 或 Edge 时，运行下面两条命令即可。如需安装浏览器，先执行第一条命令，再按[浏览器安装说明](#浏览器设置)配置好环境，然后执行第二条。

```bash
npm install --global --include=optional @gnawbit/tabretake
tabretake demo --preset daylight
```

这两条命令录的是随包提供的示例应用。运行结束后，打开 `demo/demo.gif` 看 README 动图，或打开 `demo/demo-9x16.mp4` 看竖屏视频。

### 录自己的网页

[装好 CLI](#先跑内置示例) 后，启动你的 Web 应用。另开一个空目录存放这次录制，把下面的网址换成你应用的地址。请使用可重置的演示数据，因为 `--run` 在保存后会再执行一遍你的操作。

```bash
tabretake capture --url http://localhost:3000 --out demo.json --run --readme --vertical
```

在弹出的浏览器里完成一项简短的操作，点击捕获工具栏里的 **Save & Finish**。TabRetake 会把步骤存到 `demo.json`，重放一次，再把成片写入 `demo/`。

交互式 `capture --run` 完成后，终端会给出可选的 GitHub 反馈链接。可以先打开 MP4 看看，告诉我们这条视频能否直接使用。运行失败时，链接会出现在错误和恢复提示之后。提交哪些信息由你决定。

把 `demo.json` 和项目一起保存。下次界面改版后，在同一地址启动应用，重置演示数据，再运行下面的命令。如果控件变了，先更新对应步骤。

如果在故事里给任务改名，除了修改输入步骤里的名称，也要更新后续 `within` 选择器里引用的旧名称，否则重放会在查找原任务时停止。

```bash
tabretake run --config demo.json --readme --vertical
```

重拍会更新 `demo/` 中的成片。想保留前后两个版本，可在命令末尾加 `--out take-2`。[反馈你录了什么、是否成功，或卡在哪一步](https://github.com/gnawbit/tabretake/issues/new?template=first-demo.yml)。

`last-success.json` 列出最近一次成功导出的文件。重拍若在渲染时失败，上一版成片和录像仍在原处。重试提示会给出本轮录像单独保存的时间线，修正参数后可直接在那里渲染，无需再次操作网页。

### 发布 README 动图

先用 `demo/review.png` 查看最终 GIF 的带时间戳抽帧，再按实际展示宽度核对动图中的操作结果和隐私信息。复制 `demo/embed.md` 中的示例，按 README 所在目录调整链接，并补充描述操作的替代文字。工具不会修改你的 README。

要限制文件大小，可以复用已保存的时间线，无需重复操作网页。

```bash
tabretake render --config demo/record.json --out smaller --readme --max-size 2MB --json
```

`--readme` 会稳定相邻操作的镜头，在自动缩放时尽量完整展示显式聚焦的目标，保留原有时间顺序。横屏 GIF 最多尝试六种编码。默认以 2 MB 为目标，超出时保留最小成片并警告。指定 `--max-size` 后，超限会返回 `GIF_SIZE_EXCEEDED`，最小实测字节数在 `error.budget.smallestBytes` 中，上次成功的成片保持不变。KB、MB 按十进制计算，KiB、MiB 按二进制计算。此模式与 `--no-gif` 冲突，捕获时需要同时指定 `--run`。

`report.json` 记录编码参数、抽帧时间和体积、聚焦、停顿、字体等提示。使用 `--vertical` 时另有 `review-9x16.png`。审阅文件建议仅留本地，体积限制只作用于 `demo.gif`。

Windows 实测中，SVG Path Editor 的 28.46 秒演示从 5.67 MB 降至 1.88 MB，优化后宽 860 像素、每秒 8 帧。按[复现步骤](../evals/2026-12-04-long-workflows/README.md)录制展示版故事，再对其 `record.json` 执行上面的命令。不同录制的大小会有差异。

## 实际项目案例

以下演示由维护者在未修改的开源应用上录制。每个案例都提供故事文件和复现环境的搭建步骤。

| 📋 [Vikunja](https://gnawbit.github.io/tabretake/vikunja/) | ✍️ [Memos](https://gnawbit.github.io/tabretake/memos/) | 📝 [TodoMVC](https://gnawbit.github.io/tabretake/todomvc/) |
|:---:|:---:|:---:|
| <a href="https://gnawbit.github.io/tabretake/vikunja/"><img src="poster.png" alt="Vikunja 看板拖拽" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/memos/"><img src="examples/memos.png" alt="Memos 富文本与搜索" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/todomvc/"><img src="examples/todomvc.png" alt="TodoMVC 任务过滤" width="100%"></a> |
| 把任务拖入 Doing 列 | 写一条笔记，保存后搜索 | 完成任务，再筛选列表 |
| [故事 JSON](../site/vikunja/story.json) · [完整复现教程](https://gnawbit.github.io/tabretake/vikunja/) | [故事 JSON](../site/memos/story.json) · [完整复现教程](https://gnawbit.github.io/tabretake/memos/) | [故事 JSON](../site/todomvc/story.json) · [完整复现教程](https://gnawbit.github.io/tabretake/todomvc/) |

## 输出格式

故事可以包含点击缩放、光标波纹和字幕。TabRetake 使用 Playwright、Sharp 和 FFmpeg 在本机出片。每次网页录制还会保存 `record.json` 时间线，方便调整主题或构图后，用同一份录像[重新渲染](#命令)。

| 16:9 — README / 官网 | 9:16 — 竖屏发布短片 |
|---|---|
| <img src="poster.png" alt="16:9 演示封面" width="100%"> | <img src="poster-9x16.png" alt="9:16 竖屏演示封面" width="100%"> |

[16:9 MP4](hero.mp4) · [9:16 MP4](hero-9x16.mp4) · [9:16 GIF](hero-9x16.gif)

CLI 可在 Windows、macOS 和 Linux 上直接运行，也可交给 Claude Code、Codex 或 Cursor 调用。已有 MP4 或 WebM 时，可以直接[标出想放大的时刻](#用已有录屏)。

| 录制与导出选项 | 可选设置 |
|---|---|
| 浏览器 | Playwright Chromium，或通过 `--browser auto` 使用本机 Chrome 或 Edge |
| 分辨率 | 横屏 MP4 为 1920 × 1080，竖屏 MP4 为 1080 × 1920。GIF 默认宽高各减半，`--readme` 可进一步减小横屏动图宽度。网页录制可用 `--scale 2` 或 `--scale 3` 提高源视频分辨率。 |
| 画面样式 | 五套[主题预设](#主题预设与竖屏品牌配置)、浏览器或手机边框，以及带叠加字幕的[全屏竖屏视频](#全屏竖屏视频) |

### 改动后要重跑哪一步

| 改了什么 | 怎么更新成片 |
|---|---|
| 网页界面 | 用 `tabretake run` 重放 `demo.json`，录下新界面并导出。控件改名后，先更新引用它的步骤。 |
| 只有主题或构图 | 用新设置重新渲染 `demo/record.json`，复用已录下的操作和视频。 |
| 手动录制的 MP4 或 WebM | 用 `tabretake mark` 打开新录屏，点出想放大的时刻再导出。桌面和手机应用的录屏也可以这样处理。 |

[项目页](https://gnawbit.github.io/tabretake/) · [MIT 许可证](../LICENSE) · [npm 包](https://www.npmjs.com/package/@gnawbit/tabretake) · [CI](https://github.com/gnawbit/tabretake/actions/workflows/ci.yml) · [Agent Skill](../SKILL.md)

收录于[阮一峰《科技爱好者周刊》第 421 期](https://www.ruanyifeng.com/blog/2026/11/weekly-issue-421.html)。

[![Listed in Awesome Agent Skills](https://sagargupta.online/awesome-skills/badge.svg)](https://github.com/Sagargupta16/awesome-skills)
[![Listed on Claude Code Marketplace](https://www.claudemarketplace.net/badge/listed.svg)](https://www.claudemarketplace.net/skills/tabretake)

## 安装

推荐使用 **Node.js 22 或 24**，最低支持 Node.js 20.10.0。首次安装可使用[快速开始](#先跑内置示例)中的命令。要复现本修订对应的版本，请在该版本发布到 npm 后固定版本号。

```bash
npm install --global --include=optional @gnawbit/tabretake@0.7.0
```

### 浏览器设置

TabRetake 可以使用本机的 Chrome 或 Edge。需要安装 Chromium 来录制浏览器时，请在运行示例前配置。

- **Linux** 用 `tabretake setup --with-deps` 安装 Playwright 的 Chromium 及其系统依赖。
- **Windows 或 macOS** 用 `tabretake setup` 安装 Playwright 的 Chromium。

### 其他安装方式

在工作目录运行 `tabretake demo`，示例会将产物写入 `./demo`。已有可用浏览器时，也可免全局安装直接试跑。

```bash
npm exec --yes --include=optional --package=@gnawbit/tabretake -- tabretake demo --preset daylight
```

Sharp、FFmpeg 和 ffprobe 依赖各平台的 npm 包。若 npm 配置默认省略可选依赖，请在安装时加上 `--include=optional`。本地安装可在项目目录运行 `npm install --include=optional` 补齐，再用 `tabretake doctor` 检查。缺少渲染组件时，仍可用浏览器捕获和预览故事。

缺少内置 FFmpeg 或 ffprobe 时，TabRetake 会查找 PATH 中对应的可执行文件。原生 Windows ARM64 需要外部媒体二进制文件，也可通过 `TABRETAKE_FFMPEG_PATH` 和 `TABRETAKE_FFPROBE_PATH` 指定路径。

若直连 Playwright 官方下载源较慢或超时，可使用 `--proxy <url>` 或指定国内镜像源：

```bash
# macOS / Linux / Git Bash
PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright tabretake setup
```

```powershell
# Windows PowerShell
$env:PLAYWRIGHT_DOWNLOAD_HOST="https://cdn.npmmirror.com/binaries/playwright"; tabretake setup
```

包名为 [`@gnawbit/tabretake`](https://www.npmjs.com/package/@gnawbit/tabretake)。
旧版兼容性见[版本兼容性指南](compatibility.md)。v0.3.3 及更早版本使用旧名称 `demo-reel`。

参与开发时，从源码安装：

```bash
git clone https://github.com/gnawbit/tabretake
cd tabretake
npm ci
node bin/tabretake.mjs doctor
```

后面的示例使用已安装的 `tabretake` 命令。在源码目录中可将其替换为 `node bin/tabretake.mjs`。

CLI 环境就绪后，可安装 agent 工作流：

```bash
npx skills@1.9.0 add "https://github.com/gnawbit/tabretake.git#v0.7.0" --skill tabretake
```

在目标项目中运行，可加 `--agent codex`、`--agent claude-code` 或 `--agent cursor`
选择客户端。使用 Skills CLI 1.9.0 时，请选择 Node 22.20 或更新的 22.x 版本，或 Node 24。
将全局 CLI 或源码目录的位置告知编程助手，CLI 和 Skill 应从同一修订版本安装。

Claude Code 也可以通过插件安装（命令行版本需 2.1.292+）：

```bash
claude plugin install tabretake --marketplace "gnawbit/tabretake#v0.7.0"
```

两种工作流安装方式任选其一；插件仍需先安装上述 TabRetake 运行环境。
它是 Claude Code 插件，不是 Cowork 安装包或 MCP 服务。
[发现与调用验证记录](agent-discovery.md)区分了已经验证的能力和尚未测量的效果。
可这样向编程助手提问：

- “把 http://localhost:3000 的注册流程做成 README 动图。”
- “为我的 Web 应用制作带字幕的竖屏发布演示。”
- “界面更新了，按原流程重新生成产品演示。”

编程助手会编写故事并调用 CLI；处理已有录屏时，需要提供视频和要突出的时间点。

## 其他故事编写方式

想从页面现有控件生成故事时，把下面的网址换成应用地址。先检查自动生成的步骤，再运行故事。

```bash
tabretake init --url http://localhost:3000 --auto --preset daylight --out demo-auto.json
tabretake run --config demo-auto.json --vertical --scale 2
```

交互式捕获支持点击、输入、选择选项，也可以给收尾画面打点。密码框的值会自动略过。若 `capture --run` 失败，按终端提示或 JSON 的 `error.recovery` 重试。已录制完成时，可直接从保存的时间线重新渲染。

默认字幕使用控件原有的语言和标签，无标签的操作留空。想说明操作结果时，可以直接编辑故事里的 `caption`。

单击或双击 canvas 画布、直接点在 SVG 绘图面上时，会保留 `position`，单位为 CSS 像素，原点是目标内边距框的左上角。画布笔划和同一文档内的原生 HTML 拖放会记录为 `drag` 步骤。移动看板卡片或保存表单后，加上 `waitFor` 验证重放结果。
`init --auto` 会自动扫描目标网页，过滤被识别为空链接或危险操作的控件，优先根据主区域的表单和按钮生成候选步骤。
`run` 将校验、录制与渲染合并为一条命令（同样支持直接传入 `marks` 或 `record.json`）。你也可以继续分别调用 `record` 和 `render`，或用 `tabretake plan --url <url>` 查看最多 300 个可见控件（含 ARIA/HTML `label` 与原生 `<select>` `options`）。
`name` 仍是 HTML 属性，`selector` 是建议使用的 CSS 定位器。这是 DOM 清单，不是完整的无障碍树。

```bash
tabretake record --config demo-auto.json
tabretake render --config demo/record.json --vertical
```

输出：

```
demo/
  demo-16x9.mp4
  demo-9x16.mp4
  demo.gif
  demo-9x16.gif
  poster.png
  poster-9x16.png
  record.json
```

## 故事文件

### 用新数据重拍同一个故事

在故事顶层添加 `"variables": { "task": "整理更新日志" }`，在 `type` 步骤填写
`"value": "{{task}}"`。用 `{ "action": "waitFor", "selector": ".task-card", "matchText": "{{task}}" }`
等待本轮结果。`matchText` 在选择器范围内精确匹配可见文本，也适用于 `drag` 和 `focus`。

捕获列表控件时，`within` 保存所属条目。列表重排后，重放仍在该条目内查找控件。如果无法唯一确认条目或控件，重放会以 `TARGET_AMBIGUOUS` 停止。旧故事若仅按行号定位，可重新捕获该步，或补上稳定的条目选择器。
`waitFor` 与 `focus` 的 `text` 字段同样支持变量。
运行 `tabretake run --config demo.json --var "task=检查发布清单" --out take-2`，即可仅在本轮覆盖默认值。
`preview` 和 `record` 也可以重复传入 `--var`。请用虚构数据，演示值可能出现在录像和诊断中。

### 预览与聚焦

录制前运行 `tabretake preview --config demo.json`，可在可见浏览器中执行故事并查看步骤进度。
预览会实际点击和修改应用数据，请使用演示数据并在录制前重置。
已有录制会保留。`screenshot` 步骤会保存截图，浏览器操作失败时可能保存诊断文件。[上传文件](#上传文件)即使在预览时也需要明确授权。
自动化可加 `--headless --json`，登录后流程可加 `--storage-state auth.json`。

操作后先等待结果出现，再把镜头聚焦到结果元素。
聚焦坐标在目标滚入视口后测量，在 `pause` 期间保持；后续布局变化后可再加一个聚焦步骤。

```json
[
  { "action": "waitFor", "selector": "#result" },
  { "action": "focus", "selector": "#result", "caption": "结果已生成", "pause": 1200 }
]
```

预览检查浏览器操作，缩放和字幕效果需要检查实际渲染成片。

```json
{
  "url": "https://your-app.com",
  "displayUrl": "your-app.com",
  "viewport": { "width": 1440, "height": 810 },
  "brand": { "background": "#070a12", "accent": "#6c5ce7" },
  "steps": [
    { "action": "wait", "ms": 600 },
    {
      "action": "click",
      "text": "New project",
      "pause": 600,
      "zoom": false,
      "caption": "一键开始"
    },
    { "action": "wait", "ms": 900 },
    {
      "action": "type",
      "selector": "input[name=project-name]",
      "value": "Q4 Launch",
      "pause": 350,
      "caption": "起个名字"
    },
    { "action": "wait", "ms": 900 },
    {
      "action": "click",
      "text": "Create project",
      "pause": 900,
      "zoom": false,
      "caption": "工作区已就绪"
    }
  ]
}
```

动作：`wait`、`goto`、`click`、`dblclick`、`type`、`select`、`hover`、`focus`、`drag`、`scroll`、`press`、`waitFor`、`screenshot`、`upload`。

`click` 与 `dblclick` 会等待目标启用且不被遮挡（步骤 `timeout` 使用毫秒，默认 20,000；持续阻挡会返回 `STEP_TIMEOUT`）。

定位字段为 `selector`、`role` + `name`（或 `text`）、`name` 或 `text`，并支持可选 `frame`（iframe 选择器或嵌套选择器数组）。
显式 `selector` 优先。匹配顺序为：精确按钮/链接 $\to$ 部分匹配按钮/链接 $\to$ 普通文字（先精确后部分）。
指定 `role` 时只在该角色中匹配，名称同样先精确后部分；每个候选取首个可见元素。标签重复或重叠时，建议使用限定范围的 CSS 选择器。

技巧：

- 3–5 步，12–25 秒。
- 每个动作后加一小段 `wait`，让结果和字幕落地。
- 如果结果在屏幕别处，用 `"zoom": false` 取消额外放大。
- 字幕讲收益，不讲“点击按钮”。

字幕会自动换行，并在需要时适度缩小字号。无法保持可读字号时，
渲染会提示缩短文字或拆到多个步骤中；下一条字幕出现时，上一条会立即结束。

### 镜头移动

点击缩放默认用 0.35 秒平滑过渡。在故事或录屏标记配置顶层设置
`"zoomDuration": 0.5`，或用 `render --config demo/record.json --zoom-duration 0.5`
覆盖。设为 `0` 可直接切换；步骤中的 `"zoom": false` 会恢复当前布局的初始构图。
连续点击会从当前镜头位置接续。

### 封面

封面默认取接近片尾的一帧。要展示操作结果，可以选取片尾卡出现之前的画面。在故事或录屏标记配置的顶层设置
`"posterAt": 4.5` 可以指定画面；已有时间线可用
`render --config demo/record.json --poster-at 4.5` 覆盖，无需重新录制。
时间从裁剪后成片的第 0 秒开始，必须小于视频时长。

### 主题预设与竖屏品牌配置

支持在配置中选择内置主题 `brand.preset`（`midnight`、`daylight`、`paper`、`slate`、`glass`），或在渲染时通过 `--preset <name>` 一键切换皮肤。点击波纹颜色会自动跟随主题 `accent`；`brand.frame` 支持 `"auto"`（默认）、`"browser"`、`"phone"`（轻量竖屏手机边框）或 `"none"`。显式指定的 `brand.background` / `brand.accent` 会覆盖预设颜色（除非传入命令行 `--preset`）。传入 `"scale": 2` 或 `--scale 2` 可开启 2x HiDPI 录制，放大局部时更清晰。

将以下设置合并到故事或打点文件的顶层。复用已保存的 `record.json` 时，修改其中的 `config`。

```json
{
  "brand": { "preset": "daylight" },
  "vertical": {
    "badge": "你的产品",
    "titleLines": ["演示录一次", "改版后再重拍"],
    "subtitle": "本地录制与渲染",
    "cta": "your-app.com",
    "watermark": false
  }
}
```

`titleLines` 最多两行，`watermark: false` 可移除 TabRetake 水印。单引号和百分号直接写入文案即可。
竖屏文字左右各留 40 像素，超宽时逐行缩小。标题最低缩至 28 像素，副标题和行动按钮 20 像素，标签 18 像素。
手动设置更小的字号时保留原值。仍放不下时，工具会保留上次成片。按报错指出的字段缩短文案或拆分标题后重新渲染即可。

### 全屏竖屏视频

将以下设置合并到网页故事中，用 `--vertical` 导出。360 × 640 视口配合 `"scale": 3` 可录出 1080 × 1920 的源视频。
全屏模式隐藏边框、标题和水印。非 9:16 画面会裁切，`"zoom": false` 也会保留这层裁切。
字幕叠在网页上，`vertical.captionY` 设置字幕框顶边的像素位置，取 0 到 1660 的整数，默认 1480。

```json
{
  "viewport": { "width": 360, "height": 640 },
  "scale": 3,
  "vertical": {
    "layout": "fullscreen",
    "outro": { "lines": ["免费试用", "your-app.com"], "seconds": 2.5 }
  }
}
```

默认卡片布局 `card` 和全屏布局 `fullscreen` 均支持 `vertical.outro`。
片尾卡以一至四行文字覆盖结尾，不延长视频。时长可设为 0.5 到 10 秒，默认 2.5 秒。
片尾最多占全片一半，缩短时会提示 `OUTRO_SHORTENED`。

### 上传文件

手动添加 `upload` 步骤，定位能打开文件选择框的按钮或拖放区。`file` 填写相对于故事目录的文件路径。

```json
{ "action": "upload", "selector": "label.drop .btn", "file": "sample.csv", "caption": "上传导出文件" }
```

请核对目标网页并使用虚构数据。`preview` 也会把文件交给网页。
运行 `run`、`record` 或 `preview` 时，每个文件都要按 `file` 原值单独授权，例如
`tabretake run --config demo.json --allow-upload sample.csv --vertical`。
只允许故事目录及子目录中的普通文件，禁止绝对路径、`.` 或 `..` 路径段、符号链接和目录联接。

`validate` 检查路径格式。运行时遇到 `UPLOAD_NOT_ALLOWED`，请检查授权和路径，遇到 `UPLOAD_FILE_MISSING` 时检查文件是否可从故事目录访问。
若返回 `UPLOAD_NO_CHOOSER`，请确认点击该控件会打开文件选择框。

### 检查构图和字体

在 `--json` 或 `--readme` 报告的 `warnings` 中查看字号缩小（`PORTRAIT_TEXT_RESIZED`）和字体回退（`FONT_FALLBACK`）涉及的字段。
`tabretake doctor` 会分别检查常用中日文字体和韩文字体。

横屏和默认竖屏卡片在未放大时按源视频比例适配，在画面下方留出字幕区。
移动端流程可先用 `tabretake plan --url http://localhost:3000 --viewport 390x844` 检查布局，再用相同视口预览。控件收进响应式菜单时，需要在故事里补上打开菜单的步骤。
横向源画面的 `focus` 步骤默认在竖屏最多放大到 1.8 倍。新录制会根据目标的可见边界降低过宽或过高目标的倍率。
其他操作使用常规倍率。
可按 `--vertical-zoom`、故事中的 `vertical.zoom`、显式 `--zoom` 的优先顺序覆盖竖屏倍率。
请检查放大后的画面边缘是否保留了所需信息。

## 命令

| 命令 | 作用 |
|---|---|
| `tabretake --version` | 输出已安装 CLI 的版本 |
| `tabretake capabilities --json` | 查询支持的命令、参数及 JSON 输出 |
| `tabretake doctor [--json]` | 检查 Node、Chromium、ffmpeg、字体 |
| `tabretake setup [--with-deps] [--proxy <url>]` | 安装与当前 CLI 匹配的 Chromium |
| `tabretake init --url <url> [--auto] [--preset <name>]` | 创建可编辑的故事文件（`--auto` 自动生成步骤，`--preset` 设置主题） |
| `tabretake capture --url <url> [--out demo.json] [--run]` | 打开浏览器亲自点一遍流程，生成 `--out` 指定的可编辑故事文件 |
| `tabretake validate --config demo.json [--json]` | 预检故事、录屏标记或录制时间线 |
| `tabretake plan --url <url>` | 截图 + 列出可交互元素 |
| `tabretake record --config demo.json` | 录制故事 |
| `tabretake preview --config demo.json` | 在可见浏览器中执行步骤，提前检查故事 |
| `tabretake render --config demo/record.json [--preset <name>]` | 使用已保存的录像导出 MP4、GIF 和封面 |
| `tabretake run --config demo.json [--vertical] [--scale 2]` | 一条命令完成校验、录制与渲染出片 |
| `tabretake mark --video recording.mp4 [--out story-video.json]` | 打开本地可视化打点器，点击视频画面自动生成 `marks` |
| `tabretake serve [--dir <path>] [--port <n>]` | 启动本地目录静态服务（相对当前工作目录）或内置 demo 站点 |
| `tabretake demo [--preset <name>]` | 录制 + 渲染内置 demo |

### 🏷️ 徽标接入 (Project Badge)

如果你的开源项目已使用 TabRetake 制作发布演示或 README 动图，欢迎在 README 中嵌入徽标：

```markdown
[![Demo by TabRetake](https://img.shields.io/badge/Demo%20by-TabRetake-6c5ce7?logo=playwright)](https://github.com/gnawbit/tabretake)
```

Agent 可用 `capabilities --json` 和 `doctor --json` 获取标准输出上的单个 JSON
对象，包含 `schemaVersion: 1` 和已安装版本。诊断包含稳定的 `id`、`required`、
`status`，失败时提供修复提示 `hint`。必需检查失败返回退出码 `1`；缺少字体仅警告，
必需项通过时退出码仍为 `0`。浏览器检查会启动并关闭一个无界面浏览器。

`doctor` 检查整个工具链（可通过环境变量 `TABRETAKE_FFMPEG_PATH` / `TABRETAKE_FFPROBE_PATH` 覆盖内置媒体二进制路径，`TABRETAKE_MEDIA_TIMEOUT_MS` 调整默认 300 秒的单个媒体进程超时）。渲染现有录屏或已保存的时间线不需要浏览器；
若唯一失败的必需项是 `chromium`，可跳过浏览器安装，继续 `validate` 和
`render`，其他必需项错误仍需先修复。网页规划和录制使用固定 Chromium 或本机 Chrome/Edge。

录制前运行 `validate --config demo.json --json`，按随包提供的
[JSON Schema](../schemas/story.schema.json) 检查类型、动作、必需目标和未知字段
（`record` 与 `render` 在改写输出前也会自动校验）。编辑器补全可在配置中加入
`"$schema": "https://raw.githubusercontent.com/gnawbit/tabretake/main/schemas/story.schema.json"`。

`init`、`capture`、`plan`、`preview`、`record`、`render`、`run`、`mark` 均支持 `--json`（标准输出返回结果对象，进度写入 stderr）。
导航异常返回 `PAGE_UNREACHABLE` 或 `PAGE_HTTP_ERROR`，且不回显敏感 URL。浏览器操作失败时，可在 `--json` 的 `error.diagnostics` 中查看定位信息、页面和视口，以及已保存的快照和截图路径 `snapshotPath`、`screenshotPath`。上传授权与文件检查在访问网页前完成，失败时没有浏览器快照。
文本快照省略可访问性树的链接地址，并剔除页面文本中 HTTP(S) 地址的凭据、查询参数和片段。两个文件仍可能包含页面内容，公开分享前都应检查。字幕在动作完成后显示，并在 `pause` 期间保持。
手动 `--login` 需在交互终端运行且不带 `--json`，自动调用使用 `--storage-state`。

```bash
--browser auto          # auto（固定 Chromium 或自动回退本机 Chrome/Edge）、chromium、chrome、msedge
--preset glass          # 主题预设：midnight（默认）、daylight、paper、slate、glass
--login                 # 打开有头浏览器，手动登录一次
--storage-state auth.json
--proxy http://127.0.0.1:8080
--viewport 1440x810
--scale 2               # 1（默认）、2（2x Retina 高清录制，放大不发虚）或 3（手机视口直接输出全尺寸竖屏）
--headed                # 看着它录
--vertical              # 同时输出 9:16 和竖屏 GIF
--video recording.mp4   # 渲染已有录屏 + marks
--no-gif
--no-captions           # 隐藏字幕、竖屏品牌文字和片尾卡
--allow-upload sample.csv  # 每个文件单独授权
--zoom 1.28
```

## 登录和受保护页面

```bash
tabretake record --config demo.json --login
```

请在可交互终端运行。浏览器打开后手动登录，登录态保存在本地 `auth.json`，
供本次录制使用。后续运行，或先用 `plan --login` 登录后，必须显式传入：

```bash
tabretake record --config demo.json --storage-state auth.json
```

切换工作目录时请使用登录态文件的绝对路径。请在目标网站直接登录，浏览器会为匹配的网站复用已保存的 Cookie。不要将登录态提交到 Git 或用于上传演示。

## 工作原理

<img src="architecture.svg" alt="故事文件进入 Playwright 录制，生成事件时间线和 webm，再由 sharp + ffmpeg 渲染成 MP4、GIF 和封面" width="100%">

1. `plan` 打开页面，列出按钮、链接和输入框。
2. `record` 驱动 Chromium，移动光标、点击、输入、录屏。
3. 点击时间戳变成缩放关键帧。
4. `render` 裁出点击区域，把同一条时间线合成为 16:9 横屏，亦可导出 9:16 竖屏卡片或全屏视频，再用 ffmpeg 编码。

因为驱动的是真实浏览器，React、Vue、Svelte、纯 HTML、SPA 和登录后的页面都能录。

## 示例

真实开源应用案例包括 [Vikunja](https://gnawbit.github.io/tabretake/vikunja/) 的任务创建与看板拖拽，
以及 [Memos](https://gnawbit.github.io/tabretake/memos/) 的富文本笔记与搜索（成片与故事脚本见顶部 [实际项目案例](#实际项目案例)）。
案例固定上游原版发行包，提供故事下载、本机搭建和重复录制方法。

[手动演示工作流](../.github/workflows/demo.yml) 会启动固定版本的 TodoMVC、等待服务就绪、
录制故事并上传 MP4、GIF 和封面附件。在自己的 fork 中选择
**Actions → Regenerate TodoMVC demo → Run workflow** 即可运行。
接入自己的应用时，替换应用检出与启动命令、就绪检测地址和故事文件。
使用可重置的演示数据，并在发布前检查成片。

内置应用提供三个示例故事。把它们输出到不同目录，就能分别保留成片。

```bash
tabretake demo --story readme --port 0 --out demo-readme
tabretake demo --story onboarding --port 0 --out demo-onboarding
tabretake demo --story release --port 0 --out demo-release
```

## 用已有录屏

导出的 MP4 为静音视频。如需原声，请保留原始录屏。

如果站点有验证码、强反爬，或者你要演示的是桌面 App / 手机 App，先用 OBS、
Screen Studio、QuickTime 或系统录屏录下来，直接用本地可视化打点器在视频画面上点选需要放大的区域（无需手算时间与坐标）：

```bash
tabretake mark --video recording.mp4 --out story-video.json
```

也可以直接编写 `marks` JSON 描述哪里该放大：

```json
{
  "displayUrl": "your-app.com",
  "video": "recording.mp4",
  "marks": [
    {
      "t": 2.1,
      "x": 0.946,
      "y": 0.048,
      "caption": "一键开始",
      "zoom": false
    },
    {
      "t": 4.1,
      "x": 0.5,
      "y": 0.468,
      "caption": "起个名字"
    }
  ]
}
```

- `t`：录屏里的秒数
- `x` / `y`：归一化 `0..1`；`zoom: false` 表示这一步取消额外放大
- `duration`：字幕相对 `t` 的出现延迟，单位为秒，默认 `0.6`；设为 `0` 即在标记处出现，不是字幕停留时间。
- 字幕最多显示 2.8 秒；下一条字幕出现或视频结束时会提前结束。

```bash
tabretake render \
  --config story-video.json \
  --video recording.mp4 \
  --vertical
```

输出和网址录制完全一样：16:9 / 9:16 视频、GIF、封面。

最小示例见 [examples/story-video.json](../examples/story-video.json)。

## 常见问题

**能用已有录屏出片吗？**
可以。在 MP4 或 WebM 上[标出要放大的时刻](#用已有录屏)，就能渲染带字幕和缩放的成片。

**Windows 能用吗？**
能。Windows x64 可用 npm 随包提供的媒体组件。原生 Windows ARM64 请按[安装说明](#安装)配置 FFmpeg 和 ffprobe。

**必须用 AI agent 吗？**
不必。CLI 可以独立使用；agent skill 只是让它自动读页面、写故事、跑命令。

**能录别人的网站吗？**
只在获得授权时。不要用它抓取、绕过付费墙或规避反爬。

**中文字幕能正常显示吗？**
能。TabRetake 会自动选 CJK 字体：Windows 用微软雅黑，macOS 用苹方，
Linux 用 Noto Sans CJK。`doctor` 会检查。

**输出可以商用吗？**
可以。代码是 MIT。确保你录的页面、字体和素材是你自己的或已授权。

## 路线图

目前优先验证镜头稳定性、手机画面中的字幕位置和编码速度。重拍方面，计划探索如何让后续定位跟随输入值变化，以及如何在多个故事间复用步骤。这些方向尚未确定发布日期。

## 参与贡献

反馈试用体验时可参阅[首次出片与重拍的记录方式](adoption.md)。提交 issue 或 PR 前请看 [CONTRIBUTING.md](../CONTRIBUTING.md)。
请不要提交 `auth.json`、客户录屏或任何包含个人数据的文件。

## License

MIT — 见 [LICENSE](../LICENSE)。
