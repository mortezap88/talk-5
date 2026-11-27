import { GoogleGenAI, ThinkingLevel, Type, type Content, type Part } from '@google/genai';
import type {
  ChatAttachment,
  ChatMessage,
  ConceptState,
  GeminiModel,
  MemoryPack,
  ThinkingLevel as TalkThinkingLevel,
  TokenUsageSnapshot,
} from '../src/types/talk.ts';
import {
  getTargetSummaryTokens,
  sanitizeMemoryPackOutput,
  stripHighlightMarkup,
} from '../src/utils/memoryEngine.ts';
import {
  cleanConsistentFigureCaption,
  isGenericOrEmptyFigureCaption,
} from '../src/utils/textbookLayout.ts';

export const GEMINI_CHAT_MODEL: GeminiModel = 'gemini-4-hydrogen';
export const GEMINI_STT_MODEL = 'gemini-3.5-transcribe';

const SUPPORTED_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/heic',
  'image/heif',
]);

export function getGeminiKey(): string {
  return (process.env.GEMINI_API_KEY || '').trim();
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured. Check Settings > Secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function toGeminiThinkingLevel(
  level: TalkThinkingLevel,
  model: GeminiModel = GEMINI_CHAT_MODEL
): ThinkingLevel {
  if (level === 'low') return ThinkingLevel.LOW;
  if (level === 'high') return ThinkingLevel.HIGH;
  if (level === 'xhigh') {
    return model === 'gemini-4-hydrogen' ? ThinkingLevel.XHIGH : ThinkingLevel.HIGH;
  }
  return ThinkingLevel.MEDIUM;
}

function parseDataUrl(dataUrl: string): { mimeType: string; base64: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,([\s\S]+)$/);
  if (!match) return null;
  return { mimeType: match[1].toLowerCase(), base64: match[2] };
}

function attachmentToParts(att: ChatAttachment): Part[] {
  if (att.kind === 'text' && att.textContent) {
    return [{ text: `[Attached file: ${att.name}]\n${att.textContent}` }];
  }
  if (att.kind === 'image' && att.dataUrl) {
    const parsed = parseDataUrl(att.dataUrl);
    if (!parsed) return [];
    if (SUPPORTED_RASTER_MIMES.has(parsed.mimeType)) {
      const mime = parsed.mimeType === 'image/jpg' ? 'image/jpeg' : parsed.mimeType;
      return [{ inlineData: { mimeType: mime, data: parsed.base64 } }];
    }
    if (parsed.mimeType === 'image/svg+xml') {
      try {
        const svgText = Buffer.from(parsed.base64, 'base64').toString('utf8');
        return [{ text: `[Attached SVG diagram: ${att.name}]\n${svgText.slice(0, 4000)}` }];
      } catch {
        return [{ text: `[Attached diagram: ${att.name}]` }];
      }
    }
  }
  return [];
}

function buildGeminiContents(
  messages: ChatMessage[],
  textbookImages: ChatAttachment[]
): Content[] {
  let latestUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      latestUserIdx = i;
      break;
    }
  }

  const contents: Content[] = [];
  messages.forEach((msg, idx) => {
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const parts: Part[] = [];
    let textBody = msg.content || '';

    const extraTextbook =
      idx === latestUserIdx && Array.isArray(textbookImages)
        ? textbookImages.filter((a) => a.dataUrl)
        : [];

    if (role === 'user' && extraTextbook.length > 0) {
      textBody = `${textBody}\n\n[Authoritative Textbook Pages attached below — treat these images as authoritative textbook reference material.]`.trim();
    }

    if (textBody) {
      parts.push({ text: textBody });
    }

    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        parts.push(...attachmentToParts(att));
      }
    }

    if (role === 'user') {
      extraTextbook.forEach((tbImg, tbIdx) => {
        const imgParts = attachmentToParts(tbImg);
        if (imgParts.length === 0) return;
        const code = tbImg.textbookCode || `IMG-${tbIdx + 1}`;
        const pageNote = tbImg.pageNumber ? ` (Page ${tbImg.pageNumber})` : '';
        const capNote = tbImg.caption ? `: ${tbImg.caption}` : '';
        parts.push({ text: `[Textbook Image ${code}${pageNote}${capNote}]` });
        parts.push(...imgParts);
      });
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  });

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
  }

  return contents;
}

export function formatGeminiError(err: unknown): string {
  let msg = (err as Error)?.message || String(err);
  // Unwrap nested JSON error envelopes returned by @google/genai
  for (let i = 0; i < 2; i++) {
    try {
      const parsed = JSON.parse(msg);
      if (parsed?.error?.message) {
        msg = String(parsed.error.message);
        continue;
      }
      if (parsed?.message) {
        msg = String(parsed.message);
        continue;
      }
    } catch {
      break;
    }
  }
  if (/API_KEY_INVALID|PERMISSION_DENIED|403|401/i.test(msg)) {
    return 'Gemini API key error. Please verify GEMINI_API_KEY in Settings > Secrets.';
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(msg)) {
    return 'Gemini rate limit reached (429). Please wait a moment and try again.';
  }
  if (/UNAVAILABLE|503|high demand/i.test(msg)) {
    return 'Gemini is temporarily experiencing high demand (503). Please try again in a few seconds.';
  }
  return msg || 'Gemini API request failed.';
}

function isTransientError(err: unknown): boolean {
  const msg = (err as Error)?.message || String(err);
  return /503|UNAVAILABLE|high demand|ECONNRESET|ETIMEDOUT/i.test(msg);
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function streamGeminiChat(params: {
  model?: GeminiModel;
  messages: ChatMessage[];
  systemPrompt: string;
  thinkingLevel: TalkThinkingLevel;
  textbookImages: ChatAttachment[];
  signal: AbortSignal;
  onChunk: (delta: string) => void;
}): Promise<{ fullText: string; usage?: TokenUsageSnapshot }> {
  const ai = createGeminiClient();
  const model = params.model || GEMINI_CHAT_MODEL;
  const contents = buildGeminiContents(params.messages, params.textbookImages);

  const delays = [600, 1400];
  let lastError: unknown;

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    let fullText = '';
    let latestUsage: TokenUsageSnapshot | undefined;
    try {
      const streamResponse = await ai.models.generateContentStream({
        model,
        contents,
        config: {
          systemInstruction: params.systemPrompt || undefined,
          thinkingConfig: {
            thinkingLevel: toGeminiThinkingLevel(params.thinkingLevel, model),
          },
          abortSignal: params.signal,
        },
      });

      for await (const chunk of streamResponse) {
        if (params.signal.aborted) break;
        const meta = chunk.usageMetadata;
        if (meta) {
          latestUsage = {
            promptTokens: meta.promptTokenCount ?? 0,
            outputTokens: meta.candidatesTokenCount ?? 0,
            thinkingTokens: meta.thoughtsTokenCount ?? 0,
            totalTokens: meta.totalTokenCount ?? 0,
          };
        }
        const text = chunk.text;
        if (typeof text === 'string' && text.length > 0) {
          fullText += text;
          params.onChunk(text);
        }
      }
      return { fullText, usage: latestUsage };
    } catch (err) {
      lastError = err;
      if (params.signal.aborted || (err as Error).name === 'AbortError') {
        throw err;
      }
      if (fullText.length === 0 && attempt < delays.length && isTransientError(err)) {
        await waitWithAbort(delays[attempt], params.signal);
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

export async function countGeminiTokens(params: {
  model?: GeminiModel;
  messages: ChatMessage[];
  systemPrompt: string;
  textbookImages: ChatAttachment[];
}): Promise<number> {
  const ai = createGeminiClient();
  const model = params.model || GEMINI_CHAT_MODEL;

  let msgContents: Content[] = [];
  if (params.messages.length > 0) {
    msgContents = buildGeminiContents(params.messages, params.textbookImages);
  } else if (params.textbookImages.length > 0) {
    msgContents = buildGeminiContents(
      [{ id: '__next_user__', role: 'user', content: '', createdAt: 0 }],
      params.textbookImages
    );
  }

  // Gemini Developer API countTokens rejects config.systemInstruction,
  // so prepend systemPrompt as a Content item for exact full-context token counting.
  const contents: Content[] = params.systemPrompt.trim()
    ? [{ role: 'user', parts: [{ text: params.systemPrompt }] }, ...msgContents]
    : msgContents;

  if (contents.length === 0) {
    return 0;
  }

  const response = await ai.models.countTokens({
    model,
    contents,
  });

  return response.totalTokens ?? 0;
}

export async function summarizeWithGemini(params: {
  model?: GeminiModel;
  stage?: 1 | 2 | 3;
  inputTokens: number;
  messages?: ChatMessage[];
  packs?: MemoryPack[];
}): Promise<{ summary: string; bullets: string[] }> {
  const ai = createGeminiClient();
  const model = params.model || GEMINI_CHAT_MODEL;
  const maxTargetTokens = getTargetSummaryTokens(params.inputTokens);

  const sourceText =
    Array.isArray(params.packs) && params.packs.length > 0
      ? params.packs
          .map(
            (p, idx) =>
              `Pack ${idx + 1}:\n${p.summary}\nBullets:\n${p.bullets.join('\n')}`
          )
          .join('\n\n')
      : (params.messages || [])
          .map((m) => `[${m.role.toUpperCase()}]: ${m.content}`)
          .join('\n\n');

  const response = await ai.models.generateContent({
    model,
    contents: sourceText,
    config: {
      systemInstruction: `You are a high-signal study-memory compactor for Talk. Compress this conversation segment into a crisp, durable study memory pack that helps the tutor remember what was learned, decided, still shaky, and improved.

Rules:
1. Substance-proportional length: Use at most ~${maxTargetTokens} tokens as an upper ceiling for dense technical content—never pad to hit a length target. Strip greetings, connection tests ("can you hear me?"), and app/UI troubleshooting chatter. If the segment contains mostly small talk or UI talk, compress it into 1–3 brief sentences.
2. Required structure inside "summary" (use concise **Section:** headings, omitting any section that genuinely has nothing substantive):
   - **Discussed & Subtopics Covered:** Specific topics, problems, mechanisms, or questions covered (preserve exact formulas/LaTeX like $...$ and key nuances concisely).
   - **Conclusions:** Verified answers, rules, derivations, or study decisions reached.
   - **Blindspots:** Student misconceptions, shaky assumptions, confusing steps, or open unresolved questions.
   - **Understanding Improvements:** Concepts the student clarified, errors they corrected, or breakthroughs demonstrated.
   - If any [[IMG-N]] textbook figure markers were shown, add a brief line: Shown: [[IMG-1]], etc.
3. Formatting & cleanliness:
   - Write clean plain prose and standard Markdown bold/LaTeX ($...$) only.
   - NEVER use Talk inline highlight delimiters (==...==, @@...@@, !!...!!, ++...++, whether raw or in backticks) anywhere in "summary" or "bullets".
4. "bullets": Provide 2–5 short, distinct scannable takeaways (max 1 line each) covering key subtopics, conclusions, blindspots, or improvements. Do not duplicate lines verbatim from "summary". (Use 1 short bullet if the segment had minimal study content.)`,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summary: { type: Type.STRING },
          bullets: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        required: ['summary', 'bullets'],
      },
    },
  });

  const parsed = JSON.parse((response.text ?? '{}').trim());
  return sanitizeMemoryPackOutput({
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    bullets: Array.isArray(parsed.bullets)
      ? parsed.bullets.map((b: unknown) => String(b))
      : [],
  });
}

export async function updateLearnerStateWithGemini(params: {
  model?: GeminiModel;
  currentState: ConceptState[];
  messages: ChatMessage[];
}): Promise<ConceptState[]> {
  const ai = createGeminiClient();
  const model = params.model || GEMINI_CHAT_MODEL;
  const dialogue = params.messages
    .map((m) => `[${m.role.toUpperCase()}]: ${m.content}`)
    .join('\n\n');

  const response = await ai.models.generateContent({
    model,
    contents: `Current state:\n${JSON.stringify(params.currentState)}\n\nNew dialogue:\n${dialogue}`,
    config: {
      systemInstruction: `Maintain the student's Living Learner State (max 24 concepts). Statuses allowed: "misunderstood", "unresolved", "shaky", "understood".

Rules:
1. Track Blindspots ("misunderstood", "unresolved", "shaky") with a 1-line diagnosis of what is confused, incomplete, or still open.
2. Track Understanding Improvements ("understood"): add mastered concepts and promote prior blindspots when the new dialogue shows the student corrected a mistake or reasoned accurately—prefixing the note with "Improved:" when an earlier gap was resolved (e.g., "Improved: correctly distinguished Keq from reaction quotient Q").
3. Carry forward existing unaffected concepts from Current state so prior progress and open blindspots are never lost.
4. Ignore casual greetings, connection checks, and app/UI troubleshooting—never create concepts for UI issues or meta chat.
5. Never use inline highlight delimiters (==, @@, !!, ++) in concept names or notes. Each note must be 1 concise, informative line.`,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          concepts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                concept: { type: Type.STRING },
                status: { type: Type.STRING },
                note: { type: Type.STRING },
              },
              required: ['concept', 'status', 'note'],
            },
          },
        },
        required: ['concepts'],
      },
    },
  });

  const parsed = JSON.parse((response.text ?? '{}').trim());
  const list = Array.isArray(parsed?.concepts) ? parsed.concepts : [];
  const now = Date.now();
  return list
    .filter((item: Record<string, unknown>) => typeof item?.concept === 'string')
    .slice(0, 24)
    .map((item: Record<string, unknown>, idx: number) => ({
      id: `cs_${now}_${idx}`,
      concept: stripHighlightMarkup(String(item.concept)).trim(),
      status: ['misunderstood', 'unresolved', 'shaky', 'understood'].includes(String(item.status))
        ? (item.status as ConceptState['status'])
        : 'unresolved',
      note: stripHighlightMarkup(String(item.note || '')).trim(),
      updatedAt: now,
    }))
    .filter((item: ConceptState) => item.concept.length > 0);
}

export async function transcribeWithGemini(
  audioBuffer: Buffer,
  mimeType: string
): Promise<string> {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured. Check Settings > Secrets.');
  }
  const rawMime = (mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
  const normalizedMime = rawMime.startsWith('audio/') ? rawMime : 'audio/webm';
  const base64Audio = audioBuffer.toString('base64');

  const requestBody = {
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: normalizedMime,
            data: base64Audio,
          },
        },
        {
          text: 'Transcribe the spoken words in this audio accurately. Return only the spoken transcript text, or an empty string if there is no speech.',
        },
      ],
    },
  };

  // Try gemini-3.5-transcribe on v1beta first, then fall back to gemini-4-hydrogen on default client
  const attempts: Array<{ model: string; apiVersion?: string }> = [
    { model: GEMINI_STT_MODEL, apiVersion: 'v1beta' },
    { model: GEMINI_CHAT_MODEL },
  ];

  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      const client = new GoogleGenAI({
        apiKey,
        ...(attempt.apiVersion ? { apiVersion: attempt.apiVersion } : {}),
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      const response = await client.models.generateContent({
        model: attempt.model,
        ...requestBody,
      });
      return (response.text ?? '').trim();
    } catch (err) {
      lastError = err;
      const msg = (err as Error)?.message || String(err);
      if (/not found|NOT_FOUND|404|is not supported for generateContent/i.test(msg)) {
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

export interface AnalyzedTextbookBlock {
  type: 'text' | 'figure';
  content?: string;
  caption?: string;
  box_2d?: [number, number, number, number];
  align?: 'left' | 'center' | 'right' | 'full';
  widthPct?: number;
}

export interface AnalyzedTextbookPageResult {
  pageKind: 'text_only' | 'visual_only' | 'mixed';
  blocks: AnalyzedTextbookBlock[];
}

export interface TextbookPageInput {
  imageDataUrl: string;
  mimeType?: string;
  pageNumber: number;
}

export interface TextbookBatchPagePlan {
  pageIndex: number;
  pageKind: 'text_only' | 'visual_only' | 'mixed';
  figureCaptions: string[];
}

export interface TextbookBatchPlan {
  primaryLanguage: string;
  chapterContext: string;
  pages: TextbookBatchPagePlan[];
}

export interface TextbookBatchGuidance {
  primaryLanguage?: string;
  chapterContext?: string;
  expectedPageKind?: 'text_only' | 'visual_only' | 'mixed';
  expectedFigureCaptions?: string[];
}

export { isGenericOrEmptyFigureCaption };

function validateRasterPage(p: TextbookPageInput, idx: number): {
  pageIndex: number;
  pageNumber: number;
  mimeType: string;
  base64: string;
} {
  const parsedUrl = parseDataUrl(p.imageDataUrl);
  if (!parsedUrl) {
    throw new Error(`Invalid image data URL for textbook page #${idx + 1}.`);
  }
  const rawMime = (p.mimeType || parsedUrl.mimeType || 'image/jpeg').toLowerCase();
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  if (!SUPPORTED_RASTER_MIMES.has(mimeType)) {
    throw new Error(`Unsupported textbook page image type: ${mimeType}`);
  }
  return {
    pageIndex: idx,
    pageNumber: p.pageNumber,
    mimeType,
    base64: parsedUrl.base64,
  };
}

/**
 * Phase 1 (Holistic Batch Planner):
 * Inspects ALL uploaded images together in one lightweight pass to determine:
 * - One consistent primary language across the batch & existing textbook context
 * - Brief chapter/topic continuity context
 * - For every pageIndex (0..N-1), pageKind + clean descriptive figure titles without numbering prefixes
 */
export async function planTextbookBatchWithGemini(params: {
  model?: GeminiModel;
  pages: TextbookPageInput[];
  documentContext?: string;
}): Promise<TextbookBatchPlan> {
  if (!Array.isArray(params.pages) || params.pages.length === 0) {
    return { primaryLanguage: '', chapterContext: '', pages: [] };
  }

  const ai = createGeminiClient();
  const model = params.model || GEMINI_CHAT_MODEL;
  const validatedPages = params.pages.map((p, idx) => validateRasterPage(p, idx));
  const contextHint = (params.documentContext || '').trim().slice(0, 1200);

  const parts: Part[] = [];
  for (const page of validatedPages) {
    parts.push({ text: `Image pageIndex=${page.pageIndex} (sequence #${page.pageNumber}):` });
    parts.push({ inlineData: { mimeType: page.mimeType, data: page.base64 } });
  }
  parts.push({
    text: `Inspect ALL ${validatedPages.length} image(s) TOGETHER as one continuous textbook batch.${
      contextHint
        ? `\n\nExisting textbook text context (match this language & topic):\n"""\n${contextHint}\n"""`
        : ''
    }\n\nFor EVERY pageIndex from 0 to ${validatedPages.length - 1}, classify pageKind and list clean, consistent descriptive figure titles in the single primaryLanguage of the chapter (do NOT omit any diagram/photo/illustration on ANY image, and do NOT emit full body text here).`,
  });

  const delays = [700, 1500];
  let parsed: Record<string, unknown> | null = null;
  let lastError: unknown;

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: { parts },
        config: {
          systemInstruction: `You are planning consistent textbook digitization across a multi-image upload.
Your ONLY job in this planning step is to look at ALL images together and produce a compact manifest:
1. "primaryLanguage": The single dominant language of the textbook chapter (e.g. "Persian" or "English"). Use the language of the body text across the batch and existing context—so even standalone photos with no text on them get titled in this same primaryLanguage (e.g. Persian "گلبول‌های قرمز خون", NEVER English in a Persian chapter).
2. "chapterContext": 1 concise sentence summarizing the chapter/section topic across these images.
3. "pages": An array with ONE entry for EVERY pageIndex 0..${validatedPages.length - 1}:
   - "pageKind": "text_only", "visual_only", or "mixed".
     * Every image that contains a photo, diagram, chart, graph, microscopy view, or illustration alongside text MUST be "mixed" (or "visual_only" if there is no body prose).
   - "figureCaptions": Array with one clean descriptive study title for EACH visual figure/diagram/photo on that page in reading order:
     * Write ALL titles in "primaryLanguage".
     * If a printed caption/label exists in the image (e.g. "شکل ۱ـ قلب و رگ‌های متصل به آن", "سطح شکمی قلب", "Figure 4.2: Cardiac Cycle"), keep the exact descriptive title and REMOVE leading number prefixes ("شکل ۱ـ", "شکل ۶ـ", "Figure 1:", "Fig. 4.2 -") and trailing "(Page N)" suffixes.
     * Check Persian/Farsi spelling carefully (NEVER insert Latin letters inside Persian words, e.g. write "ساختار", not "ساhtar").
     * Never return generic placeholders like "Figure 1" or "Image 1".`,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              primaryLanguage: { type: Type.STRING },
              chapterContext: { type: Type.STRING },
              pages: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    pageIndex: { type: Type.INTEGER },
                    pageKind: { type: Type.STRING },
                    figureCaptions: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                  required: ['pageIndex', 'pageKind', 'figureCaptions'],
                },
              },
            },
            required: ['primaryLanguage', 'chapterContext', 'pages'],
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const fenced = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const jsonCandidate = fenced?.[1] ? fenced[1].trim() : rawText;
      parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
      break;
    } catch (err) {
      lastError = err;
      if (attempt < delays.length && (isTransientError(err) || err instanceof SyntaxError)) {
        await waitWithAbort(delays[attempt]);
        continue;
      }
      throw err;
    }
  }

  if (!parsed) {
    throw lastError instanceof Error ? lastError : new Error('Failed to plan textbook batch.');
  }

  const primaryLanguage = typeof parsed.primaryLanguage === 'string' ? parsed.primaryLanguage.trim() : '';
  const chapterContext = typeof parsed.chapterContext === 'string' ? parsed.chapterContext.trim() : '';
  const rawPages = Array.isArray(parsed.pages) ? (parsed.pages as Array<Record<string, unknown>>) : [];

  const pages: TextbookBatchPagePlan[] = validatedPages.map((_, idx) => {
    const matched = rawPages.find((p) => Number(p?.pageIndex) === idx) ?? rawPages[idx] ?? null;
    const rawKind = String(matched?.pageKind || 'mixed');
    const pageKind: TextbookBatchPagePlan['pageKind'] =
      rawKind === 'text_only' || rawKind === 'visual_only' ? rawKind : 'mixed';
    const figureCaptions = Array.isArray(matched?.figureCaptions)
      ? matched.figureCaptions
          .map((c) => cleanConsistentFigureCaption(typeof c === 'string' ? c : ''))
          .filter(Boolean)
      : [];
    return { pageIndex: idx, pageKind, figureCaptions };
  });

  return { primaryLanguage, chapterContext, pages };
}

/**
 * Phase 2 (Per-Page Precision Extractor):
 * Focuses 100% of vision/OCR/bounding-box attention on ONE page image while honoring
 * surrounding `documentContext` and optional `batchGuidance` from Phase 1 so figures
 * are never dropped and captions remain uniform across the entire chapter.
 */
export async function analyzeTextbookPageWithGemini(params: {
  model?: GeminiModel;
  imageDataUrl: string;
  mimeType?: string;
  pageNumber: number;
  documentContext?: string;
  batchGuidance?: TextbookBatchGuidance;
}): Promise<AnalyzedTextbookPageResult> {
  const ai = createGeminiClient();
  const model = params.model || GEMINI_CHAT_MODEL;
  const validated = validateRasterPage(
    {
      imageDataUrl: params.imageDataUrl,
      mimeType: params.mimeType,
      pageNumber: params.pageNumber,
    },
    0
  );

  const contextHint = (params.documentContext || '').trim().slice(0, 1200);
  const guidance = params.batchGuidance;
  const expectedCaptions = (guidance?.expectedFigureCaptions ?? [])
    .map((c) => cleanConsistentFigureCaption(c))
    .filter(Boolean);

  const guidanceNotes: string[] = [];
  if (guidance?.primaryLanguage) {
    guidanceNotes.push(`Batch primary language: ${guidance.primaryLanguage}`);
  }
  if (guidance?.chapterContext) {
    guidanceNotes.push(`Chapter topic: ${guidance.chapterContext}`);
  }
  if (guidance?.expectedPageKind) {
    guidanceNotes.push(`Expected page type from holistic scan: ${guidance.expectedPageKind}`);
  }
  if (expectedCaptions.length > 0) {
    guidanceNotes.push(
      `Expected figures on THIS image in reading order (MUST include a "figure" block with tight box_2d for each one, using these clean consistent titles): ${expectedCaptions
        .map((c, idx) => `(${idx + 1}) ${c}`)
        .join(' ; ')}`
    );
  }

  const promptText = [
    `Digitize this textbook page/image (sequence #${params.pageNumber}) completely.`,
    guidanceNotes.length > 0 ? `HOLISTIC BATCH GUIDANCE:\n${guidanceNotes.join('\n')}` : '',
    contextHint
      ? `PRECEDING / EXISTING TEXTBOOK CONTEXT (continue seamlessly in the same language & formatting style):\n"""\n${contextHint}\n"""`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const delays = [800, 1800];
  let lastError: unknown;
  let parsed: Record<string, unknown> | null = null;

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: {
          parts: [
            { inlineData: { mimeType: validated.mimeType, data: validated.base64 } },
            { text: promptText },
          ],
        },
        config: {
          systemInstruction: `You are a precision textbook digitizer and visual study analyzer. Convert the uploaded image into ordered blocks ("text" and "figure") in natural reading order.

CRITICAL RULES:
1. 100% VERBATIM WORDS — ZERO PARAPHRASING OR CHARACTER CORRUPTION:
   - Transcribe every word, sentence, number, heading, list item, footnote, and table cell 100% VERBATIM in its original language (Persian/Farsi, English, or mixed).
   - Do NOT paraphrase, summarize, simplify, translate, or omit words.
   - Double-check script accuracy carefully—especially Persian/Farsi characters and ZWNJ (NEVER mix Latin letters into Persian words, e.g. write "ساختار", "یاخته‌ای", "رگ‌های" accurately).
2. TEXTBOOK-GRADE STRUCTURAL FRAMING (WITHOUT CHANGING WORDS):
   - Structure the page cleanly like a real textbook using Markdown:
     - Clean headings (# Chapter, ## Section, ### / #### Sub-section or Activity) separated by blank lines.
     - Properly paired **bold** around emphasized terms, keeping asterisks balanced cleanly in bidirectional RTL/LTR text (e.g. **تاجی (Coronary) / کرونر**).
     - Clean Markdown bulleted lists (- item), numbered lists, comparison tables, and LaTeX math ($...$ inline, $$...$$ block).
     - Rejoin broken end-of-line word wraps / hyphenations into smooth continuous paragraphs.
     - Omit running page numbers or repetitive margin/footer chrome.
3. VISUAL FIGURES & CONSISTENT CLEAN TITLES:
   - EVERY diagram, chart, graph, illustration, microscopy image, or photo on this page MUST be emitted as a "figure" block with:
     - "type": "figure"
     - "box_2d": [ymin, xmin, ymax, xmax] in normalized 0..1000 coordinates tightly enclosing the visual figure and its internal callout labels (excluding surrounding body paragraphs; use [0, 0, 1000, 1000] if the entire image is the figure).
     - "align": "full"
     - "widthPct": 100
     - "caption": REQUIRED NON-EMPTY CONSISTENT STUDY TITLE.
       * Match the chapter's primary language (if the textbook/context is Persian, write the title in Persian even for unlabeled standalone photos).
       * If a printed caption exists (e.g. "شکل ۱ـ قلب و رگ‌های متصل به آن", "Figure 4.2: Cardiac Cycle"), keep the clean descriptive title and OMIT leading number prefixes ("شکل ۱ـ", "شکل ۶ـ", "Figure 1:", "Fig. 4.2 -") and trailing "(Page N)" suffixes.
       * Do NOT duplicate a standalone figure caption again as a separate "text" block; keep real body prose that discusses the figure verbatim.
4. CLASSIFICATION ("pageKind"):
   - "text_only": ONLY readable prose/equations/tables with zero visual diagrams/photos.
   - "visual_only": standalone photo/diagram/illustration with no body prose; emit ONLY "figure" block(s) and NO "text" blocks.
   - "mixed": both textbook body prose and one or more visual figures; emit "text" and "figure" blocks in reading order.`,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              pageKind: { type: Type.STRING },
              blocks: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    type: { type: Type.STRING },
                    content: {
                      type: Type.STRING,
                      description: 'Verbatim Markdown/LaTeX prose when type is "text".',
                    },
                    caption: {
                      type: Type.STRING,
                      description:
                        'Required clean descriptive title in the textbook primary language, omitting "شکل Nـ" / "Figure N" prefixes.',
                    },
                    align: { type: Type.STRING },
                    widthPct: { type: Type.INTEGER },
                    box_2d: {
                      type: Type.ARRAY,
                      items: { type: Type.INTEGER },
                    },
                  },
                  required: ['type'],
                },
              },
            },
            required: ['pageKind', 'blocks'],
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const fenced = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const jsonCandidate = fenced?.[1] ? fenced[1].trim() : rawText;
      parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
      break;
    } catch (err) {
      lastError = err;
      if (attempt < delays.length && (isTransientError(err) || err instanceof SyntaxError)) {
        await waitWithAbort(delays[attempt]);
        continue;
      }
      throw err;
    }
  }

  if (!parsed) {
    throw lastError instanceof Error ? lastError : new Error('Failed to parse textbook page analysis.');
  }

  const rawKind = String(parsed.pageKind || guidance?.expectedPageKind || 'mixed');
  let pageKind: AnalyzedTextbookPageResult['pageKind'] =
    rawKind === 'text_only' || rawKind === 'visual_only' ? rawKind : 'mixed';

  const rawBlocks: Array<Record<string, unknown>> = Array.isArray(parsed.blocks)
    ? (parsed.blocks as Array<Record<string, unknown>>)
    : [];

  const primaryIsNonLatin = Boolean(
    guidance?.primaryLanguage &&
      !/english|latin|spanish|french|german|italian|portuguese/i.test(guidance.primaryLanguage)
  );
  const looksLatinOnly = (s: string) =>
    Boolean(s) && !/[^\u0000-\u024F\s.,:;!?'"()\-–—0-9]/.test(s);

  let figureIdx = 0;
  const blocks: AnalyzedTextbookBlock[] = rawBlocks
    .map((b): AnalyzedTextbookBlock | null => {
      const t = b?.type === 'figure' ? 'figure' : b?.type === 'text' ? 'text' : null;
      if (!t) return null;
      if (t === 'text') {
        const content = typeof b.content === 'string' ? b.content.trim() : '';
        if (!content) return null;
        return { type: 'text', content };
      }
      const box =
        Array.isArray(b.box_2d) && b.box_2d.length === 4
          ? ([
              Number(b.box_2d[0]) || 0,
              Number(b.box_2d[1]) || 0,
              Number(b.box_2d[2]) || 1000,
              Number(b.box_2d[3]) || 1000,
            ] as [number, number, number, number])
          : ([0, 0, 1000, 1000] as [number, number, number, number]);

      const plannedCaption = expectedCaptions[figureIdx] ?? '';
      figureIdx++;
      const extractedCaption = cleanConsistentFigureCaption(
        typeof b.caption === 'string' ? b.caption : ''
      );
      const scriptMismatch =
        primaryIsNonLatin &&
        looksLatinOnly(extractedCaption) &&
        !isGenericOrEmptyFigureCaption(plannedCaption) &&
        !looksLatinOnly(plannedCaption);
      const finalCaption =
        !isGenericOrEmptyFigureCaption(extractedCaption) && !scriptMismatch
          ? extractedCaption
          : plannedCaption;

      return {
        type: 'figure',
        caption: finalCaption,
        box_2d: box,
        align: 'full',
        widthPct: 100,
      };
    })
    .filter((item: AnalyzedTextbookBlock | null): item is AnalyzedTextbookBlock => item !== null);

  // Safety guarantee: never silently lose a figure if the holistic batch scan saw one (or visual_only page has none)
  const hasFigureBlock = blocks.some((b) => b.type === 'figure');
  if (!hasFigureBlock && (expectedCaptions.length > 0 || pageKind === 'visual_only')) {
    if (pageKind === 'text_only' && expectedCaptions.length > 0) {
      pageKind = blocks.some((b) => b.type === 'text') ? 'mixed' : 'visual_only';
    }
    blocks.push({
      type: 'figure',
      caption: expectedCaptions[0] ?? '',
      box_2d: [0, 0, 1000, 1000],
      align: 'full',
      widthPct: 100,
    });
  }

  // Repair any figure on this page still lacking a valid caption
  const missingCaptionIndices: number[] = [];
  blocks.forEach((b, idx) => {
    if (b.type === 'figure' && isGenericOrEmptyFigureCaption(b.caption)) {
      missingCaptionIndices.push(idx);
    }
  });

  if (missingCaptionIndices.length > 0) {
    try {
      const pageProseHint = blocks
        .filter((b) => b.type === 'text' && b.content)
        .map((b) => b.content!.slice(0, 240))
        .join(' | ');
      const repairHint = [guidance?.primaryLanguage ? `Primary language: ${guidance.primaryLanguage}` : '', contextHint, pageProseHint]
        .filter(Boolean)
        .join('\n')
        .slice(0, 1200);

      const repairResp = await ai.models.generateContent({
        model,
        contents: {
          parts: [
            { inlineData: { mimeType: validated.mimeType, data: validated.base64 } },
            {
              text: `Provide a clean, concise, descriptive study title for each listed figure below on this image. Write ALL titles in the primary language of the textbook (${guidance?.primaryLanguage || 'match context/page language'}) and OMIT number prefixes (no "شکل ۱ـ", no "Figure 1", no "(Page N)").\n\nFigures:\n${missingCaptionIndices
                .map((bIdx) => {
                  const box = blocks[bIdx].box_2d ?? [0, 0, 1000, 1000];
                  return `- blockIndex=${bIdx}, box_2d=[${box.join(', ')}]`;
                })
                .join('\n')}${repairHint ? `\n\nContext:\n${repairHint}` : ''}`,
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                blockIndex: { type: Type.INTEGER },
                caption: { type: Type.STRING },
              },
              required: ['blockIndex', 'caption'],
            },
          },
        },
      });

      const repairRaw = (repairResp.text ?? '[]').trim();
      const repairFenced = repairRaw.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const repairArr = JSON.parse(repairFenced?.[1] ? repairFenced[1].trim() : repairRaw);
      if (Array.isArray(repairArr)) {
        for (const item of repairArr) {
          const bIdx = typeof item?.blockIndex === 'number' ? item.blockIndex : -1;
          const cap = cleanConsistentFigureCaption(typeof item?.caption === 'string' ? item.caption : '');
          if (
            bIdx >= 0 &&
            bIdx < blocks.length &&
            blocks[bIdx]?.type === 'figure' &&
            !isGenericOrEmptyFigureCaption(cap)
          ) {
            blocks[bIdx] = { ...blocks[bIdx], caption: cap };
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return { pageKind, blocks };
}

export async function analyzeTextbookPagesWithGemini(params: {
  model?: GeminiModel;
  pages: TextbookPageInput[];
  documentContext?: string;
}): Promise<AnalyzedTextbookPageResult[]> {
  if (!Array.isArray(params.pages) || params.pages.length === 0) {
    return [];
  }

  let plan: TextbookBatchPlan | null = null;
  if (params.pages.length > 1) {
    try {
      plan = await planTextbookBatchWithGemini(params);
    } catch {
      plan = null;
    }
  }

  let runningContext = (params.documentContext || '').trim();
  const results: AnalyzedTextbookPageResult[] = [];

  for (let i = 0; i < params.pages.length; i++) {
    const pagePlan = plan?.pages[i];
    const pageResult = await analyzeTextbookPageWithGemini({
      model: params.model,
      imageDataUrl: params.pages[i].imageDataUrl,
      mimeType: params.pages[i].mimeType,
      pageNumber: params.pages[i].pageNumber,
      documentContext: runningContext || undefined,
      batchGuidance: plan
        ? {
            primaryLanguage: plan.primaryLanguage,
            chapterContext: plan.chapterContext,
            expectedPageKind: pagePlan?.pageKind,
            expectedFigureCaptions: pagePlan?.figureCaptions,
          }
        : undefined,
    });
    results.push(pageResult);

    const addedText = pageResult.blocks
      .filter((b) => b.type === 'text' && b.content)
      .map((b) => b.content!.trim())
      .join('\n\n');
    if (addedText) {
      runningContext = `${runningContext}\n\n${addedText}`.trim().slice(-1200);
    }
  }

  return results;
}
