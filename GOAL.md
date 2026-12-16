# CoCell

CoCell 是可扩展的 Agent 编排平台。当前阶段提供运行环境发现和远程执行。人或 Agent 通过 CLI 使用远端的原生工具，无需 Web。

## 核心职责

- `cocell list` 列出在线设备已注册的项目、工作目录和允许调用的命令。
- `cocell exec DEVICE/PROJECT -- COMMAND [ARG ...]` 传递参数、标准输入输出、错误输出、信号和退出状态。
- Server 负责认证、寻址和双向转发。Connector 从本地配置选择可执行文件，在指定目录启动和回收进程。

## 边界

会话、模型、授权交互和上下文恢复归原生 CLI。核心不解析消息，不保存历史，不按厂商分支。协调、委派和交接由 Agent 或 Skill 决定。

未来 Web UI 需要结构化对话、工具事件和交互授权时，可在 Web 层接入 ACP。当前 CLI、Server 和 Connector 不依赖 ACP。

记忆、知识库、计费、通知和业务集成留在核心之外。扩展属于 co-cell-extensions，Agent 组合属于 co-cell-agents。沙箱生命周期归 Cellbox。Host 注册已有目录，Cellbox 发现运行中的 Box。CoCell 不创建或销毁项目，不迁移旧数据。
