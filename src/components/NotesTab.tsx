import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { NoteData } from '../types/talk';
import { RichMessage } from './RichMessage';

interface NotesTabProps {
  chatId: string;
  note: NoteData;
  onSaveNote: (chatId: string, nextNote: NoteData) => Promise<void>;
}

export function NotesTab({ chatId, note, onSaveNote }: NotesTabProps) {
  const [body, setBody] = useState(note.body);
  const [saveFailed, setSaveFailed] = useState(false);
  const [isEditing, setIsEditing] = useState(!note.body.trim());

  const containerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingBodyRef = useRef<string | null>(null);
  const activeChatRef = useRef(chatId);
  const onSaveNoteRef = useRef(onSaveNote);
  onSaveNoteRef.current = onSaveNote;

  useEffect(() => {
    activeChatRef.current = chatId;
    setBody(note.body);
    setIsEditing(!note.body.trim());
    setSaveFailed(false);
    pendingBodyRef.current = null;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [chatId, note.body]);

  useEffect(() => {
    if (!isEditing) return;
    textareaRef.current?.focus();
    const onGlobalPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!containerRef.current || !target || !containerRef.current.contains(target)) {
        if ((textareaRef.current?.value ?? '').trim()) {
          setIsEditing(false);
        }
      }
    };
    window.addEventListener('pointerdown', onGlobalPointerDown, true);
    return () => window.removeEventListener('pointerdown', onGlobalPointerDown, true);
  }, [isEditing]);

  const scheduleSave = (nextBody: string) => {
    setSaveFailed(false);
    pendingBodyRef.current = nextBody;
    if (timerRef.current) clearTimeout(timerRef.current);
    const targetChatId = chatId;
    timerRef.current = setTimeout(async () => {
      timerRef.current = null;
      const bodyToSave = pendingBodyRef.current ?? nextBody;
      pendingBodyRef.current = null;
      try {
        await onSaveNoteRef.current(targetChatId, {
          title: '',
          body: bodyToSave,
          tags: [],
          updatedAt: Date.now(),
        });
        if (activeChatRef.current === targetChatId) {
          setSaveFailed(false);
        }
      } catch {
        if (activeChatRef.current === targetChatId) {
          setSaveFailed(true);
        }
      }
    }, 600);
  };

  useEffect(() => {
    const mountedChatId = chatId;
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (pendingBodyRef.current !== null) {
        const bodyToSave = pendingBodyRef.current;
        pendingBodyRef.current = null;
        void onSaveNoteRef
          .current(mountedChatId, {
            title: '',
            body: bodyToSave,
            tags: [],
            updatedAt: Date.now(),
          })
          .catch(() => {});
      }
    };
  }, [chatId]);

  const showEditor = isEditing || !body.trim();

  return (
    <div
      ref={containerRef}
      className="flex-1 min-h-0 flex flex-col bg-white dark:bg-slate-900 px-6 sm:px-8 pt-14 pb-6"
    >
      {saveFailed ? (
        <div
          role="alert"
          className="mb-3 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 flex items-center gap-2 text-xs text-red-700 dark:text-red-300 shrink-0"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>Save failed</span>
        </div>
      ) : null}

      {showEditor ? (
        <textarea
          ref={textareaRef}
          id="note-body"
          aria-label="Conversation notes"
          dir="auto"
          value={body}
          onChange={(e) => {
            const v = e.target.value;
            setBody(v);
            scheduleSave(v);
          }}
          onBlur={() => {
            if (body.trim()) {
              setIsEditing(false);
            }
          }}
          placeholder="Write key formulas, highlights (==term==, @@concept@@, ^^A -> B^^, %%recall%%), or notes for this chat…"
          className="doc-scroll bidi-plaintext flex-1 min-h-0 w-full bg-transparent text-[15px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 leading-relaxed focus:outline-none resize-none"
        />
      ) : (
        <div
          onClick={() => {
            const selText = window.getSelection()?.toString() || '';
            if (selText.length > 0) return;
            setIsEditing(true);
          }}
          className="doc-scroll flex-1 min-h-0 overflow-y-auto rounded-lg px-2 -mx-2 py-1 hover:bg-slate-50/70 dark:hover:bg-slate-800/30 transition-colors cursor-text"
        >
          <RichMessage content={body} variant="assistant" />
        </div>
      )}
    </div>
  );
}
