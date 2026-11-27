import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  ImagePlus,
  Loader2,
  Merge,
  Scissors,
  Trash2,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import type {
  ChatAttachment,
  TextbookConvertedBlock,
  TextbookData,
  TextbookFigure,
} from '../types/talk';
import { talkApi } from '../api/talkClient';
import {
  cropNormalizedRegion,
  mergeContinuousTextbookBlocks,
  preparePageImageDataUrl,
  sortImageFilesNaturally,
} from '../utils/imageCrop';
import {
  findInitialLineTargetIndex,
  measureDragBaseLineTargets,
} from '../utils/lineMetrics';
import {
  getNextTextbookImageCode,
  normalizeTextbookFigureCodes,
} from '../utils/textbookImages';
import {
  appendDroppedTextToTextbook,
  applyLineDraggedFigurePlacement,
  buildDragBaseFlow,
  cleanConsistentFigureCaption,
  coalesceAdjacentTextBlocks,
  formatTextbookImageLabel,
  isGenericOrEmptyFigureCaption,
  type LineSnapTarget,
  mergeTextBlockWithNext,
  moveTextbookBlock,
  moveTextbookBlockToTail,
  normalizeBlocksToParagraphs,
  reorderTextbookBlock,
  resolveLineDragTarget,
  resolveSplitTextParts,
  splitMarkdownIntoParagraphs,
  splitTextBlockAtOffset,
} from '../utils/textbookLayout';
import { createId } from '../utils/formatters';
import { RichMessage } from './RichMessage';

const BLOCK_DRAG_MIME = 'application/x-talk-block-id';
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)$/i;
const TEXT_EXT_RE = /\.(txt|md|markdown)$/i;
const SPRING_LAYOUT = {
  type: 'spring' as const,
  stiffness: 440,
  damping: 32,
  mass: 0.85,
};

interface ActiveFigureDragState {
  blockId: string;
  figureId: string;
  src: string;
  caption: string;
  imageLabel: string;
  pageNumber: number;
  figCode?: string;
  startRect: { left: number; top: number; width: number; height: number };
  startFlowTop: number;
  startCardTopInFlow: number;
  startScrollTop: number;
  baseWidthPct: number;
  baseHeightPx: number;
  baseBlocks: TextbookConvertedBlock[];
  hadTailText: boolean;
  lineTargets: LineSnapTarget[] | null;
  targetIdx: number;
  targetAlign: 'left' | 'center' | 'right';
}

interface TextbookTabProps {
  chatId: string;
  textbook: TextbookData;
  onSaveTextbook: (chatId: string, next: TextbookData) => Promise<void>;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result) {
        resolve(reader.result);
      } else {
        reject(new Error(`Could not read ${file.name || 'image'}`));
      }
    };
    reader.onerror = () => reject(new Error(`Failed reading ${file.name || 'image'}`));
    reader.readAsDataURL(file);
  });
}

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name || '');
}

function isTextFile(file: File): boolean {
  return (
    file.type === 'text/plain' ||
    file.type === 'text/markdown' ||
    TEXT_EXT_RE.test(file.name || '')
  );
}

function buildTextbookImages(
  figures: TextbookFigure[],
  blocks: TextbookConvertedBlock[]
): ChatAttachment[] {
  const normalizedFigures = normalizeTextbookFigureCodes(figures);
  const activeFigureIds = new Set(
    blocks.filter((b) => b.type === 'figure' && b.figureId).map((b) => b.figureId!)
  );
  return normalizedFigures
    .filter((f) => activeFigureIds.has(f.id))
    .map((f) => f.image);
}

/**
 * Normalizes any existing TextbookData (including legacy separate `body` + `images` fields)
 * into a single ordered sequence of blocks + figures, separating any trailing user-authored
 * text block so the bottom composer stays seamlessly editable.
 */
function hydrateUnifiedTextbook(textbook: TextbookData): {
  committedBlocks: TextbookConvertedBlock[];
  tailText: string;
  tailBlockId: string;
  figures: TextbookFigure[];
  sourcePageCount: number;
} {
  let blocks: TextbookConvertedBlock[] = [...(textbook.convertedBlocks ?? [])];
  let figures: TextbookFigure[] = normalizeTextbookFigureCodes(textbook.convertedFigures ?? []);

  // Migrate legacy Box 1 text if present
  if (textbook.body && textbook.body.trim()) {
    const bodyTrimmed = textbook.body.trim();
    const alreadyPresent = blocks.some(
      (b) => b.type === 'text' && (b.content || '').trim() === bodyTrimmed
    );
    if (!alreadyPresent) {
      blocks = [
        {
          id: createId('tbb'),
          type: 'text',
          pageNumber: 0,
          content: textbook.body,
        },
        ...blocks,
      ];
    }
  }

  // Migrate legacy unconverted images if no converted blocks/figures were stored yet
  if (blocks.length === 0 && figures.length === 0 && textbook.images?.length > 0) {
    const migratedFigures: TextbookFigure[] = [];
    const migratedBlocks: TextbookConvertedBlock[] = [];
    textbook.images
      .filter((img) => img.kind === 'image' && Boolean(img.dataUrl))
      .forEach((img) => {
        const figId = img.id || createId('tbfig');
        const code = img.textbookCode || getNextTextbookImageCode(migratedFigures);
        const caption = cleanConsistentFigureCaption(img.caption || cleanImageLabel(img.name));
        migratedFigures.push({
          id: figId,
          code,
          pageNumber: img.pageNumber ?? 0,
          caption,
          image: {
            ...img,
            id: figId,
            textbookCode: code,
            caption,
          },
        });
        migratedBlocks.push({
          id: createId('tbb'),
          type: 'figure',
          pageNumber: img.pageNumber ?? 0,
          figureId: figId,
          figureCode: code,
          caption,
          align: 'full',
          widthPct: 100,
        });
      });
    figures = normalizeTextbookFigureCodes(migratedFigures);
    blocks = migratedBlocks;
  }

  // Keep every paragraph as an independent formatted block; bottom tail stays ready for new input
  const normalizedBlocks = normalizeBlocksToParagraphs(blocks, () => createId('tbb'), true);

  return {
    committedBlocks: normalizedBlocks,
    tailText: '',
    tailBlockId: createId('tbb'),
    figures,
    sourcePageCount: textbook.sourcePageCount ?? 0,
  };
}

function cleanImageLabel(fileName: string | undefined): string {
  if (!fileName) return '';
  const withoutExt = fileName.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
  if (!withoutExt || /^(image|pasted[-\s]?image[-\s]?\d*)$/i.test(withoutExt)) {
    return '';
  }
  return withoutExt;
}

function extractTextbookContextHint(blocks: TextbookConvertedBlock[]): string {
  const prose = blocks
    .filter((b) => b.type === 'text' && b.content?.trim())
    .map((b) => b.content!.trim())
    .join('\n\n');
  if (!prose) return '';
  return prose.length > 1000 ? prose.slice(-1000) : prose;
}

function normalizeEditableText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\u200B/g, '');
}

function dataUrlToFile(dataUrl: string, fallbackName: string): File | null {
  try {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) return null;
    const header = dataUrl.slice(0, commaIdx);
    const body = dataUrl.slice(commaIdx + 1);
    const mimeMatch = header.match(/^data:([^;]+)/i);
    const mimeType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/png';
    if (!mimeType.startsWith('image/')) return null;

    let bytes: Uint8Array<ArrayBuffer>;
    if (/;base64/i.test(header)) {
      const bin = atob(body);
      bytes = new Uint8Array(new ArrayBuffer(bin.length));
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
    } else {
      const decoded = decodeURIComponent(body);
      const encoded = new TextEncoder().encode(decoded);
      bytes = new Uint8Array(new ArrayBuffer(encoded.length));
      bytes.set(encoded);
    }
    const ext = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
    return new File([bytes], `${fallbackName}.${ext}`, { type: mimeType });
  } catch {
    return null;
  }
}

function inspectClipboardImages(dt: DataTransfer | null): {
  files: File[];
  dataImageUrls: string[];
} {
  if (!dt) return { files: [], dataImageUrls: [] };
  const files: File[] = [];
  const seen = new Set<string>();
  const pushFile = (file: File | null, forceImage = false) => {
    if (!file) return;
    if (!forceImage && !isImageFile(file)) return;
    const key = `${file.name}:${file.size}:${file.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };

  for (const item of Array.from(dt.items || [])) {
    if (item.kind === 'file') {
      const itemIsImage = item.type.startsWith('image/');
      const file = item.getAsFile();
      if (file) {
        pushFile(file, itemIsImage);
      }
    }
  }
  for (const file of Array.from(dt.files || [])) {
    pushFile(file, false);
  }

  const dataImageUrls: string[] = [];
  if (files.length === 0) {
    const html = dt.getData('text/html') || '';
    const htmlMatch = html.match(/<img[^>]+src=["'](data:image\/[^"']+)["']/i);
    if (htmlMatch?.[1]) {
      dataImageUrls.push(htmlMatch[1]);
    } else {
      const plain = (dt.getData('text/plain') || '').trim();
      if (/^data:image\/[a-z0-9.+-]+;/i.test(plain)) {
        dataImageUrls.push(plain);
      }
    }
  }

  return { files, dataImageUrls };
}

function clipboardPayloadToImageFiles(dt: DataTransfer | null): File[] {
  const { files, dataImageUrls } = inspectClipboardImages(dt);
  if (files.length > 0) return files;
  return dataImageUrls
    .map((url, idx) => dataUrlToFile(url, `pasted-image-${idx + 1}`))
    .filter((f): f is File => f !== null);
}

function getEditableCaretOffset(el: HTMLElement): number | undefined {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return undefined;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer)) return undefined;
  const preRange = document.createRange();
  preRange.selectNodeContents(el);
  preRange.setEnd(range.startContainer, range.startOffset);
  return preRange.toString().length;
}

function insertPlainTextAtSelection(text: string): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

function focusEditableAtPointOrEnd(
  el: HTMLElement | null,
  point?: { x: number; y: number } | null
) {
  if (!el) return;
  el.focus();
  const sel = window.getSelection();
  if (!sel) return;

  if (point) {
    try {
      const docWithCaret = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
        caretPositionFromPoint?: (
          x: number,
          y: number
        ) => { offsetNode: Node; offset: number } | null;
      };
      let caretRange: Range | null = null;
      if (typeof docWithCaret.caretRangeFromPoint === 'function') {
        caretRange = docWithCaret.caretRangeFromPoint(point.x, point.y);
      } else if (typeof docWithCaret.caretPositionFromPoint === 'function') {
        const pos = docWithCaret.caretPositionFromPoint(point.x, point.y);
        if (pos) {
          caretRange = document.createRange();
          caretRange.setStart(pos.offsetNode, pos.offset);
          caretRange.collapse(true);
        }
      }
      if (caretRange && el.contains(caretRange.startContainer)) {
        sel.removeAllRanges();
        sel.addRange(caretRange);
        return;
      }
    } catch {
      // Fallback to end of element
    }
  }

  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

interface SeamlessEditableTextProps {
  blockId: string;
  value: string;
  placeholder?: string;
  ariaLabel: string;
  className?: string;
  onChange: (nextVal: string) => void;
  onPasteImages?: (files: File[], caretOffset?: number) => void;
  onBlur?: (nextVal: string, relatedTarget: EventTarget | null) => void;
  onBlurEmpty?: () => void;
  registerRef: (el: HTMLDivElement | null) => void;
}

function SeamlessEditableText({
  blockId,
  value,
  placeholder = '',
  ariaLabel,
  className = 'min-h-[1.6em]',
  onChange,
  onPasteImages,
  onBlur,
  onBlurEmpty,
  registerRef,
}: SeamlessEditableTextProps) {
  const innerRef = useRef<HTMLDivElement | null>(null);
  const lastEmittedRef = useRef<string>(value);
  const pendingEmittedRef = useRef<string[]>([]);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const pendingIdx = pendingEmittedRef.current.indexOf(value);
    if (pendingIdx !== -1) {
      pendingEmittedRef.current.splice(0, pendingIdx + 1);
      return;
    }
    pendingEmittedRef.current = [];
    const domText = normalizeEditableText(el.textContent ?? '');
    if (value !== domText) {
      el.textContent = value;
    }
    lastEmittedRef.current = value;
  }, [blockId, value]);

  const syncFromDom = (el: HTMLDivElement) => {
    if ((el.textContent ?? '') === '' && el.childNodes.length > 0) {
      el.textContent = '';
    }
    const nextVal = normalizeEditableText(el.textContent ?? '');
    if (nextVal !== lastEmittedRef.current) {
      lastEmittedRef.current = nextVal;
      pendingEmittedRef.current.push(nextVal);
      onChange(nextVal);
    }
    return nextVal;
  };

  const handleEditablePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const pastedImages = clipboardPayloadToImageFiles(e.clipboardData);
    if (pastedImages.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      const offset = getEditableCaretOffset(e.currentTarget);
      onPasteImages?.(pastedImages, offset);
      return;
    }
    const plain = e.clipboardData?.getData('text/plain');
    if (plain && plain.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      const normalized = plain.replace(/\r\n/g, '\n');
      if (insertPlainTextAtSelection(normalized)) {
        syncFromDom(e.currentTarget);
      }
    }
  };

  const handleEditableKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && e.currentTarget.contentEditable !== 'plaintext-only') {
      e.preventDefault();
      if (insertPlainTextAtSelection('\n')) {
        syncFromDom(e.currentTarget);
      }
    }
  };

  return (
    <div
      ref={(el) => {
        innerRef.current = el;
        registerRef(el);
      }}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label={ariaLabel}
      data-placeholder={placeholder}
      dir="auto"
      onBlur={(e) => {
        const syncedVal = syncFromDom(e.currentTarget);
        if (!syncedVal.trim()) {
          onBlurEmpty?.();
        }
        onBlur?.(syncedVal, e.relatedTarget);
      }}
      onInput={(e) => {
        syncFromDom(e.currentTarget);
      }}
      onPaste={handleEditablePaste}
      onKeyDown={handleEditableKeyDown}
      onDrop={(e) => {
        if (e.dataTransfer?.types?.includes(BLOCK_DRAG_MIME)) {
          e.preventDefault();
        }
      }}
      className={`bidi-plaintext whitespace-pre-wrap break-words text-[15px] leading-relaxed text-slate-900 dark:text-slate-100 focus:outline-none empty:before:content-[attr(data-placeholder)] empty:before:text-slate-400 dark:empty:before:text-slate-500 empty:before:pointer-events-none ${className}`}
    />
  );
}

export function TextbookTab({
  chatId,
  textbook,
  onSaveTextbook,
}: TextbookTabProps) {
  const initial = useMemo(() => hydrateUnifiedTextbook(textbook), []);

  const [committedBlocks, setCommittedBlocks] = useState<TextbookConvertedBlock[]>(
    initial.committedBlocks
  );
  const [tailText, setTailText] = useState<string>(initial.tailText);
  const [tailBlockId, setTailBlockId] = useState<string>(initial.tailBlockId);
  const [figures, setFigures] = useState<TextbookFigure[]>(initial.figures);
  const [sourcePageCount, setSourcePageCount] = useState<number>(initial.sourcePageCount);

  const [saveError, setSaveError] = useState<string | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [draggingBlockId, setDraggingBlockId] = useState<string | null>(null);
  const [dragOverBlockId, setDragOverBlockId] = useState<string | null>(null);
  const [focusBlockId, setFocusBlockId] = useState<string | null>(null);
  const [editingTextBlockId, setEditingTextBlockId] = useState<string | null>(null);
  const [selectedFigureBlockId, setSelectedFigureBlockId] = useState<string | null>(null);
  const [activeFigureDrag, setActiveFigureDrag] = useState<ActiveFigureDragState | null>(null);
  const [analyzeProgress, setAnalyzeProgress] = useState<{
    current: number;
    total: number;
    percent: number;
    stageLabel: string;
    fileName: string;
  } | null>(null);
  const [analyzeNotice, setAnalyzeNotice] = useState<string | null>(null);
  const [lightboxFigure, setLightboxFigure] = useState<{
    src: string;
    caption: string;
    label: string;
  } | null>(null);

  const sectionRef = useRef<HTMLElement | null>(null);
  const editableTextRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const tailEditableRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const flowRootRef = useRef<HTMLDivElement | null>(null);
  const tailDropZoneRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef<Record<string, HTMLElement | null>>({});
  const dragFloatingCardRef = useRef<HTMLDivElement | null>(null);
  const dragPlaceholderRef = useRef<HTMLDivElement | null>(null);
  const activeFigureDragRef = useRef<ActiveFigureDragState | null>(null);
  const lineTargetsRef = useRef<LineSnapTarget[] | null>(null);
  const restoreScrollTopRef = useRef<number | null>(null);
  const internalDragRef = useRef(false);
  const suppressFigureClickRef = useRef(false);
  const pendingFocusCoordsRef = useRef<{ x: number; y: number } | null>(null);
  const suppressTailBlurCommitRef = useRef(false);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef(false);
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const onSaveTextbookRef = useRef(onSaveTextbook);
  onSaveTextbookRef.current = onSaveTextbook;
  const lastSavedUpdatedAtRef = useRef<number>(textbook.updatedAt);

  const latestRef = useRef({
    committedBlocks: initial.committedBlocks,
    tailText: initial.tailText,
    tailBlockId: initial.tailBlockId,
    figures: initial.figures,
    sourcePageCount: initial.sourcePageCount,
  });

  useEffect(() => {
    if (textbook.updatedAt === lastSavedUpdatedAtRef.current) {
      return;
    }
    const hydrated = hydrateUnifiedTextbook(textbook);
    setCommittedBlocks(hydrated.committedBlocks);
    setTailText(hydrated.tailText);
    setTailBlockId(hydrated.tailBlockId);
    setFigures(hydrated.figures);
    setSourcePageCount(hydrated.sourcePageCount);
    setEditingTextBlockId(null);
    latestRef.current = hydrated;
    lastSavedUpdatedAtRef.current = textbook.updatedAt;
  }, [textbook]);

  useEffect(() => {
    if (!focusBlockId) return;
    setEditingTextBlockId(focusBlockId);
    const el = editableTextRefs.current[focusBlockId];
    if (el) {
      focusEditableAtPointOrEnd(el, pendingFocusCoordsRef.current);
      pendingFocusCoordsRef.current = null;
      setFocusBlockId(null);
    }
  }, [focusBlockId, committedBlocks, editingTextBlockId]);

  useLayoutEffect(() => {
    if (!editingTextBlockId) return;
    const el = editableTextRefs.current[editingTextBlockId];
    if (el && document.activeElement !== el) {
      focusEditableAtPointOrEnd(el, pendingFocusCoordsRef.current);
      pendingFocusCoordsRef.current = null;
    }
  }, [editingTextBlockId]);

  useEffect(() => {
    setSelectedFigureBlockId(null);
    setEditingTextBlockId(null);
    pendingFocusCoordsRef.current = null;
    activeFigureDragRef.current = null;
    lineTargetsRef.current = null;
    setActiveFigureDrag(null);
  }, [chatId]);

  useLayoutEffect(() => {
    if (!activeFigureDrag) {
      restoreScrollTopRef.current = null;
      return;
    }
    if (activeFigureDrag.lineTargets !== null) {
      if (restoreScrollTopRef.current !== null && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = restoreScrollTopRef.current;
        restoreScrollTopRef.current = null;
      }
      return;
    }

    const flowTop =
      flowRootRef.current?.getBoundingClientRect().top ?? activeFigureDrag.startFlowTop;
    const rawTargets = measureDragBaseLineTargets(
      activeFigureDrag.baseBlocks,
      (id) => blockRefs.current[id],
      activeFigureDrag.startCardTopInFlow + flowTop
    );
    const targets = rawTargets.map((t) => ({
      ...t,
      lineTop: t.lineTop - flowTop,
      lineBottom: t.lineBottom - flowTop,
    }));
    const initIdx = findInitialLineTargetIndex(targets, activeFigureDrag.startCardTopInFlow);
    lineTargetsRef.current = targets;
    restoreScrollTopRef.current = activeFigureDrag.startScrollTop;
    const nextDrag: ActiveFigureDragState = {
      ...activeFigureDrag,
      lineTargets: targets,
      targetIdx: initIdx,
    };
    activeFigureDragRef.current = nextDrag;
    setActiveFigureDrag(nextDrag);
  }, [activeFigureDrag]);

  useEffect(() => {
    if (!draggingBlockId) return;
    const resetDragState = () => {
      internalDragRef.current = false;
      setDraggingBlockId(null);
      setDragOverBlockId(null);
    };
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('drop', resetDragState);
    return () => {
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('drop', resetDragState);
    };
  }, [draggingBlockId]);

  useEffect(() => {
    if (!lightboxFigure) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxFigure(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxFigure]);

  const buildTextbookPayload = (snapshot: typeof latestRef.current): TextbookData => {
    const normalizedFigures = normalizeTextbookFigureCodes(snapshot.figures);
    const fullBlocks: TextbookConvertedBlock[] = snapshot.tailText.trim()
      ? [
          ...snapshot.committedBlocks,
          {
            id: snapshot.tailBlockId,
            type: 'text',
            pageNumber: 0,
            content: snapshot.tailText,
          },
        ]
      : snapshot.committedBlocks;

    const images = buildTextbookImages(normalizedFigures, fullBlocks);
    const updatedAt = Date.now();
    lastSavedUpdatedAtRef.current = updatedAt;

    return {
      title: '',
      body: '',
      images,
      convertedBlocks: fullBlocks,
      convertedFigures: normalizedFigures,
      sourcePageCount: snapshot.sourcePageCount,
      updatedAt,
    };
  };

  useEffect(() => {
    const mountedChatId = chatId;
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (pendingSaveRef.current) {
        pendingSaveRef.current = false;
        const payload = buildTextbookPayload(latestRef.current);
        void onSaveTextbookRef.current(mountedChatId, payload).catch(() => {});
      }
    };
  }, [chatId]);

  const persistSnapshot = async (
    snapshot: typeof latestRef.current,
    targetChatId = chatIdRef.current
  ) => {
    pendingSaveRef.current = false;
    const payload = buildTextbookPayload(snapshot);
    await onSaveTextbookRef.current(targetChatId, payload);
    setSaveError(null);
  };

  const scheduleSave = (snapshot: typeof latestRef.current, immediate = false) => {
    latestRef.current = snapshot;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (immediate) {
      pendingSaveRef.current = false;
      void persistSnapshot(snapshot, chatIdRef.current).catch((err) => {
        setSaveError((err as Error).message || 'Could not save textbook.');
      });
      return;
    }

    pendingSaveRef.current = true;
    const targetChatId = chatIdRef.current;
    timerRef.current = setTimeout(async () => {
      timerRef.current = null;
      try {
        await persistSnapshot(latestRef.current, targetChatId);
      } catch (err) {
        setSaveError((err as Error).message || 'Could not save textbook.');
      }
    }, 500);
  };

  const flushTailTextToCommitted = (snapshot: typeof latestRef.current) => {
    if (!snapshot.tailText.trim()) {
      return {
        blocks: [...snapshot.committedBlocks],
        tailText: '',
        tailBlockId: snapshot.tailBlockId,
      };
    }
    const tailParagraphs = splitMarkdownIntoParagraphs(snapshot.tailText);
    const tailBlocks: TextbookConvertedBlock[] = tailParagraphs.map((p, idx) => ({
      id: idx === 0 ? snapshot.tailBlockId : createId('tbb'),
      type: 'text',
      pageNumber: 0,
      content: p,
    }));
    return {
      blocks: [...snapshot.committedBlocks, ...tailBlocks],
      tailText: '',
      tailBlockId: createId('tbb'),
    };
  };

  const appendPlainText = (rawText: string) => {
    const cur = latestRef.current;
    const newId = createId('tbb');
    const result = appendDroppedTextToTextbook(
      cur.committedBlocks,
      cur.tailText,
      rawText,
      cur.tailBlockId,
      newId
    );
    const normalizedCommitted = normalizeBlocksToParagraphs(
      result.committedBlocks,
      () => createId('tbb'),
      true
    );
    const nextSnapshot = {
      ...cur,
      committedBlocks: normalizedCommitted,
      tailText: result.tailText,
      tailBlockId: result.addedBlockId ? createId('tbb') : cur.tailBlockId,
    };
    setCommittedBlocks(nextSnapshot.committedBlocks);
    setTailText(nextSnapshot.tailText);
    setTailBlockId(nextSnapshot.tailBlockId);
    scheduleSave(nextSnapshot, true);
  };

  const commitTailTextToBlocks = () => {
    if (suppressTailBlurCommitRef.current || analyzeProgress !== null) return;
    const cur = latestRef.current;
    const domVal = tailEditableRef.current
      ? normalizeEditableText(tailEditableRef.current.textContent ?? '')
      : cur.tailText;
    if (!domVal.trim()) {
      if (cur.tailText !== '') {
        setTailText('');
        scheduleSave({ ...cur, tailText: '' }, false);
      }
      return;
    }
    const flushed = flushTailTextToCommitted({ ...cur, tailText: domVal });
    const nextSnapshot = {
      ...cur,
      committedBlocks: flushed.blocks,
      tailText: flushed.tailText,
      tailBlockId: flushed.tailBlockId,
    };
    setCommittedBlocks(nextSnapshot.committedBlocks);
    setTailText(nextSnapshot.tailText);
    setTailBlockId(nextSnapshot.tailBlockId);
    scheduleSave(nextSnapshot, true);
  };

  const finishEditingTextBlock = (blockId: string, overrideText?: string) => {
    const cur = latestRef.current;
    const idx = cur.committedBlocks.findIndex((b) => b.id === blockId && b.type === 'text');
    if (idx === -1) {
      setEditingTextBlockId((prev) => (prev === blockId ? null : prev));
      return;
    }

    const domEl = editableTextRefs.current[blockId];
    const rawContent =
      overrideText ??
      (domEl ? normalizeEditableText(domEl.textContent ?? '') : cur.committedBlocks[idx].content ?? '');

    const paragraphs = splitMarkdownIntoParagraphs(rawContent);
    const nextBlocks = [...cur.committedBlocks];

    if (paragraphs.length === 0) {
      nextBlocks.splice(idx, 1);
    } else {
      const targetBlock = cur.committedBlocks[idx];
      const replacement: TextbookConvertedBlock[] = paragraphs.map((p, pIdx) => ({
        ...targetBlock,
        id: pIdx === 0 ? targetBlock.id : createId('tbb'),
        content: p,
      }));
      nextBlocks.splice(idx, 1, ...replacement);
    }

    setEditingTextBlockId((prev) => (prev === blockId ? null : prev));
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...cur, committedBlocks: nextBlocks }, true);
  };

  /**
   * Unified smart ingestion for dropped, pasted, or uploaded images & text files:
   * - Standalone simple images (e.g. heart diagram) -> inserted cleanly in a figure frame with "Image N" + title
   * - Mixed book pages (image + text) -> cropped figure frame + "Image N" + title + text placed beside/below
   * - Text-only pages or .txt/.md files -> verbatim editable text blocks
   * - Resilient fallback: if AI page analysis is unavailable (e.g. offline / missing API key), inserts image directly
   */
  const processDroppedFiles = async (
    fileList: FileList | File[],
    insertAnchor?: { blockId: string; offset?: number }
  ) => {
    const allFiles = Array.from(fileList);
    const rawImages = allFiles.filter(isImageFile);
    const rawTextFiles = allFiles.filter((f) => !isImageFile(f) && isTextFile(f));

    if ((rawImages.length === 0 && rawTextFiles.length === 0) || analyzeProgress) return;

    suppressTailBlurCommitRef.current = true;
    setEditingTextBlockId(null);
    setAnalyzeNotice(null);

    // Read any dropped text files first and append cleanly
    if (rawTextFiles.length > 0) {
      const texts: string[] = [];
      for (const tf of sortImageFilesNaturally(rawTextFiles)) {
        try {
          const txt = await tf.text();
          if (txt.trim()) texts.push(txt.trim());
        } catch {
          // ignore unreadable text file
        }
      }
      if (texts.length > 0) {
        appendPlainText(texts.join('\n\n'));
      }
    }

    if (rawImages.length === 0) {
      suppressTailBlurCommitRef.current = false;
      return;
    }

    const sortedFiles = sortImageFilesNaturally(rawImages);
    const curSnap = latestRef.current;
    let runningBlocks: TextbookConvertedBlock[] = [...curSnap.committedBlocks];
    let nextTailText = curSnap.tailText;
    let nextTailBlockId = curSnap.tailBlockId;
    let insertCursor = runningBlocks.length;

    if (insertAnchor && insertAnchor.blockId === curSnap.tailBlockId) {
      const rawTail = curSnap.tailText;
      const splitAt =
        typeof insertAnchor.offset === 'number'
          ? Math.max(0, Math.min(rawTail.length, insertAnchor.offset))
          : rawTail.length;
      const beforeTail = rawTail.slice(0, splitAt).trimEnd();
      const afterTail = rawTail.slice(splitAt).trimStart();
      if (beforeTail) {
        for (const p of splitMarkdownIntoParagraphs(beforeTail)) {
          runningBlocks.push({
            id: runningBlocks.length === curSnap.committedBlocks.length ? curSnap.tailBlockId : createId('tbb'),
            type: 'text',
            pageNumber: 0,
            content: p,
          });
        }
        nextTailBlockId = createId('tbb');
      }
      nextTailText = afterTail;
      insertCursor = runningBlocks.length;
    } else if (insertAnchor) {
      const targetIdx = runningBlocks.findIndex(
        (b) => b.id === insertAnchor.blockId && b.type === 'text'
      );
      if (targetIdx !== -1) {
        const targetBlock = runningBlocks[targetIdx];
        const rawBlockText = targetBlock.content ?? '';
        const splitAt =
          typeof insertAnchor.offset === 'number'
            ? Math.max(0, Math.min(rawBlockText.length, insertAnchor.offset))
            : rawBlockText.length;
        const beforePart = rawBlockText.slice(0, splitAt).trimEnd();
        const afterPart = rawBlockText.slice(splitAt).trimStart();
        if (!beforePart) {
          insertCursor = targetIdx;
        } else if (!afterPart) {
          insertCursor = targetIdx + 1;
        } else {
          runningBlocks.splice(
            targetIdx,
            1,
            { ...targetBlock, content: beforePart },
            {
              id: createId('tbb'),
              type: 'text',
              pageNumber: targetBlock.pageNumber,
              content: afterPart,
            }
          );
          insertCursor = targetIdx + 1;
        }
      } else {
        const flushed = flushTailTextToCommitted(curSnap);
        runningBlocks = [...flushed.blocks];
        nextTailText = flushed.tailText;
        nextTailBlockId = flushed.tailBlockId;
        insertCursor = runningBlocks.length;
      }
    } else {
      const flushed = flushTailTextToCommitted(curSnap);
      runningBlocks = [...flushed.blocks];
      nextTailText = flushed.tailText;
      nextTailBlockId = flushed.tailBlockId;
      insertCursor = runningBlocks.length;
    }

    let runningFigures = [...curSnap.figures];
    let runningPageCount = curSnap.sourcePageCount;

    setCommittedBlocks(runningBlocks);
    setTailText(nextTailText);
    setTailBlockId(nextTailBlockId);
    latestRef.current = {
      committedBlocks: runningBlocks,
      tailText: nextTailText,
      tailBlockId: nextTailBlockId,
      figures: runningFigures,
      sourcePageCount: runningPageCount,
    };

    let fallbackUsed = false;
    let lastFallbackReason = '';

    type PreparedItem = {
      file: File;
      isSvg: boolean;
      dataUrl: string;
      mimeType: string;
      assignedPageNumber: number;
      rasterIndex: number;
    };

    try {
      const preparedItems: PreparedItem[] = [];
      let rasterCounter = 0;
      for (let i = 0; i < sortedFiles.length; i++) {
        const file = sortedFiles[i];
        setAnalyzeProgress({
          current: 0,
          total: sortedFiles.length,
          percent: Math.max(2, Math.round(((i + 1) / sortedFiles.length) * 10)),
          stageLabel: `Preparing ${i + 1} of ${sortedFiles.length}…`,
          fileName: file.name || `Image ${i + 1}`,
        });

        const rawDataUrl = await readFileAsDataUrl(file);
        const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name || '');
        const prepared = isSvg
          ? { dataUrl: rawDataUrl, mimeType: 'image/svg+xml' }
          : await preparePageImageDataUrl(rawDataUrl, file.type || 'image/jpeg');

        const rasterIdx = isSvg ? -1 : rasterCounter++;
        preparedItems.push({
          file,
          isSvg,
          dataUrl: prepared.dataUrl,
          mimeType: prepared.mimeType,
          assignedPageNumber: runningPageCount + (isSvg ? 0 : rasterIdx + 1),
          rasterIndex: rasterIdx,
        });
      }

      // Phase 1: When multiple raster images are uploaded together, inspect ALL of them in one
      // lightweight holistic scan so every page shares one primary language and clean figure titles.
      type BatchPlan = Awaited<ReturnType<typeof talkApi.planTextbookBatch>>;
      type PageGuidance = NonNullable<
        Parameters<typeof talkApi.analyzeTextbookPage>[0]['batchGuidance']
      >;
      const guidanceByRasterIdx = new Map<number, PageGuidance>();
      const rasterItems = preparedItems.filter((p) => !p.isSvg);

      if (rasterItems.length > 1) {
        const PLAN_CHUNK = 8;
        const initialContext = extractTextbookContextHint(runningBlocks);
        for (let start = 0; start < rasterItems.length; start += PLAN_CHUNK) {
          const slice = rasterItems.slice(start, start + PLAN_CHUNK);
          setAnalyzeProgress({
            current: 0,
            total: preparedItems.length,
            percent: 15,
            stageLabel:
              rasterItems.length > PLAN_CHUNK
                ? `Scanning images ${start + 1}–${start + slice.length} of ${rasterItems.length} together…`
                : `Scanning all ${rasterItems.length} images together…`,
            fileName: 'Matching chapter language and consistent figure titles',
          });
          try {
            const plan: BatchPlan = await talkApi.planTextbookBatch({
              pages: slice.map((item) => ({
                imageDataUrl: item.dataUrl,
                mimeType: item.mimeType,
                pageNumber: item.assignedPageNumber,
              })),
              documentContext: initialContext || undefined,
            });
            slice.forEach((item, localIdx) => {
              const pagePlan =
                plan.pages.find((p) => p.pageIndex === localIdx) ?? plan.pages[localIdx];
              guidanceByRasterIdx.set(item.rasterIndex, {
                primaryLanguage: plan.primaryLanguage,
                chapterContext: plan.chapterContext,
                expectedPageKind: pagePlan?.pageKind,
                expectedFigureCaptions: pagePlan?.figureCaptions,
              });
            });
          } catch {
            // Non-fatal: per-page analyzer still runs with running documentContext
          }
        }
      }

      const basePercent = rasterItems.length > 1 ? 18 : 10;
      const totalItems = preparedItems.length;

      // Phase 2: Process each item 1-by-1 in sequence with dedicated spatial accuracy & live step progress
      for (let idx = 0; idx < totalItems; idx++) {
        const item = preparedItems[idx];
        const file = item.file;
        const stepStartPct = Math.round(basePercent + (idx / totalItems) * (100 - basePercent));
        const stepDonePct = Math.round(basePercent + ((idx + 1) / totalItems) * (100 - basePercent));

        setAnalyzeProgress({
          current: idx + 1,
          total: totalItems,
          percent: stepStartPct,
          stageLabel: `Processing image ${idx + 1} of ${totalItems}`,
          fileName: file.name || `Image ${idx + 1}`,
        });

        const pageBlocks: TextbookConvertedBlock[] = [];
        const newFigures: TextbookFigure[] = [];

        if (item.isSvg) {
          const figId = createId('tbfig');
          const figureCode = getNextTextbookImageCode(runningFigures);
          const caption = cleanConsistentFigureCaption(cleanImageLabel(file.name));
          newFigures.push({
            id: figId,
            code: figureCode,
            pageNumber: 0,
            caption,
            image: {
              id: figId,
              kind: 'image',
              name: file.name || `${figureCode}.svg`,
              mimeType: 'image/svg+xml',
              dataUrl: item.dataUrl,
              textbookCode: figureCode,
              caption,
              pageNumber: 0,
            },
          });
          pageBlocks.push({
            id: createId('tbb'),
            type: 'figure',
            pageNumber: 0,
            figureId: figId,
            figureCode,
            caption,
            align: 'full',
            widthPct: 100,
          });
        } else {
          const nextPageNumber = runningPageCount + 1;
          const documentContext = extractTextbookContextHint(runningBlocks);
          const batchGuidance = guidanceByRasterIdx.get(item.rasterIndex);
          let analysis: Awaited<ReturnType<typeof talkApi.analyzeTextbookPage>> | null = null;
          let pageErr: unknown = null;

          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              analysis = await talkApi.analyzeTextbookPage({
                imageDataUrl: item.dataUrl,
                mimeType: item.mimeType,
                pageNumber: nextPageNumber,
                documentContext: documentContext || undefined,
                batchGuidance,
              });
              break;
            } catch (err) {
              pageErr = err;
              const msg = (err as Error)?.message || '';
              if (/GEMINI_API_KEY|not configured|401|403|400/i.test(msg)) {
                break;
              }
              if (attempt === 0) {
                await new Promise((r) => setTimeout(r, 900));
              }
            }
          }

          if (!analysis) {
            if (pageErr) {
              fallbackUsed = true;
              lastFallbackReason = (pageErr as Error).message || 'Smart scan unavailable';
            }
            const figureId = createId('tbfig');
            const figureCode = getNextTextbookImageCode([...runningFigures, ...newFigures]);
            const plannedFallbackCaption = cleanConsistentFigureCaption(
              batchGuidance?.expectedFigureCaptions?.[0]
            );
            const caption = !isGenericOrEmptyFigureCaption(plannedFallbackCaption)
              ? plannedFallbackCaption
              : cleanConsistentFigureCaption(cleanImageLabel(file.name));
            newFigures.push({
              id: figureId,
              code: figureCode,
              pageNumber: 0,
              caption,
              image: {
                id: figureId,
                kind: 'image',
                name: file.name || `${figureCode}.jpg`,
                mimeType: item.mimeType,
                dataUrl: item.dataUrl,
                textbookCode: figureCode,
                caption,
                pageNumber: 0,
              },
            });
            pageBlocks.push({
              id: createId('tbb'),
              type: 'figure',
              pageNumber: 0,
              figureId,
              figureCode,
              caption,
              align: 'full',
              widthPct: 100,
            });
          } else {
            const isStandaloneVisual = analysis.pageKind === 'visual_only';
            const effectivePageNum = isStandaloneVisual ? 0 : nextPageNumber;
            const analyzedBlocks = Array.isArray(analysis.blocks) ? analysis.blocks : [];
            let figureCounter = 0;

            for (const rawBlock of analyzedBlocks) {
              if (rawBlock.type === 'text' && rawBlock.content?.trim() && !isStandaloneVisual) {
                for (const paragraph of splitMarkdownIntoParagraphs(rawBlock.content)) {
                  pageBlocks.push({
                    id: createId('tbb'),
                    type: 'text',
                    pageNumber: effectivePageNum,
                    content: paragraph,
                  });
                }
              } else if (rawBlock.type === 'figure') {
                figureCounter++;
                const box = rawBlock.box_2d ?? ([0, 0, 1000, 1000] as [number, number, number, number]);
                const isFullFrame =
                  box[0] <= 25 && box[1] <= 25 && box[2] >= 975 && box[3] >= 975;
                const outputMime =
                  isStandaloneVisual && isFullFrame
                    ? item.mimeType
                    : file.type === 'image/png'
                      ? 'image/png'
                      : 'image/jpeg';
                const figureDataUrl =
                  isStandaloneVisual && isFullFrame
                    ? item.dataUrl
                    : await cropNormalizedRegion(item.dataUrl, box, outputMime);
                const figureId = createId('tbfig');
                const figureCode = getNextTextbookImageCode([...runningFigures, ...newFigures]);
                const cleanedExtracted = cleanConsistentFigureCaption(rawBlock.caption);
                const plannedCaption = cleanConsistentFigureCaption(
                  batchGuidance?.expectedFigureCaptions?.[figureCounter - 1]
                );
                const caption = !isGenericOrEmptyFigureCaption(cleanedExtracted)
                  ? cleanedExtracted
                  : !isGenericOrEmptyFigureCaption(plannedCaption)
                    ? plannedCaption
                    : cleanConsistentFigureCaption(cleanImageLabel(file.name));
                const figureName = isStandaloneVisual
                  ? file.name || `${figureCode}.jpg`
                  : `page-${effectivePageNum}-fig-${figureCounter}.jpg`;

                newFigures.push({
                  id: figureId,
                  code: figureCode,
                  pageNumber: effectivePageNum,
                  caption,
                  image: {
                    id: figureId,
                    kind: 'image',
                    name: figureName,
                    mimeType: outputMime,
                    dataUrl: figureDataUrl,
                    textbookCode: figureCode,
                    caption,
                    pageNumber: effectivePageNum,
                  },
                });
                pageBlocks.push({
                  id: createId('tbb'),
                  type: 'figure',
                  pageNumber: effectivePageNum,
                  figureId,
                  figureCode,
                  caption,
                  align: 'full',
                  widthPct: 100,
                });
              }
            }

            if (isStandaloneVisual && newFigures.length === 0) {
              const figureId = createId('tbfig');
              const figureCode = getNextTextbookImageCode([...runningFigures, ...newFigures]);
              const plannedCaption = cleanConsistentFigureCaption(
                batchGuidance?.expectedFigureCaptions?.[0]
              );
              const caption = !isGenericOrEmptyFigureCaption(plannedCaption)
                ? plannedCaption
                : cleanConsistentFigureCaption(cleanImageLabel(file.name));
              newFigures.push({
                id: figureId,
                code: figureCode,
                pageNumber: 0,
                caption,
                image: {
                  id: figureId,
                  kind: 'image',
                  name: file.name || `${figureCode}.jpg`,
                  mimeType: item.mimeType,
                  dataUrl: item.dataUrl,
                  textbookCode: figureCode,
                  caption,
                  pageNumber: 0,
                },
              });
              pageBlocks.push({
                id: createId('tbb'),
                type: 'figure',
                pageNumber: 0,
                figureId,
                figureCode,
                caption,
                align: 'full',
                widthPct: 100,
              });
            }

            if (!isStandaloneVisual && effectivePageNum > 0) {
              runningPageCount = effectivePageNum;
            }
          }
        }

        if (insertCursor >= runningBlocks.length) {
          runningBlocks = normalizeBlocksToParagraphs(
            mergeContinuousTextbookBlocks([...runningBlocks, ...pageBlocks]),
            () => createId('tbb'),
            true
          );
          insertCursor = runningBlocks.length;
        } else {
          const mergedChunk = normalizeBlocksToParagraphs(
            mergeContinuousTextbookBlocks(pageBlocks),
            () => createId('tbb'),
            true
          );
          const nextRunning = [...runningBlocks];
          nextRunning.splice(insertCursor, 0, ...mergedChunk);
          runningBlocks = nextRunning;
          insertCursor += mergedChunk.length;
        }
        runningFigures = [...runningFigures, ...newFigures];

        const nextSnapshot = {
          committedBlocks: runningBlocks,
          tailText: nextTailText,
          tailBlockId: nextTailBlockId,
          figures: runningFigures,
          sourcePageCount: runningPageCount,
        };

        setCommittedBlocks(runningBlocks);
        setFigures(runningFigures);
        setSourcePageCount(runningPageCount);
        latestRef.current = nextSnapshot;
        await persistSnapshot(nextSnapshot);

        setAnalyzeProgress({
          current: idx + 1,
          total: totalItems,
          percent: stepDonePct,
          stageLabel: `Completed image ${idx + 1} of ${totalItems}`,
          fileName: file.name || `Image ${idx + 1}`,
        });
      }

      if (fallbackUsed) {
        setAnalyzeNotice(
          `Inserted image directly without page OCR (${lastFallbackReason}). You can still edit the title under it.`
        );
      }
    } catch (err) {
      setAnalyzeNotice((err as Error).message || 'Failed to process textbook item.');
    } finally {
      suppressTailBlurCommitRef.current = false;
      setAnalyzeProgress(null);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLElement>) => {
    const pastedImages = clipboardPayloadToImageFiles(e.clipboardData);
    if (pastedImages.length > 0) {
      e.preventDefault();
      void processDroppedFiles(pastedImages);
    }
  };

  const processFilesRef = useRef(processDroppedFiles);
  processFilesRef.current = processDroppedFiles;

  useEffect(() => {
    const onWindowPaste = (e: globalThis.ClipboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (sectionRef.current?.contains(target)) {
          return;
        }
        if (
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
      }
      const pastedImages = clipboardPayloadToImageFiles(e.clipboardData);
      if (pastedImages.length > 0) {
        e.preventDefault();
        void processFilesRef.current(pastedImages);
      }
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, []);

  const finishEditingRef = useRef<(blockId: string, overrideText?: string) => void>(() => {});
  const commitTailRef = useRef<() => void>(() => {});

  useEffect(() => {
    const onGlobalPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (editingTextBlockId) {
        const blockContainer = blockRefs.current[editingTextBlockId];
        if (!blockContainer || !target || !blockContainer.contains(target)) {
          finishEditingRef.current(editingTextBlockId);
        }
      }
      if (
        tailEditableRef.current &&
        document.activeElement === tailEditableRef.current &&
        (!tailDropZoneRef.current || !target || !tailDropZoneRef.current.contains(target))
      ) {
        commitTailRef.current();
        tailEditableRef.current.blur();
      }
    };
    window.addEventListener('pointerdown', onGlobalPointerDown, true);
    return () => window.removeEventListener('pointerdown', onGlobalPointerDown, true);
  }, [editingTextBlockId]);

  const handleTailTextChange = (nextVal: string) => {
    setTailText(nextVal);
    scheduleSave({
      ...latestRef.current,
      tailText: nextVal,
    });
  };

  const handleUpdateCommittedText = (blockId: string, nextContent: string) => {
    const nextBlocks = latestRef.current.committedBlocks.map((b) =>
      b.id === blockId ? { ...b, content: nextContent } : b
    );
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks });
  };

  const handleRemoveCommittedTextBlock = (blockId: string) => {
    const nextBlocks = latestRef.current.committedBlocks.filter((b) => b.id !== blockId);
    setEditingTextBlockId((prev) => (prev === blockId ? null : prev));
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  finishEditingRef.current = finishEditingTextBlock;
  commitTailRef.current = commitTailTextToBlocks;

  const handleMoveBlock = (blockId: string, direction: 'up' | 'down') => {
    const nextBlocks = moveTextbookBlock(committedBlocks, blockId, direction);
    if (nextBlocks === committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleReorderBlocks = (sourceId: string, targetId: string) => {
    const nextBlocks = reorderTextbookBlock(latestRef.current.committedBlocks, sourceId, targetId);
    if (nextBlocks === latestRef.current.committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleMoveBlockToTail = (sourceId: string) => {
    const cur = latestRef.current;
    const moved = moveTextbookBlockToTail(
      cur.committedBlocks,
      cur.tailText,
      cur.tailBlockId,
      sourceId
    );
    if (moved.committedBlocks === cur.committedBlocks && moved.tailText === cur.tailText) {
      return;
    }
    const nextTailId = moved.committedTail ? createId('tbb') : cur.tailBlockId;
    const nextSnapshot = {
      ...cur,
      committedBlocks: moved.committedBlocks,
      tailText: moved.tailText,
      tailBlockId: nextTailId,
    };
    setCommittedBlocks(moved.committedBlocks);
    setTailText(moved.tailText);
    setTailBlockId(nextTailId);
    scheduleSave(nextSnapshot, true);
  };

  const startInternalBlockDrag = (e: DragEvent<HTMLElement>, blockId: string) => {
    internalDragRef.current = true;
    e.stopPropagation();
    e.dataTransfer.setData(BLOCK_DRAG_MIME, blockId);
    e.dataTransfer.effectAllowed = 'move';
    setIsDraggingFiles(false);
    setDraggingBlockId(blockId);
  };

  const endInternalBlockDrag = () => {
    internalDragRef.current = false;
    setDraggingBlockId(null);
    setDragOverBlockId(null);
  };

  /**
   * Line-based ghost-free vertical pointer drag for full-width figure cards:
   * - Lifts a solid opaque copy of the card smoothly under the pointer
   * - Measures visual prose lines once on drag start so the figure can land cleanly above or below any line/paragraph
   * - Shows a full-width landing slot in the flow
   */
  const startFigurePointerDrag = (
    e: ReactPointerEvent<HTMLElement>,
    blockId: string,
    immediateThreshold = false
  ) => {
    if (e.button !== 0) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const threshold = immediateThreshold ? 3 : 6;
    let dragActive = false;
    let prevPointerY = startY;
    let lastSwapPointerY = startY;
    let lastSwapDir: 'up' | 'down' | null = null;

    const onMove = (moveEvent: PointerEvent) => {
      if (!dragActive) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < threshold) {
          return;
        }
        const curSnap = latestRef.current;
        const startIdx = curSnap.committedBlocks.findIndex(
          (b) => b.id === blockId && b.type === 'figure'
        );
        if (startIdx === -1) return;
        const dragBlock = curSnap.committedBlocks[startIdx];
        const fig = curSnap.figures.find((f) => f.id === dragBlock.figureId);
        const figEl = blockRefs.current[blockId];
        if (!fig?.image.dataUrl || !figEl) return;

        const rect = figEl.getBoundingClientRect();
        const startFlowTop = flowRootRef.current?.getBoundingClientRect().top ?? 0;
        const startScrollTop = scrollContainerRef.current?.scrollTop ?? 0;
        const curFiguresBefore = curSnap.committedBlocks
          .slice(0, startIdx + 1)
          .filter((b) => b.type === 'figure').length;
        const figCode = fig.code || dragBlock.figureCode;
        const imageLabel = formatTextbookImageLabel(figCode, Math.max(1, curFiguresBefore));

        const { baseBlocks, hadTailText } = buildDragBaseFlow(
          curSnap.committedBlocks,
          curSnap.tailText,
          curSnap.tailBlockId,
          blockId
        );
        lineTargetsRef.current = null;

        const initialDrag: ActiveFigureDragState = {
          blockId,
          figureId: fig.id,
          src: fig.image.dataUrl,
          caption: dragBlock.caption ?? fig.caption ?? '',
          imageLabel,
          pageNumber: fig.pageNumber,
          figCode,
          startRect: {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          },
          startFlowTop,
          startCardTopInFlow: rect.top - startFlowTop,
          startScrollTop,
          baseWidthPct: 100,
          baseHeightPx: Math.max(88, Math.round(rect.height)),
          baseBlocks,
          hadTailText,
          lineTargets: null,
          targetIdx: 0,
          targetAlign: 'center',
        };

        dragActive = true;
        suppressFigureClickRef.current = true;
        setEditingTextBlockId(null);
        window.getSelection()?.removeAllRanges();
        activeFigureDragRef.current = initialDrag;
        setActiveFigureDrag(initialDrag);
        setSelectedFigureBlockId(blockId);
      }

      const curDrag = activeFigureDragRef.current;
      if (!curDrag) return;

      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (dragFloatingCardRef.current) {
        dragFloatingCardRef.current.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.01)`;
      }

      const curFlowTop = flowRootRef.current?.getBoundingClientRect().top ?? curDrag.startFlowTop;
      const cardTop = curDrag.startRect.top + dy - curFlowTop;
      const cardHeight = curDrag.startRect.height;

      const pointerDeltaY = moveEvent.clientY - prevPointerY;
      const movingUp =
        pointerDeltaY < 0 &&
        (lastSwapDir !== 'down' || lastSwapPointerY - moveEvent.clientY >= 12);
      const movingDown =
        pointerDeltaY > 0 &&
        (lastSwapDir !== 'up' || moveEvent.clientY - lastSwapPointerY >= 12);
      prevPointerY = moveEvent.clientY;

      const targets = lineTargetsRef.current;
      const nextTargetIdx = targets
        ? resolveLineDragTarget({
            targets,
            currentTargetIdx: curDrag.targetIdx,
            targetAlign: 'center',
            cardTop,
            cardHeight,
            placeholderHeight: curDrag.baseHeightPx,
            movingUp,
            movingDown,
          })
        : curDrag.targetIdx;

      if (nextTargetIdx !== curDrag.targetIdx) {
        lastSwapPointerY = moveEvent.clientY;
        lastSwapDir = movingUp ? 'up' : movingDown ? 'down' : lastSwapDir;
        const updatedDrag: ActiveFigureDragState = {
          ...curDrag,
          targetIdx: nextTargetIdx,
        };
        activeFigureDragRef.current = updatedDrag;
        setActiveFigureDrag(updatedDrag);
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (dragActive) {
        const dragState = activeFigureDragRef.current;
        const finalTargets = lineTargetsRef.current;
        activeFigureDragRef.current = null;
        lineTargetsRef.current = null;
        setActiveFigureDrag(null);
        if (dragState) {
          const cur = latestRef.current;
          const chosenTarget = finalTargets?.[dragState.targetIdx];
          const placed = applyLineDraggedFigurePlacement({
            committedBlocks: cur.committedBlocks,
            tailText: cur.tailText,
            tailBlockId: cur.tailBlockId,
            dragBlockId: dragState.blockId,
            targetBlockIndex: chosenTarget?.blockIndex ?? dragState.baseBlocks.length,
            targetSplitOffset: chosenTarget?.splitOffset ?? 0,
            targetAlign: 'center',
            createNewBlockId: () => createId('tbb'),
          });
          const normalizedPlaced = normalizeBlocksToParagraphs(
            placed.committedBlocks,
            () => createId('tbb'),
            true
          );
          const nextTailId = placed.committedTail ? createId('tbb') : cur.tailBlockId;
          const nextSnapshot = {
            ...cur,
            committedBlocks: normalizedPlaced,
            tailText: placed.tailText,
            tailBlockId: nextTailId,
          };
          setCommittedBlocks(normalizedPlaced);
          setTailText(placed.tailText);
          setTailBlockId(nextTailId);
          scheduleSave(nextSnapshot, true);
        }
        requestAnimationFrame(() => {
          suppressFigureClickRef.current = false;
        });
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleSplitTextBlock = (blockId: string) => {
    const editableEl = editableTextRefs.current[blockId];
    const cursorOffset = editableEl ? getEditableCaretOffset(editableEl) : undefined;
    const newId = createId('tbb');
    const nextBlocks = splitTextBlockAtOffset(committedBlocks, blockId, cursorOffset, newId);
    if (nextBlocks === committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    setFocusBlockId(newId);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleMergeWithNext = (blockId: string) => {
    const nextBlocks = mergeTextBlockWithNext(committedBlocks, blockId);
    if (nextBlocks === committedBlocks) return;
    setCommittedBlocks(nextBlocks);
    scheduleSave({ ...latestRef.current, committedBlocks: nextBlocks }, true);
  };

  const handleUpdateFigureCaption = (figureId: string, nextCaption: string) => {
    const nextBlocks = committedBlocks.map((b) =>
      b.type === 'figure' && b.figureId === figureId ? { ...b, caption: nextCaption } : b
    );
    const nextFigures = figures.map((f) =>
      f.id === figureId
        ? { ...f, caption: nextCaption, image: { ...f.image, caption: nextCaption } }
        : f
    );
    setCommittedBlocks(nextBlocks);
    setFigures(nextFigures);
    scheduleSave({
      ...latestRef.current,
      committedBlocks: nextBlocks,
      figures: nextFigures,
    });
  };

  const handleRemoveFigure = (figureId: string) => {
    const nextBlocks = coalesceAdjacentTextBlocks(
      latestRef.current.committedBlocks.filter(
        (b) => !(b.type === 'figure' && b.figureId === figureId)
      )
    );
    const nextFigures = latestRef.current.figures.filter((f) => f.id !== figureId);
    setSelectedFigureBlockId(null);
    setCommittedBlocks(nextBlocks);
    setFigures(nextFigures);
    scheduleSave(
      {
        ...latestRef.current,
        committedBlocks: nextBlocks,
        figures: nextFigures,
      },
      true
    );
  };

  useEffect(() => {
    if (!selectedFigureBlockId || lightboxFigure) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedFigureBlockId(null);
        return;
      }
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;

      const active = document.activeElement as HTMLElement | null;
      if (active) {
        const tag = active.tagName;
        const isTextInput =
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          active.isContentEditable ||
          (tag === 'INPUT' && (active as HTMLInputElement).type !== 'range');
        if (isTextInput) return;
      }

      const selectedBlock = latestRef.current.committedBlocks.find(
        (b) => b.id === selectedFigureBlockId && b.type === 'figure'
      );
      if (selectedBlock?.figureId) {
        e.preventDefault();
        handleRemoveFigure(selectedBlock.figureId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedFigureBlockId, lightboxFigure]);

  const figureMap = new Map(figures.map((f) => [f.id, f]));
  const isAnalyzing = analyzeProgress !== null;

  const figureLabelByBlockId = new Map<string, string>();
  let figureSequence = 0;
  for (const b of committedBlocks) {
    if (b.type !== 'figure' || !b.figureId) continue;
    const f = figureMap.get(b.figureId);
    if (!f || !f.image.dataUrl) continue;
    figureSequence++;
    figureLabelByBlockId.set(
      b.id,
      formatTextbookImageLabel(f.code || b.figureCode, figureSequence)
    );
  }

  const visibleBlocks = activeFigureDrag
    ? activeFigureDrag.baseBlocks
    : committedBlocks;

  const activeDragTarget: LineSnapTarget | null =
    activeFigureDrag && activeFigureDrag.lineTargets
      ? (activeFigureDrag.lineTargets[activeFigureDrag.targetIdx] ?? null)
      : null;

  const renderExactDragPlaceholder = () => {
    if (!activeFigureDrag || !activeDragTarget) return null;

    return (
      <motion.div
        key="__drag-target-slot__"
        ref={dragPlaceholderRef}
        layout
        transition={SPRING_LAYOUT}
        initial={{ opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        aria-hidden="true"
        data-drag-placeholder="true"
        data-target-align="full"
        data-target-block-index={activeDragTarget.blockIndex}
        data-target-split-offset={activeDragTarget.splitOffset}
        style={{ height: `${Math.max(96, activeFigureDrag.baseHeightPx)}px` }}
        className="clear-both w-full mb-4 relative rounded-lg border-2 border-dashed border-sky-500 bg-sky-50/75 dark:bg-sky-950/35 flex items-center justify-center pointer-events-none select-none"
      >
        <span className="inline-flex items-center rounded-md bg-white/95 dark:bg-slate-900/95 border border-sky-200 dark:border-sky-800 px-2.5 py-1 text-xs font-medium text-sky-700 dark:text-sky-300 shadow-2xs">
          Drop image here
        </span>
      </motion.div>
    );
  };

  const handleExternalDragOver = (e: DragEvent<HTMLElement>) => {
    if (
      draggingBlockId !== null ||
      activeFigureDrag !== null ||
      internalDragRef.current ||
      e.dataTransfer?.types?.includes(BLOCK_DRAG_MIME)
    ) {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      return;
    }
    const types = Array.from(e.dataTransfer?.types || []);
    const hasDroppable =
      types.includes('Files') || types.includes('text/plain') || types.includes('text/uri-list');
    if (!hasDroppable) return;
    e.preventDefault();
    if (!isAnalyzing) setIsDraggingFiles(true);
  };

  const handleExternalDrop = (e: DragEvent<HTMLElement>) => {
    const draggedBlock = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
    if (draggedBlock || internalDragRef.current) {
      e.preventDefault();
      e.stopPropagation();
      internalDragRef.current = false;
      setDraggingBlockId(null);
      setDragOverBlockId(null);
      setIsDraggingFiles(false);
      if (draggedBlock) {
        const tailRect = tailDropZoneRef.current?.getBoundingClientRect();
        if (tailRect && e.clientY >= tailRect.top - 12) {
          handleMoveBlockToTail(draggedBlock);
        }
      }
      return;
    }
    e.preventDefault();
    setIsDraggingFiles(false);
    if (isAnalyzing) return;

    if (e.dataTransfer?.files?.length) {
      void processDroppedFiles(e.dataTransfer.files);
      return;
    }
    const plainText = e.dataTransfer?.getData('text/plain');
    if (plainText && plainText.trim()) {
      appendPlainText(plainText);
    }
  };

  return (
    <>
    <section
      ref={sectionRef}
      aria-label="Textbook"
      onPaste={handlePaste}
      onDragStartCapture={(e) => {
        const target = e.target as HTMLElement | null;
        if (!target) return;
        if (
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable
        ) {
          return;
        }
        internalDragRef.current = true;
        setIsDraggingFiles(false);
      }}
      onDragOver={handleExternalDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsDraggingFiles(false);
        }
      }}
      onDrop={handleExternalDrop}
      className={`@container relative flex-1 min-h-0 w-full flex flex-col bg-white dark:bg-slate-900 overflow-hidden transition-colors ${
        isDraggingFiles ? 'ring-2 ring-inset ring-sky-500/40' : ''
      }`}
    >
      {/* Unified Document Canvas filling the entire right panel */}
      <div
        ref={scrollContainerRef}
        onClick={(e) => {
          if (isAnalyzing) return;
          const target = e.target as HTMLElement | null;
          if (!target?.closest('figure')) {
            setSelectedFigureBlockId(null);
          }
          if (
            (e.target === e.currentTarget || e.target === flowRootRef.current) &&
            tailEditableRef.current
          ) {
            focusEditableAtPointOrEnd(tailEditableRef.current);
          }
        }}
        className="doc-scroll relative flex-1 min-h-0 overflow-y-auto px-6 sm:px-8 pt-14 pb-8 space-y-4 cursor-text"
      >

          {saveError ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 flex items-center justify-between gap-2 text-xs text-red-700 dark:text-red-300"
            >
              <span>{saveError}</span>
              <button
                type="button"
                onClick={() => setSaveError(null)}
                aria-label="Dismiss save error"
                className="p-0.5 rounded hover:bg-red-100 dark:hover:bg-red-900/60"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : null}

          {analyzeNotice ? (
            <div
              role="status"
              className="rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 flex items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-300"
            >
              <span>{analyzeNotice}</span>
              <button
                type="button"
                onClick={() => setAnalyzeNotice(null)}
                aria-label="Dismiss message"
                className="p-0.5 rounded hover:bg-amber-100 dark:hover:bg-amber-900/60"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : null}

          {isAnalyzing && analyzeProgress ? (
            <div className="min-h-[340px] flex flex-col items-center justify-center text-center gap-4 py-10">
              <Loader2 className="w-8 h-8 animate-spin text-sky-600 dark:text-sky-400" />
              <div className="space-y-1 max-w-md">
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {analyzeProgress.stageLabel}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {analyzeProgress.fileName}
                </p>
              </div>
              <div className="w-full max-w-md h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-sky-600 dark:bg-sky-500 transition-all duration-300"
                  style={{
                    width: `${Math.max(4, Math.min(100, analyzeProgress.percent))}%`,
                  }}
                />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Matching chapter language, cropping every figure, and extracting verbatim text…
              </p>
            </div>
          ) : (
            <div ref={flowRootRef} className="flow-root">
              {visibleBlocks.map((block, idx) => {
                  const isFirst = idx === 0;
                  const isLast = idx === visibleBlocks.length - 1;
                  const isDropTarget = dragOverBlockId === block.id && draggingBlockId !== block.id;
                  const showPlaceholderBefore =
                    activeDragTarget !== null && activeDragTarget.blockIndex === idx;

                  if (block.type === 'text') {
                    const nextBlock = visibleBlocks[idx + 1];
                    const nextIsText = nextBlock?.type === 'text';
                    const contentText = block.content || '';
                    const isEditingThis = editingTextBlockId === block.id;
                    const canSplit =
                      contentText.includes('\n\n') || contentText.trim().length > 16;

                    const blockBoxSpacingClass = 'pt-1 pb-1 mb-3';

                    if (activeFigureDrag) {
                      const renderDragTextContent = (text: string) => (
                        <RichMessage content={text} variant="assistant" />
                      );

                      if (activeDragTarget === null || activeDragTarget.blockIndex !== idx) {
                        return (
                          <div
                            key={block.id}
                            ref={(el) => {
                              blockRefs.current[block.id] = el;
                            }}
                            className={`relative ${blockBoxSpacingClass} rounded-lg px-2 -mx-2`}
                          >
                            {renderDragTextContent(contentText)}
                          </div>
                        );
                      }

                      if (activeDragTarget.splitOffset <= 0) {
                        return (
                          <div key={block.id} className="contents">
                            {renderExactDragPlaceholder()}
                            <div className={`relative ${blockBoxSpacingClass} rounded-lg px-2 -mx-2`}>
                              {renderDragTextContent(contentText)}
                            </div>
                          </div>
                        );
                      }

                      if (activeDragTarget.splitOffset >= contentText.length) {
                        return (
                          <div key={block.id} className="contents">
                            <div className={`relative ${blockBoxSpacingClass} rounded-lg px-2 -mx-2`}>
                              {renderDragTextContent(contentText)}
                            </div>
                            {renderExactDragPlaceholder()}
                          </div>
                        );
                      }

                      const { before, after } = resolveSplitTextParts(
                        contentText,
                        activeDragTarget.splitOffset
                      );
                      return (
                        <div key={block.id} className="contents">
                          {before ? (
                            <div className={`relative ${blockBoxSpacingClass} rounded-lg px-2 -mx-2`}>
                              {renderDragTextContent(before)}
                            </div>
                          ) : null}
                          {renderExactDragPlaceholder()}
                          {after ? (
                            <div className={`relative ${blockBoxSpacingClass} rounded-lg px-2 -mx-2`}>
                              {renderDragTextContent(after)}
                            </div>
                          ) : null}
                        </div>
                      );
                    }

                    return (
                      <div
                        key={block.id}
                        ref={(el) => {
                          blockRefs.current[block.id] = el;
                        }}
                        onClick={(e) => {
                          if (isAnalyzing || isEditingThis) return;
                          const selText = window.getSelection()?.toString() || '';
                          if (selText.length > 0) return;
                          e.stopPropagation();
                          setSelectedFigureBlockId(null);
                          pendingFocusCoordsRef.current = { x: e.clientX, y: e.clientY };
                          setEditingTextBlockId(block.id);
                        }}
                        onDragOver={(e) => {
                          if (!draggingBlockId) return;
                          e.preventDefault();
                          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                          setDragOverBlockId(block.id);
                        }}
                        onDrop={(e) => {
                          const srcId = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
                          if (!srcId) return;
                          e.preventDefault();
                          e.stopPropagation();
                          endInternalBlockDrag();
                          handleReorderBlocks(srcId, block.id);
                        }}
                        className={`group relative ${blockBoxSpacingClass} rounded-lg px-2 -mx-2 transition-colors ${
                          isDropTarget
                            ? 'ring-2 ring-sky-500/40 bg-sky-50/40 dark:bg-sky-950/20'
                            : isEditingThis
                              ? 'ring-1 ring-sky-400/50 dark:ring-sky-500/40 bg-sky-50/35 dark:bg-sky-950/20'
                              : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/35 cursor-text'
                        }`}
                      >
                        {isEditingThis ? (
                          <SeamlessEditableText
                            blockId={block.id}
                            value={contentText}
                            ariaLabel={`Edit paragraph ${idx + 1}`}
                            placeholder="Write text for this paragraph…"
                            onChange={(nextVal) => handleUpdateCommittedText(block.id, nextVal)}
                            onPasteImages={(files, offset) => {
                              void processDroppedFiles(files, { blockId: block.id, offset });
                            }}
                            onBlur={(nextVal, relatedTarget) => {
                              const targetNode = relatedTarget as Node | null;
                              if (
                                targetNode &&
                                blockRefs.current[block.id]?.contains(targetNode)
                              ) {
                                return;
                              }
                              finishEditingTextBlock(block.id, nextVal);
                            }}
                            registerRef={(el) => {
                              editableTextRefs.current[block.id] = el;
                            }}
                          />
                        ) : (
                          <RichMessage content={contentText} variant="assistant" />
                        )}
                        <div
                          contentEditable={false}
                          data-no-line-scan="true"
                          onClick={(e) => e.stopPropagation()}
                          className={`absolute -top-2.5 right-1 z-30 flex items-center gap-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-1 py-0.5 shadow-xs transition-opacity ${
                            isEditingThis
                              ? 'opacity-100 pointer-events-auto'
                              : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto'
                          }`}
                        >
                          <span
                            draggable
                            onDragStart={(e) => startInternalBlockDrag(e, block.id)}
                            onDragEnd={endInternalBlockDrag}
                            title="Drag to reorder"
                            className="h-5 w-5 inline-flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-grab active:cursor-grabbing"
                          >
                            <GripVertical className="w-3 h-3" />
                          </span>
                          <button
                            type="button"
                            disabled={isFirst}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => handleMoveBlock(block.id, 'up')}
                            aria-label="Move text block up"
                            title="Move up"
                            className="h-5 w-5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30 inline-flex items-center justify-center"
                          >
                            <ArrowUp className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            disabled={isLast}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => handleMoveBlock(block.id, 'down')}
                            aria-label="Move text block down"
                            title="Move down"
                            className="h-5 w-5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30 inline-flex items-center justify-center"
                          >
                            <ArrowDown className="w-3 h-3" />
                          </button>
                          {isEditingThis && canSplit ? (
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => handleSplitTextBlock(block.id)}
                              aria-label="Split text block"
                              title="Split at cursor or paragraph break"
                              className="h-5 w-5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center justify-center"
                            >
                              <Scissors className="w-3 h-3" />
                            </button>
                          ) : null}
                          {nextIsText ? (
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => handleMergeWithNext(block.id)}
                              aria-label="Merge with next paragraph"
                              title="Merge with next paragraph"
                              className="h-5 w-5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center justify-center"
                            >
                              <Merge className="w-3 h-3" />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => handleRemoveCommittedTextBlock(block.id)}
                            aria-label="Delete paragraph"
                            title="Delete paragraph"
                            className="h-5 w-5 rounded text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-600 dark:hover:text-red-400 inline-flex items-center justify-center"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  }

                  const fig = block.figureId ? figureMap.get(block.figureId) : undefined;
                  if (!fig || !fig.image.dataUrl) return null;
                  const figCode = fig.code || block.figureCode;
                  const imageLabel = figureLabelByBlockId.get(block.id) || formatTextbookImageLabel(figCode, 1);
                  const captionValue = block.caption ?? fig.caption ?? '';
                  const isSelected = selectedFigureBlockId === block.id;

                  return (
                    <div key={block.id} className="contents">
                      {showPlaceholderBefore ? renderExactDragPlaceholder() : null}
                      <motion.figure
                        layout={Boolean(activeFigureDrag) ? false : true}
                        transition={{ layout: SPRING_LAYOUT }}
                        ref={(el) => {
                          blockRefs.current[block.id] = el;
                        }}
                        tabIndex={0}
                        aria-selected={isSelected}
                        aria-label={`${captionValue || imageLabel}. Click to select, hold and drag to reorder, double-click to zoom, or press Delete to remove.`}
                        data-figure-code={figCode || ''}
                        data-figure-label={imageLabel}
                        data-figure-align="full"
                        data-figure-width={100}
                        data-selected={isSelected ? 'true' : 'false'}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedFigureBlockId(block.id);
                        }}
                        onDragOver={(e) => {
                          if (!draggingBlockId) return;
                          e.preventDefault();
                          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                          setDragOverBlockId(block.id);
                        }}
                        onDrop={(e) => {
                          const srcId = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
                          if (!srcId) return;
                          e.preventDefault();
                          e.stopPropagation();
                          endInternalBlockDrag();
                          handleReorderBlocks(srcId, block.id);
                        }}
                        className={`group relative ${isSelected ? 'z-30' : 'z-20'} clear-both w-full mb-4 rounded-lg border bg-white dark:bg-slate-950 overflow-visible focus:outline-none ${
                          isDropTarget || isSelected
                            ? 'border-sky-500 ring-2 ring-sky-500/25 shadow-sm'
                            : 'border-slate-200 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-600 shadow-2xs'
                        }`}
                      >
                        <div className="p-2.5">
                          <button
                            type="button"
                            onPointerDown={(e) => startFigurePointerDrag(e, block.id, false)}
                            aria-label={
                              isSelected
                                ? `${captionValue || imageLabel} selected. Hold and drag to move, double-click to zoom, or press Delete to remove.`
                                : `Select or hold to move ${captionValue || imageLabel}`
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              if (suppressFigureClickRef.current) return;
                              setSelectedFigureBlockId(block.id);
                            }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              setLightboxFigure({
                                src: fig.image.dataUrl!,
                                caption: captionValue,
                                label: imageLabel,
                              });
                            }}
                            className="block w-full overflow-hidden rounded-md bg-slate-50/50 dark:bg-slate-950 focus-visible:outline-2 focus-visible:outline-sky-500 cursor-grab active:cursor-grabbing select-none"
                          >
                            <img
                              src={fig.image.dataUrl}
                              alt={captionValue || imageLabel}
                              draggable={false}
                              referrerPolicy="no-referrer"
                              className="w-full max-h-[26rem] object-contain select-none pointer-events-none"
                            />
                          </button>

                          {/* Clean descriptive title directly under the full-width image */}
                          <figcaption className="mt-1.5 flex items-center text-xs">
                            <input
                              type="text"
                              dir="auto"
                              aria-label={`Title for ${imageLabel}`}
                              title={captionValue || imageLabel}
                              value={captionValue}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedFigureBlockId(block.id);
                              }}
                              onChange={(e) => handleUpdateFigureCaption(fig.id, e.target.value)}
                              placeholder="Add title under image…"
                              className="bidi-plaintext w-full bg-transparent text-xs text-slate-600 dark:text-slate-300 placeholder:text-slate-400 dark:placeholder:text-slate-500 rounded px-1 py-0.5 border border-transparent hover:border-slate-200 dark:hover:border-slate-700 focus:border-sky-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none"
                            />
                          </figcaption>
                        </div>
                      </motion.figure>
                    </div>
                  );
                })}

                {activeDragTarget && activeDragTarget.blockIndex >= visibleBlocks.length
                  ? renderExactDragPlaceholder()
                  : null}

              {/* Seamless Writing Canvas below blocks — commits into formatted paragraphs on blur */}
              {activeFigureDrag && activeFigureDrag.hadTailText ? null : (
                <div
                  ref={tailDropZoneRef}
                  onClick={(e) => {
                    if (e.target === e.currentTarget && tailEditableRef.current) {
                      focusEditableAtPointOrEnd(tailEditableRef.current);
                    }
                  }}
                  onDragOver={(e) => {
                    if (!draggingBlockId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                    setDragOverBlockId('__tail__');
                  }}
                  onDrop={(e) => {
                    const srcId = e.dataTransfer?.getData(BLOCK_DRAG_MIME) || draggingBlockId;
                    if (!srcId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    endInternalBlockDrag();
                    handleMoveBlockToTail(srcId);
                  }}
                  className={
                    visibleBlocks.length > 0 || Boolean(activeFigureDrag)
                      ? `clear-both relative rounded-lg transition-colors ${
                          dragOverBlockId === '__tail__'
                            ? 'ring-2 ring-sky-500/40 bg-sky-50/40 dark:bg-sky-950/20 px-2 pb-2'
                            : ''
                        }`
                      : 'clear-both relative'
                  }
                >
                  <SeamlessEditableText
                    blockId={tailBlockId}
                    value={tailText}
                    ariaLabel="Textbook text"
                    placeholder={
                      visibleBlocks.length === 0 && !activeFigureDrag
                        ? 'Write or paste textbook text here, paste an image (Ctrl+V), or drop images / book pages…'
                        : 'Continue writing…'
                    }
                    className={
                      visibleBlocks.length > 0
                        ? 'min-h-[110px]'
                        : 'min-h-[320px]'
                    }
                    onChange={handleTailTextChange}
                    onBlur={(_nextVal, relatedTarget) => {
                      const targetNode = relatedTarget as Node | null;
                      if (targetNode && tailDropZoneRef.current?.contains(targetNode)) {
                        return;
                      }
                      commitTailTextToBlocks();
                    }}
                    onPasteImages={(files, offset) => {
                      void processDroppedFiles(files, { blockId: tailBlockId, offset });
                    }}
                    registerRef={(el) => {
                      tailEditableRef.current = el;
                    }}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Unified Drag & Drop Overlay inside the Single Frame */}
        {isDraggingFiles && !isAnalyzing ? (
          <div className="absolute inset-0 z-20 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs p-4 flex">
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={handleExternalDrop}
              className="flex-1 rounded-lg border-2 border-dashed border-sky-400 dark:border-sky-600 bg-sky-50/60 dark:bg-sky-950/35 flex flex-col items-center justify-center text-center p-6 gap-2.5"
            >
              <div className="w-11 h-11 rounded-xl bg-white dark:bg-slate-900 border border-sky-200 dark:border-sky-800 flex items-center justify-center text-sky-600 dark:text-sky-400">
                <ImagePlus className="w-5 h-5" />
              </div>
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Drop images, textbook pages, or text
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-400 max-w-sm">
                Images insert across the full width with an extracted title, and textbook pages convert into cleanly formatted paragraphs you can click to edit.
              </p>
            </div>
          </div>
        ) : null}
      </section>

      {/* Solid lifted image card following the pointer (no ghost translucency) */}
      {activeFigureDrag ? (
        <div
          ref={dragFloatingCardRef}
          aria-hidden="true"
          data-drag-floating-card="true"
          style={{
            left: activeFigureDrag.startRect.left,
            top: activeFigureDrag.startRect.top,
            width: activeFigureDrag.startRect.width,
            transform: 'translate3d(0px, 0px, 0) scale(1.02)',
          }}
          className="fixed z-60 pointer-events-none rounded-lg border-2 border-sky-500 bg-white dark:bg-slate-950 p-2.5 shadow-2xl ring-2 ring-sky-500/30 select-none"
        >
          <div className="w-full overflow-hidden rounded-md bg-slate-50/50 dark:bg-slate-950">
            <img
              src={activeFigureDrag.src}
              alt={activeFigureDrag.caption || activeFigureDrag.imageLabel}
              draggable={false}
              className="w-full max-h-[26rem] object-contain"
            />
          </div>
          {activeFigureDrag.caption ? (
            <div className="mt-1.5 px-1 py-0.5 text-xs text-slate-600 dark:text-slate-300 truncate">
              {activeFigureDrag.caption}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Lightbox for figures */}
      {lightboxFigure ? (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-6"
          onClick={() => setLightboxFigure(null)}
        >
          <div
            className="relative max-w-6xl max-h-full flex flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setLightboxFigure(null)}
              aria-label="Close figure preview"
              className="self-end h-8 w-8 rounded-full bg-white/15 hover:bg-white/25 text-white inline-flex items-center justify-center"
            >
              <X className="w-4 h-4" />
            </button>
            <img
              src={lightboxFigure.src}
              alt={lightboxFigure.caption || lightboxFigure.label}
              draggable={false}
              referrerPolicy="no-referrer"
              className="max-h-[78vh] max-w-full rounded-lg bg-white shadow-2xl object-contain select-none"
            />
            {lightboxFigure.caption && lightboxFigure.caption !== lightboxFigure.label ? (
              <p
                dir="auto"
                className="bidi-plaintext text-xs text-slate-200 text-center max-w-2xl"
              >
                {lightboxFigure.caption}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
