# CoCell 接入凭据运维

在仓库根目录执行 pnpm build 后运行管理工具。先确认目标 Server 的凭据来源。

## Device Token

文件存储使用 COCELL_DEVICE_TOKENS_FILE 指向的私有 JSON 文件，目录权限 700，文件权限 600。与环境变量 COCELL_DEVICE_TOKENS 互斥。

```sh
tokens() { node scripts/device-tokens.mjs --file "$COCELL_DEVICE_TOKENS_FILE" "$@"; }
tokens list
tokens rotate laptop --out "$HOME/.config/cocell-server/laptop.new"
```

list 只显示名称。issue 用于首次签发，rotate 用于替换，输出文件必须不存在。撤销使用 `tokens revoke laptop`。若写入失败且已生成输出文件，先核实存储状态，不能假设新令牌已生效。异常退出后如有 .lock 文件，先确认没有其他写入进程。

文件模式每秒刷新一次。轮换或撤销会断开该设备的控制连接和执行通道。文件缺失或损坏会暂停全部设备接入，修复后自动重读。后台 Host 需要将 device.json 的 token 字段安全替换为新值，保留权限 600，再执行 `systemctl --user restart cocell-device.service`。认证失败退出后也需重启。用 list 和 pwd 确认恢复。

Kubernetes Secret 模式把上述函数换成以下定义。显式指定集群、命名空间和 Secret。需要读取权限，修改时还需要更新权限。

```sh
tokens() {
  node scripts/device-tokens.mjs --context "$CTX" --namespace "$NS" --secret "$SERVER_SECRET" "$@"
}
tokens list
```

工具只修改 Server Secret 内的 COCELL_DEVICE_TOKENS，按 resourceVersion 检查并发写入。另行更新对应 Connector 的令牌。通过环境变量注入的 Server 要重启才会生效，重启会影响所有在线执行。先安排维护窗口，核对双方配置，再重启 Server 和对应 Connector。

## WSS 客户端证书

仅用于已有专用 Traefik 客户端 CA 的 Linux 环境。Secret 内 tls.ca 和 ca.crt 必须相同。目录权限 700，包含 client.crt 和权限 600 的 client.key。需要 OpenSSL、可写的 /dev/shm、kubectl 和对应 Secret 的 get、update 权限。先做只读检查。

```sh
node scripts/renew-client.mjs --context "$CTX" --namespace "$NS" --secret "$CLIENT_CA_SECRET" \
  --dir "$CLIENT_DIR" --server "$COCELL_URL" --check
```

检查会试签并验证现有双向 TLS。定时运行时去掉 --check。有效期剩余 7 天以内，脚本复用客户端私钥，用一次性 CA 签发 30 天证书，更新集群信任链，保留未过期旧 CA。新证书连通后才替换本地证书。失败时保留 pending.json 以便重试。该流程不轮换客户端私钥，也不续签网关服务端证书。

本机用户级 cocell-client-renew.timer 每天 09:05 起随机延迟最多 20 分钟。脚本和 secret.mjs 安装在 ~/.local/share/cocell/maintenance/。更新代码后同步这两个文件。切换 Node 路径或凭据位置时同步检查 service 中的绝对路径。机器需能运行用户服务和访问目标集群。

```sh
systemctl --user list-timers cocell-client-renew.timer
journalctl --user -u cocell-client-renew.service -n 20
```
