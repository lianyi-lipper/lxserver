# 网易云歌单定时下载

在网易云里向歌单添加歌曲，等下次任务执行，文件就会保存到本地。任务读取一轮歌单后退出，适合交给 cron、systemd timer 或 Windows 任务计划程序。它不启动网页、播放器、同步服务器，也不需要开放端口。

本分支沿用 LX Server 的网易云歌单接口、LX 自定义源运行环境和音频检查器。独立任务按网易云歌曲 ID 保存历史，完全不调用上游歌单镜像的删除逻辑。原有 Web 同步功能保持上游行为。

## 准备文件

在本分支的仓库根目录执行以下命令，使用普通用户创建可写目录。

```sh
mkdir -p playlist-private/config playlist-private/state playlist-private/music
cp -n playlist-job/example.json playlist-private/config/job.json
```

在 `playlist-private/config/job.json` 里把示例 ID 换成自己有权读取的网易云歌单 ID。可以填多个，均使用数字字符串。请使用可公开读取的普通歌单。这个版本不处理登录或私密歌单。

```json
{
  "playlistIds": ["123456789"],
  "firstRun": "baseline",
  "quality": "320k"
}
```

- **baseline** 适合只收今后新增的歌。每个新歌单第一次完整读取时，记录当时已有的 ID 并跳过。之后同一歌单里的这些 ID 仍跳过。
- **download** 适合同时补齐现有歌曲。请在该歌单第一次正式运行前选好，事后修改不会清空已记录的基线。
- **quality** 可填 `128k`、`320k`、`flac` 或 `flac24bit`。这是请求的音质。实际文件格式按返回的音频识别，改音质不会重下已成功的歌。

将自己信任、支持网易云 `wy` 和 `musicUrl` 的 LX 音源脚本保存为 `playlist-private/config/source.js`。任务按需加载脚本，不启用上游的非安全 VM 兼容模式。只使用有权获取和留存的内容，并遵守[上游许可及补充说明](../README.md#-开源协议)。不要提交音源、账号信息、歌单配置、数据库或音频。

## Linux Docker

需要 Docker Compose v2 或更新版本以及 BuildKit。以下命令在仓库根目录运行，使用本目录下的 Compose 文件。仓库根目录原有的 Compose 文件会启动上游服务。

```sh
export JOB_UID="$(id -u)" JOB_GID="$(id -g)"
docker compose -f playlist-job/compose.yaml build job
docker compose -f playlist-job/compose.yaml run --rm job --preview
docker compose -f playlist-job/compose.yaml run --rm job
```

预览只读歌单和现有历史，不执行音源脚本、不保存文件、不登记首次基线。确认歌单数量和曲目数量以后再正式运行。选择 `baseline` 时，**第一次正式运行通常保存 0 首**。在网易云里加一首后再次运行，可查看 `pending` 和 `saved`。紧接着再跑一次，这首会计入 `skipped`。

cron 示例每天 03:00 执行。请替换仓库绝对路径和用户、组 ID。调整执行频率只需更改计划任务。

```cron
0 3 * * * cd /opt/lxserver && JOB_UID=1000 JOB_GID=1000 /usr/bin/docker compose -f playlist-job/compose.yaml run --rm -T job >> playlist-private/job.log 2>&1
```

## 不使用容器

使用 Node.js 24 和 npm，在仓库根目录编译后直接运行。首次安装和代码升级时才需要前四行。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npx --no-install tsc -p tsconfig.json
npx --no-install tsc-alias -p tsconfig.json
node --test playlist-job/job.test.cjs
node playlist-job/cli.cjs --preview
node playlist-job/cli.cjs
```

任务工作目录设为仓库根目录，也可使用 `--root /absolute/path` 指定包含 `config`、`state` 和 `music` 的私有目录。仅将脚本和配置放在受保护的位置。

## 去重和恢复

- 同一轮中多个歌单的同一歌曲只请求一次。不同录音版本若使用不同 ID，会分别保存。
- `state/history.sqlite` 记录已成功保存的 ID、文件名、字节数和 SHA-256。请放在支持 SQLite 文件锁的本地磁盘，停任务后连同音乐目录一起备份。删除历史会丢失去重依据。
- 移出歌单或重新加入都不会删掉文件。手动移动、改名甚至删除文件后，成功记录仍然生效。请勿让其他镜像同步任务管理同一输出目录。
- 只接受通过上游结构检查且与歌单时长相差不超过 3 秒的 MP3 或 FLAC，单曲上限 128 MiB。这些检查无法核实演唱者或录音版本。先写临时文件并同步到磁盘，再通过同目录硬链接发布，绝不覆盖同名文件。请使用支持硬链接的文件系统，如 ext4 或 NTFS。
- 下载失败不记成功。只要歌曲仍在受监控歌单里，下次运行就会重试。遇到缺页或 ID 异常会跳过该歌单，其他可用歌单继续处理。并发任务有 SQLite 排他锁保护。
- 如果发布后、记账前中断，下次检查文件大小和 SHA-256 后补记。未发布的残留 `.part` 文件不会当作正式音频。网络断开、任务中断时可能重新传输未完成的文件。

每行输出一条 JSON。汇总的 `playlists` 是完整读取的歌单数，`baseline` 是本次首次登记的条目数，`pending` 是准备下载的唯一歌曲数，`saved` 是新保存数，`failed` 包括失败的歌单和歌曲。预览中的计数表示正式运行时预计会做的操作。

| 退出码 | 含义 |
| --- | --- |
| 0 | 执行成功，也可能没有新增 |
| 1 | 部分歌单不可读、音源不兼容或音频未通过校验 |
| 2 | 配置、依赖、文件冲突或存储异常 |
| 3 | 有其他任务持有数据库锁，稍后再试 |

可先执行 `node --test playlist-job/job.test.cjs`。测试使用模拟歌单、本地测试脚本和合成帧，不会访问真实平台。
