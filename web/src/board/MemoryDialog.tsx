// Project memory: what was learned about the project, one note each, given to every agent vibeboard
// starts on it. Agents add notes with the MCP tool remember; the owner adds, edits and removes
// them here. Owner only.
import { useCallback, useContext, useEffect, useState } from "react";
import type { MemoryNote } from "../../../src/shared/types";
import { api } from "../api";
import { action, useAppStore } from "../state";
import { Badge, Button, Callout, Dialog, ErrorState, IconButton, RelativeTime, SkeletonText, TextArea, toast } from "../ui";
import { BoardContext } from "./context";

const MAX_CHARS = 600;

export function MemoryDialog({ open, onClose, slug: slugProp }: { open: boolean; onClose: () => void; /** Outside the board (the project nav); on the board it comes from the board. */ slug?: string }) {
  const ctx = useContext(BoardContext);
  const slug = slugProp ?? ctx?.slug ?? "";
  const [notes, setNotes] = useState<MemoryNote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setError(null);
    api.memory(slug).then(setNotes, (err: Error) => setError(err.message));
  }, [slug]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  const add = async () => {
    const text = draft.trim();
    if (!text) return;
    setBusy(true);
    const saved = await action(() => api.addMemory(slug, text));
    setBusy(false);
    if (!saved) return;
    setDraft("");
    if (saved.duplicate) toast.info("Already in the memory");
    load();
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      title="Project memory"
      icon="sparkle"
      description="What was learned about this project, given to every agent vibeboard starts on it, so the next thread does not rediscover it. Agents add notes with remember as they learn; edit or remove any. Kept on this Mac, not in the repo (guidance for everyone goes in vibeboard.config.json agent.instructions)."
      footer={
        <Button variant="ghost" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="memory">
        {error ? (
          <ErrorState size="compact" error={error} onRetry={load} />
        ) : !notes ? (
          <SkeletonText lines={4} />
        ) : (
          <>
            {notes.length === 0 && (
              <Callout tone="info" title="Nothing learned yet">
                Add what an agent should know before it starts: a setup step, a quirk of the app, a rule like "never sign up new accounts".
              </Callout>
            )}
            {notes.length > 0 && (
              <ul className="memory__list">
                {notes.map((n) => (
                  <NoteRow key={n.id} slug={slug} note={n} onChanged={load} />
                ))}
              </ul>
            )}
            <form
              className="memory__new"
              onSubmit={(e) => {
                e.preventDefault();
                void add();
              }}
            >
              <TextArea
                label="Add a note"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                minRows={2}
                maxLength={MAX_CHARS}
                placeholder="The web app 404s headless browsers: Playwright specs need a desktop Chrome userAgent."
                hint={draft.length > MAX_CHARS * 0.8 ? `${draft.length} / ${MAX_CHARS}` : "One thing per note, a sentence or two. Never credentials."}
              />
              <div className="memory__actions">
                <Button type="submit" size="sm" variant="secondary" icon="plus" loading={busy} disabled={!draft.trim()}>
                  Remember
                </Button>
              </div>
            </form>
          </>
        )}
      </div>
    </Dialog>
  );
}

function NoteRow({ slug, note, onChanged }: { slug: string; note: MemoryNote; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.text);
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(note.text), [note.text]);
  const task = useAppStore((s) => (note.taskId ? (s.tasks[note.taskId] ?? null) : null));
  const save = async () => {
    setBusy(true);
    const saved = await action(() => api.updateMemory(slug, note.id, text));
    setBusy(false);
    if (!saved) return;
    setEditing(false);
    onChanged();
  };
  const remove = async () => {
    setBusy(true);
    const ok = await action(() => api.removeMemory(slug, note.id));
    setBusy(false);
    if (ok) onChanged();
  };
  return (
    <li className="memory__note">
      {editing ? (
        <form
          className="memory__edit"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void save();
          }}
        >
          <TextArea label="Note" value={text} onChange={(e) => setText(e.target.value)} minRows={2} maxLength={MAX_CHARS} autoFocus />
          <div className="memory__actions">
            <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!text.trim() || text.trim() === note.text}>
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => (setEditing(false), setText(note.text))}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <>
          <p className="memory__text">{note.text}</p>
          <div className="memory__meta">
            {note.source === "agent" ? (
              <Badge tone="agent" size="sm" icon="robot">
                {task ? `Thread #${task.number}` : note.by}
              </Badge>
            ) : (
              <Badge tone="neutral" variant="outline" size="sm">
                {note.by}
              </Badge>
            )}
            <RelativeTime date={note.updatedAt} className="muted" />
            <span className="memory__tools">
              <IconButton icon="pen" label="Edit note" size="sm" disabled={busy} onClick={() => setEditing(true)} />
              <IconButton icon="trash" label="Remove note" size="sm" disabled={busy} onClick={() => void remove()} />
            </span>
          </div>
        </>
      )}
    </li>
  );
}
