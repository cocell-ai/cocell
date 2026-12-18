---
name: cocell
description: 仅在用户显式调用时，通过 CoCell 查询和管理项目、跨项目执行命令、委派任务或交接上下文。普通项目开发无需调用。
disable-model-invocation: true
---

使用已配置的 `cocell` CLI。不要输出凭证或把令牌拼进参数。先用 `cocell list` 核对设备、项目、工作目录和可用的生命周期信息。用完整的 `DEVICE/PROJECT` 指定目标，目标不明确时先询问。

## 执行与交接

- Device Token 可查询和执行本设备的项目。用 `cocell exec DEVICE/PROJECT -- pwd` 核对目录。命令优先匹配项目别名，其余从 Connector 的 PATH 查找。按独立参数传递，管道和重定向默认由调用方 Shell 处理。
- `exec` 在 Connector 的项目目录启动进程。若目标绑定远端沙箱，构建、测试和启动服务使用目标项目的沙箱 MCP。使用 Cellbox 时，可将 `cocell exec DEVICE/PROJECT -- cellbox-mcp` 配为 MCP 客户端的 stdio 启动命令，调用时指定 `sandbox_id="project"`。连接失败时报告原因，避免在本机误启动服务。
- 仅在用户要求委派时启动目标的原生 Agent CLI。先核对其参数和工具配置，通过标准输入传递目标、范围、进度及验收条件。恢复已有会话时使用原生恢复命令。只交接上下文时，沿用目标项目的进度文件，保留已有内容，回读确认。
- 核对退出码、标准错误和实际结果。断线后先查状态，避免重复执行。

## 项目管理

生命周期命令需要已启用项目管理的 Connector 和 Operator 权限。只有 Device Token 时，使用环境已有的授权管理入口，缺少入口时说明权限限制。不要自行获取更高权限。

- 创建空项目用 `cocell project create DEVICE/NAME`。名称最长 44 个字符，使用小写字母、数字和中划线，以字母或数字开头和结尾。注册已有目录时，在对应 Host 上查看 `cocell project --help`，使用 `project add`。
- `cocell project complete DEVICE/PROJECT` 标记完成，满 24 小时后空闲时自动归档。已完成项目可用 `cocell project archive DEVICE/PROJECT` 提前归档。托管项目归档会释放工作存储。
- `cocell project restore DEVICE/PROJECT` 重新激活已完成或已归档的项目。

变更前确认目标和影响，获得用户授权后执行。用 `cocell list` 复核结果，处于 `pending` 时说明仍在处理。
