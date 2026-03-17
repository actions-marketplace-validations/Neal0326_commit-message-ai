export interface GenerateCommitMessageOptions {
  apiKey: string;
  model: string;
  prompt: string;
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
  };
}

export async function generateCommitMessageWithOpenAI(
  options: GenerateCommitMessageOptions,
): Promise<string> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${options.apiKey}`,
    },
    body: JSON.stringify({
      model: options.model,
      temperature: 0.1,
      max_tokens: 180,
      messages: [
        {
          role: "system",
          content:
            "You are a senior software engineer. Generate a high-quality git commit message from code changes. Be concise. Follow Conventional Commits. Do not explain. Output only the commit message.",
        },
        {
          role: "user",
          content: [
            options.prompt,
            "",
            "Output requirements:",
            "- Provide a concise commit title",
            "- Keep the title within 72 characters",
            "- Optionally add a short body of 1-2 sentences if helpful",
            "- Use Conventional Commits such as feat:, fix:, refactor:, docs:, or chore:",
          ].join("\n"),
        },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });

  const rawPayload = await response.text();
  const payload = parseChatResponse(rawPayload);

  if (!response.ok) {
    throw new Error(
      `OpenAI API request failed: ${response.status} ${response.statusText}${
        payload.error?.message ? ` - ${payload.error.message}` : ""
      }`,
    );
  }

  const content = payload.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new Error("OpenAI response did not contain a commit message.");
  }

  return normalizeCommitMessage(content);
}

function parseChatResponse(content: string): OpenAIChatResponse {
  try {
    return JSON.parse(content) as OpenAIChatResponse;
  } catch {
    throw new Error("OpenAI API response was not valid JSON.");
  }
}

export function normalizeCommitMessage(content: string): string {
  const cleaned = content
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  const rawLines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (rawLines.length === 0) {
    throw new Error("Commit message content was empty.");
  }

  let title = rawLines[0]
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();

  if (!/^(feat|fix|refactor|docs|chore)(\([^)]+\))?!?:\s.+/i.test(title)) {
    title = `chore: ${title.replace(/^(commit message:?\s*)/i, "")}`.trim();
  }

  if (title.length > 72) {
    title = `${title.slice(0, 69).trimEnd()}...`;
  }

  const bodyLines = rawLines
    .slice(1)
    .map((line) => line.replace(/^[-*]\s*/, "").trim())
    .filter((line) => line.length > 0)
    .slice(0, 3);

  return bodyLines.length > 0 ? `${title}\n\n${bodyLines.join("\n")}` : title;
}
