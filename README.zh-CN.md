<p align="center">
  <a href="https://opensuperagent.hertzbeat.com/zh/"><img src="./resource/banner.png" width="850" alt="OpenSuperAgent — 一个机器人，一支 AI 团队。"></a>
</p>

**OpenSuperAgent** 是面向团队的智能体自部署平台。在飞书、Discord 或 Telegram 里 @ 同一个机器人，它会把工作分给合适的智能体，再把结果发回原会话。

[![npm](https://img.shields.io/npm/v/opensuperagent)](https://www.npmjs.com/package/opensuperagent)
[![CI](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml/badge.svg)](https://github.com/thefullgc/opensuperagent/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

[English](README.md) · **简体中文** · [官网](https://opensuperagent.hertzbeat.com/zh/) · [快速开始](#快速开始) · [版本发布](https://github.com/thefullgc/opensuperagent/releases)

## 工作原理

> @机器人 这个 PR 今天能上线吗？

- **分配请求。** Router 可以直接回答，也可以选择智能体。遇到上线评估这类任务，它可以交给协调智能体。
- **分工检查。** 有仓库权限时，协调智能体可以请 Review 审查代码变更，让 QA 检查测试覆盖。[查看任务委派示例](resource/delegation.png)。
- **回传结论。** 团队在原会话里收到回复，管理员可以在控制台追踪任务分工、执行进度和投递异常。

GitHub 事件、Webhook 和定时任务也能触发工作，例如每周生成报告，或在 PR 准备好后发起审查。

<details>
<summary>查看控制台中的智能体协作拓扑</summary>

![Router 将渠道请求分配给内部智能体](resource/flow.png)

</details>

## 快速开始

以下方式**任选一种**。控制台默认地址为 [127.0.0.1:7420](http://127.0.0.1:7420)，运行智能体需准备模型 API 密钥。

| 使用场景 | 推荐方式 | 环境要求 |
| --- | --- | --- |
| 服务器长期运行 | [Docker](#docker) | 已安装 Docker，可访问 GHCR |
| 本机快速体验 | [npm](#npm) | Node.js ≥ 22.19.0 |
| 修改源码后部署 | [Docker Compose](#docker-compose) | Git 和带 Compose 的 Docker |

### Docker

直接运行预构建镜像。除非手动停止容器，Docker 会在主机重启后自动启动服务。

```sh
docker run -d --name opensuperagent --restart unless-stopped \
  -p 127.0.0.1:7420:7420 -v osa_data:/data \
  ghcr.io/thefullgc/opensuperagent:latest
```

### npm

```sh
npm install -g opensuperagent
opensuperagent init
opensuperagent serve
```

### Docker Compose

```sh
git clone https://github.com/thefullgc/opensuperagent.git
cd opensuperagent
docker compose up -d --build
```

两种 Docker 方式都将数据挂载到 `/data`，默认使用**不同的数据卷**。Compose 可通过仓库根目录的 `.env` 设置 `OPENSUPERAGENT_HOST_IP` 和 `OPENSUPERAGENT_HOST_PORT`。如果挂载自定义配置到 `/app/config.yaml`，容器内请保留 `console.listen: 0.0.0.0:7420`。

### 首次设置

1. 在部署主机执行 `curl -fsS http://127.0.0.1:7420/health` 检查服务。远程部署时，在本机运行 `ssh -N -L 7420:127.0.0.1:7420 user@server`，替换用户名和主机名，并保持隧道开启。
2. 打开[控制台](http://127.0.0.1:7420)创建管理员账户。对外开放前请先配置 HTTPS 反向代理。
3. 按引导接入模型和消息渠道，然后在群里 @ 机器人试用。也可以稍后在控制台完成配置。

无界面部署可设置 `OPENSUPERAGENT_SETUP_SKIP=1` 跳过引导。忘记密码时，npm 用户运行 `opensuperagent passwd`，Docker 用户运行 `docker exec -it opensuperagent node dist/cli.js passwd`。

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

## 致谢

设计受 DeepSeek Harness 团队[《Super-agent 设计探索》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)启发。

## 许可证

[Apache License 2.0](LICENSE) · Copyright 2026 OpenSuperAgent contributors.
