import {
  buildClipTitleBatchUserPrompt,
  buildConsolidatedTitleText,
  buildSectionAnalysisUserPrompt,
  CLIP_TITLE_SECTION_ANALYSIS_PROMPT,
  CLIP_TITLE_SYSTEM_PROMPT,
  type ClipTitleGenerationResult,
  type ClipTitleStyle,
  didClipBoundariesChange,
  parseClipTitleBatchResponse,
  SAFE_DIRECT_CLIP_TITLE_CHARS,
  shouldRegenerateClipTitle,
  splitTranscriptForTitleAnalysis,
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

async function callGroqJson(params: {
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  timeoutMs?: number;
}): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 15_000);
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        model: params.model,
        temperature: params.temperature,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: params.systemPrompt },
          { role: "user", content: params.userPrompt },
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
    return extractJsonObject(content);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Regenerates 3 dynamic-hook plain-English title options for a single clip
 * strictly from its own transcript text. Long clips are analysed across all
 * sections first so late strongest moments are preserved. Returns null on mock
 * mode, missing API key, or network failure so edits always succeed cleanly.
 */
export async function regenerateClipTitlesFromText(
  clipText: string,
  opts?: { avoidTitles?: string[]; avoidStyles?: ClipTitleStyle[] },
): Promise<ClipTitleGenerationResult | null> {
  const cleanText = clipText.trim();
  if (!cleanText || process.env.DEV_MOCK_AI === "true") {
    return null;
  }
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) return null;

  const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";

  try {
    let promptText = cleanText;
    if (cleanText.length > SAFE_DIRECT_CLIP_TITLE_CHARS) {
      const sections = splitTranscriptForTitleAnalysis(cleanText, 4200);
      const findings: Array<{
        index: number;
        total: number;
        key_ideas: string[];
        strongest_moment: string;
        evidence_quote?: string;
      }> = [];
      for (const section of sections) {
        const secRaw = (await callGroqJson({
          apiKey,
          model,
          systemPrompt: CLIP_TITLE_SECTION_ANALYSIS_PROMPT,
          userPrompt: buildSectionAnalysisUserPrompt(section),
          temperature: 0.2,
          timeoutMs: 12_000,
        }).catch(() => null)) as {
          key_ideas?: unknown;
          strongest_moment?: unknown;
          evidence_quote?: unknown;
        } | null;
        if (!secRaw) continue;
        const keyIdeas = Array.isArray(secRaw.key_ideas)
          ? secRaw.key_ideas.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          : [];
        const strongest =
          typeof secRaw.strongest_moment === "string"
            ? secRaw.strongest_moment.trim()
            : "";
        const quote =
          typeof secRaw.evidence_quote === "string"
            ? secRaw.evidence_quote.trim()
            : undefined;
        if (strongest || keyIdeas.length > 0) {
          findings.push({
            index: section.index,
            total: section.total,
            key_ideas: keyIdeas,
            strongest_moment: strongest || keyIdeas[0] || "",
            ...(quote ? { evidence_quote: quote } : {}),
          });
        }
      }
      if (findings.length > 0) {
        promptText = buildConsolidatedTitleText(findings);
      } else {
        promptText = cleanText.slice(0, SAFE_DIRECT_CLIP_TITLE_CHARS);
      }
    }

    const rawJson = await callGroqJson({
      apiKey,
      model,
      systemPrompt: CLIP_TITLE_SYSTEM_PROMPT,
      userPrompt: buildClipTitleBatchUserPrompt([
        {
          id: "C1",
          text: promptText,
          ...(opts?.avoidTitles ? { avoidTitles: opts.avoidTitles } : {}),
          ...(opts?.avoidStyles ? { avoidStyles: opts.avoidStyles } : {}),
        },
      ]),
      temperature: 0.3,
      timeoutMs: 15_000,
    });
    if (!rawJson) return null;
    const parsed = parseClipTitleBatchResponse(rawJson);
    return parsed.get("C1") ?? null;
  } catch (err) {
    console.warn(
      "[clip-titles] Title regeneration skipped:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}
