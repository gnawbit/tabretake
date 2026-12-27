# TabRetake 使用指南

[返回首页](README.zh-CN.md) · [English](guide.md)

[安装](#安装) · [配置编程助手](#配置编程助手) · [快速开始](#快速开始) · [发布动图](#发布-readme-动图) · [故事文件](#故事文件) · [命令](#命令) · [登录](#登录和受保护页面) · [已有录屏](#用已有录屏) · [常见问题](#常见问题)

<a name="guide-install"></a>

## 安装

推荐使用 **Node.js 22 或 24**，最低支持 Node.js 20.10.0。以下命令安装 0.8.1。

```bash
npm install --global --include=optional @gnawbit/tabretake@0.8.1
```

<a name="guide-registry"></a>

### 国内镜像与官方源切换

安装成功可跳过本节。以下命令二选一，`--registry` 只影响这次安装。免全局安装试跑时，把相同的 `--registry=…` 放在 `npm exec` 之后、`--yes` 之前。

下载慢或连接超时，可以试用**国内镜像**。

```bash
npm install --global --include=optional --registry=https://registry.npmmirror.com @gnawbit/tabretake@0.8.1
```

镜像报 `ETARGET`、`No matching version` 或本版 404 时，改用 **npm 官方源**。保留版本号，避免装到镜像里较旧的 `latest`。若在本地验证尚未发布到 npm 的候选版本，请在源码目录执行 `npm pack` 后安装本地 `./gnawbit-tabretake-0.8.1.tgz`（或直接在源码目录运行），勿向公开源请求未上线版本。

```bash
npm install --global --include=optional --registry=https://registry.npmjs.org @gnawbit/tabretake@0.8.1
```

<a name="guide-install-checks"></a>

### 检查首次安装

全局安装后运行 `tabretake --version`，核对输出与安装命令中的版本一致。再运行 `tabretake doctor`，按失败项处理。没有错误时，在空目录运行 `tabretake demo --preset daylight`。

| 现象 | 处理方式 |
| --- | --- |
| PowerShell 提示禁止运行 `.ps1` | 用 `npm.cmd` 和 `tabretake.cmd` 代替命令名，例如 `tabretake.cmd doctor` |
| 全局安装报权限错误，或终端找不到 `tabretake` | 先用下方[免全局安装命令](#其他安装方式)试跑 |
| `chromium` 报错 | 按[浏览器设置](#guide-browser-setup)安装浏览器。切换 npm 源不会改变 Chromium 的下载地址 |
| `sharp`、`ffmpeg` 或 `ffprobe` 缺失 | 用上方带 `--include=optional` 的命令重装，再运行 `tabretake doctor` |
| `font.cjk` 警告 | 中文字幕需要可用字体，检查 Windows 微软雅黑、macOS 苹方或 Linux Noto Sans CJK |

<a name="guide-browser-setup"></a>

### 浏览器设置

TabRetake 可以使用本机的 Chrome 或 Edge。需要安装 Chromium 来录制浏览器时，请在运行示例前配置。

- **Linux** 用 `tabretake setup --with-deps` 安装 Playwright 的 Chromium 及其系统依赖。
- **Windows 或 macOS** 用 `tabretake setup` 安装 Playwright 的 Chromium。

若 `tabretake setup` 下载 Chromium 超时，可使用 `--proxy <url>` 或仅为这次下载指定国内镜像。

```bash
# macOS / Linux / Git Bash
PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright tabretake setup
```

```powershell
# Windows PowerShell
$previousHost = $env:PLAYWRIGHT_DOWNLOAD_HOST
try {
  $env:PLAYWRIGHT_DOWNLOAD_HOST = "https://cdn.npmmirror.com/binaries/playwright"
  tabretake.cmd setup
} finally {
  $env:PLAYWRIGHT_DOWNLOAD_HOST = $previousHost
}
```

### 其他安装方式

在工作目录运行 `tabretake demo`，示例会将产物写入 `./demo`。已有可用浏览器时，也可免全局安装直接试跑。

```bash
npm exec --yes --include=optional --package=@gnawbit/tabretake@0.8.1 -- tabretake demo --preset daylight
```

Sharp、FFmpeg 和 ffprobe 依赖各平台的 npm 包。若 npm 配置默认省略可选依赖，请在安装时加上 `--include=optional`。`--global` 全局安装只会把 `tabretake` 加入命令行环境，**不会**在当前目录生成 `node_modules` 或示例脚本。若要在指定目录内独立使用 CLI 与随包文件，可在该目录执行项目内安装（`npm install --include=optional @gnawbit/tabretake@0.8.1`，或安装本地 `npm pack` 候选包 `npm install --include=optional ./gnawbit-tabretake-0.8.1.tgz`），再用包内 CLI 执行 `node node_modules/@gnawbit/tabretake/bin/tabretake.mjs doctor` 检查环境（无可用浏览器时执行 `setup`，Linux 用 `setup --with-deps`）。缺少渲染组件时，仍可用浏览器捕获和预览故事。

缺少内置 FFmpeg 或 ffprobe 时，TabRetake 会查找 PATH 中对应的可执行文件。原生 Windows ARM64 需要外部媒体二进制文件，也可通过 `TABRETAKE_FFMPEG_PATH` 和 `TABRETAKE_FFPROBE_PATH` 指定路径。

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

### 配置编程助手

CLI 环境就绪后，可安装 agent 工作流：

```bash
npx skills@1.9.0 add "https://github.com/gnawbit/tabretake.git#v0.8.1" --skill tabretake
```

在目标项目中运行，可加 `--agent codex`、`--agent claude-code` 或 `--agent cursor`
选择客户端。使用 Skills CLI 1.9.0 时，请选择 Node 22.20 或更新的 22.x 版本，或 Node 24。
将全局 CLI 或源码目录的位置告知编程助手，CLI 和 Skill 应从同一修订版本安装。

Claude Code 也可以通过插件安装（命令行版本需 2.1.292+）：

```bash
claude plugin install tabretake --marketplace "gnawbit/tabretake#v0.8.1"
```

两种工作流安装方式任选其一；插件仍需先安装上述 TabRetake 运行环境。
它是 Claude Code 插件，不是 Cowork 安装包或 MCP 服务。
[发现与调用验证记录](agent-discovery.md)区分了已经验证的能力和尚未测量的效果。
可这样向编程助手提问：

- “把 http://localhost:3000 的注册流程做成 README 动图。”
- “为我的 Web 应用制作带字幕的竖屏发布演示。”
- “界面更新了，按原流程重新生成产品演示。”

编程助手会编写故事并调用 CLI；处理已有录屏时，需要提供视频和要突出的时间点。

## 快速开始

### 先跑内置示例

推荐使用 Node.js 22 或 24，在一个空目录打开终端。已有 Chrome 或 Edge 时，运行下面两条命令即可。如需安装浏览器，先执行第一条命令，再按[浏览器安装说明](#浏览器设置)配置好环境，然后执行第二条。

```bash
npm install --global --include=optional @gnawbit/tabretake@0.8.1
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

给任务改名时，要同步修改字符串 `within` 选择器里的旧名称，也可以[用同一个变量关联输入和列表行](#用新数据重拍同一个故事)，后续重拍只需覆盖 `--var`。

```bash
tabretake run --config demo.json --readme --vertical
```

重拍会更新 `demo/` 中的成片。想保留前后两个版本，可在命令末尾加 `--out take-2`。[反馈你录了什么、是否成功，或卡在哪一步](https://github.com/gnawbit/tabretake/issues/new?template=first-demo.yml)。

`last-success.json` 列出最近一次成功导出的文件。重拍若在渲染时失败，上一版成片仍保留在原处。仅当本轮录像的时间线与视频文件均完整（且不存在回滚或清理失败的恢复信息）时，`error.recovery` 才会提供只用录屏的 `command: "render"` 和 `outputDir`（直接写入暂存目录会冲突时，例如 `--readme` 场景，会自动使用独立恢复子目录），供你修正渲染参数后直接渲染而无需再次操作网页，原 `--out` 保持不变除非显式传 `--out`。若时间线或视频不完整，或浏览器动作可能已执行但无完整录像，请检查提示目录并核对或重置应用状态，不要直接重跑 `run`。保存、回滚与清理错误的处理见[诊断与命令行选项](#诊断与命令行选项)。

### 发布 README 动图

用 `--readme` 导出后，打开 `demo/review.png` 查看带时间戳的关键帧，再按实际展示宽度核对动图中的操作结果和隐私信息。工具不会修改你的 README。

`demo/embed.md` 中的路径以 `demo/` 为基准。如果 README 和 `demo/` 在同一目录，把 `./demo.gif` 改成 `./demo/demo.gif`，并用替代文字描述实际操作。发布 README 时记得一并提交动图。

```markdown
![创建任务并拖到 Doing 列](./demo/demo.gif)
```

要限制文件大小，可以复用已保存的时间线，无需重复操作网页。

```bash
tabretake render --config demo/record.json --out smaller --readme --max-size 2MB --json
```

`--readme` 会稳定相邻操作的镜头，在自动缩放时尽量完整展示显式聚焦的目标，保留原有时间顺序。横屏 GIF 最多尝试六种编码。默认以 2 MB 为目标，超出时保留最小成片并警告。指定 `--max-size` 后，超限会返回 `GIF_SIZE_EXCEEDED`，最小实测字节数在 `error.budget.smallestBytes` 中，上次成功的成片保持不变。KB、MB 按十进制计算，KiB、MiB 按二进制计算。此模式与 `--no-gif` 冲突，捕获时需要同时指定 `--run`。

`report.json` 记录编码参数、抽帧时间和体积、聚焦、停顿、字体等提示。显式 `waitFor` 结果标记（带 `id` 或 `changed: true`）还会在 `results` 和 `reviews[].resultFrames` 中映射到 `review.png` 与 `review-9x16.png` 的具体审阅帧（`kind: "observed_wait_condition"`，仅记录界面可见状态观察时间，不承诺后台事务成功），并在结果停留不足或被 `vertical.outro` 提前遮挡时给出 `RESULT_HOLD_TOO_SHORT` 提示。使用 `--vertical` 时另有 `review-9x16.png`。审阅文件建议仅留本地，体积限制只作用于 `demo.gif`。

Windows 实测中，SVG Path Editor 的 28.46 秒演示从 5.67 MB 降至 1.88 MB，优化后宽 860 像素、每秒 8 帧。按[复现步骤](../evals/2026-12-04-long-workflows/README.md)录制展示版故事，再对其 `record.json` 执行上面的命令。不同录制的大小会有差异。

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
| 网页界面、步骤停顿或 `--cursor` 指针样式 | 先运行 `tabretake validate --config demo.json --json` 预检；若前序操作已运行先重置演示数据，仅按 `targetField` 更新定位并保留原 `step.id`，再用 `tabretake run` 重拍（同一问题最多两轮修正）。 |
| 只有主题、构图、字幕或 `vertical.outro` 片尾卡 | 把 `demo/record.json` 和 `demo/recording.webm` 保留在同一目录，用 `tabretake render` 重新渲染即可复用录像，无需再次操作网页。 |
| 手动录制的 MP4 或 WebM | 用 `tabretake mark` 打开新录屏，点出想放大的时刻再导出。桌面和手机应用的录屏也可以这样处理。 |

例如，换一个主题重新导出横竖屏成片，保留原文件。

```bash
tabretake render --config demo/record.json --preset glass --readme --vertical --out glass
```

默认内置故事没有单独的 `focus` 步骤，使用它的录像时可能看到 `MISSING_RESULT_FOCUS` 提示。打开 `glass/review.png`，检查最后几帧能否看清操作结果。

### Orbit

首页演示由维护者在 [Rybbit 公开演示站](https://demo.rybbit.com/81/globe)录制。横屏和竖屏分别使用[桌面故事](examples/orbit/desktop.json)和[手机故事](examples/orbit/mobile.json)。手机视口为 360 × 640，录制倍率为 3。两次录制都使用深色主题，成片从切换到卫星图之后开始。

桌面版用 Chrome 以 2 倍倍率录制。拖动地球时保持全景，切换时间间隔时放大到 1.44 倍。制作 README 样片时，我们剪掉了开场的光标折返，让字幕随推镜出现，两次菜单操作保持同一镜头。菜单收起约 0.3 秒后拉回全景。首页 GIF 单独编码为 860 像素宽，采用可变帧率，运动时最高 20 fps。文件为 2.39 MB，超过默认的 2 MB 目标。手机版保持全屏全景，切换时间间隔的字幕显示 3.45 秒。

在源码目录运行以下命令可录制当前站点。故事保留了切换地图的准备步骤，README 样片剪去了这段开头。选择器按英文界面编写，站点主题、数据和控件可能变化。

```bash
tabretake run --config docs/examples/orbit/desktop.json --browser chrome --zoom 1.44 --readme --out orbit-desktop
tabretake run --config docs/examples/orbit/mobile.json --vertical --no-gif --out orbit-mobile
```

## 其他故事编写方式

想从页面现有控件生成故事时，把下面的网址换成应用地址。先检查自动生成的步骤，再运行故事。

```bash
tabretake init --url http://localhost:3000 --auto --preset daylight --out demo-auto.json
tabretake run --config demo-auto.json --vertical --scale 2
```

交互式捕获支持点击、输入、选择选项，也可以给收尾画面打点。密码框的值会自动略过。遇到不支持的原生选择器（`color`、`date`、`time`、`datetime-local`、`month`、`week`）、文件上传、无法可靠解析的 iframe 交互（iframe 选择器解析失败、超时或已卸载），或缺少稳定 `within` 的重复控件时，草稿会保留手工占位步骤（`Manual step required:` 或 `within: null`），避免重放误落到顶层文档控件。不带 `--run` 时，捕获保留草稿并在 JSON 标记 `incomplete: true`，不输出 `Next:` 命令。`capture --run`、`preview`、`record` 和 `run` 都会在执行前以 `CAPTURE_INCOMPLETE` 拒绝未完成故事（含生效的 `strictTarget` 或对象 `within` 上的位置 `nth` 选择器，以及旧版未设 `within` 的列表/表格位置选择器 `li`/`tr :nth-of-type`）且不提供重跑命令，需先手工编辑故事（对未解析 iframe 占位步骤，可稳定定位时补齐 `frame` 并还原动作，无法定位的跨域或动态 iframe 改用已有录屏配合 `tabretake mark`）。

若 `capture --run` 在产生副作用之前失败，`error.recovery` 可能提供可安全重试的 `command` 和 `args`。一旦浏览器动作已执行或可能已执行（`actionsExecuted: true` 或 `actionsMayHaveExecuted: true`），禁止照抄或盲目重跑整段 `run` 命令，须先检查或重置应用状态再考虑手动重放；仅当保存的 `record.json` 和录像文件均完整（且未被回滚或清理恢复信息取代）时，`error.recovery` 仍可能包含只用已有录屏的 `command: "render"` 和 `args`。

默认字幕使用控件原有的语言和标签，无标签的操作留空。想说明操作结果时，可以直接编辑故事里的 `caption`。

单击或双击 canvas 画布、直接点在 SVG 绘图面上时，会保留 `position`，单位为 CSS 像素，原点是目标内边距框的左上角。画布笔划和同一文档内的原生 HTML 拖放会记录为 `drag` 步骤。移动看板卡片或保存表单后，加上 `waitFor` 验证重放结果。
`init --auto` 会扫描目标网页，跳过危险、不可用及不支持的原生选择器输入（`color`、`date`、`time`、`datetime-local`、`month`、`week`），优先根据受支持的主区域表单和按钮生成候选步骤。
`run` 将校验、录制与渲染合并为一条命令（同样支持直接传入 `marks` 或 `record.json`）。你也可以继续分别调用 `record` 和 `render`，或用 `tabretake plan --url <url>` 查看最多 300 个可见控件（含 ARIA/HTML `label` 与原生 `<select>` `options`）。
`name` 仍是 HTML 属性，`selector` 是建议使用的 CSS 定位器。这是 DOM 清单，不是完整的无障碍树。

```bash
tabretake record --config demo-auto.json
tabretake render --config demo/record.json --vertical
```

这两条命令生成的主要文件如下。

```
demo/
  demo-16x9.mp4
  demo-9x16.mp4
  demo.gif
  demo-9x16.gif
  poster.png
  poster-9x16.png
  record.json
  recording.webm
```

## 故事文件

### 用新数据重拍同一个故事

在故事顶层添加 `"variables": { "task": "整理更新日志" }`，在 `type` 步骤填写
`"value": "{{task}}"`。用 `{ "action": "waitFor", "selector": ".task-card", "matchText": "{{task}}" }`
等待本轮结果。`matchText` 在选择器范围内精确匹配可见文本，也适用于 `drag` 和 `focus`。

交互式 `capture` 在新输入值与后续列表行唯一匹配时，会自动生成 `"variables": { "item": "..." }`，并将输入步骤、后续行定位对象（如 `{"action":"click","within":{"selector":".todo-list li","matchText":"{{item}}"},"role":"checkbox"}`）及整行 `focus` 字幕关联到同一变量；对已有同名行、多处输入歧义、敏感字段和模板花括号则保守跳过并给出提示。
行内必须有文字精确匹配的可见后代元素。只允许一行和行内一个可见控件匹配，重名时停止操作。变量可在 `value`、`text`（仅限 `type`、`select`、`waitFor`、`focus`）、`matchText`、`within.matchText` 和 `caption` 中展开，CSS 与 `frame` 选择器本身不替换变量。`tabretake validate` 与实际运行入口共用静态检查，对字符串 `within` 或选择器误用 `{{...}}`、无效或未声明变量返回具体路径、原因和结构化 `fix` 修正建议，同时兼容合法字面量与旧故事常量关联。0.7.4 及更早版本重放只支持字符串形式的行选择器。

捕获列表控件时，`within` 保存所属条目的选择器。列表重排后，重放仍在该条目内查找控件。旧故事若仅按行号定位，可重新捕获该步，或补上稳定的条目选择器。
`waitFor` 与 `focus` 的 `text` 字段同样支持变量。
运行 `tabretake run --config demo.json --var "task=检查发布清单" --out take-2`，即可仅在本轮覆盖默认值。
`preview` 和 `record` 也可以重复传入 `--var`。请用虚构数据，演示值可能出现在录像和诊断中。

<a name="retake-timing"></a>

### 重拍后沿用剪辑点

不同于 `tabretake demo`，[FFmpeg 重拍剪辑示例](../examples/video-pipeline/demo.mjs)在本地录制两版虚构资料页（第二版增加 **Save draft** 按钮、把 **Save** 改为 **Confirm** 并推迟结果），共用 [`cut.mjs`](../examples/video-pipeline/cut.mjs) 和同一份[剪辑配置](../examples/video-pipeline/segments.json)，在当前目录生成各 2.5 秒（30 fps、75 帧）的 `demo-pipeline-*/original/clip.mp4`（点击 **Save**，片尾 **Profile saved**）与 `revised/clip.mp4`（剪辑点跟随 **Confirm**，片尾 **Profile saved**）。

`npm install --global` 不会在当前目录生成 `examples/`，且已发布的 `@gnawbit/tabretake@0.8.0` npm 包漏打了 `examples/video-pipeline/`。可按运行环境选择源码目录或项目内安装包（含本地候选包）：

- **源码目录运行（含 [`v0.8.0` 标签源码](https://github.com/gnawbit/tabretake/tree/v0.8.0/examples/video-pipeline)）：** 执行 `npm ci`，运行 `node bin/tabretake.mjs doctor` 检查浏览器（需要时执行 `node bin/tabretake.mjs setup`，Linux 用 `setup --with-deps`），再运行 `node examples/video-pipeline/demo.mjs`。
- **项目内安装包运行（无需在目标目录克隆仓库；0.8.1+ 或本地 `npm pack` 候选包）：** 在空目录执行 `npm install --include=optional @gnawbit/tabretake@0.8.1`（0.8.1 正式上线前或离线验证候选包时，执行 `npm install --include=optional ./gnawbit-tabretake-0.8.1.tgz`），用包内 CLI 检查或准备浏览器（`node node_modules/@gnawbit/tabretake/bin/tabretake.mjs doctor`，按需执行 `setup` 或 `setup --with-deps`），再运行 `node node_modules/@gnawbit/tabretake/examples/video-pipeline/demo.mjs`。

浏览器步骤失败时可查看 JSON 的 `error.step.stepId`（若设置）以及 `error.diagnostics` 中的 `targetField`、`locator`、`originalLocator`、`execution` 和 `nextAction`。找不到控件或存在歧义时，`matchingRows` 与 `rowCandidates` 可辅助核查当前可见行，`candidates` 最多列出五个可见控件标签（不会回显可编辑输入框的值）。对照页面确认后仅修改 `targetField` 并保留原 ID。当 `nextAction.resetAppStateRequired`（`actionsExecuted` 或 `actionsMayHaveExecuted`）为真时，重放前须先核对或重置应用状态，自动修正最多两轮。诊断内容可能含有私有数据。

新捕获会自动为每步生成唯一且不含输入数据的稳定 `id`（如 `type_1`、`click_1`），编辑、插步或改名时保留既有 ID；请勿批量给依赖宽松匹配的老故事补加 ID。按钮改名时保留 ID，按 `record.json` 的 `events[].stepId` 找到点击，用 `videoOffset + tEnd / 1000` 得到原录像中的秒数。

有 `id` 的控件操作默认启用 `strictTarget`，在 `within` 以外可显式设置为 `false` 沿用旧匹配规则。带 ID 或 `changed: true` 的 `waitFor` 只选一种条件（`url`、精确 `text` 或可附加 `matchText` 的 `selector`），文本和选择器必须匹配唯一可见结果。显式开启 `"changed": true`（可配合 `"after": "<stepId>"`）时，要求操作前后出现可核实的页面状态变化，已存在的成功文字不会提前写出锚点；`record.json` 记录 `sinceT` 与观察时刻 `t`，不承诺验证后台事务。

异步结果可单独配置 `{"id":"saved","action":"waitFor","text":"保存成功"}`。按 `checkpoints[].stepId` 查找，用 `videoOffset + t / 1000` 得到检测到结果的时间。该标记不会新增镜头。
详见[ID 格式与时间单位](../references/story.md#retake-timing)。使用这些新字段的故事和时间线需要 TabRetake 0.8.0 或更高版本。

### 预览与聚焦

录制前运行 `tabretake preview --config demo.json`，可在可见浏览器中执行故事并查看步骤进度。
预览会实际点击和修改应用数据，请使用演示数据并在录制前重置。
已有录制会保留。`screenshot` 步骤会保存截图，浏览器操作失败时可能保存诊断文件。[上传文件](#上传文件)即使在预览时也需要明确授权。
自动化可加 `--headless --json`，登录后流程可加 `--storage-state auth.json`。

重新录制浏览器故事时，若没有手动 `focus`，会尝试聚焦末尾 `waitFor` 唯一匹配的元素，或点击、回车等操作后唯一变化的状态提示、警告、实时区域或 `output`。目标在片尾停留的起止两次检查中须完整入屏且位置稳定。停留时间至少要容纳转场和额外 500 毫秒。可在最后的操作或元素等待步骤设置 `zoom: false` 关闭自动聚焦。仅重渲染时无法读取原网页。

需要指定取景或结果字幕时，先等待结果出现，再把镜头聚焦到结果元素。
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
以 `click` 为例，优先尝试显式 `selector`。按名称查找时，先精确匹配按钮和链接，再做部分匹配，最后匹配普通文字。指定 `role` 后，按名称查找只匹配该角色，先精确后部分。

未设 `id` 与 `within`（或在 `within` 以外设 `strictTarget: false`）时默认取首个可见匹配项，标签重复时请缩小查找范围。带 `within` 的步骤始终要求唯一可见列表项和唯一可见控件（对象 `within` 同时拒绝位置 `nth` 选择器）；带 `id`（未设 `strictTarget: false`）或 `strictTarget: true` 的定位步骤要求精确匹配唯一可见目标，不回退部分匹配，也不使用位置 `nth` 选择器。两类步骤遇到歧义都会立即返回 `TARGET_AMBIGUOUS`。`type` 在每个字符输入前校验焦点仍在目标控件上，焦点移走时立即返回 `STEP_FAILED`。

新捕获的故事会避开控件定位中的随机 UUID。已保存的故事若依赖这类标识，请重新捕获或修改定位。含 `strictTarget` 的故事和时间线需要 TabRetake 0.7.3 或更高版本。移动控件消失或移开、无法确认点击时，重放会以 `STEP_FAILED` 停止。请先检查应用状态，避免重复提交。

技巧：

- 3–5 步，12–25 秒。
- 每个动作后加一小段 `wait`，让结果和字幕落地。
- 如果结果在屏幕别处，用 `"zoom": false` 取消额外放大。
- 字幕讲收益，不讲“点击按钮”。

`click`、`dblclick`、`select` 和 `hover` 的字幕最多在动作完成前 0.6 秒显示，提前量不超过字幕时长的一半，且不会早于步骤开始。其他浏览器动作的字幕在动作完成后显示。描述操作结果时，把字幕放在 `waitFor` 之后的 `focus` 步骤上。

字幕默认持续 2.8 秒。可在带字幕的步骤、录屏标记或已保存的时间线事件中设置 `"captionDuration": 3.45`，单位为秒，取正数。下一条字幕出现或视频结束时，当前字幕会提前消失。此设置不会推迟下一步操作，需要等待时请用 `pause`，单位为毫秒。

字幕会自动换行，并在需要时适度缩小字号。无法保持可读字号时，渲染会提示缩短文字或拆到多个步骤中。

### 镜头移动

新录制的网页演示默认使用 `"arrow"` 箭头光标，静止 860 毫秒后会在 220 毫秒内淡出，拖动期间保持可见，移动或点击时重新出现。可在故事顶层设置 `"cursor": "touch"`（或在 `capture`、`record`、`run`、`preview` 传入 `--cursor touch`）显示纯视觉触摸圆点与点击波纹（不冒充移动设备 `TouchEvent`），或设为 `"cursor": "none"`（`--cursor none`）隐藏指针并跳过跨控件的中间悬停轨迹，无需修改目标应用 CSS。重新渲染已有录像会保留录制时的指针效果。

使用 `--readme` 时，如果点击后紧接着在附近点击或选择选项，且第二步设了 `"zoom": false`，镜头会在目标仍在画面内、回退时间充足时等到第二步完成再拉回。两步都设为 `"zoom": false` 可保持全景。

默认尽量保持镜头稳定，让画面内相邻控件共用一个镜头。转场通常用 0.35 秒，放大后跨区域平移时可按可用时间延长至 0.6 秒。要固定时长，可在故事或录屏标记配置顶层设置
`"zoomDuration": 0.5`，或用 `render --config demo/record.json --zoom-duration 0.5`
覆盖。设为 `0` 可直接切换；步骤中的 `"zoom": false` 会恢复当前布局的初始构图。
连续点击会从当前镜头位置接续。

### 封面

封面默认取接近片尾的一帧。要展示操作结果，可以选取片尾卡出现之前的画面。在故事或录屏标记配置的顶层设置
`"posterAt": 4.5` 可以指定画面；已有时间线可用
`render --config demo/record.json --poster-at 4.5` 覆盖，无需重新录制。
时间从裁剪后成片的第 0 秒开始，必须小于视频时长。

<a name="guide-themes"></a>

### 主题预设与竖屏品牌配置

用 `brand.preset` 选择主题（`midnight`、`daylight`、`paper`、`slate`、`glass`）。`brand.background` 和 `brand.accent` 可覆盖预设颜色。命令行的 `--preset <name>` 优先于这些配置。`brand.frame` 支持 `"auto"`（默认）、`"browser"`、`"phone"`（竖屏手机边框）或 `"none"`。

点击波纹使用录制时的 `accent` 颜色。重新渲染可以换主题，但要改变已录下的波纹颜色，需要重录。录制时使用 `"scale": 2` 或 `--scale 2` 可提高源视频分辨率。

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

<a name="guide-portrait"></a>

### 全屏竖屏视频

导出竖向录像时，横竖屏的普通操作均默认保持全景。网页故事使用自动边框且未设置 `vertical` 时，竖屏按原比例放到 1080 × 1920 内，保留四边。需要原有标题和卡片时，指定 `vertical.layout` 为 `card`。

竖向网页录像没有聚焦镜头时，渲染器会对比末次操作前一帧和片尾三帧，排除仍在变化的区域，最多突出两处稳定变化。操作后至少留 1.35 秒。用 README 报告中的 `reviews[].visualFocus` 和实际片尾核对，画面变化可能包含无关更新。要明确展示某个结果，用手动 `focus`。末次操作设置 `zoom: false` 可关闭检测。

将以下设置合并到网页故事中，用 `--vertical` 导出。360 × 640 视口配合 `"scale": 3` 可录出 1080 × 1920 的源视频。
全屏模式隐藏边框、标题和水印。非 9:16 画面会裁切，`"zoom": false` 也会保留这层裁切。
全屏字幕优先放在 y=1480。渲染器会根据整条字幕显示期间的镜头和目标选择固定位置，避开已记录的控件和聚焦区域。旧时间线没有控件边界时按操作点估算。
设置 `vertical.captionY`（0 到 1660 的整数）可固定顶边。手动位置冲突或没有可用位置时，检查 `CAPTION_TARGET_OVERLAP` 指出的画面。其他网页内容仍需目检。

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

卡片布局 `card` 和全屏布局 `fullscreen` 均支持 `vertical.outro`。
片尾卡以一至四行文字覆盖结尾，不延长视频。时长可设为 0.5 到 10 秒，默认 2.5 秒。
片尾卡最多占全片一半，并尽量在最后一次聚焦完成后留出 0.5 秒展示结果。
缩短片尾卡时会提示 `OUTRO_SHORTENED`。若仍显示 `OUTRO_COVERS_FOCUS`，请延长录制或移除片尾卡。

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

在 `--json` 或 `--readme` 报告的 `warnings` 中查看字号缩小（`PORTRAIT_TEXT_RESIZED`）和字体回退（`FONT_FALLBACK`）涉及的字段。用 `timeMs` 标记每类字幕字体风险首次出现的时间，便于检查缺字和多语混排。
`tabretake doctor` 会分别检查常用中日文字体和韩文字体。

横屏和竖屏卡片在未放大时按源视频比例适配，在画面下方留出字幕区。
移动端流程可先用 `tabretake plan --url http://localhost:3000 --viewport 390x844` 检查布局，再用相同视口预览。控件收进响应式菜单时，需要在故事里补上打开菜单的步骤。
横向源画面的 `focus` 步骤默认在竖屏最多放大到 1.8 倍。横竖屏都会根据录制时保存的 `focus` 可见边界降低默认倍率。需要保留相邻两栏时，聚焦共同容器或设置 `zoom: false`。
导出竖屏时，如果原录像是竖向，或页面的 CSS 宽度不超过成片内容区宽度，普通操作默认保持全景倍率。需要特写时使用 `focus`。
可按 `--vertical-zoom`、故事中的 `vertical.zoom`、显式 `--zoom` 的优先顺序覆盖竖屏倍率。
请检查放大后的画面边缘是否保留了所需信息。若测得的目标超出预定取景范围，`FOCUS_TARGET_CROPPED` 会指出画幅和事件时间。

<a name="guide-commands"></a>

## 命令

| 命令 | 作用 |
|---|---|
| `tabretake --version` | 输出已安装 CLI 的版本 |
| `tabretake capabilities --json` | 查询支持的命令、参数及 JSON 输出 |
| `tabretake doctor [--json]` | 检查 Node、Chromium、ffmpeg、字体 |
| `tabretake setup [--with-deps] [--proxy <url>] [--json]` | 安装与当前 CLI 匹配的 Chromium |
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

### 诊断与命令行选项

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

`setup`、`init`、`capture`、`plan`、`preview`、`record`、`render`、`run`、`mark` 均支持 `--json`（标准输出返回结果对象，进度写入 stderr；`capabilities`、`doctor`、`validate` 同样支持 `--json`）。适用时，JSON 错误报告会透传 `error.stage`、`error.published` 和 `error.timeoutMs`。
导航异常返回 `PAGE_UNREACHABLE` 或 `PAGE_HTTP_ERROR`，且不回显敏感 URL。浏览器操作失败时，可在 `--json` 的 `error.diagnostics` 中查看定位信息、页面和视口，以及实际保存路径 `snapshotPath`、`screenshotPath`（`preview` 和 `record` 写入 `<out>/diagnostics/`，`run` 可能写入独立暂存目录，始终以返回路径为准）。上传授权与文件检查在访问网页前完成，失败时没有浏览器快照。

步骤失败后，如果页面卡住，TabRetake 会在采集诊断信息 4 秒后关闭页面。未保存的快照或截图路径为 `null`。如果操作可能已经生效，请先核实应用状态，避免重复提交。
文本快照省略可访问性树的链接地址，并剔除页面文本中 HTTP(S) 地址的凭据、查询参数和片段。两个文件仍可能包含页面内容，公开分享前都应检查。
手动 `--login` 需在交互终端运行且不带 `--json`，自动调用使用 `--storage-state`。

关键预检、保存与发布错误码：

- `CAPTURE_INCOMPLETE`：故事包含 `within: null`、`Manual step required:` 占位步骤（文件上传、不支持的原生选择器或未解析 iframe）、生效的 `strictTarget` 或对象 `within` 上的位置 `nth` 选择器，或旧版无 `within` 的列表/表格位置选择器（`li`/`tr :nth-of-type`）；编辑补齐后再重放（不提供重跑命令）。遇到未解析 iframe 占位步骤时，切勿仅移除 `within: null` 退回顶层文档重放，应补齐稳定 `frame` 还原步骤或改用已有录屏配合 `mark`。
- `OUTPUT_CONFLICT`：预检在打开浏览器或登录前拦截了输出路径与输入文件、目录、非目录父路径、链接别名或彼此的冲突（例如 `plan --login --out auth.json`）。
- `OUTPUT_BUSY`：另一个发布进程持有 `.tabretake-publish.lock`（或回收锁）；请等待对方结束、换用其他 `--out`/`--media-out`，或仅在确认无 TabRetake 进程运行后手动清理锁文件。对 `record`、浏览器故事 `run` 与 `capture --run`，登录或打开浏览器前的只读预检会以 `stage: "preflight"`、`actionsExecuted: false` 提前拦截（未执行网页操作）；若 `capture --run` 在交互捕获保存后、自动回放打开浏览器前被锁拦截，会报告 `stage: "replay"`、`actionsExecuted: true` 与 `replayActionsExecuted: false` 且不提供自动重跑命令，手动运行 `tabretake run` 前须核对或重置应用状态。若在录制完成后才于 `record` 保存（`stage: "save"`）或 `run` 发布（`stage: "render"`）阶段冲突，则标记 `actionsExecuted: true` 并禁止重放浏览器步骤；仅当录像与时间线均完整时才提供只用录屏的隔离 `command: "render"` 恢复命令写入 `error.recovery.outputDir`（要写入原 `targetOutputDir` 须等锁释放后再显式传 `--out`）。
- `RECORD_SAVE_FAILED`：浏览器动作已执行（`stage: "save"`、`actionsExecuted: true`），但保存或发布录制产物失败；禁止重跑 `run`。`stageDir`、`screenshots`、`backupDir`/`files` 仅按实际存在返回，原请求目标见 `targetOutputDir`；仅当 `record.json` 与视频均完整可恢复时才提供只用录屏的 `command: "render"` 与隔离恢复目录 `outputDir`（不要假定失败必有 `outputDir` 或截图）。
- `PUBLISH_ROLLBACK_FAILED`：渲染发布失败且回滚未完全完成；切勿重跑或重放浏览器动作。请按 `error.recovery.outputDir`、`stageDir`、`files` 与任何保留的 `backupDir` 手工核对，并将备份恢复回 `error.recovery.outputDir`。
- `OUTPUT_CLEANUP_FAILED`：带 `error.published: true`，新成片已发布到 `error.recovery.outputDir`；只需手动删除 `error.recovery.leftoverPaths`，不要重跑。
- `INVALID_VIDEO_OFFSET`：`record.json` 中的 `videoOffset` 为负、超出视频时长或落在最后一帧之后无可用源帧；调小 `videoOffset` 或重新录制。

```bash
--browser auto          # auto（固定 Chromium 或自动回退本机 Chrome/Edge）、chromium、chrome、msedge
--preset glass          # 主题预设：midnight（默认）、daylight、paper、slate、glass
--login                 # 打开有头浏览器，手动登录一次
--storage-state auth.json
--save-state auth.json  # 自定义 --login 保存路径（plan、record、run、preview、capture）
--proxy http://127.0.0.1:8080
--viewport 1440x810
--scale 2               # 1（默认）、2（2x Retina 高清录制，放大不发虚）或 3（手机视口直接输出全尺寸竖屏）
--cursor touch          # 录制指针样式：arrow（默认）、touch（视觉触摸圆点）、none（隐藏光标）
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

请在可交互终端运行。浏览器打开后手动登录，登录态默认保存在本地 `auth.json` 并供本次使用；在 `plan`、`record`、`run`、`preview` 或 `capture` 中可通过 `--save-state <文件>` 指定其他保存路径。预检会在打开登录浏览器前拦截与 `--out`、目录、输入文件或链接别名的冲突（`OUTPUT_CONFLICT`）。后续运行，或先用 `plan --login` 登录后，必须显式传入：

```bash
tabretake record --config demo.json --storage-state auth.json
```

切换工作目录时请使用登录态文件的绝对路径。请在目标网站直接登录，浏览器会为匹配的网站复用已保存的 Cookie。不要将登录态提交到 Git 或用于上传演示。

<a name="guide-how-it-works"></a>

## 工作原理

<img src="architecture.svg" alt="故事文件进入 Playwright 录制，生成事件时间线和 webm，再由 sharp + ffmpeg 渲染成 MP4、GIF 和封面" width="100%">

1. `plan` 打开页面，列出按钮、链接和输入框。
2. `record` 驱动 Chromium，移动光标、点击、输入、录屏。
3. 点击时间戳变成缩放关键帧。
4. `render` 裁出点击区域，把同一条时间线合成为 16:9 横屏，亦可导出 9:16 竖屏卡片或全屏视频，再用 ffmpeg 编码。

因为驱动的是真实浏览器，React、Vue、Svelte、纯 HTML、SPA 和登录后的页面都能录。

## 示例

[实际项目案例](README.zh-CN.md#实际项目案例)中有 Vikunja、Memos 和 TodoMVC 的故事与复现步骤。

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

<a name="guide-existing-recording"></a>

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
- `captionDuration` 指定字幕显示时长，单位为秒，默认 2.8 秒。打点器中用 **Delay (s)** 调整出现延迟，用 **Caption (s)** 调整显示时长。

```bash
tabretake render --config story-video.json --video recording.mp4 --vertical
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

<a name="guide-roadmap"></a>

## 路线图

目前优先验证镜头稳定性、手机画面中的字幕位置和编码速度。多故事项目方面，计划评估轻量配置共享与默认独立输出目录。这些方向尚未确定发布日期。

## 参与贡献

反馈试用体验时可参阅[首次出片与重拍的记录方式](adoption.md)。提交 issue 或 PR 前请看 [CONTRIBUTING.md](../CONTRIBUTING.md)。
请不要提交 `auth.json`、客户录屏或任何包含个人数据的文件。

### 徽标接入 (Project Badge)

如果你的开源项目已使用 TabRetake 制作发布演示或 README 动图，欢迎在 README 中嵌入徽标：

```markdown
[![Demo by TabRetake](https://img.shields.io/badge/Demo%20by-TabRetake-6c5ce7?logo=playwright)](https://github.com/gnawbit/tabretake)
```

## License

MIT — 见 [LICENSE](../LICENSE)。
