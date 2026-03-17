# Commit Message AI

Stop writing commit messages manually.

Commit Message AI is a production-ready GitHub Action that analyzes the current commit diff and generates a clean, developer-friendly commit message in Conventional Commits format.

It is designed for teams that want:

- Better commit history quality
- Consistent Conventional Commits output
- Safe fallback behavior when AI is unavailable
- A suggestion-first workflow by default

## Use In 1 Minute

```yaml
name: Commit Message AI

on: push

jobs:
  generate-message:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Generate commit message
        uses: Neal0326/commit-message-ai@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
```

## Example Workflow

```yaml
name: Commit Message AI

on: push

jobs:
  generate-message:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Generate commit message
        uses: Neal0326/commit-message-ai@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
          model: gpt-4.1-mini
          mode: suggest
```

## Installation And Configuration

You usually need:

- `GITHUB_TOKEN` for reading commit diff details from GitHub
- `OPENAI_API_KEY` for AI-generated commit messages

Recommended setup:

```yaml
with:
  github-token: ${{ secrets.GITHUB_TOKEN }}
  openai-api-key: ${{ secrets.OPENAI_API_KEY }}
```

## Advanced Example

```yaml
name: Commit Message AI

on:
  push:
    branches:
      - main
      - develop
    paths-ignore:
      - "**/*.md"

jobs:
  generate-message:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Generate commit message
        uses: Neal0326/commit-message-ai@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
          model: gpt-4.1-mini
          mode: suggest
          debug: false
```

## What It Does

1. Reads the current commit SHA from GitHub Actions context
2. Fetches the commit diff with the GitHub API
3. Extracts changed files, additions, deletions, and diff snippets
4. Sanitizes and truncates the diff to a safe prompt size
5. Sends the prepared diff to OpenAI
6. Generates a Conventional Commits message
7. Falls back to a deterministic message if OpenAI is unavailable
8. Writes the result to the GitHub Actions job summary
9. Exposes the result as `commit-message`

## Inputs

| Name | Required | Default | Description |
| --- | --- | --- | --- |
| `github-token` | Yes | | GitHub token used to fetch commit diff details |
| `openai-api-key` | No | | OpenAI API key used to generate the commit message |
| `model` | No | `gpt-4.1-mini` | OpenAI model name |
| `mode` | No | `suggest` | `suggest` returns a proposed message only. `commit` also attempts a local `git commit --amend` |
| `debug` | No | `false` | Enables verbose debug logs for request metadata and decision flow |

## Outputs

| Name | Description |
| --- | --- |
| `commit-message` | Suggested commit message |
| `status` | `success`, `fallback`, or `skipped` |

## OpenAI API Key

To enable AI-generated commit messages, provide your own OpenAI API key:

```yaml
with:
  openai-api-key: ${{ secrets.OPENAI_API_KEY }}
```

If no OpenAI API key is provided, the action still works in fallback mode.

## Fallback Mode

If OpenAI is unavailable, the action does not crash. It generates a simple Conventional Commits message based on changed file names and diff signals, then marks the status as `fallback`.

This also applies when `openai-api-key` is omitted.

If the GitHub API fails to return the commit diff, the action returns a generic fallback message instead of crashing the whole workflow.

## Conventional Commits

Generated messages are normalized toward these commit types:

- `feat:`
- `fix:`
- `refactor:`
- `docs:`
- `chore:`

The title is kept concise and normalized to fit standard commit-message expectations. When useful, the action may also add a short body.

## Commit Mode

The default mode is `suggest`, which only outputs the generated message.

If you set:

```yaml
with:
  mode: commit
```

the action will attempt to amend the local checked-out commit message with `git commit --amend`. This does not push automatically. It only works when the repository is checked out and the working tree is clean.

## Error Handling And Debugging

- OpenAI API failures fall back to a deterministic commit message
- GitHub API failures return a safe generic fallback message
- All major failure points emit workflow logs for easier debugging
- `debug: true` enables additional metadata logging without dumping full diff contents

## Reducing API Usage

To reduce unnecessary OpenAI calls, you can:

- Use workflow `paths` or `paths-ignore` filters
- Restrict the workflow to branches that matter
- Only run the action in repositories or branches where commit-message suggestions are useful

## Notes

- Large diffs are truncated safely to avoid token explosion
- Obvious secrets are redacted before sending diffs to OpenAI
- The action is resilient to OpenAI failures
- The generated message is written to the job summary for easy copy/paste

## Local Development

```bash
npm install
npm run verify
```

## Publishing

Before publishing:

1. Run `npm run verify`
2. Commit the generated `dist/` artifacts
3. Tag a release such as `v1`
