# Retaking the 2048 restart

The original 2048 game moved the **New Game** button from its own centered row beneath the introduction to the right of the text. These recordings use the parent commit and the redesign commit. Both run the same [story.json](story.json) against an unmodified local checkout. [Upstream change](https://github.com/gabrielecirulli/2048/commit/560859fcd9af9b4280e32d48806d91057702e0b0)

| Game revision | Full take |
| --- | --- |
| [Before · 4ad15d4](https://github.com/gabrielecirulli/2048/tree/4ad15d4cbd224fd36d4f1139ebb28c6b4af1ad6d) | [Play MP4](before.mp4) |
| [After · 560859f](https://github.com/gabrielecirulli/2048/tree/560859fcd9af9b4280e32d48806d91057702e0b0) | [Play MP4](after.mp4) |

## Reproduce in two terminals

From the TabRetake checkout with the CLI installed, clone the game into a fresh directory. Start the static server and leave it running.

```sh
git clone https://github.com/gabrielecirulli/2048.git demo-2048-source
git -C demo-2048-source checkout --detach 4ad15d4cbd224fd36d4f1139ebb28c6b4af1ad6d
tabretake serve --dir demo-2048-source --port 4173
```

Open a second terminal in the same TabRetake checkout. Make the first video, switch the game revision, then run the same story again.

```sh
tabretake run --config docs/examples/2048/story.json --out demo-2048-before --no-gif
git -C demo-2048-source checkout --detach 560859fcd9af9b4280e32d48806d91057702e0b0
tabretake run --config docs/examples/2048/story.json --out demo-2048-after --no-gif
```

Open `demo-16x9.mp4` in each output directory. The story moves the tiles, waits for the board or score to change, clicks `.restart-button` in its new or old location, and checks for exactly two tiles and a score of zero. The game chooses tile values and positions randomly. The [side-by-side animation](comparison.gif) crops the game area from each exported MP4.

这两次录制来自原版 2048 的两个相邻提交。按上面的顺序运行，两次都使用同一个故事文件。数字砖随机生成，每次都检查重新开局后的砖块数量和得分。两个目录各有一份完整 MP4。

2048 by Gabriele Cirulli. [Game license](LICENSE-2048.txt).
