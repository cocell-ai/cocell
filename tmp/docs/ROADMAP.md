# 基础能力验收

按 [安装与接入](ARCHITECTURE.md) 注册已有目录或发现已有 Box。项目创建、资源销毁、Agent 协作和 ACP 不在本阶段范围内。

- 本地运行 `pnpm typecheck && pnpm test`。测试启动隔离的 Server 和 Host，覆盖注册与移除、权限、管道、退出码、PTY、令牌轮换和撤销。证书测试使用临时 HTTPS 服务和模拟的 Kubernetes Secret。
- 实际接入后运行 `cocell list`，分别对 Host 和 Cellbox 使用 `cocell exec DEVICE/PROJECT -- pwd` 核对工作目录。Host 交互命令另用 -it 验证。
- 线上凭据变更按 [运维说明](OPERATIONS.md) 单独验收。隔离测试无法证明生产网关已加载新 CA。
