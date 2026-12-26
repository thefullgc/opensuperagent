# OpenSuperAgent

**面向企业团队的 7×24 小时智能体自部署平台。**

[English](README.en.md) | [简体中文](README.md)

团队成员在飞书等渠道中 @ 同一个机器人。Router 统一接收新请求，选择内部智能体执行，或直接回答问题。智能体可以委派子任务，平台将结论回传至原会话。GitHub、Webhook 和定时任务也能触发工作。设计受 DeepSeek Harness 团队[《Super-agent 设计探索》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)启发。

项目还在早期，欢迎一起探索和改进。

![团队机器人和外部事件通过 Router 调度内部智能体（本地样例）](./resource/flow.png)

## 快速开始

选择 Docker 或 npm 启动服务。使用智能体需要接入模型 API。

### Docker 部署

只需安装 Docker，无需在宿主机安装 Node.js。以下两种方式任选一种。

**从源码构建**（需要 Docker Compose）

```sh
git clone https://github.com/thefullgc/opensuperagent.git
cd opensuperagent
docker compose up -d --build
```

**使用预构建镜像**（GHCR 镜像发布后可用）

```sh
docker run -d --name opensuperagent -p 127.0.0.1:7420:7420 \
  -v osa_data:/data ghcr.io/thefullgc/opensuperagent:latest
```

服务启动后，用 `curl -fsS http://127.0.0.1:7420/health` 检查状态。两种方式都将数据保存在挂载到 `/data` 的卷中，默认使用不同的卷。自定义配置可挂载至 `/app/config.yaml`，请保留 `console.listen: 0.0.0.0:7420`。

### npm 安装

需要 **Node.js >= 22.19.0**。

```sh
npm install -g opensuperagent
opensuperagent init
opensuperagent serve
```

### 首次设置

打开 [http://127.0.0.1:7420](http://127.0.0.1:7420)，在本机创建管理员账户后再开放外部访问。按向导接入模型和消息渠道，除创建账户外的步骤均可跳过。

无界面部署可设置 `OPENSUPERAGENT_SETUP_SKIP=1` 跳过向导。忘记密码时，npm 用户运行 `opensuperagent passwd`，Docker 用户运行 `docker exec -it opensuperagent node dist/cli.js passwd`。

## 管理团队智能体

- **系统设置** 的「界面偏好」可切换中文、英文或跟随浏览器。语言偏好保存在当前浏览器。
- **运行总览** 展示渠道、Router 和内部智能体的协作拓扑。全景图表示可用的调度关系，进行中和失败视图使用真实任务记录，支持查看[主任务与子任务的委派关系](./resource/delegation.png)。
- **智能体管理** 支持从模板导入智能体和缺少的技能、设置工具权限、停用和恢复。智能体无需单独绑定机器人。对话调试会真实执行请求，指定智能体是给 Router 的偏好。
- **消息渠道** 中可为飞书开启接单回执。新建主任务会在原话题回复一次。GitHub Webhook 可按仓库开启自动 PR 审查请求。仅允许名单内的发送者、同仓库非草稿 PR 新建或转为待审时触发。自动审查依赖实际的模型、仓库与工具权限，审查提示不能代替执行环境的权限限制。两个选项默认关闭。
- **消息追踪** 支持按发送者、消息预览、话题或消息 ID 搜索已入库的请求。**投递异常** 支持核对送达状态、补发明确失败的结果。补发不会重新执行任务。

## 扩展

内置覆盖开发、测试、审查、文档、数据分析等场景的智能体与技能模板。可按团队需求扩展角色和工作方法。

| 扩展 | 从这里开始 |
| --- | --- |
| 智能体：角色、工具权限与模型 | [`seed/definitions`](seed/definitions) |
| 技能：可复用的操作说明与资源 | [`seed/skills`](seed/skills) |
| 实例配置 | [`config.example.yaml`](config.example.yaml) |

```sh
opensuperagent def import ./my-agent.json
opensuperagent skill import ./my-skill
```

### 智能体配置与升级

`config.yaml` 的 `agent` 区块统一设置执行引擎、单轮模型调用上限和工具输出长度。默认模型可通过 `OPENSUPERAGENT_LLM_AGENT_MODEL` 或 `secrets/llm.json` 中的 `agentModel` 初始化。已有模型配置请在「模型服务」中修改。

升级前先停止旧服务并备份数据目录。首次启动会迁移智能体目录，保留任务快照。旧配置仍可读取，同名设置以新字段为准。自建客户端请使用 `routing.agent`、`agentIds`、`health.queues.agents` 和 `health.routing.agent`。

## 本地开发

```sh
npm ci && npm ci --prefix web
npm run dev -- serve   # 另一个终端跑 npm run dev:web
```

### 发布

推送与 `package.json` 版本匹配的稳定版标签（如 `v0.1.3`）会触发发布。CI 测试和两个平台的容器验证通过后，Actions 会向 GHCR 推送 Linux AMD64 和 ARM64 镜像（版本号和 `latest`），创建 GitHub Release，再调用 npm 发布流程。GHCR 使用仓库的 `GITHUB_TOKEN`，npm 使用 `NPM_TOKEN`。首次发布后如需匿名拉取，请将 GHCR 包设为公开。

## 许可证

[Apache License 2.0](LICENSE) · Copyright 2026 OpenSuperAgent contributors.
