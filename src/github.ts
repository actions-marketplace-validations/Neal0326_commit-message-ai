import * as core from "@actions/core";
import * as github from "@actions/github";
import { execFileSync } from "node:child_process";

type CommitFileResponse = {
  filename: string;
  status?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changes?: number | null;
  patch?: string | null;
};

type CommitResponse = {
  sha: string;
  html_url: string;
  commit?: {
    message?: string | null;
  } | null;
  stats?: {
    additions?: number | null;
    deletions?: number | null;
    total?: number | null;
  } | null;
  files?: CommitFileResponse[] | null;
};

function formatApiError(context: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${context}. ${message}`);
}

export interface CommitFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface CommitContext {
  owner: string;
  repo: string;
  sha: string;
  ref: string;
  eventName: string;
  serverUrl: string;
  apiUrl: string;
  commitUrl: string;
}

export interface CommitDiffData {
  context: CommitContext;
  originalMessage: string;
  additions: number;
  deletions: number;
  totalChanges: number;
  files: CommitFile[];
}

export interface AmendResult {
  applied: boolean;
  detail: string;
}

export function getCommitContext(): CommitContext {
  const { owner, repo } = github.context.repo;
  const sha = github.context.sha;
  const serverUrl = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";

  return {
    owner,
    repo,
    sha,
    ref: github.context.ref,
    eventName: github.context.eventName,
    serverUrl,
    apiUrl,
    commitUrl: `${serverUrl}/${owner}/${repo}/commit/${sha}`,
  };
}

export async function loadCommitDiffData(
  githubToken: string,
  context: CommitContext,
): Promise<CommitDiffData> {
  const octokit = github.getOctokit(githubToken);
  let response;
  const files: CommitFile[] = [];
  let page = 1;
  let hasMorePages = true;

  try {
    response = await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}", {
      owner: context.owner,
      repo: context.repo,
      ref: context.sha,
      per_page: 100,
      page,
    });
  } catch (error) {
    throw formatApiError(
      `Failed to load commit diff for ${context.owner}/${context.repo}@${context.sha}`,
      error,
    );
  }

  const commit = response.data as CommitResponse;

  while (hasMorePages) {
    try {
      const pageResponse = await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}", {
        owner: context.owner,
        repo: context.repo,
        ref: context.sha,
        per_page: 100,
        page,
      });

      const pageCommit = pageResponse.data as CommitResponse;
      const pageFiles = (pageCommit.files ?? []).map((file) => ({
        path: file.filename,
        status: file.status ?? "modified",
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
        changes: file.changes ?? 0,
        patch: file.patch ?? undefined,
      }));

      files.push(...pageFiles);

      if (pageFiles.length < 100) {
        hasMorePages = false;
      } else {
        page += 1;
      }
    } catch (error) {
      throw formatApiError(
        `Failed to load paginated commit files for ${context.owner}/${context.repo}@${context.sha}`,
        error,
      );
    }
  }

  return {
    context,
    originalMessage: commit.commit?.message ?? "",
    additions: commit.stats?.additions ?? 0,
    deletions: commit.stats?.deletions ?? 0,
    totalChanges: commit.stats?.total ?? 0,
    files,
  };
}

export function tryAmendCommitMessage(
  targetSha: string,
  commitMessage: string,
): AmendResult {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return {
      applied: false,
      detail: "Git repository was not available in the runner workspace.",
    };
  }

  let headSha: string;
  try {
    headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return {
      applied: false,
      detail: "Could not resolve local HEAD commit.",
    };
  }

  if (headSha !== targetSha) {
    return {
      applied: false,
      detail: "Local HEAD does not match the GitHub Actions commit SHA, so amend was skipped.",
    };
  }

  let status: string;
  try {
    status = execFileSync("git", ["status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      applied: false,
      detail: `Could not inspect git working tree state. ${message}`,
    };
  }

  if (status.length > 0) {
    return {
      applied: false,
      detail: "Working tree was not clean, so amend was skipped.",
    };
  }

  try {
    execFileSync("git", ["commit", "--amend", "-m", commitMessage, "--no-verify"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      applied: false,
      detail: `git commit --amend failed. ${message}`,
    };
  }

  return {
    applied: true,
    detail: "Local commit message was amended successfully.",
  };
}

export async function writeJobSummary(markdown: string): Promise<void> {
  await core.summary.addRaw(markdown, true).write({ overwrite: true });
}
