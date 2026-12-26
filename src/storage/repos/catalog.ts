import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type { SkillFile, SkillMeta, AgentDefinitionSpec } from "../../types.js";
import { normalizeAgentDefinition, readAgentDefinition, validateAgentTools } from "../../agent/definition.js";
import { nowIso } from "../../ids.js";

export class CatalogRepo {
  constructor(private readonly db: Db) {}

  upsertDefinition(spec: AgentDefinitionSpec, active = true): void {
    validateAgentTools(spec);
    this.db
      .prepare(
        `INSERT INTO agent_definitions (id, spec, active, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           spec = excluded.spec,
           active = excluded.active,
           updated_at = excluded.updated_at`,
      )
      .run(spec.id, JSON.stringify(normalizeAgentDefinition(spec)), active ? 1 : 0, nowIso());
  }

  setActive(id: string, active: boolean): void {
    this.db
      .prepare(
        "UPDATE agent_definitions SET active = ?, updated_at = ? WHERE id = ?",
      )
      .run(active ? 1 : 0, nowIso(), id);
  }

  getDefinition(id: string): AgentDefinitionSpec | null {
    const r = row<{ spec: string }>(
      this.db
        .prepare("SELECT spec FROM agent_definitions WHERE id = ?")
        .get(id),
    );
    return r ? readAgentDefinition(r.spec) : null;
  }

  listDefinitions(): { spec: AgentDefinitionSpec; active: boolean }[] {
    return rows<{ spec: string; active: number }>(
      this.db
        .prepare("SELECT spec, active FROM agent_definitions ORDER BY id")
        .all(),
    ).map((r) => ({
      spec: readAgentDefinition(r.spec),
      active: r.active === 1,
    }));
  }

  listActiveDefinitions(): AgentDefinitionSpec[] {
    return rows<{ spec: string }>(
      this.db
        .prepare(
          "SELECT spec FROM agent_definitions WHERE active = 1 ORDER BY id",
        )
        .all(),
    ).map((r) => readAgentDefinition(r.spec));
  }

  upsertSkill(name: string, description: string): void {
    this.db
      .prepare(
        `INSERT INTO skills (name, description, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           description = excluded.description,
           updated_at = excluded.updated_at`,
      )
      .run(name, description, nowIso());
  }

  replaceSkillFiles(
    skillName: string,
    files: Omit<SkillFile, "skillName">[],
  ): void {
    this.db
      .prepare("DELETE FROM skill_files WHERE skill_name = ?")
      .run(skillName);
    const stmt = this.db.prepare(
      `INSERT INTO skill_files (skill_name, path, content, mode)
       VALUES (?, ?, ?, ?)`,
    );
    for (const f of files) {
      stmt.run(skillName, f.path, f.content, f.mode);
    }
  }

  listSkills(): SkillMeta[] {
    return rows<{ name: string; description: string; updated_at: string }>(
      this.db
        .prepare(
          "SELECT name, description, updated_at FROM skills ORDER BY name",
        )
        .all(),
    ).map((r) => ({
      name: r.name,
      description: r.description,
      updatedAt: r.updated_at,
    }));
  }

  deleteSkill(name: string): void {
    this.db.prepare("DELETE FROM skill_files WHERE skill_name = ?").run(name);
    this.db.prepare("DELETE FROM skills WHERE name = ?").run(name);
  }

  getSkillFiles(skillName: string): SkillFile[] {
    return rows<{
      skill_name: string;
      path: string;
      content: Uint8Array | Buffer;
      mode: number;
    }>(
      this.db
        .prepare(
          "SELECT skill_name, path, content, mode FROM skill_files WHERE skill_name = ?",
        )
        .all(skillName),
    ).map((r) => ({
      skillName: r.skill_name,
      path: r.path,
      content: Buffer.from(r.content),
      mode: r.mode,
    }));
  }
}
