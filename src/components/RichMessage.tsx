import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import katex from 'katex';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  BookMarked,
  Check,
  Copy,
  Eye,
  EyeOff,
  FlaskConical,
  GitCompare,
  Image as ImageIcon,
  Lightbulb,
  ListChecks,
  Quote,
  Sparkles,
} from 'lucide-react';
import { parseMessageSegments } from '../utils/qaParser';
import {
  extractTextbookImageCodes,
  type TextbookImageEntry,
} from '../utils/textbookImages';

export type MessageVariant = 'assistant' | 'user';

function detectBaseDirection(text: string): 'rtl' | 'ltr' {
  for (const ch of text) {
    if (/[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]/.test(ch)) {
      return 'rtl';
    }
    if (/[A-Za-z]/.test(ch)) {
      return 'ltr';
    }
  }
  return 'ltr';
}

function sanitizeLatex(raw: string): string {
  // AI occasionally emits `\-` for a chemical bond inside math mode; KaTeX expects `-`.
  return raw.replace(/\\-(?=[A-Za-z0-9\\({[])/g, '-').trim();
}

function MathSpan({
  expr,
  displayMode = false,
}: {
  expr: string;
  displayMode?: boolean;
  variant?: MessageVariant;
}) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const cleaned = useMemo(() => sanitizeLatex(expr), [expr]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    try {
      katex.render(cleaned, el, {
        displayMode,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      el.textContent = expr;
    }
  }, [cleaned, displayMode, expr]);

  if (displayMode) {
    return (
      <div
        dir="ltr"
        className="rich-block-enter my-2 px-3.5 py-2.5 rounded-lg border overflow-x-auto text-center border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100"
      >
        <span ref={containerRef} className="inline-block" />
      </div>
    );
  }

  return (
    <span
      ref={containerRef}
      dir="ltr"
      className="inline-block align-baseline mx-0.5 px-0.5"
    />
  );
}

function ClozeSpan({
  text,
  variant,
  depth,
  textbookImages,
  onOpenTextbookImage,
}: {
  text: string;
  variant: MessageVariant;
  depth: number;
  textbookImages?: Map<string, TextbookImageEntry>;
  onOpenTextbookImage?: (entry: TextbookImageEntry) => void;
}) {
  const [revealed, setRevealed] = useState(false);

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setRevealed((prev) => !prev);
      }}
      title={revealed ? 'Click to hide recall blank' : 'Click to reveal recall blank'}
      aria-pressed={revealed}
      className={`inline-flex items-center gap-1 mx-0.5 px-2 py-0.5 rounded-md border align-baseline text-[0.94em] font-medium transition-all duration-200 cursor-pointer ${
        revealed
          ? 'bg-emerald-50/90 dark:bg-emerald-950/65 text-emerald-900 dark:text-emerald-100 border-emerald-300/90 dark:border-emerald-700/80 shadow-2xs'
          : 'rich-cloze-shimmer bg-slate-100/95 dark:bg-slate-800/90 text-slate-700 dark:text-slate-200 border-indigo-300/80 dark:border-indigo-700/70 hover:border-indigo-400 dark:hover:border-indigo-500'
      }`}
    >
      {revealed ? (
        <EyeOff className="w-3 h-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
      ) : (
        <Eye className="w-3 h-3 shrink-0 text-indigo-500 dark:text-indigo-400" />
      )}
      <span
        className={`transition-all duration-200 ${
          revealed ? 'blur-0 opacity-100' : 'blur-[4.5px] opacity-65 select-none'
        }`}
      >
        <RichInlineText
          text={text}
          variant={variant}
          depth={depth + 1}
          textbookImages={textbookImages}
          onOpenTextbookImage={onOpenTextbookImage}
        />
      </span>
    </button>
  );
}

const PATHWAY_SPLIT_RE = /\s*(->|=>|→|↔|⇌)\s*/;

function PathwaySpan({
  text,
  variant,
  depth,
  textbookImages,
  onOpenTextbookImage,
}: {
  text: string;
  variant: MessageVariant;
  depth: number;
  textbookImages?: Map<string, TextbookImageEntry>;
  onOpenTextbookImage?: (entry: TextbookImageEntry) => void;
}) {
  const parts = useMemo(() => text.split(PATHWAY_SPLIT_RE), [text]);
  const isChain = parts.length >= 3;

  if (!isChain) {
    return (
      <span className="rich-concept-chip px-1.5 py-0.5 mx-0.5 rounded-md font-medium bg-indigo-50/90 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-200 border border-indigo-200/90 dark:border-indigo-800/70 shadow-2xs">
        <RichInlineText
          text={text}
          variant={variant}
          depth={depth + 1}
          textbookImages={textbookImages}
          onOpenTextbookImage={onOpenTextbookImage}
        />
      </span>
    );
  }

  const baseDir = detectBaseDirection(text);
  const steps: Array<{ label: string; connectorAfter?: string }> = [];
  for (let i = 0; i < parts.length; i += 2) {
    const label = (parts[i] ?? '').trim();
    const connectorAfter = parts[i + 1];
    if (label) {
      steps.push({ label, connectorAfter });
    }
  }

  return (
    <span
      dir={baseDir}
      className="inline-flex flex-wrap items-center gap-1 mx-0.5 px-1.5 py-0.5 rounded-lg bg-gradient-to-r from-indigo-50/85 via-sky-50/75 to-indigo-50/85 dark:from-indigo-950/55 dark:via-sky-950/45 dark:to-indigo-950/55 border border-indigo-200/80 dark:border-indigo-800/70 align-baseline"
    >
      {steps.map((step, sIdx) => {
        const isBidirectional = step.connectorAfter === '↔' || step.connectorAfter === '⇌';
        return (
          <span
            key={sIdx}
            style={{ '--stagger-idx': sIdx } as CSSProperties}
            className="rich-block-enter inline-flex items-center gap-1"
          >
            <span className="px-1.5 py-0.5 rounded-md bg-white/90 dark:bg-slate-900/90 border border-indigo-200/70 dark:border-indigo-800/60 text-[0.92em] font-medium text-slate-900 dark:text-slate-100 shadow-2xs">
              <RichInlineText
                text={step.label}
                variant={variant}
                depth={depth + 1}
                textbookImages={textbookImages}
                onOpenTextbookImage={onOpenTextbookImage}
              />
            </span>
            {sIdx < steps.length - 1 && step.connectorAfter ? (
              isBidirectional ? (
                <ArrowLeftRight
                  aria-hidden="true"
                  className="rich-flow-arrow w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400 shrink-0"
                />
              ) : (
                <ArrowRight
                  aria-hidden="true"
                  className={`rich-flow-arrow w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0 ${
                    baseDir === 'rtl' ? 'rotate-180' : ''
                  }`}
                />
              )
            ) : null}
          </span>
        );
      })}
    </span>
  );
}

const INLINE_TOKEN_RE =
  /(\$\$(?:[^$\n]|\\\$)+\$\$|\$(?!\s)(?:[^$\n]|\\\$)+?(?<!\s)\$|\\\((?:[^)\n]|\\\))+?\\\)|\[\[\s*[Ii][Mm][Gg][-_\s]?\d+\s*\]\]|`[^`\n]+`|==[^=\n]+==|!![^!\n]+!!|\+\+[^+\n]+\+\+|@@[^@\n]+@@|\^\^(?!\s)[^\^\n]+?(?<!\s)\^\^|%%(?!\s)(?:[^%\n]|%(?!%))*?(?<!\s)%%|~~[^~\n]+~~|__[^_\n]+__|\*\*[^\s*](?:[^\n]*?[^\s*])?\*\*|\*[^\s*](?:[^*\n]*?[^\s*])?\*)/;

const TEXTBOOK_CHIP_RE = /^\[\[\s*IMG[-_\s]?(\d+)\s*\]\]$/i;

export function RichInlineText({
  text,
  variant = 'assistant',
  depth = 0,
  textbookImages,
  onOpenTextbookImage,
}: {
  text: string;
  variant?: MessageVariant;
  depth?: number;
  textbookImages?: Map<string, TextbookImageEntry>;
  onOpenTextbookImage?: (entry: TextbookImageEntry) => void;
}) {
  if (!text) return null;
  if (depth > 4) return <>{text}</>;

  const nodes: ReactNode[] = [];
  let remaining = text;
  let keyCounter = 0;

  while (remaining.length > 0) {
    const match = INLINE_TOKEN_RE.exec(remaining);
    if (!match || match.index === undefined) {
      nodes.push(remaining);
      break;
    }

    if (match.index > 0) {
      nodes.push(remaining.slice(0, match.index));
    }

    const token = match[0];
    const k = `${depth}_${keyCounter++}`;

    if (token.startsWith('$$') && token.endsWith('$$') && token.length > 4) {
      nodes.push(<MathSpan key={k} expr={token.slice(2, -2)} variant={variant} />);
    } else if (token.startsWith('$') && token.endsWith('$') && token.length > 2) {
      nodes.push(<MathSpan key={k} expr={token.slice(1, -1)} variant={variant} />);
    } else if (token.startsWith('\\(') && token.endsWith('\\)') && token.length > 4) {
      nodes.push(<MathSpan key={k} expr={token.slice(2, -2)} variant={variant} />);
    } else if (TEXTBOOK_CHIP_RE.test(token)) {
      const numMatch = TEXTBOOK_CHIP_RE.exec(token);
      const code = numMatch ? `IMG-${Number(numMatch[1])}` : token;
      const entry = textbookImages?.get(code);
      if (entry && onOpenTextbookImage) {
        nodes.push(
          <button
            key={k}
            type="button"
            dir="ltr"
            onClick={(e) => {
              e.stopPropagation();
              onOpenTextbookImage(entry);
            }}
            title={`View ${code}${entry.caption ? `: ${entry.caption}` : ''}`}
            className="rich-concept-chip px-1.5 py-0.5 mx-0.5 rounded font-mono text-[0.82em] font-semibold align-baseline transition-colors cursor-pointer bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/70 dark:hover:bg-sky-900/70 text-sky-700 dark:text-sky-300 border border-sky-200/90 dark:border-sky-800/80"
          >
            <ImageIcon className="w-3 h-3 shrink-0" />
            <span>{code}</span>
          </button>
        );
      } else {
        nodes.push(
          <span
            key={k}
            dir="ltr"
            className="inline-block px-1 py-0.5 mx-0.5 rounded font-mono text-[0.82em] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
          >
            {code}
          </span>
        );
      }
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      const inner = token.slice(1, -1);
      if (/^(==[^=\n]+==|!![^!\n]+!!|\+\+[^+\n]+\+\+|@@[^@\n]+@@|\^\^[^\^\n]+\^\^|%%[^%\n]+%%)$/.test(inner)) {
        nodes.push(
          <RichInlineText
            key={k}
            text={inner}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        );
      } else {
        nodes.push(
          <code
            key={k}
            dir="ltr"
            className="inline-block px-1.5 py-0.5 rounded font-mono text-[0.85em] bg-slate-100 dark:bg-slate-800/90 text-sky-700 dark:text-sky-300 border border-slate-200/80 dark:border-slate-700"
          >
            {inner}
          </code>
        );
      }
    } else if (token.startsWith('==') && token.endsWith('==') && token.length > 4) {
      nodes.push(
        <mark
          key={k}
          className="rich-ink-mark px-1.5 py-0.5 rounded font-medium bg-gradient-to-r from-amber-200/85 via-amber-100/90 to-amber-200/80 dark:from-amber-500/30 dark:via-amber-500/20 dark:to-amber-400/30 text-slate-900 dark:text-amber-100 border-b border-amber-400/70 dark:border-amber-400/50"
        >
          <RichInlineText
            text={token.slice(2, -2)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </mark>
      );
    } else if (token.startsWith('!!') && token.endsWith('!!') && token.length > 4) {
      nodes.push(
        <span
          key={k}
          className="rich-pitfall-chip inline-block px-1.5 py-0.5 rounded-md font-medium bg-rose-100/90 dark:bg-rose-950/75 text-rose-800 dark:text-rose-200 border border-rose-300/85 dark:border-rose-800/80 underline decoration-wavy decoration-rose-400/80 underline-offset-3"
        >
          <RichInlineText
            text={token.slice(2, -2)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </span>
      );
    } else if (token.startsWith('++') && token.endsWith('++') && token.length > 4) {
      nodes.push(
        <span
          key={k}
          className="rich-ink-mark px-1.5 py-0.5 rounded-md font-medium bg-gradient-to-r from-emerald-100/90 via-teal-50/90 to-emerald-100/90 dark:from-emerald-950/75 dark:via-teal-950/60 dark:to-emerald-950/75 text-emerald-900 dark:text-emerald-100 border border-emerald-300/80 dark:border-emerald-700/70"
        >
          <RichInlineText
            text={token.slice(2, -2)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </span>
      );
    } else if (token.startsWith('@@') && token.endsWith('@@') && token.length > 4) {
      nodes.push(
        <span
          key={k}
          className="rich-concept-chip px-1.5 py-0.5 mx-0.5 rounded-md font-medium bg-sky-100/85 dark:bg-sky-950/70 text-sky-900 dark:text-sky-100 border border-sky-300/80 dark:border-sky-700/75 shadow-2xs"
        >
          <RichInlineText
            text={token.slice(2, -2)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </span>
      );
    } else if (token.startsWith('^^') && token.endsWith('^^') && token.length > 4) {
      nodes.push(
        <PathwaySpan
          key={k}
          text={token.slice(2, -2)}
          variant={variant}
          depth={depth}
          textbookImages={textbookImages}
          onOpenTextbookImage={onOpenTextbookImage}
        />
      );
    } else if (token.startsWith('%%') && token.endsWith('%%') && token.length > 4) {
      nodes.push(
        <ClozeSpan
          key={k}
          text={token.slice(2, -2)}
          variant={variant}
          depth={depth}
          textbookImages={textbookImages}
          onOpenTextbookImage={onOpenTextbookImage}
        />
      );
    } else if (token.startsWith('~~') && token.endsWith('~~') && token.length > 4) {
      nodes.push(
        <del key={k} className="line-through opacity-70 decoration-rose-500/80">
          <RichInlineText
            text={token.slice(2, -2)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </del>
      );
    } else if (token.startsWith('__') && token.endsWith('__') && token.length > 4) {
      nodes.push(
        <span
          key={k}
          className="underline decoration-2 underline-offset-4 decoration-sky-500/75"
        >
          <RichInlineText
            text={token.slice(2, -2)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </span>
      );
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push(
        <strong key={k} className="font-semibold text-slate-950 dark:text-white">
          <RichInlineText
            text={token.slice(2, -2)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      nodes.push(
        <em key={k} className="italic">
          <RichInlineText
            text={token.slice(1, -1)}
            variant={variant}
            depth={depth + 1}
            textbookImages={textbookImages}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        </em>
      );
    } else {
      nodes.push(token);
    }

    remaining = remaining.slice(match.index + token.length);
  }

  return <>{nodes}</>;
}

type CalloutKind = 'key' | 'tip' | 'trap' | 'example' | 'process' | 'vocab' | 'compare';

const CALLOUT_CONFIG: Record<
  CalloutKind,
  {
    title: string;
    icon: typeof Lightbulb;
    wrapperClass: string;
    iconBoxClass: string;
    titleClass: string;
    topBarClass: string;
  }
> = {
  key: {
    title: 'Key Point',
    icon: Lightbulb,
    wrapperClass:
      'border-sky-200/90 dark:border-sky-800/80 bg-gradient-to-br from-sky-50/85 via-white to-sky-50/40 dark:from-sky-950/45 dark:via-slate-900 dark:to-sky-950/20 text-slate-900 dark:text-slate-100',
    iconBoxClass:
      'bg-sky-100/90 dark:bg-sky-900/70 text-sky-600 dark:text-sky-300 border-sky-200/90 dark:border-sky-700/70',
    titleClass: 'text-sky-700 dark:text-sky-300',
    topBarClass: 'from-sky-400 via-cyan-400 to-transparent',
  },
  tip: {
    title: 'Study Tip',
    icon: Sparkles,
    wrapperClass:
      'border-emerald-200/90 dark:border-emerald-800/80 bg-gradient-to-br from-emerald-50/85 via-white to-teal-50/40 dark:from-emerald-950/45 dark:via-slate-900 dark:to-teal-950/20 text-slate-900 dark:text-slate-100',
    iconBoxClass:
      'bg-emerald-100/90 dark:bg-emerald-900/70 text-emerald-600 dark:text-emerald-300 border-emerald-200/90 dark:border-emerald-700/70',
    titleClass: 'text-emerald-700 dark:text-emerald-300',
    topBarClass: 'from-emerald-400 via-teal-400 to-transparent',
  },
  trap: {
    title: 'Watch Out',
    icon: AlertTriangle,
    wrapperClass:
      'border-rose-200/90 dark:border-rose-800/80 bg-gradient-to-br from-rose-50/85 via-white to-amber-50/35 dark:from-rose-950/45 dark:via-slate-900 dark:to-rose-950/20 text-slate-900 dark:text-slate-100',
    iconBoxClass:
      'bg-rose-100/90 dark:bg-rose-900/70 text-rose-600 dark:text-rose-300 border-rose-200/90 dark:border-rose-700/70',
    titleClass: 'text-rose-700 dark:text-rose-300',
    topBarClass: 'from-rose-400 via-amber-400 to-transparent',
  },
  example: {
    title: 'Example',
    icon: FlaskConical,
    wrapperClass:
      'border-indigo-200/90 dark:border-indigo-800/80 bg-gradient-to-br from-indigo-50/85 via-white to-sky-50/40 dark:from-indigo-950/45 dark:via-slate-900 dark:to-indigo-950/20 text-slate-900 dark:text-slate-100',
    iconBoxClass:
      'bg-indigo-100/90 dark:bg-indigo-900/70 text-indigo-600 dark:text-indigo-300 border-indigo-200/90 dark:border-indigo-700/70',
    titleClass: 'text-indigo-700 dark:text-indigo-300',
    topBarClass: 'from-indigo-400 via-sky-400 to-transparent',
  },
  vocab: {
    title: 'Terminology',
    icon: BookMarked,
    wrapperClass:
      'border-amber-200/90 dark:border-amber-800/80 bg-gradient-to-br from-amber-50/80 via-white to-orange-50/35 dark:from-amber-950/40 dark:via-slate-900 dark:to-amber-950/20 text-slate-900 dark:text-slate-100',
    iconBoxClass:
      'bg-amber-100/90 dark:bg-amber-900/70 text-amber-700 dark:text-amber-300 border-amber-200/90 dark:border-amber-700/70',
    titleClass: 'text-amber-800 dark:text-amber-300',
    topBarClass: 'from-amber-400 via-orange-300 to-transparent',
  },
  process: {
    title: 'Sequence',
    icon: ListChecks,
    wrapperClass:
      'border-cyan-200/90 dark:border-cyan-800/80 bg-gradient-to-br from-cyan-50/80 via-white to-sky-50/40 dark:from-cyan-950/40 dark:via-slate-900 dark:to-sky-950/20 text-slate-900 dark:text-slate-100',
    iconBoxClass:
      'bg-cyan-100/90 dark:bg-cyan-900/70 text-cyan-700 dark:text-cyan-300 border-cyan-200/90 dark:border-cyan-700/70',
    titleClass: 'text-cyan-700 dark:text-cyan-300',
    topBarClass: 'from-cyan-400 via-sky-400 to-transparent',
  },
  compare: {
    title: 'Comparison',
    icon: GitCompare,
    wrapperClass:
      'border-violet-200/90 dark:border-violet-800/80 bg-gradient-to-br from-violet-50/80 via-white to-sky-50/35 dark:from-violet-950/40 dark:via-slate-900 dark:to-slate-900 text-slate-900 dark:text-slate-100',
    iconBoxClass:
      'bg-violet-100/90 dark:bg-violet-900/70 text-violet-700 dark:text-violet-300 border-violet-200/90 dark:border-violet-700/70',
    titleClass: 'text-violet-700 dark:text-violet-300',
    topBarClass: 'from-violet-400 via-indigo-400 to-transparent',
  },
};

function mapCalloutTag(rawTag: string): CalloutKind {
  const upper = rawTag.toUpperCase();
  if (upper === 'TIP') return 'tip';
  if (upper === 'TRAP' || upper === 'WARNING' || upper === 'CAUTION' || upper === 'IMPORTANT') {
    return 'trap';
  }
  if (upper === 'EXAMPLE') return 'example';
  if (upper === 'PROCESS' || upper === 'STEPS' || upper === 'FLOW') return 'process';
  if (upper === 'VOCAB' || upper === 'TERM' || upper === 'ETYMOLOGY' || upper === 'WORDS') {
    return 'vocab';
  }
  if (upper === 'COMPARE' || upper === 'VS' || upper === 'CONTRAST') return 'compare';
  return 'key';
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return (
    /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed) ||
    /^\|(\s*:?-{3,}:?\s*\|)+$/.test(trimmed)
  );
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function TextbookFigureCard({
  entry,
  onOpen,
}: {
  entry: TextbookImageEntry;
  onOpen?: (entry: TextbookImageEntry) => void;
}) {
  if (!entry.image.dataUrl) return null;

  return (
    <figure className="rich-block-enter my-2.5 max-w-2xl rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/80 dark:bg-slate-950/60 p-2.5 shadow-xs">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onOpen?.(entry);
        }}
        aria-label={`Zoom textbook figure ${entry.code}`}
        className="block w-full overflow-hidden rounded-lg bg-white dark:bg-slate-950 focus-visible:outline-2 focus-visible:outline-sky-500 cursor-zoom-in"
      >
        <img
          src={entry.image.dataUrl}
          alt={entry.caption || entry.code}
          referrerPolicy="no-referrer"
          className="mx-auto max-h-96 w-auto object-contain transition-transform duration-200 hover:scale-[1.01]"
        />
      </button>
      <figcaption
        dir="auto"
        className="bidi-plaintext mt-2 flex flex-wrap items-center justify-center gap-1.5 text-xs text-slate-600 dark:text-slate-400"
      >
        <span
          dir="ltr"
          className="font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded bg-sky-100/80 dark:bg-sky-950/80 text-sky-700 dark:text-sky-300 border border-sky-200/80 dark:border-sky-800/80"
        >
          {entry.code}
        </span>
        {entry.pageNumber && entry.pageNumber > 0 ? (
          <span className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
            Page {entry.pageNumber} ·
          </span>
        ) : null}
        <span>{entry.caption}</span>
      </figcaption>
    </figure>
  );
}

function RichTextBlock({
  content,
  variant = 'assistant',
  textbookImages,
  priorShown,
  onOpenTextbookImage,
}: {
  content: string;
  variant?: MessageVariant;
  textbookImages?: Map<string, TextbookImageEntry>;
  priorShown?: Set<string>;
  onOpenTextbookImage?: (entry: TextbookImageEntry) => void;
}) {
  const localShown = new Set(priorShown);
  const takeFirstTimeEntries = (text: string): TextbookImageEntry[] => {
    if (variant !== 'assistant' || !textbookImages || textbookImages.size === 0) {
      return [];
    }
    const entries: TextbookImageEntry[] = [];
    for (const code of extractTextbookImageCodes(text)) {
      const entry = textbookImages.get(code);
      if (entry && !localShown.has(code)) {
        localShown.add(code);
        entries.push(entry);
      }
    }
    return entries;
  };

  const lines = content.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Blank line
    if (!trimmed) {
      i++;
      continue;
    }

    // Display math block $$...$$ or \[...\]
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const isBracket = trimmed.startsWith('\\[');
      const closeDelim = isBracket ? '\\]' : '$$';
      const openLen = 2;

      if (trimmed.length > 4 && trimmed.endsWith(closeDelim)) {
        blocks.push(
          <MathSpan
            key={`dm_${i}`}
            expr={trimmed.slice(openLen, -2)}
            displayMode
            variant={variant}
          />
        );
        i++;
        continue;
      }

      const mathLines: string[] = [trimmed.slice(openLen)];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const nextLine = lines[j];
        const closeIdx = nextLine.indexOf(closeDelim);
        if (closeIdx !== -1) {
          mathLines.push(nextLine.slice(0, closeIdx));
          closed = true;
          j++;
          break;
        }
        mathLines.push(nextLine);
        j++;
      }

      if (closed) {
        blocks.push(
          <MathSpan
            key={`dm_${i}`}
            expr={mathLines.join('\n')}
            displayMode
            variant={variant}
          />
        );
        i = j;
        continue;
      }
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push(
        <div
          key={`hr_${i}`}
          className="my-3 h-px w-full bg-gradient-to-r from-transparent via-slate-300/80 to-transparent dark:via-slate-700/80"
        />
      );
      i++;
      continue;
    }

    // Headings (#, ##, ###, ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const headingDir = detectBaseDirection(text);

      if (level === 1) {
        blocks.push(
          <div key={`h_${i}`} dir={headingDir} className="rich-block-enter pt-1.5 pb-1 space-y-1.5">
            <h1 className="bidi-plaintext font-display text-xl font-bold tracking-tight text-slate-950 dark:text-white text-balance">
              <RichInlineText
                text={text}
                variant={variant}
                textbookImages={textbookImages}
                onOpenTextbookImage={onOpenTextbookImage}
              />
            </h1>
            <div
              className={`rich-heading-bar h-[2px] w-28 rounded-full bg-gradient-to-r from-sky-500 via-indigo-500 to-transparent ${
                headingDir === 'rtl' ? 'bg-gradient-to-l' : ''
              }`}
            />
          </div>
        );
      } else if (level === 2) {
        blocks.push(
          <div key={`h_${i}`} dir={headingDir} className="rich-block-enter pt-1.5 pb-1 space-y-1.5">
            <h2 className="bidi-plaintext font-display text-[17px] font-bold tracking-tight text-slate-900 dark:text-slate-50 text-balance">
              <RichInlineText
                text={text}
                variant={variant}
                textbookImages={textbookImages}
                onOpenTextbookImage={onOpenTextbookImage}
              />
            </h2>
            <div
              className={`rich-heading-bar h-px w-full bg-gradient-to-r from-sky-400/75 via-slate-200 to-transparent dark:via-slate-800 ${
                headingDir === 'rtl' ? 'bg-gradient-to-l' : ''
              }`}
            />
          </div>
        );
      } else if (level === 3) {
        blocks.push(
          <h3
            key={`h_${i}`}
            dir={headingDir}
            className="rich-block-enter flex items-center gap-2 pt-0.5 font-display text-[15px] font-semibold text-slate-900 dark:text-slate-100 text-balance"
          >
            <span
              aria-hidden="true"
              className="w-1.5 h-1.5 rounded-[1.5px] rotate-45 bg-sky-500 dark:bg-sky-400 shrink-0"
            />
            <span className="bidi-plaintext flex-1 min-w-0">
              <RichInlineText
                text={text}
                variant={variant}
                textbookImages={textbookImages}
                onOpenTextbookImage={onOpenTextbookImage}
              />
            </span>
          </h3>
        );
      } else {
        blocks.push(
          <h4
            key={`h_${i}`}
            dir={headingDir}
            className="rich-block-enter bidi-plaintext font-display text-sm font-semibold text-slate-700 dark:text-slate-200"
          >
            <RichInlineText
              text={text}
              variant={variant}
              textbookImages={textbookImages}
              onOpenTextbookImage={onOpenTextbookImage}
            />
          </h4>
        );
      }
      i++;
      continue;
    }

    // Markdown table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
        rows.push(splitTableRow(lines[j]));
        j++;
      }
      const tableDir = detectBaseDirection(headers.join(' '));
      blocks.push(
        <div
          key={`tbl_${i}`}
          dir={tableDir}
          className="rich-block-enter my-2 overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-950/50 shadow-2xs"
        >
          <table className="w-full border-collapse text-xs sm:text-[13px] tabular-nums">
            <thead>
              <tr className="bg-gradient-to-r from-slate-100/95 via-sky-50/60 to-slate-100/95 dark:from-slate-800/90 dark:via-sky-950/35 dark:to-slate-800/90 border-b border-slate-200 dark:border-slate-700">
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    dir="auto"
                    className="bidi-plaintext px-3.5 py-2.5 font-semibold text-start text-slate-900 dark:text-slate-100"
                  >
                    <RichInlineText
                      text={h}
                      variant={variant}
                      textbookImages={textbookImages}
                      onOpenTextbookImage={onOpenTextbookImage}
                    />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/75 dark:divide-slate-800/80">
              {rows.map((row, rIdx) => (
                <tr
                  key={rIdx}
                  className="transition-colors hover:bg-sky-50/45 dark:hover:bg-sky-950/25"
                >
                  {headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      dir="auto"
                      className="bidi-plaintext px-3.5 py-2 align-top text-start text-slate-700 dark:text-slate-300"
                    >
                      <RichInlineText
                        text={row[cIdx] ?? ''}
                        variant={variant}
                        textbookImages={textbookImages}
                        onOpenTextbookImage={onOpenTextbookImage}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      i = j;
      continue;
    }

    // Blockquote or Kinetic Study Callout (> [!KEY], [!TIP], [!TRAP], [!EXAMPLE], [!PROCESS], [!VOCAB], [!COMPARE])
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      let j = i;
      while (j < lines.length && lines[j].trim().startsWith('>')) {
        quoteLines.push(lines[j].trim().replace(/^>\s?/, ''));
        j++;
      }

      const first = quoteLines[0] || '';
      const calloutMatch = first.match(
        /^\[!(KEY|NOTE|TIP|TRAP|WARNING|CAUTION|IMPORTANT|EXAMPLE|PROCESS|STEPS|FLOW|VOCAB|TERM|ETYMOLOGY|WORDS|COMPARE|VS|CONTRAST)\]\s*(.*)$/i
      );

      if (calloutMatch && variant === 'assistant') {
        const kind = mapCalloutTag(calloutMatch[1]);
        const cfg = CALLOUT_CONFIG[kind];
        const Icon = cfg.icon;
        const bodyLines = [calloutMatch[2], ...quoteLines.slice(1)].filter(
          (l, idx) => idx > 0 || l.trim().length > 0
        );
        const calloutDir = detectBaseDirection(bodyLines.join(' '));
        const calloutEntries = takeFirstTimeEntries(bodyLines.join('\n'));
        const nonEmptyLines = bodyLines.filter((l) => l.trim().length > 0);

        const renderCalloutBody = () => {
          if (kind === 'process' && nonEmptyLines.length > 0) {
            const steps = nonEmptyLines.map((rawLine) => {
              const stripped = rawLine
                .trim()
                .replace(/^(?:[-*•]|[0-9۰-۹٠-٩]+[.)])\s+/, '');
              return stripped;
            });
            return (
              <div className="relative space-y-2.5 pt-1">
                {steps.map((stepText, sIdx) => (
                  <div
                    key={sIdx}
                    style={{ '--stagger-idx': sIdx } as CSSProperties}
                    className="rich-block-enter relative flex items-start gap-2.5"
                  >
                    <div className="relative flex flex-col items-center shrink-0">
                      <span className="w-5 h-5 rounded-full bg-white dark:bg-slate-900 border border-cyan-400/80 dark:border-cyan-600/80 text-[11px] font-semibold tabular-nums text-cyan-700 dark:text-cyan-300 inline-flex items-center justify-center shadow-2xs z-10">
                        {sIdx + 1}
                      </span>
                      {sIdx < steps.length - 1 ? (
                        <span
                          aria-hidden="true"
                          className="w-px h-4 bg-gradient-to-b from-cyan-400/70 to-transparent mt-0.5"
                        />
                      ) : null}
                    </div>
                    <p dir="auto" className="bidi-plaintext text-sm leading-relaxed flex-1 min-w-0">
                      <RichInlineText
                        text={stepText}
                        variant={variant}
                        textbookImages={textbookImages}
                        onOpenTextbookImage={onOpenTextbookImage}
                      />
                    </p>
                  </div>
                ))}
              </div>
            );
          }

          if (kind === 'compare' && nonEmptyLines.some((l) => l.includes('||'))) {
            const pairs = nonEmptyLines.map((l) => {
              const clean = l.trim().replace(/^[-*•]\s+/, '');
              const splitIdx = clean.indexOf('||');
              if (splitIdx === -1) return { left: clean, right: '' };
              return {
                left: clean.slice(0, splitIdx).trim(),
                right: clean.slice(splitIdx + 2).trim(),
              };
            });
            return (
              <div className="space-y-2 pt-0.5">
                {pairs.map((pair, pIdx) => (
                  <div
                    key={pIdx}
                    style={{ '--stagger-idx': pIdx } as CSSProperties}
                    className="rich-block-enter grid grid-cols-1 sm:grid-cols-2 gap-2"
                  >
                    <div
                      dir="auto"
                      className="bidi-plaintext rounded-lg border border-violet-200/75 dark:border-violet-800/60 bg-white/80 dark:bg-slate-900/70 px-3 py-2 text-xs sm:text-sm leading-relaxed"
                    >
                      <RichInlineText
                        text={pair.left}
                        variant={variant}
                        textbookImages={textbookImages}
                        onOpenTextbookImage={onOpenTextbookImage}
                      />
                    </div>
                    {pair.right ? (
                      <div
                        dir="auto"
                        className="bidi-plaintext rounded-lg border border-sky-200/75 dark:border-sky-800/60 bg-white/80 dark:bg-slate-900/70 px-3 py-2 text-xs sm:text-sm leading-relaxed"
                      >
                        <RichInlineText
                          text={pair.right}
                          variant={variant}
                          textbookImages={textbookImages}
                          onOpenTextbookImage={onOpenTextbookImage}
                        />
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            );
          }

          return (
            <div className="space-y-1.5 text-sm leading-relaxed">
              {bodyLines.map((bLine, bIdx) => (
                <p
                  key={bIdx}
                  dir="auto"
                  style={{ '--stagger-idx': bIdx } as CSSProperties}
                  className="rich-block-enter bidi-plaintext"
                >
                  <RichInlineText
                    text={bLine}
                    variant={variant}
                    textbookImages={textbookImages}
                    onOpenTextbookImage={onOpenTextbookImage}
                  />
                </p>
              ))}
            </div>
          );
        };

        blocks.push(
          <div
            key={`call_${i}`}
            dir={calloutDir}
            className={`rich-block-enter rich-callout-card relative overflow-hidden my-2 rounded-xl border px-4 py-3 space-y-2 shadow-2xs ${cfg.wrapperClass}`}
          >
            <div
              aria-hidden="true"
              className={`absolute top-0 inset-x-0 h-[2px] bg-gradient-to-r ${cfg.topBarClass} ${
                calloutDir === 'rtl' ? 'bg-gradient-to-l' : ''
              }`}
            />
            <div className={`flex items-center gap-2 text-xs font-semibold ${cfg.titleClass}`}>
              <span
                className={`w-6 h-6 rounded-lg border inline-flex items-center justify-center shrink-0 ${cfg.iconBoxClass}`}
              >
                <Icon className="w-3.5 h-3.5" />
              </span>
              <span>{cfg.title}</span>
            </div>
            {renderCalloutBody()}
            {calloutEntries.map((entry) => (
              <TextbookFigureCard
                key={`call_fig_${i}_${entry.code}`}
                entry={entry}
                onOpen={onOpenTextbookImage}
              />
            ))}
          </div>
        );
      } else {
        const quoteDir = detectBaseDirection(quoteLines.join(' '));
        const quoteEntries = takeFirstTimeEntries(quoteLines.join('\n'));
        blocks.push(
          <blockquote
            key={`q_${i}`}
            dir={quoteDir}
            className="rich-block-enter my-2 rounded-xl border border-slate-200/90 dark:border-slate-700/80 bg-slate-50/75 dark:bg-slate-900/50 px-4 py-3 space-y-1.5 text-slate-700 dark:text-slate-300"
          >
            <div className="flex items-start gap-2.5">
              <Quote
                aria-hidden="true"
                className="w-3.5 h-3.5 mt-1 text-sky-500/80 dark:text-sky-400/80 shrink-0"
              />
              <div className="flex-1 min-w-0 space-y-1">
                {quoteLines.map((qLine, qIdx) => (
                  <p key={qIdx} dir="auto" className="bidi-plaintext">
                    <RichInlineText
                      text={qLine}
                      variant={variant}
                      textbookImages={textbookImages}
                      onOpenTextbookImage={onOpenTextbookImage}
                    />
                  </p>
                ))}
              </div>
            </div>
            {quoteEntries.map((entry) => (
              <TextbookFigureCard
                key={`q_fig_${i}_${entry.code}`}
                entry={entry}
                onOpen={onOpenTextbookImage}
              />
            ))}
          </blockquote>
        );
      }
      i = j;
      continue;
    }

    // Unordered list (- item or * item or • item)
    const ulMatch = line.match(/^\s*[-*•]\s+(.+)$/);
    if (ulMatch) {
      const items: string[] = [];
      let j = i;
      while (j < lines.length) {
        const m = lines[j].match(/^\s*[-*•]\s+(.+)$/);
        if (!m) break;
        items.push(m[1]);
        j++;
      }
      const listDir = detectBaseDirection(items[0] || '');
      blocks.push(
        <ul key={`ul_${i}`} dir={listDir} className="space-y-1.5 py-0.5">
          {items.map((item, idx) => {
            const itemEntries = takeFirstTimeEntries(item);
            return (
              <li
                key={idx}
                style={{ '--stagger-idx': idx } as CSSProperties}
                className="rich-block-enter flex items-start gap-2.5 rounded-md px-1.5 py-0.5 -mx-1.5 transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/35"
              >
                <span
                  aria-hidden="true"
                  className="w-1.5 h-1.5 rounded-[1.5px] rotate-45 bg-sky-500/85 dark:bg-sky-400/85 mt-[0.58em] shrink-0"
                />
                <div dir="auto" className="bidi-plaintext flex-1 min-w-0">
                  <RichInlineText
                    text={item}
                    variant={variant}
                    textbookImages={textbookImages}
                    onOpenTextbookImage={onOpenTextbookImage}
                  />
                  {itemEntries.map((entry) => (
                    <TextbookFigureCard
                      key={`ul_fig_${i}_${idx}_${entry.code}`}
                      entry={entry}
                      onOpen={onOpenTextbookImage}
                    />
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      );
      i = j;
      continue;
    }

    // Ordered list (1. item or ۱) item)
    const olMatch = line.match(/^\s*([0-9۰-۹٠-٩]+)[.)]\s+(.+)$/);
    if (olMatch) {
      const items: Array<{ marker: string; text: string }> = [];
      let j = i;
      while (j < lines.length) {
        const m = lines[j].match(/^\s*([0-9۰-۹٠-٩]+)[.)]\s+(.+)$/);
        if (!m) break;
        items.push({ marker: m[1], text: m[2] });
        j++;
      }
      const listDir = detectBaseDirection(items[0]?.text || '');
      blocks.push(
        <ol key={`ol_${i}`} dir={listDir} className="space-y-2 py-0.5">
          {items.map((item, idx) => {
            const itemEntries = takeFirstTimeEntries(item.text);
            return (
              <li
                key={idx}
                style={{ '--stagger-idx': idx } as CSSProperties}
                className="rich-block-enter flex items-start gap-2.5 rounded-md px-1.5 py-0.5 -mx-1.5 transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/35"
              >
                <span className="shrink-0 min-w-[1.45rem] h-[1.45rem] px-1 mt-0.5 rounded-md bg-sky-50 dark:bg-sky-950/60 border border-sky-200/85 dark:border-sky-800/75 text-xs font-semibold tabular-nums text-sky-700 dark:text-sky-300 inline-flex items-center justify-center">
                  {item.marker}
                </span>
                <div dir="auto" className="bidi-plaintext flex-1 min-w-0">
                  <RichInlineText
                    text={item.text}
                    variant={variant}
                    textbookImages={textbookImages}
                    onOpenTextbookImage={onOpenTextbookImage}
                  />
                  {itemEntries.map((entry) => (
                    <TextbookFigureCard
                      key={`ol_fig_${i}_${idx}_${entry.code}`}
                      entry={entry}
                      onOpen={onOpenTextbookImage}
                    />
                  ))}
                </div>
              </li>
            );
          })}
        </ol>
      );
      i = j;
      continue;
    }

    // Standalone textbook image marker line(s), e.g. "[[IMG-1]]"
    const standaloneCodes = extractTextbookImageCodes(trimmed);
    const hasOnlyImageTags =
      standaloneCodes.length > 0 &&
      trimmed.replace(/\[\[\s*IMG[-_\s]?\d+\s*\]\]/gi, '').trim() === '';
    if (hasOnlyImageTags) {
      const shownInlineEntries = takeFirstTimeEntries(trimmed);
      for (const entry of shownInlineEntries) {
        blocks.push(
          <TextbookFigureCard
            key={`fig_${i}_${entry.code}`}
            entry={entry}
            onOpen={onOpenTextbookImage}
          />
        );
      }

      const shownNowCodes = new Set(shownInlineEntries.map((e) => e.code));
      const repeatOrUnknownCodes = standaloneCodes.filter((c) => !shownNowCodes.has(c));
      if (repeatOrUnknownCodes.length > 0) {
        blocks.push(
          <div
            key={`fig_ref_${i}`}
            className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
          >
            {repeatOrUnknownCodes.map((code) => {
              const entry = textbookImages?.get(code);
              if (entry && onOpenTextbookImage) {
                return (
                  <button
                    key={code}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenTextbookImage(entry);
                    }}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 text-sky-700 dark:text-sky-300 font-mono text-xs font-medium hover:bg-sky-50 dark:hover:bg-sky-950/60 cursor-pointer"
                  >
                    <ImageIcon className="w-3.5 h-3.5" />
                    <span>{code}</span>
                    {variant === 'assistant' ? (
                      <span className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                        (shown above)
                      </span>
                    ) : null}
                  </button>
                );
              }
              return (
                <span key={code} className="font-mono text-xs text-slate-500">
                  {code}
                </span>
              );
            })}
          </div>
        );
      }

      i++;
      continue;
    }

    // Regular paragraph line (may also reference [[IMG-N]] inline)
    const inlineEntries = takeFirstTimeEntries(line);
    blocks.push(
      <p key={`p_${i}`} dir="auto" className="rich-block-enter bidi-plaintext whitespace-pre-wrap">
        <RichInlineText
          text={line}
          variant={variant}
          textbookImages={textbookImages}
          onOpenTextbookImage={onOpenTextbookImage}
        />
      </p>
    );
    for (const entry of inlineEntries) {
      blocks.push(
        <TextbookFigureCard
          key={`p_fig_${i}_${entry.code}`}
          entry={entry}
          onOpen={onOpenTextbookImage}
        />
      );
    }
    i++;
  }

  return <div className="space-y-2">{blocks}</div>;
}

export function RichMessage({
  content,
  variant = 'assistant',
  textbookImages,
  alreadyShownImageCodes,
  onOpenTextbookImage,
}: {
  content: string;
  variant?: MessageVariant;
  textbookImages?: Map<string, TextbookImageEntry>;
  alreadyShownImageCodes?: Set<string>;
  onOpenTextbookImage?: (entry: TextbookImageEntry) => void;
}) {
  const segments = useMemo(() => parseMessageSegments(content), [content]);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const segmentPriorShown = useMemo(() => {
    const running = new Set(alreadyShownImageCodes ?? []);
    return segments.map((seg) => {
      const snapshot = new Set(running);
      if (variant === 'assistant' && seg.type === 'text' && textbookImages) {
        for (const code of extractTextbookImageCodes(seg.content)) {
          if (textbookImages.has(code)) {
            running.add(code);
          }
        }
      }
      return snapshot;
    });
  }, [segments, alreadyShownImageCodes, variant, textbookImages]);

  return (
    <div className="space-y-3 text-[15px] leading-relaxed break-words">
      {segments.map((seg, idx) => {
        if (seg.type === 'code') {
          return (
            <div
              key={idx}
              dir="ltr"
              className="rich-block-enter text-left rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-900 dark:bg-slate-950 text-slate-100 overflow-hidden shadow-2xs"
            >
              <div className="px-3 py-1.5 border-b border-slate-800 flex items-center justify-between text-xs text-slate-400">
                <span className="font-mono">{seg.language || 'code'}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    navigator.clipboard?.writeText(seg.content);
                    setCopiedIdx(idx);
                    setTimeout(() => setCopiedIdx(null), 1400);
                  }}
                  aria-label="Copy code block"
                  className="inline-flex items-center gap-1 hover:text-slate-200 transition-colors"
                >
                  {copiedIdx === idx ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedIdx === idx ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <pre className="p-3 overflow-x-auto text-xs leading-relaxed font-mono">
                <code>{seg.content}</code>
              </pre>
            </div>
          );
        }

        return (
          <RichTextBlock
            key={idx}
            content={seg.content}
            variant={variant}
            textbookImages={textbookImages}
            priorShown={segmentPriorShown[idx]}
            onOpenTextbookImage={onOpenTextbookImage}
          />
        );
      })}
    </div>
  );
}
