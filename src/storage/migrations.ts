/** Schema migrations embedded as strings so dist needs no extra asset copy. */

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "001_initial",
    sql: `
CREATE TABLE IF NOT EXISTS worker_definitions (
  id TEXT PRIMARY KEY,
  spec TEXT NOT NULL CHECK (json_valid(spec)),
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
  name TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_files (
  skill_name TEXT NOT NULL REFERENCES skills(name) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content BLOB NOT NULL,
  mode INTEGER NOT NULL,
  PRIMARY KEY (skill_name, path)
);

CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  thread_id TEXT,
  actor_id TEXT,
  payload_ref TEXT NOT NULL,
  preview TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source, external_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  definition TEXT NOT NULL CHECK (json_valid(definition)),
  origin_trigger_id TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  branch TEXT,
  status TEXT NOT NULL,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  thread_id TEXT NOT NULL,
  PRIMARY KEY (task_id, thread_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL UNIQUE,
  events_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  status TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_run
  ON runs(session_id)
  WHERE status IN ('pending', 'submitted');

CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  trigger_id TEXT NOT NULL REFERENCES triggers(id),
  steer INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  run_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (target, trigger_id)
);

CREATE TABLE IF NOT EXISTS tool_actions (
  session_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  cmd TEXT NOT NULL,
  status TEXT NOT NULL,
  pgid INTEGER,
  proc_start_time TEXT,
  deadline_at TEXT,
  log_path TEXT,
  exit_code INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS one_command_per_task
  ON operations(task_id)
  WHERE status IN ('pending', 'running', 'unknown');

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  target TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  external_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: "002_journal",
    sql: `
CREATE TABLE IF NOT EXISTS journal (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS journal_scope_created
  ON journal(scope, created_at DESC);
`,
  },
  {
    version: 3,
    name: "003_channel_routes",
    sql: `CREATE TABLE IF NOT EXISTS channel_routes (
      channel TEXT NOT NULL, thread_id TEXT NOT NULL,
      target TEXT NOT NULL CHECK (json_valid(target)), updated_at TEXT NOT NULL,
      PRIMARY KEY (channel, thread_id)
    );`,
  },
  {
    version: 4,
    name: "004_worker_model",
    sql: `
UPDATE worker_definitions
SET spec = json_remove(
  json_set(spec, '$.model', coalesce(json_extract(spec, '$.model'), json_extract(spec, '$.modelProfile'))),
  '$.modelProfile'
)
WHERE json_type(spec, '$.modelProfile') IS NOT NULL;

UPDATE tasks
SET definition = json_remove(
  json_set(definition, '$.model', coalesce(json_extract(definition, '$.model'), json_extract(definition, '$.modelProfile'))),
  '$.modelProfile'
)
WHERE json_type(definition, '$.modelProfile') IS NOT NULL;
`,
  },
  {
    version: 5,
    name: "005_threads",
    sql: `
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  owner_task_id TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS threads_owner
  ON threads(owner_task_id);

CREATE TABLE IF NOT EXISTS thread_events (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  trigger_id TEXT REFERENCES triggers(id),
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_ref TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (thread_id, seq)
);

CREATE INDEX IF NOT EXISTS thread_events_thread_seq
  ON thread_events(thread_id, seq);

-- Backfill Threads from routed triggers so existing data remains visible.
INSERT OR IGNORE INTO threads
  (id, source, external_key, status, owner_task_id, last_seq, created_at, updated_at)
SELECT thread_id, MIN(source), thread_id, 'active', NULL, 0,
       MIN(created_at), MAX(created_at)
FROM triggers
WHERE thread_id IS NOT NULL AND status = 'routed'
GROUP BY thread_id;

INSERT INTO thread_events
  (id, thread_id, seq, trigger_id, kind, summary, payload_ref, created_at)
SELECT 'tev_' || lower(hex(randomblob(16))),
       thread_id,
       ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at, id),
       id, 'trigger', substr(preview, 1, 240), payload_ref, created_at
FROM triggers
WHERE thread_id IS NOT NULL AND status = 'routed';

UPDATE threads
SET last_seq = (
  SELECT COALESCE(MAX(seq), 0)
  FROM thread_events
  WHERE thread_events.thread_id = threads.id
)
WHERE EXISTS (
  SELECT 1 FROM thread_events WHERE thread_events.thread_id = threads.id
);

-- A subscription may predate any routed trigger; keep the Thread addressable.
INSERT OR IGNORE INTO threads
  (id, source, external_key, status, owner_task_id, last_seq, created_at, updated_at)
SELECT s.thread_id, 'system', s.thread_id, 'active', NULL, 0,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM subscriptions s
WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = s.thread_id);
`,
  },
  {
    version: 6,
    name: "006_subscription_roles",
    sql: `
ALTER TABLE subscriptions
  ADD COLUMN role TEXT NOT NULL DEFAULT 'observer';

ALTER TABLE subscriptions
  ADD COLUMN cursor_seq INTEGER NOT NULL DEFAULT 0;

ALTER TABLE inbox
  ADD COLUMN mode TEXT NOT NULL DEFAULT 'execute';

CREATE INDEX IF NOT EXISTS subscriptions_thread_role
  ON subscriptions(thread_id, role);

-- Legacy Threads keep one executor: the earliest Task on that Thread.
-- Additional subscriptions become observers unless later explicitly promoted.
UPDATE subscriptions AS s
SET role = 'executor'
WHERE s.rowid = (
  SELECT s2.rowid
  FROM subscriptions s2
  JOIN tasks t2 ON t2.id = s2.task_id
  WHERE s2.thread_id = s.thread_id
  ORDER BY t2.created_at, s2.task_id
  LIMIT 1
);

UPDATE threads
SET owner_task_id = (
  SELECT s.task_id
  FROM subscriptions s
  JOIN tasks t ON t.id = s.task_id
  WHERE s.thread_id = threads.id AND s.role = 'executor'
  ORDER BY CASE WHEN t.status IN ('pending', 'active', 'waiting') THEN 0 ELSE 1 END,
           t.created_at, s.task_id
  LIMIT 1
)
WHERE owner_task_id IS NULL
  AND EXISTS (
    SELECT 1 FROM subscriptions s
    WHERE s.thread_id = threads.id AND s.role = 'executor'
  );
`,
  },
  {
    version: 7,
    name: "007_github_poll_cursors",
    sql: `CREATE TABLE github_poll_cursors (
      api_url TEXT NOT NULL, repo TEXT NOT NULL, since TEXT NOT NULL,
      last_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (api_url, repo)
    );`,
  },
  {
    version: 8,
    name: "008_telegram_poll_cursors",
    sql: `CREATE TABLE IF NOT EXISTS telegram_poll_cursors (
      instance_id TEXT PRIMARY KEY,
      next_offset INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );`,
  },
  {
    version: 9,
    name: "009_dag_repos_schedules_delivery_retry",
    sql: `
ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(id);
ALTER TABLE tasks ADD COLUMN repo_id TEXT;
ALTER TABLE tasks ADD COLUMN metadata TEXT;

CREATE INDEX IF NOT EXISTS tasks_parent
  ON tasks(parent_task_id);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  condition TEXT NOT NULL DEFAULT 'completed',
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id != depends_on_task_id)
);

CREATE INDEX IF NOT EXISTS task_deps_upstream
  ON task_dependencies(depends_on_task_id);

ALTER TABLE deliveries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deliveries ADD COLUMN next_retry_at TEXT;
ALTER TABLE deliveries ADD COLUMN last_error TEXT;

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  cron TEXT NOT NULL,
  objective TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  definition TEXT,
  repo_id TEXT,
  last_fired_at TEXT,
  source TEXT NOT NULL DEFAULT 'db',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repositories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  auth_mode TEXT NOT NULL DEFAULT 'none',
  secret_ref TEXT,
  cache_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 10,
    name: "010_automation_runs",
    sql: `
ALTER TABLE schedules ADD COLUMN notify_thread TEXT;
CREATE TABLE schedule_runs (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers(id) ON DELETE CASCADE,
  schedule_id TEXT NOT NULL,
  repo_id TEXT,
  notify_thread TEXT,
  manual INTEGER NOT NULL,
  fired_at TEXT NOT NULL,
  error TEXT
);
CREATE INDEX schedule_run_history ON schedule_runs(schedule_id, fired_at DESC);
CREATE INDEX tasks_by_origin ON tasks(origin_trigger_id);
`,
  },
  {
    version: 11,
    name: "011_agent_delegation",
    sql: `
-- Archive the former prerequisites without releasing blocked work.
UPDATE tasks SET metadata=json_set(COALESCE(metadata,'{}'), '$.priorPrerequisites',
  (SELECT json_group_array(json_object('task',d.depends_on_task_id,'condition',d.condition))
     FROM task_dependencies d WHERE d.task_id=tasks.id))
WHERE id IN (SELECT task_id FROM task_dependencies);

CREATE TEMP TABLE paused_legacy_tasks AS
SELECT DISTINCT d.task_id AS id FROM task_dependencies d
JOIN tasks child ON child.id=d.task_id
JOIN tasks upstream ON upstream.id=d.depends_on_task_id
WHERE child.status IN ('pending','waiting') AND (
  (d.condition='completed' AND upstream.status!='completed') OR
  (d.condition='settled' AND upstream.status NOT IN ('completed','failed','cancelled'))
);
UPDATE inbox SET status='cancelled' WHERE mode='execute' AND status='pending'
  AND target IN (SELECT id FROM paused_legacy_tasks);
UPDATE tasks SET status='waiting',
  result=json_object('outcome','needs_input','notice','旧计划已暂停，请确认是否继续。',
    'summary','Prerequisite scheduling was retired. Review prior work before resuming this task.'),
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id IN (SELECT id FROM paused_legacy_tasks);
DROP TABLE paused_legacy_tasks;
DROP TABLE task_dependencies;
`,
  },
  {
    version: 12,
    name: "012_message_trace_indexes",
    sql: `
CREATE INDEX IF NOT EXISTS actions_by_run ON tool_actions(run_id, created_at);
CREATE INDEX IF NOT EXISTS inbox_by_run ON inbox(run_id, created_at);
CREATE INDEX IF NOT EXISTS inbox_by_trigger ON inbox(trigger_id, created_at);
CREATE INDEX IF NOT EXISTS delivery_status ON deliveries(status, created_at);
CREATE INDEX IF NOT EXISTS triggers_by_time ON triggers(created_at);
CREATE INDEX IF NOT EXISTS triggers_by_source_time ON triggers(source, created_at);
`,
  },
  {
    version: 13,
    name: "013_agent_definitions",
    sql: `
ALTER TABLE worker_definitions RENAME TO agent_definitions;

-- Update only built-in profile identifiers. Leave provider models, custom
-- profile IDs and the original task snapshots untouched.
UPDATE agent_definitions
SET spec = json_set(spec, '$.model', replace(json_extract(spec, '$.model'), 'worker', 'agent'))
WHERE json_extract(spec, '$.model') IN ('worker', 'worker-fast', 'worker-strong');

-- Match the full text of shipped templates so local edits always survive.
UPDATE agent_definitions
SET spec = json_set(spec, '$.systemPrompt', replace(json_extract(spec, '$.systemPrompt'), ' Worker', '智能体'))
WHERE (id = 'triage' AND json_extract(spec, '$.systemPrompt') = '你是分诊 Worker。目标是快速判断：能否直接回答、需要调研、还是需要改代码。可通过 cli 的 _read/_skill 看少量上下文。不要大规模改文件。用 _submit_result：能答则 completed；缺信息则 needs_input；应改派则 failed 并在 summary 写明建议 definition。')
   OR (id = 'research' AND json_extract(spec, '$.systemPrompt') IN (
     '你是调研型 Worker。使用 Pizza 原生 cli 工具：_read 阅读文件，_skill 加载技能，普通只读命令如 cat、rg、ls、git log 收集事实。不要修改代码。完成后用 _submit_result 给出简短 notice 与结构化 summary。若需要改代码，在 summary 里建议改派 coding。',
     '你是调研型 Worker。使用 Pizza 原生 cli 工具：_read 阅读文件，_skill 加载技能，普通只读命令如 cat、rg、ls、git log 收集事实。不要修改代码。完成后用 _submit_result 给出简短 notice 与结构化 summary。若需要改代码，在 summary 里建议改派 coding。

探索纪律（必须遵守）：1) 先用 grep/rg 定位，再按需读取命中的行区间，禁止 cat 整个大文件；每条 shell 命令用 head/tail/sed -n 限制输出在 50 行以内。2) 禁止扫描 node_modules/、dist/、web/dist、.git/ 目录；需要确认第三方行为时最多抽查一个具体文件的具体行区间。3) 同一个问题最多用 2 种关键词组合搜索，仍无结果就在报告里写「未找到」并列出已搜关键词，不要换花样继续搜。4) LLM 调用预算有限：收集到足够证据后立刻收敛写报告，不要追求穷尽。5) 收到预算警告或上下文压缩提示时，立即停止探索，用已有信息提交结果——部分结论远优于无提交。'
   ));

UPDATE skill_files
SET content = CAST(replace(CAST(content AS TEXT), ' Worker ', ' Agent ') AS BLOB)
WHERE skill_name = 'requirements-clarification' AND path = 'SKILL.md'
  AND CAST(content AS TEXT) = '---
name: requirements-clarification
description: 需求澄清：明确目标、约束、验收条件及必要的缺失信息。
---

# Requirements clarification

1. Restate the desired outcome in concrete terms using the existing conversation and artifacts.
2. Identify constraints and observable acceptance criteria; separate requirements from implementation choices.
3. Resolve routine details with reversible assumptions. Ask only for information that materially changes scope or blocks progress.
4. If clarification is essential, ask one concise question with context and a small set of useful choices.
5. Recommend the most appropriate available Worker for implementation or research and state why.

Deliver: a short implementation-ready brief, acceptance criteria and explicit remaining questions. Use needs_input only for a real unresolved dependency.
';
`,
  },
  {
    version: 14,
    name: "014_environments_runtime_memory",
    sql: `
CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  spec TEXT NOT NULL CHECK (json_valid(spec)),
  built_image TEXT,
  spec_hash TEXT,
  build_status TEXT NOT NULL DEFAULT 'idle',
  build_log TEXT,
  last_built_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sandboxes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  worker_id TEXT,
  instance_ref TEXT,
  status TEXT NOT NULL,
  image TEXT,
  workspace_path TEXT NOT NULL,
  vault_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(vault_ids)),
  capabilities TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(capabilities)),
  lease_expires_at TEXT,
  last_active_at TEXT NOT NULL,
  restart_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sandboxes_by_task ON sandboxes(task_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS sandboxes_by_status ON sandboxes(status, last_active_at);

CREATE TABLE IF NOT EXISTS runtime_workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  labels TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(labels)),
  capacity INTEGER NOT NULL DEFAULT 4,
  active_leases INTEGER NOT NULL DEFAULT 0,
  last_heartbeat_at TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_work_items (
  id TEXT PRIMARY KEY,
  sandbox_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  status TEXT NOT NULL,
  worker_id TEXT,
  lease_expires_at TEXT,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS work_items_queue ON runtime_work_items(status, created_at);
CREATE INDEX IF NOT EXISTS work_items_sandbox ON runtime_work_items(sandbox_id, created_at);

CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (namespace, path, version)
);
CREATE INDEX IF NOT EXISTS memory_ns_path ON memory_entries(namespace, path, version DESC);
`,
  },
];
