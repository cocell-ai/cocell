---
name: cocell
description: 仅在用户显式调用时，通过 CoCell 查询和管理项目、跨项目执行命令、委派任务或交接上下文。普通项目开发无需调用。
disable-model-invocation: true
---

使用已配置的 `cocell` CLI。不要输出凭证或把令牌拼进参数。先用 `cocell list` 核对设备、项目、工作目录和可用的生命周期信息。用完整的 `DEVICE/PROJECT` 指定目标，目标不明确时先询问。

## 执行与交接

- 普通 Device Token 可查询和执行本设备的项目。用 `cocell exec DEVICE/PROJECT -- pwd` 核对目录。命令优先匹配项目别名，其余从 Connector 的 PATH 查找。按独立参数传递，管道和重定向默认由调用方 Shell 处理。
- `exec` 在 Connector 的项目目录启动进程。若目标绑定远端沙箱，构建、测试和启动服务使用目标项目的沙箱 MCP。使用 Cellbox 时，可将 `cocell exec DEVICE/PROJECT -- cellbox-mcp` 配为 MCP 客户端的 stdio 启动命令，调用时指定 `sandbox_id="project"`。连接失败时报告原因，避免在本机误启动服务。
- 仅在用户要求委派时启动目标的原生 Agent CLI。先核对其参数和工具配置，通过标准输入传递目标、范围、进度及验收条件。恢复已有会话时使用原生恢复命令。只交接上下文时，沿用目标项目的进度文件，保留已有内容，回读确认。
- 核对退出码、标准错误和实际结果。断线后先查状态，避免重复执行。

## 项目管理

用 `cocell whoami` 确认身份。启用项目管理的 Connector 支持本设备的 normal 身份管理项目。admin 设备和 Web 管理员可跨设备管理。旧版 CLI 缺少 whoami 时保留原有授权管理入口，不自行获取更高权限。

- 创建空项目用 `cocell project create DEVICE/NAME`。名称最长 44 个字符，使用小写字母、数字和中划线，以字母或数字开头和结尾。注册已有目录时，在对应 Host 上查看 `cocell project --help`，使用 `project add`。
- `cocell project complete DEVICE/PROJECT` 标记完成，满 24 小时后空闲时自动归档。已完成项目可用 `cocell project archive DEVICE/PROJECT` 提前归档。托管项目归档会释放工作存储。
- `cocell project restore DEVICE/PROJECT` 重新激活已完成或已归档的项目。

变更前确认目标和影响，获得用户授权后执行。用 `cocell list` 复核结果，处于 `pending` 时说明仍在处理。

## 设备管理

用 `cocell device list` 查看可见设备。管理员可用 `cocell device create NAME --role normal --out NEW_FILE` 签发凭证，`device update NAME --role admin` 提权，`device rotate NAME --out NEW_FILE` 轮换，`device revoke NAME` 撤销。轮换会重新启用已撤销的设备。确认授权及连接中断影响后操作，使用私有文件交付令牌，不在对话里显示。登录用 `cocell login --server URL`，由用户输入凭证或通过标准输入传递。
