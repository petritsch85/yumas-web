'use client';

/**
 * Two personal to-do lists side by side, each a stack of sections: "General"
 * first, then whatever projects the user adds, and an archive of what is done
 * at the bottom. Each login sees only its own.
 */

import { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, FolderInput, Loader2, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';

type Level = 'red' | 'amber' | 'green';
type Todo = { id: string; text: string; level?: Level };
type Section = { id: string; name: string; todos: Todo[] };
type ListKey = 'd1' | 'private';
type Lists = Record<ListKey, Section[]> & { archived: Record<ListKey, number> };
type ArchivedTodo = { id: string; text: string; section: string; doneAt: number };

const QUERY = ['todo-sections'];
const GENERAL = 'general';

/** The traffic light in front of a to-do. */
const LEVELS: { key: Level; name: string; dot: string }[] = [
  { key: 'red', name: 'High', dot: 'border-[#DC2626] bg-[#DC2626]' },
  { key: 'amber', name: 'Medium', dot: 'border-[#F59E0B] bg-[#F59E0B]' },
  { key: 'green', name: 'Low', dot: 'border-[#16A34A] bg-[#16A34A]' },
];

const INPUT = 'min-w-0 flex-1 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:border-[#2E7D32]';
const PRIMARY = 'flex shrink-0 items-center gap-1.5 rounded-lg bg-[#1B5E20] hover:bg-[#164a1a] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';
const SECONDARY = 'flex shrink-0 items-center gap-1 rounded-md border border-gray-300 bg-white px-2 py-1 text-xs font-semibold text-gray-700 hover:border-[#2E7D32] hover:text-[#1B5E20] disabled:opacity-50';

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: object, query = '') {
  const res = await fetch(`/api/todos${query}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `Failed (${res.status})`);
  return json;
}

/** Which sections are folded out, remembered in this browser. General starts open, the others closed. */
const OPEN_KEY = 'yumas-todo-open';
function readOpen(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}') ?? {}; } catch { return {}; }
}
function rememberOpen(key: string, open: boolean) {
  try { localStorage.setItem(OPEN_KEY, JSON.stringify({ ...readOpen(), [key]: open })); } catch { /* not remembered */ }
}
const openKey = (list: ListKey, section: string) => `${list}/${section}`;

function useFold(key: string, openAtFirst: boolean) {
  const [open, setOpen] = useState(() => readOpen()[key] ?? openAtFirst);
  return [open, () => { rememberOpen(key, !open); setOpen(!open); }] as const;
}

/** Shows a change at once, then reads the lists again. */
function useChange(list: ListKey) {
  const qc = useQueryClient();
  return async (f: (sections: Section[]) => Section[]) => {
    await qc.cancelQueries({ queryKey: QUERY });
    qc.setQueryData<Lists>(QUERY, old => (old ? { ...old, [list]: f(old[list]) } : old));
    qc.invalidateQueries({ queryKey: QUERY });
  };
}

export default function TodoPage() {
  const { data, isLoading, error } = useQuery<Lists>({ queryKey: QUERY, queryFn: () => call('GET'), staleTime: 0 });
  return (
    <div className="p-4 md:p-6">
      {error && (
        <div className="mb-4 px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
          {(error as Error).message}
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-8 md:gap-6 items-start">
        <Column list="d1" title="D1" sections={data?.d1} archived={data?.archived.d1} loading={isLoading} />
        <Column list="private" title="Private" sections={data?.private} archived={data?.archived.private} loading={isLoading} />
      </div>
    </div>
  );
}

function Column({ list, title, sections, archived, loading }: {
  list: ListKey; title: string; sections?: Section[]; archived?: number; loading: boolean;
}) {
  const change = useChange(list);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => { setAdding(false); setName(''); setError(null); };

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true); setError(null);
    try {
      const section = await call('POST', { list, name }) as Section;
      rememberOpen(openKey(list, section.id), true); // a new section is there to be filled
      await change(all => [...all, section]);
      close();
    } catch (err) { setError((err as Error).message); }
    setSaving(false);
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-bold text-gray-900">{title}</h2>
        {!adding && (
          <button onClick={() => setAdding(true)} disabled={!sections} className={SECONDARY}>
            <Plus size={12} />Add section
          </button>
        )}
      </div>

      {adding && (
        <form onSubmit={save} className="rounded-xl border border-gray-200 bg-white p-4">
          <div className="flex gap-2">
            <input autoFocus value={name} onChange={e => setName(e.target.value)} maxLength={60}
              onKeyDown={e => { if (e.key === 'Escape') close(); }}
              placeholder="Section name" aria-label={`New section in ${title}`} className={INPUT} />
            <button type="submit" disabled={saving || !name.trim()} className={PRIMARY}>
              {saving && <Loader2 size={14} className="animate-spin" />}Add
            </button>
            <button type="button" onClick={close} className="shrink-0 px-2 text-sm text-gray-500 hover:text-gray-800">Cancel</button>
          </div>
          {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
        </form>
      )}

      {loading && <Loader2 size={16} className="animate-spin text-gray-400" />}
      {sections?.map(s => <Tile key={s.id} list={list} section={s} others={sections.filter(o => o.id !== s.id)} />)}
      {sections && <Archive list={list} count={archived ?? 0} sections={sections} />}
    </div>
  );
}

function FoldHeader({ name, count, open, onToggle }: { name: string; count: number; open: boolean; onToggle: () => void }) {
  return (
    <h3 className="min-w-0 flex-1 text-base font-bold text-gray-900">
      <button onClick={onToggle} aria-expanded={open} className="flex w-full items-start gap-2 text-left">
        {open ? <ChevronDown size={18} className="mt-[3px] shrink-0 text-gray-400" />
          : <ChevronRight size={18} className="mt-[3px] shrink-0 text-gray-400" />}
        <span className="min-w-0 break-words">{name}</span>
        <span className="mt-[2px] shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600">{count}</span>
      </button>
    </h3>
  );
}

const ARCHIVE_PAGE = 100;

/** Filled only by "Done". Its texts are fetched when it is folded out, so a long archive costs nothing until then. */
function Archive({ list, count, sections }: { list: ListKey; count: number; sections: Section[] }) {
  const change = useChange(list);
  const [open, toggle] = useFold(openKey(list, 'archive'), false);
  const [limit, setLimit] = useState(ARCHIVE_PAGE);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The key starts like the lists' own, so every change refreshes the archive too.
  const { data, error: loadError, isFetching } = useQuery<ArchivedTodo[]>({
    queryKey: [...QUERY, 'archive', list, limit],
    queryFn: () => call('GET', undefined, `?archive=${list}&limit=${limit}`),
    enabled: open, staleTime: 0, placeholderData: keepPreviousData,
  });

  async function restore(todo: ArchivedTodo) {
    setBusy(todo.id); setError(null);
    try {
      await call('PATCH', { list, restore: todo.id });
      await change(all => all);
    } catch (err) { setError((err as Error).message); }
    setBusy(null);
  }

  const shownError = error ?? (loadError as Error | null)?.message;
  return (
    <section className="rounded-xl border border-gray-200 bg-gray-50 p-4 md:p-5">
      <FoldHeader name="Archive" count={count} open={open} onToggle={toggle} />
      {open && (
        <div className="mt-3">
          {shownError && <p className="mb-3 text-sm text-red-700">{shownError}</p>}
          {!data && isFetching && <Loader2 size={16} className="animate-spin text-gray-400" />}
          {data?.length === 0 && <p className="text-sm text-gray-500">Nothing done yet.</p>}
          <ul className="divide-y divide-gray-200">
            {data?.map(todo => (
              <li key={todo.id} className="flex items-start gap-3 py-2">
                <Check aria-hidden size={14} className="mt-[3px] shrink-0 text-[#2E7D32]" />
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm text-gray-700">{todo.text}</p>
                  <p className="text-xs text-gray-500">
                    {[new Date(todo.doneAt).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }),
                      sections.find(s => s.id === todo.section)?.name].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <button onClick={() => restore(todo)} disabled={busy === todo.id} className={SECONDARY}>
                  {busy === todo.id ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}Restore
                </button>
              </li>
            ))}
          </ul>
          {data && data.length >= limit && count > limit && (
            <button onClick={() => setLimit(limit + ARCHIVE_PAGE)} disabled={isFetching} className={`${SECONDARY} mt-3`}>Show more</button>
          )}
        </div>
      )}
    </section>
  );
}

function Tile({ list, section, others }: { list: ListKey; section: Section; others: Section[] }) {
  const change = useChange(list);
  const [open, toggle] = useFold(openKey(list, section.id), section.id === GENERAL);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const changeTodos = (f: (todos: Todo[]) => Todo[]) =>
    change(all => all.map(s => (s.id === section.id ? { ...s, todos: f(s.todos) } : s)));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || saving) return;
    setSaving(true); setError(null);
    try {
      const todo = await call('POST', { list, section: section.id, text }) as Todo;
      await changeTodos(todos => [...todos, todo]);
      setText('');
    } catch (err) { setError((err as Error).message); }
    setSaving(false);
  }

  async function edit(todo: Todo, next: string) {
    const changed = await call('PATCH', { list, section: section.id, id: todo.id, text: next }) as Todo;
    await changeTodos(todos => todos.map(t => (t.id === todo.id ? changed : t)));
  }

  async function rate(todo: Todo, level: Level | null) {
    setBusy(todo.id); setError(null);
    try {
      const changed = await call('PATCH', { list, section: section.id, id: todo.id, level }) as Todo;
      await changeTodos(todos => todos.map(t => (t.id === todo.id ? changed : t)));
    } catch (err) { setError((err as Error).message); }
    setBusy(null);
  }

  async function move(todo: Todo, to: string) {
    setBusy(todo.id); setError(null);
    try {
      const { id } = await call('PATCH', { list, section: section.id, id: todo.id, to }) as { id: string };
      await change(all => all.map(s =>
        s.id === section.id ? { ...s, todos: s.todos.filter(t => t.id !== todo.id) }
        : s.id === to ? { ...s, todos: [...s.todos, { ...todo, id }] }
        : s));
    } catch (err) { setError((err as Error).message); }
    setBusy(null);
  }

  async function done(todo: Todo) {
    if (!window.confirm(`Mark as done and move to the archive?\n\n${todo.text}`)) return;
    setBusy(todo.id); setError(null);
    try {
      await call('DELETE', { list, section: section.id, id: todo.id });
      await changeTodos(todos => todos.filter(t => t.id !== todo.id));
    } catch (err) { setError((err as Error).message); }
    setBusy(null);
  }

  async function remove() {
    if (!window.confirm(`Remove the section "${section.name}"?`)) return;
    setBusy(section.id); setError(null);
    try {
      await call('DELETE', { list, section: section.id });
      await change(all => all.filter(s => s.id !== section.id));
    } catch (err) { setError((err as Error).message); }
    setBusy(null);
  }

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4 md:p-5">
      <div className="flex items-start justify-between gap-3">
        <FoldHeader name={section.name} count={section.todos.length} open={open} onToggle={toggle} />
        {section.id !== GENERAL && section.todos.length === 0 && (
          <button onClick={remove} disabled={busy === section.id} title="Remove this section"
            aria-label={`Remove the section ${section.name}`}
            className="shrink-0 p-1 text-gray-400 hover:text-red-600 disabled:opacity-50">
            {busy === section.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
          </button>
        )}
      </div>

      {error && <p className="mt-3 text-sm text-red-700">{error}</p>}

      {/* Hidden rather than removed, so half-typed text survives folding. */}
      <div hidden={!open} className="mt-3">
      <form onSubmit={save} className="mb-3 flex gap-2">
        <input value={text} onChange={e => setText(e.target.value)} maxLength={1000}
          placeholder="New to do" aria-label={`New to do for ${section.name}`} className={INPUT} />
        <button type="submit" disabled={saving || !text.trim()} className={PRIMARY}>
          {saving && <Loader2 size={14} className="animate-spin" />}Save
        </button>
      </form>

      {section.todos.length === 0 && <p className="text-sm text-gray-400">Nothing to do.</p>}
      <ul className="divide-y divide-gray-100">
        {section.todos.map(todo => (
          <Row key={todo.id} todo={todo} busy={busy === todo.id} others={others} onEdit={edit} onRate={rate} onMove={move} onDone={done} />
        ))}
      </ul>
      </div>
    </section>
  );
}

function Row({ todo, busy, others, onEdit, onRate, onMove, onDone }: {
  todo: Todo; busy: boolean; others: Section[]; onEdit: (todo: Todo, text: string) => Promise<void>;
  onRate: (todo: Todo, level: Level | null) => void; onMove: (todo: Todo, to: string) => void; onDone: (todo: Todo) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null); // null = not editing
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => { setDraft(null); setError(null); };

  async function save() {
    const text = (draft ?? '').trim();
    if (!text || saving) return;
    if (text === todo.text) return close();
    setSaving(true); setError(null);
    try { await onEdit(todo, text); close(); }
    catch (err) { setError((err as Error).message); }
    setSaving(false);
  }

  if (draft !== null) {
    return (
      <li className="py-2">
        <div className="flex items-start gap-2">
          <textarea autoFocus value={draft} onChange={e => setDraft(e.target.value)} maxLength={1000}
            rows={Math.min(6, Math.ceil(draft.length / 60) || 1)} disabled={saving} aria-label="Edit to do"
            onFocus={e => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); save(); }
              if (e.key === 'Escape' && !saving) close();
            }}
            className={`${INPUT} resize-none`} />
          <button onClick={save} disabled={saving || !draft.trim()} className={PRIMARY}>
            {saving && <Loader2 size={14} className="animate-spin" />}Save
          </button>
          <button onClick={close} disabled={saving} className="shrink-0 px-1 py-2 text-sm text-gray-500 hover:text-gray-800">Cancel</button>
        </div>
        {error && <p className="mt-1 text-sm text-red-700">{error}</p>}
      </li>
    );
  }

  const level = LEVELS.find(l => l.key === todo.level);
  return (
    <li className="flex items-start gap-2 py-2">
      {/* The browser's own menu, laid invisibly over the light. */}
      <span title={`Importance: ${level?.name ?? 'not set'}`}
        className="relative -ml-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-gray-100 focus-within:ring-2 focus-within:ring-[#2E7D32]">
        <span aria-hidden className={`h-3 w-3 rounded-full border-2 ${level?.dot ?? 'border-gray-300 bg-white'} ${busy ? 'opacity-40' : ''}`} />
        <select value={todo.level ?? ''} disabled={busy} onChange={e => onRate(todo, (e.target.value || null) as Level | null)}
          aria-label={`Importance of "${todo.text}"`}
          className="absolute inset-0 h-full w-full cursor-pointer text-sm text-gray-900 opacity-0">
          <option value="red">🔴 High</option>
          <option value="amber">🟠 Medium</option>
          <option value="green">🟢 Low</option>
          <option value="">⚪ Not set</option>
        </select>
      </span>
      <span className="mt-0.5 min-w-0 flex-1 break-words text-sm text-gray-900">{todo.text}</span>
      <div className="flex shrink-0 gap-2">
        <button onClick={() => setDraft(todo.text)} disabled={busy} className={SECONDARY}>
          <Pencil size={12} />Edit
        </button>
        {others.length > 0 && (
          // The browser's own menu, laid invisibly over the button.
          <span className={`relative ${SECONDARY} focus-within:border-[#2E7D32]`} title="Move to another section">
            <FolderInput size={14} />
            <select value="" disabled={busy} onChange={e => onMove(todo, e.target.value)}
              aria-label={`Move "${todo.text}" to another section`}
              className="absolute inset-0 h-full w-full cursor-pointer text-sm text-gray-900 opacity-0">
              <option value="" disabled>Move to…</option>
              {others.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </span>
        )}
        <button onClick={() => onDone(todo)} disabled={busy} className={SECONDARY}>
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}Done
        </button>
      </div>
    </li>
  );
}
