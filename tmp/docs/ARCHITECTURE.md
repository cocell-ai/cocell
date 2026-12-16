# CoCell 安装与接入

一个 Device 对应一个 Connector，可以登记多个 Project。Host 默认注册已有目录，Cellbox 发现已运行的 Box。Server 在内存中维护在线路由。断线后 Connector 重新注册，执行中的命令不会自动重放。重试前先确认原命令的副作用。

## 安装

在 Linux 上准备 Node.js 22.18+、pnpm、OpenSSL 和用户级 systemd。安装时将当前 Node 路径写入 CLI。切换 Node 路径后重新安装。

```sh
pnpm install --frozen-lockfile
pnpm run install:cli
export PATH="$HOME/.local/bin:$PATH"
cocell --help
```

## 将已有目录接入现有 Server

向管理员获取设备名和对应的私有令牌文件。跨机使用 WSS。网关要求双向 TLS 时，在接入前设置 COCELL_CLIENT_CERT 和 COCELL_CLIENT_KEY 为 PEM 文件的绝对路径。

```sh
cocell connect --device laptop --server "$COCELL_URL" --token - --background < "$DEVICE_TOKEN_FILE"
cocell project add . --name app
systemctl --user status cocell-device.service
```

省略 --background 可在前台运行。后台模式将接入信息保存到 ~/.config/cocell/device.json。使用 XDG_CONFIG_HOME 时替换 ~/.config 前缀。项目清单在 projects/ 下自动刷新。默认只开放 pwd。移除注册保留原目录。自定义命令列表会替换默认列表。

```sh
cocell project remove app
cocell project add . --name app --command pwd=/bin/pwd --command codex="$(command -v codex)"
```

仅在已安装对应工具时执行第二条命令。调用方能指定任意参数，工作目录不能隔离文件和网络。仅开放可信命令，使用低权限账号。后台工具依赖用户服务的环境和登录凭据。

## 操作者验证

在操作者机器上设置 COCELL_URL 和 COCELL_TOKEN，按需设置双向 TLS 的两个路径。也可将这些变量写入权限 600 的 ~/.config/cocell/client.env。显式设置任一客户端变量时，list 和 exec 跳过该文件。操作令牌可访问全部已登记命令，设备令牌只允许对应设备接入。分别保管。

```sh
cocell list
cocell exec laptop/app -- pwd
cocell exec -it laptop/app -- codex
```

最后一条需要本地终端和已登记的 codex。Host 的 -it 合并标准输出和错误输出。普通 exec 支持二进制管道、独立错误输出和退出码。

## 自建 Server

在独立账号下运行。以下示例仅监听本机 127.0.0.1:7310。首次生成的操作令牌应存入密钥管理器，重启时复用。将 laptop.token 安全交给设备，勿分发整个 devices.json。

```sh
umask 077
store="$HOME/.config/cocell-server"
mkdir -p "$store"
export COCELL_TOKEN="$(openssl rand -hex 32)"
export COCELL_DEVICE_TOKENS_FILE="$store/devices.json"
node scripts/device-tokens.mjs --file "$COCELL_DEVICE_TOKENS_FILE" issue laptop --out "$store/laptop.token"
cocell serve
```

跨机通过 TLS 代理提供 WebSocket，避免记录带凭据的请求头和路径。按需设置 COCELL_BIND 和 COCELL_PORT。令牌管理及证书续期见 [运维说明](OPERATIONS.md)。

## Cellbox 接入

一个集群可运行一份 Connector。准备 COCELL_URL、COCELL_DEVICE_TOKEN、CELLBOX_URL、CELLBOX_CLIENT_ID 和按需配置的 CELLBOX_TOKEN。创建仅含公开配置的 cluster.json，设备名须与签发记录一致。

```json
{"device":"cluster","commands":[{"name":"pwd","path":"/bin/pwd"}]}
```

运行 `cocell connect --driver cellbox cluster.json`。默认命令适用于该身份可见的运行中 Box。可按 Box ID 覆盖，格式见 `cocell --help`。仅使用管道，敏感内容走 stdin，避免出现在 Cellbox URL 中。
