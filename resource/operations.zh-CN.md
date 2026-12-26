# 运维指南

[← OpenSuperAgent](../README.zh-CN.md)

## Docker 配置

两种 Docker 方式都将数据挂载到 `/data`，默认使用**不同的数据卷**。Compose 可通过仓库根目录的 `.env` 设置 `OPENSUPERAGENT_HOST_IP` 和 `OPENSUPERAGENT_HOST_PORT`。如果挂载自定义配置到 `/app/config.yaml`，容器内请保留 `console.listen: 0.0.0.0:7420`。

## 初始化与密码重置

在部署主机运行 `curl -fsS http://127.0.0.1:7420/health` 检查服务状态。

无界面部署可设置 `OPENSUPERAGENT_SETUP_SKIP=1` 跳过引导。忘记密码时，npm 用户运行 `opensuperagent passwd`，Docker 用户运行 `docker exec -it opensuperagent node dist/cli.js passwd`。

## 管理团队智能体

- **系统设置** 的「界面偏好」可切换中文、英文或跟随浏览器。语言偏好保存在当前浏览器。
- **运行总览** 展示渠道、Router 和内部智能体的协作拓扑。全景图表示可用的调度关系，进行中和失败视图使用真实任务记录，支持查看[主任务与子任务的委派关系](delegation.png)。
- **智能体管理** 支持从模板导入智能体和缺少的技能、设置工具权限、停用和恢复。智能体无需单独绑定机器人。对话调试会真实执行请求，指定智能体是给 Router 的偏好。
- **消息渠道** 中可为飞书开启接单回执。新建主任务会在原话题回复一次。GitHub Webhook 可按仓库开启自动 PR 审查请求。仅允许名单内的发送者、同仓库非草稿 PR 新建或转为待审时触发。自动审查依赖实际的模型、仓库与工具权限，审查提示不能代替执行环境的权限限制。两个选项默认关闭。
- **消息追踪** 支持按发送者、消息预览、话题或消息 ID 搜索已入库的请求。**投递异常** 支持核对送达状态、补发明确失败的结果。补发不会重新执行任务。

## 智能体配置与升级

`config.yaml` 的 `agent` 区块统一设置执行引擎、单轮模型调用上限和工具输出长度。默认模型可通过 `OPENSUPERAGENT_LLM_AGENT_MODEL` 或 `secrets/llm.json` 中的 `agentModel` 初始化。已有模型配置请在「模型服务」中修改。

升级前先停止旧服务并备份数据目录。首次启动会迁移智能体目录，保留任务快照。旧配置仍可读取，同名设置以新字段为准。自建客户端请使用 `routing.agent`、`agentIds`、`health.queues.agents` 和 `health.routing.agent`。
