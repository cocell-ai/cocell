# CoCell 0.1

在 Linux 或 WSL 上注册项目，从 CLI 或 [CoCell Web](https://github.com/cocell-ai/cocell-web) 使用本机和远端设备。适合个人或互相信任的成员。工具使用 Connector 所属用户的系统权限，项目别名和命令列表都无法提供沙箱隔离。

## 首次安装

使用普通用户、Node.js 22.18+ 和 npm。开发构建还需要 pnpm 10。首次从源码安装时，在本仓库执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm install:cli
export PATH="$HOME/.local/bin:$PATH"
cocell --version
```

发布包提供 `install.mjs` 后，也可以直接从 [CLI Releases](https://github.com/cocell-ai/cocell/releases) 安装。先检查来源，在空目录下载并校验安装器。需要固定版本时，把对应的 40 位提交 SHA 作为安装器的第一个参数。

```sh
base=https://github.com/cocell-ai/cocell/releases/latest/download
curl -fSL --max-time 60 -O "$base/install.mjs" &&
curl -fSL --max-time 60 -O "$base/install.mjs.sha256" &&
sha256sum -c install.mjs.sha256 && node install.mjs
export PATH="$HOME/.local/bin:$PATH"
```

## 单机试用

在一个终端运行 `cocell connector --no-preview-ports`，在另一个终端进入要使用的目录。使用用户级 systemd 时，也可以选择 `cocell connector --background`。端口预览默认开启，允许访问宿主机回环地址。

```sh
cocell project add "$PWD" --name demo
cocell list
cocell exec local/demo -- pwd
cocell file list local/demo
```

核对返回的目录。用 `cocell project remove demo` 取消注册并保留文件。项目归档也保留文件。查看 `cocell --help` 和 `cocell job --help` 了解更多命令。

## 多机接入

1. 为 Server 准备独立 PostgreSQL 数据库和账号。首次建库按顺序应用 [schema.sql](sql/schema.sql) 和 [device-pairings.sql](sql/device-pairings.sql)。已有库先核对结构。Web 使用自己的库和建表脚本。
2. 给 Server 注入 `COCELL_DATABASE_URL`、随机且至少 16 位的可打印 ASCII 无空格 `COCELL_WEB_TOKEN` 和配对网页源 `COCELL_PAIRING_WEB_ORIGIN`。运行 `cocell serve`，默认监听 `127.0.0.1:7310`。跨机使用支持 WebSocket 的 TLS 反向代理。仓库的 Helm chart 只部署 Server，需要带摘要的镜像和预置 Secret。
3. 启动 Web。在要接入的设备上运行 `cocell connector --server wss://core.example.org --pair --background`，在 Web 核对设备后批准。没有用户级 systemd 时省略 `--background` 并保持前台运行。先停止旧的前台 Connector，避免重复占用套接字。
4. 从另一台设备访问远端时，先启动其本机 Connector，再执行 `cocell login --server wss://core.example.org`。按提示输入有权限的凭据，用 `cocell whoami`、`cocell list` 和 `cocell exec DEVICE/PROJECT -- pwd` 核实。配对授权本机接入，客户端登录单独保存。

管理员可用 `cocell device list`、`cocell device rotate NAME --out NEW_FILE` 和 `cocell device revoke NAME` 管理设备。轮换会使旧令牌失效，需安全更新对应设备的凭据并重启。避免把令牌放进命令参数或日志。

## 权限、升级和卸载

受管 Linux 安装默认提供基础设备管理。Web 管理员可以安装程序和修改 Agent 配置。用 `cocell manager disable` 关闭管理。用 `cocell manager enable` 开启并重置附加权限，按需加入 `--files` 和 `--terminal`。终端拥有宿主账号的权限。修改后重启 Connector。已启用的自动更新需单独关闭。

- `cocell --version` 显示版本和构建来源。`cocell update` 跟随最新的 `cli-<SHA>` 发布，`cocell update <完整 SHA>` 可切换或回退到已发布版本。切换前检查任务和审批，切换后执行 `cocell restart` 或重新启动前台进程。旧版 CLI 不支持指定 SHA 时可使用新安装器。
- 安装入口为 `~/.local/bin/cocell`，版本和管理文件在 `~/.local/share/cocell/`。默认凭据、运行文件、项目数据和工作区分别在 `~/.cocell/{config,run,data,workspaces}`。设置了 `XDG_CONFIG_HOME` 的环境可能沿用其下的 `cocell/`。请保留私有权限并备份数据。
- 卸载前关闭自动更新和受管服务，撤销远程设备凭据。使用 systemd 时运行 `systemctl --user disable --now cocell-connector.service`。检查 `readlink ~/.local/bin/cocell` 确认归属后移除安装链接。按需保留旧版本以便回退，工作区和会话需独立处理。

## 构建与发布

执行 `pnpm typecheck` 和 `pnpm build`。使用 `npm pack` 打包时，脚本从相邻 Web 仓库或固定的 GitHub 提交读取 Gemini 代理，按 SHA-256 校验。代理随 CLI 分发，设备无需安装 Web。修改代理后同步更新 [固定版本与摘要](scripts/package-assets.mjs)。

合入默认分支后 CI 生成 CLI、校验文件、安装器和版本清单。保留 `cli-<40 位 SHA>` 作为 Latest，避免旧客户端失去更新入口。各设备使用独立版本目录，建议记录实际 CLI、Web 镜像摘要和 Claude 服务提交以便回退。

[架构边界](GOAL.md) · [MIT 许可证](LICENSE)
