---
name: cocell
description: 通过 CoCell CLI 查找设备和项目、管理项目、读取项目文件或执行命令。用于用户明确要求操作 CoCell 目标时。
disable-model-invocation: true
---

## 选择目标

- 先启动本机 `cocelld`。单机模式直接用 `local/PROJECT`，无需连接中心。访问远端设备时，用 `cocell login --server URL` 登录，再使用 `DEVICE/PROJECT`。
- 首次把本机接入中心时，用 `cocelld --server URL --pair`，打开命令返回的链接并在 Web 确认。中心需启用设备配对。配对用于让本机项目可从中心访问，`cocell login` 用于给本机客户端授权访问远端设备。
- 用 `cocell whoami` 确认当前身份，用 `cocell list` 查在线项目和工作目录，用 `cocell project inspect DEVICE/PROJECT` 查看指定项目的状态。远端项目未列出时，先核对中心、设备在线状态和当前权限。

## 执行与读取文件

- `cocell exec DEVICE/PROJECT -- COMMAND [ARG ...]` 在目标项目的执行环境中运行命令。例如 `cocell exec local/app -- pwd`。命令优先匹配项目别名，随后从执行环境的 `PATH` 查找。调用方 Shell 会先解析未引用的管道和重定向符号。
- Host 项目需要交互终端时，用 `cocell exec -it DEVICE/PROJECT -- COMMAND [ARG ...]`。调用端需要在终端中运行。
- `cocell file list DEVICE/PROJECT [PATH]` 列出项目文件。`cocell file download DEVICE/PROJECT PATH` 把文件字节写到标准输出。文件路径相对于目标项目目录。
- 目标项目支持端口预览时，在 CoCell Web 中选择该项目并打开服务端口。
- 检查退出码和实际结果。连接中断时，先核对目标状态，再决定是否重新执行有副作用的命令。

## 项目管理

- `cocell project add DIR [--name NAME]` 注册本机已有目录。需要固定命令别名时，可重复传入 `--command NAME=/absolute/path`。`cocell project remove NAME` 取消本机注册，保留目录里的文件。
- 用 `cocell project create DEVICE/NAME` 创建空项目。名称最多 44 个字符，由小写字母、数字和中划线组成，首尾须为字母或数字。项目创建和生命周期操作依赖目标设备提供相应能力。
- `cocell project complete DEVICE/PROJECT` 标记完成，满 24 小时后空闲时自动归档。`cocell project archive DEVICE/PROJECT` 提前归档已完成的项目，可能释放托管项目的工作存储。`cocell project restore DEVICE/PROJECT` 恢复项目。用 `project inspect` 核对操作结果。

## 设备管理

- `cocell device list` 查看当前身份可见的设备。普通设备凭证的操作范围是本设备，管理员可跨设备管理。
- 管理员可用 `cocell device create NAME --role normal --out NEW_FILE` 签发凭证，`cocell device update NAME --role ROLE` 调整角色，`cocell device rotate NAME --out NEW_FILE` 更换凭证，`cocell device revoke NAME` 撤销凭证。轮换会重新启用已撤销的设备。操作前确认设备与连接影响。
- 登录时通过隐藏提示输入 token，或用 `--token -` 从标准输入读取。用 `--out` 将新凭证写入私有文件，避免在对话、命令参数和日志中暴露 token。
