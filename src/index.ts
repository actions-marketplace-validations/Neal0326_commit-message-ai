import * as core from "@actions/core";

import {
  getCommitContext,
  loadCommitDiffData,
  tryAmendCommitMessage,
  writeJobSummary,
  type AmendResult,
  type CommitDiffData,
  type CommitFile,
} from "./github";
import {
  generateCommitMessageWithOpenAI,
  normalizeCommitMessage,
} from "./openai";

const DEFAULT_MODEL = "gpt-4.1-mini";
const MAX_TOTAL_DIFF_BYTES = 120_000;
const MAX_PATCH_BYTES = 16_000;
const MAX_FILES_IN_PROMPT = 40;

type Status = "success" | "fallback" | "skipped";
type Mode = "suggest" | "commit";

interface PreparedFile extends CommitFile {
  patchText: string;
  truncated: boolean;
}

function debugLog(enabled: boolean, message: string, data?: Record<string, unknown>): void {
  if (!enabled) {
    return;
  }

  const suffix = data ? ` ${JSON.stringify(data)}` : "";
  core.info(`[debug] ${message}${suffix}`);
}

function stripAnsi(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g,
    "",
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function gatherSecrets(explicitSecrets: string[]): string[] {
  const values = new Set<string>();

  for (const secret of explicitSecrets) {
    if (secret && secret.length >= 8) {
      values.add(secret);
    }
  }

  for (const [key, value] of Object.entries(process.env)) {
    if (!value || value.length < 8) {
      continue;
    }

    if (/(TOKEN|KEY|SECRET|PASSWORD|PAT)/i.test(key)) {
      values.add(value);
    }
  }

  return [...values];
}

function redactSecrets(text: string, secrets: string[]): string {
  let result = text;

  for (const secret of secrets) {
    result = result.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
  }

  return result
    .replace(/\b(?:gh[oprsu]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9]{16,}\b/g, "[REDACTED_OPENAI_KEY]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:token|access_token|client_secret|signature|api_key)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/((?:token|secret|password|api[_-]?key)\s*[:=]\s*["']?)[^\s"',]+/gi, "$1[REDACTED]");
}

function sliceUtf8Start(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }

  let low = 0;
  let high = text.length;

  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = text.slice(0, mid);

    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  return text.slice(0, low);
}

function inferMode(value: string): Mode {
  return value.trim().toLowerCase() === "commit" ? "commit" : "suggest";
}

function validateInputs(githubToken: string, openaiApiKey: string, mode: string): void {
  if (!githubToken.trim()) {
    throw new Error("Input validation failed: github-token is required.");
  }

  if (openaiApiKey.trim().length > 0 && openaiApiKey.trim().length < 10) {
    core.warning("The provided openai-api-key looks unusually short. Falling back may be used if the request fails.");
  }

  if (!["suggest", "commit"].includes(mode.trim().toLowerCase())) {
    core.warning(`Unknown mode "${mode}" received. Falling back to suggest mode.`);
  }
}

function sanitizePatch(
  patch: string | undefined,
  secrets: string[],
): Pick<PreparedFile, "patchText" | "truncated"> {
  if (!patch) {
    return {
      patchText: "Patch not provided by GitHub for this file.",
      truncated: false,
    };
  }

  let sanitized = stripAnsi(patch)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\0/g, "")
    .trim();

  sanitized = redactSecrets(sanitized, secrets);

  if (Buffer.byteLength(sanitized, "utf8") <= MAX_PATCH_BYTES) {
    return {
      patchText: sanitized,
      truncated: false,
    };
  }

  return {
    patchText: `${sliceUtf8Start(sanitized, MAX_PATCH_BYTES)}\n\n[... diff truncated ...]`,
    truncated: true,
  };
}

function prepareFiles(files: CommitFile[], secrets: string[]): PreparedFile[] {
  return files.map((file) => ({
    ...file,
    ...sanitizePatch(file.patch, secrets),
  }));
}

function renderPrompt(data: CommitDiffData, files: PreparedFile[]): string {
  const fileList = files.map((file) => file.path).join(", ");
  const fileBlocks = files
    .slice(0, MAX_FILES_IN_PROMPT)
    .map((file) =>
      [
        `File: ${file.path}`,
        `Status: ${file.status}`,
        `Additions: ${file.additions}`,
        `Deletions: ${file.deletions}`,
        `Changes: ${file.changes}`,
        `Patch Truncated: ${file.truncated ? "yes" : "no"}`,
        "Patch:",
        file.patchText,
      ].join("\n"),
    )
    .join("\n\n==========\n\n");

  const prompt = [
    `Commit SHA: ${data.context.sha}`,
    `Commit URL: ${data.context.commitUrl}`,
    `Changed Files: ${data.files.length}`,
    `Additions: ${data.additions}`,
    `Deletions: ${data.deletions}`,
    `Total Changes: ${data.totalChanges}`,
    `Files: ${fileList || "No changed files detected."}`,
    "",
    "Generate a commit message that:",
    "- Follows Conventional Commits",
    "- Uses a concise title with max 72 chars",
    "- May include an optional body of 1-2 short sentences if useful",
    "- Focuses on the real code change, not generic wording",
    "- Picks the most accurate commit type",
    "- Does not explain the process",
    "",
    "Diff snippets:",
    fileBlocks || "No diff snippets were available.",
  ].join("\n");

  return sliceUtf8Start(prompt, MAX_TOTAL_DIFF_BYTES);
}

function commonPathPrefix(paths: string[]): string | undefined {
  if (paths.length === 0) {
    return undefined;
  }

  const splitPaths = paths.map((path) => path.split("/"));
  const prefix: string[] = [];

  for (let index = 0; ; index += 1) {
    const segment = splitPaths[0][index];
    if (!segment) {
      break;
    }

    if (splitPaths.every((parts) => parts[index] === segment)) {
      prefix.push(segment);
    } else {
      break;
    }
  }

  if (prefix.length === 0) {
    return splitPaths[0][0];
  }

  return prefix.join("/");
}

function inferCommitType(files: PreparedFile[]): "feat" | "fix" | "refactor" | "docs" | "chore" {
  if (files.length === 0) {
    return "chore";
  }

  const paths = files.map((file) => file.path.toLowerCase());

  if (paths.every((path) => path.endsWith(".md") || path.startsWith("docs/"))) {
    return "docs";
  }

  if (
    paths.every(
      (path) =>
        path.includes("package-lock") ||
        path.includes("pnpm-lock") ||
        path.includes("yarn.lock") ||
        path.startsWith(".github/") ||
        path.endsWith(".yml") ||
        path.endsWith(".yaml") ||
        path.endsWith(".json"),
    )
  ) {
    return "chore";
  }

  const patchText = files.map((file) => file.patchText.toLowerCase()).join("\n");

  if (/\bfix\b|\bbug\b|\berror\b|\bcrash\b|\bnull\b|\bundefined\b/.test(patchText)) {
    return "fix";
  }

  if (/\brename\b|\brefactor\b|\bcleanup\b|\brestructure\b/.test(patchText)) {
    return "refactor";
  }

  return "feat";
}

function fallbackCommitMessage(files: PreparedFile[]): string {
  const type = inferCommitType(files);
  const scope = commonPathPrefix(files.map((file) => file.path));
  const scopePart =
    scope && scope.length <= 20 && /^[a-z0-9._/-]+$/i.test(scope) ? `(${scope.replace(/[\\/]/g, "-")})` : "";
  const names = files
    .slice(0, 2)
    .map((file) => file.path.split("/").slice(-1)[0]?.replace(/\.[^.]+$/, ""))
    .filter((name): name is string => Boolean(name && name.length > 0));

  const subject =
    names.length > 0
      ? `update ${names.join(" and ")}`
      : files.length > 0
        ? `update ${files.length} changed files`
        : "update repository files";

  return normalizeCommitMessage(`${type}${scopePart}: ${subject}`);
}

function renderMarkdown(
  status: Status,
  mode: Mode,
  data: CommitDiffData,
  commitMessage: string,
  note?: string,
  amendResult?: AmendResult,
): string {
  const renderedNote = note ? `${note}\n\n` : "";
  const amendSection =
    mode === "commit"
      ? `### Commit Mode\n${amendResult?.detail ?? "Commit mode was requested, but no amend result was recorded."}\n\n`
      : "";

  return `## Commit Message AI

**Commit:** [${data.context.sha.slice(0, 7)}](${data.context.commitUrl})  
**Status:** \`${status}\`  
**Mode:** \`${mode}\`

${renderedNote}### Proposed Commit Message
\`\`\`
${commitMessage}
\`\`\`

### Diff Summary
- Changed files: ${data.files.length}
- Additions: ${data.additions}
- Deletions: ${data.deletions}
- Total changes: ${data.totalChanges}

${amendSection}`;
}

function renderFailureMarkdown(
  status: Status,
  commitUrl: string,
  sha: string,
  message: string,
  commitMessage: string,
): string {
  return `## Commit Message AI

**Commit:** [${sha.slice(0, 7)}](${commitUrl})  
**Status:** \`${status}\`

${message}

### Suggested Fallback Message
\`\`\`
${commitMessage}
\`\`\`
`;
}

async function finalizeOutputs(commitMessage: string, status: Status): Promise<void> {
  core.setOutput("commit-message", commitMessage);
  core.setOutput("status", status);
}

async function run(): Promise<void> {
  let status: Status = "skipped";
  let commitMessage = "";

  try {
    const githubToken = core.getInput("github-token", { required: true });
    const openaiApiKey = core.getInput("openai-api-key").trim();
    const model = core.getInput("model") || DEFAULT_MODEL;
    const rawMode = core.getInput("mode") || "suggest";
    const mode = inferMode(rawMode);
    const debug = core.getBooleanInput("debug");
    validateInputs(githubToken, openaiApiKey, rawMode);
    const commitContext = getCommitContext();

    if (!commitContext.sha.trim()) {
      throw new Error("GitHub Actions context did not provide a commit SHA.");
    }

    core.info(
      `Generating commit message for ${commitContext.owner}/${commitContext.repo}@${commitContext.sha}.`,
    );
    debugLog(debug, "Commit context loaded", {
      owner: commitContext.owner,
      repo: commitContext.repo,
      sha: commitContext.sha,
      eventName: commitContext.eventName,
      mode,
    });

    let diffData: CommitDiffData;
    try {
      diffData = await loadCommitDiffData(githubToken, commitContext);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      core.error(`GitHub API Error: ${reason}`);
      commitMessage = "chore: update repository files";
      status = "fallback";
      await writeJobSummary(
        renderFailureMarkdown(
          status,
          commitContext.commitUrl,
          commitContext.sha,
          `Commit diff could not be loaded from GitHub. A generic fallback message was returned.`,
          commitMessage,
        ),
      );
      await finalizeOutputs(commitMessage, status);
      return;
    }
    debugLog(debug, "Commit diff loaded", {
      files: diffData.files.length,
      additions: diffData.additions,
      deletions: diffData.deletions,
      totalChanges: diffData.totalChanges,
    });

    if (diffData.files.length === 0) {
      const note = "No changed files were returned by the GitHub commit API, so commit message generation was skipped.";
      await writeJobSummary(renderMarkdown(status, mode, diffData, "chore: update repository files", note));
      await finalizeOutputs("", status);
      return;
    }

    const secrets = gatherSecrets([githubToken, openaiApiKey]);
    const preparedFiles = prepareFiles(diffData.files, secrets);
    let note: string | undefined;
    let amendResult: AmendResult | undefined;

    if (openaiApiKey.length > 0) {
      const prompt = renderPrompt(diffData, preparedFiles);
      debugLog(debug, "Prepared OpenAI request", {
        filesInPrompt: Math.min(preparedFiles.length, MAX_FILES_IN_PROMPT),
        promptBytes: Buffer.byteLength(prompt, "utf8"),
        model,
      });

      try {
        commitMessage = await generateCommitMessageWithOpenAI({
          apiKey: openaiApiKey,
          model,
          prompt,
        });
        status = "success";
        debugLog(debug, "OpenAI commit message generated", {
          title: commitMessage.split(/\r?\n/, 1)[0],
          totalLength: commitMessage.length,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        core.error(`OpenAI API Error: ${reason}`);
        core.warning(`OpenAI commit generation failed. Falling back. ${reason}`);
        commitMessage = fallbackCommitMessage(preparedFiles);
        status = "fallback";
        note = `OpenAI generation failed and a fallback commit message was generated instead. ${reason}`;
      }
    } else {
      commitMessage = fallbackCommitMessage(preparedFiles);
      status = "fallback";
      note = "No OpenAI API key was provided, so a fallback commit message was generated.";
      debugLog(debug, "OpenAI skipped; using fallback", {
        fallbackTitle: commitMessage.split(/\r?\n/, 1)[0],
      });
    }

    if (mode === "commit") {
      amendResult = tryAmendCommitMessage(commitContext.sha, commitMessage);

      if (!amendResult.applied) {
        core.warning(amendResult.detail);
      } else {
        core.info(amendResult.detail);
      }
    }

    await writeJobSummary(
      renderMarkdown(status, mode, diffData, commitMessage, note, amendResult),
    );
    await finalizeOutputs(commitMessage, status);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    core.setFailed(message);

    try {
      await writeJobSummary(`## Commit Message AI\n\n**Status:** \`skipped\`\n\n${message}\n`);
    } catch {
      // Ignore summary write failures here; the action still needs to report the main error.
    }

    await finalizeOutputs(commitMessage, status);
  }
}

void run();
