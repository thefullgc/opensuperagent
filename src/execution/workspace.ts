import { mkdirSync, existsSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { join } from "node:path";
import type { DataPaths } from "../paths.js";
import type { RepositoryRecord } from "../types.js";

const SAFE_HOST_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
];

export interface GitAuthOptions {
  /** PAT / token for HTTPS auth (passed transiently via http.extraHeader, never persisted in .git/config). */
  token?: string;
  /** Path or raw PEM key for SSH auth. */
  sshKey?: string;
}

export class WorkspaceManager {
  private readonly repoLocks = new Map<string, Promise<void>>();

  constructor(private readonly paths: DataPaths) {}

  ensureTaskWorkspace(taskId: string): string {
    const dir = this.paths.workspace(taskId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Serialize git operations touching the same repo cache directory. */
  async withRepoLock<T>(repoKey: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => next);
    this.repoLocks.set(repoKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(repoKey) === tail) {
        this.repoLocks.delete(repoKey);
      }
    }
  }

  /**
   * Ensure a local bare mirror cache exists for `repo` and fetch latest refs.
   * Local filesystem paths and file:// URLs work out of the box without network.
   */
  syncRepoCache(repo: RepositoryRecord, auth?: GitAuthOptions): string {
    mkdirSync(this.paths.repos, { recursive: true });
    const cachePath = repo.cachePath || this.paths.repoCache(repo.id);
    const { gitArgs, env, cleanup } = buildGitAuth(repo, auth, this.paths.root);
    try {
      if (!existsSync(cachePath)) {
        execFileSync(
          "git",
          [...gitArgs, "clone", "--bare", repo.url, cachePath],
          { stdio: "pipe", env },
        );
      }
      execFileSync(
        "git",
        [
          ...gitArgs,
          "fetch",
          "--prune",
          "origin",
          "+refs/heads/*:refs/remotes/origin/*",
        ],
        { cwd: cachePath, stdio: "pipe", env },
      );
      // Best-effort fetch of GitHub-style pull request refs (refs/pull/*/head)
      // so PR review sandboxes can diff `origin/<base>...origin/pr/<N>` locally.
      try {
        execFileSync(
          "git",
          [
            ...gitArgs,
            "fetch",
            "origin",
            "+refs/pull/*/head:refs/remotes/origin/pr/*",
          ],
          { cwd: cachePath, stdio: "pipe", env },
        );
      } catch {
        /* non-GitHub remotes or repos without PR refs simply skip */
      }
      return cachePath;
    } finally {
      cleanup();
    }
  }

  /**
   * Create an isolated worktree from a local repo cache.
   * Fetch + worktree creation for the same repo must be serialized by the caller
   * (or via `withRepoLock`).
   */
  createWorktree(input: {
    taskId: string;
    repoCachePath: string;
    branch: string;
    baseRef?: string;
  }): { workspacePath: string; branch: string } {
    const workspacePath = this.ensureTaskWorkspace(input.taskId);
    const worktreePath = `${workspacePath}/repo`;
    if (existsSync(worktreePath)) {
      return { workspacePath: worktreePath, branch: input.branch };
    }

    if (!existsSync(input.repoCachePath)) {
      throw new Error(`Repo cache missing: ${input.repoCachePath}`);
    }

    const base = resolveBaseRef(input.repoCachePath, input.baseRef);
    const branchExists = gitRefExists(
      input.repoCachePath,
      `refs/heads/${input.branch}`,
    );
    const args = branchExists
      ? [...SAFE_HOST_GIT_ARGS, "worktree", "add", worktreePath, input.branch]
      : [...SAFE_HOST_GIT_ARGS, "worktree", "add", "-b", input.branch, worktreePath, base];
    execFileSync("git", args, { cwd: input.repoCachePath, stdio: "pipe" });
    return { workspacePath: worktreePath, branch: input.branch };
  }

  async changes(cwd: string, base: string) {
    const git = async (...args: string[]) => (await promisify(execFile)("git", [...SAFE_HOST_GIT_ARGS, ...args], {
      cwd, timeout: 5000, maxBuffer: 1024 * 1024, encoding: "utf8",
    })).stdout;
    const status = await git("status", "--short", "--untracked-files=normal");
    const diff = await git("diff", "--no-ext-diff", "--no-textconv", base, "--");
    return { status, diff, base };
  }

  /** Remove a task's worktree cleanly when archiving or garbage-collecting. */
  removeWorktree(repoCachePath: string, worktreePath: string): void {
    if (!existsSync(repoCachePath)) return;
    try {
      execFileSync("git", [...SAFE_HOST_GIT_ARGS, "worktree", "remove", "--force", worktreePath], {
        cwd: repoCachePath,
        stdio: "pipe",
      });
      execFileSync("git", [...SAFE_HOST_GIT_ARGS, "worktree", "prune"], {
        cwd: repoCachePath,
        stdio: "pipe",
      });
    } catch {
      /* best-effort cleanup */
    }
  }
}

function gitRefExists(repoPath: string, ref: string): boolean {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", ref], {
      cwd: repoPath,
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
}

function resolveBaseRef(repoPath: string, preferred?: string): string {
  const candidates = [
    ...(preferred ? [`refs/remotes/origin/${preferred}`, `refs/heads/${preferred}`] : []),
    "HEAD",
    "main",
    "master",
  ];
  for (const ref of candidates) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
        cwd: repoPath,
        stdio: "pipe",
      });
      return ref;
    } catch {
      continue;
    }
  }
  return preferred ?? "HEAD";
}

function buildGitAuth(
  repo: RepositoryRecord,
  auth: GitAuthOptions | undefined,
  dataRoot: string,
): { gitArgs: string[]; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const gitArgs: string[] = [];
  let tempKeyPath: string | null = null;

  if (repo.authMode === "token" && auth?.token) {
    const basic = Buffer.from(`x-access-token:${auth.token}`).toString("base64");
    gitArgs.push("-c", `http.extraHeader=Authorization: Basic ${basic}`);
  } else if (repo.authMode === "ssh" && auth?.sshKey) {
    if (auth.sshKey.includes("PRIVATE KEY")) {
      const tmpDir = join(dataRoot, "run", "git-ssh");
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      tempKeyPath = join(tmpDir, `${repo.id}-${process.pid}-${Date.now()}.key`);
      writeFileSync(tempKeyPath, auth.sshKey.endsWith("\n") ? auth.sshKey : `${auth.sshKey}\n`, {
        mode: 0o600,
      });
      chmodSync(tempKeyPath, 0o600);
      env.GIT_SSH_COMMAND = `ssh -i ${JSON.stringify(tempKeyPath)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
    } else {
      env.GIT_SSH_COMMAND = `ssh -i ${JSON.stringify(auth.sshKey)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
    }
  }

  return {
    gitArgs,
    env,
    cleanup: () => {
      if (tempKeyPath) {
        try {
          rmSync(tempKeyPath, { force: true });
        } catch {
          /* ignore */
        }
      }
    },
  };
}
