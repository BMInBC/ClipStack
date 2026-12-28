import {
  buildClipTitleBatchUserPrompt,
  CLIP_TITLE_SYSTEM_PROMPT,
  type ClipTitleGenerationResult,
  didClipBoundariesChange,
  parseClipTitleBatchResponse,
  shouldRegenerateClipTitle,
} from "@clipstack/shared";

export { didClipBoundariesChange, shouldRegenerateClipTitle };

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first === -1 || last === -1 || last <= first) {
    throw new Error("No JSON object found in title response");
  }
  return JSON.parse(candidate.slice(first, last + 1));
}

/**
 * Regenerates 3 plain-English title options for a single clip strictly from its
 * own updated transcript text. Returns null on mock mode, missing API key, or
 * network failure so boundary edits always succeed cleanly.
 */
export async function regenerateClipTitlesFromText(
  clipText: string,
): Promise<ClipTitleGenerationResult | null> {
  const cleanText = clipText.trim();
  if (!cleanText || process.env.DEV_MOCK_AI === "true") {
    return null;
  }
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) return null;

  const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: CLIP_TITLE_SYSTEM_PROMPT },
          {
            role: "user",
            content: buildClipTitleBatchUserPrompt([
              { id: "C1", text: cleanText },
            ]),
          },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) return null;
    const parsed = parseClipTitleBatchResponse(extractJsonObject(content));
    return parsed.get("C1") ?? null;
  } catch (err) {
    console.warn(
      "[clip-titles] Title regeneration skipped:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}
