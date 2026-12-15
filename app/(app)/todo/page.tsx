'use client';

/** Two personal to-do lists side by side. Each login sees only its own. */

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Loader2 } from 'lucide-react';

type Todo = { id: string; text: string };
type Lists = { d1: Todo[]; private: Todo[] };
type ListKey = keyof Lists;

const QUERY = ['todos'];

async function call(method: 'GET' | 'POST' | 'DELETE', body?: object) {
  const res = await fetch('/api/todos', {
    method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `Failed (${res.status})`);
  return json;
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
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 md:gap-6 items-start">
        <Column list="d1" title="D1" todos={data?.d1} loading={isLoading} />
        <Column list="private" title="Private" todos={data?.private} loading={isLoading} />
      </div>
    </div>
  );
}

function Column({ list, title, todos, loading }: { list: ListKey; title: string; todos?: Todo[]; loading: boolean }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [finishing, setFinishing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const change = (f: (items: Todo[]) => Todo[]) =>
    qc.setQueryData<Lists>(QUERY, old => (old ? { ...old, [list]: f(old[list]) } : old));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || saving) return;
    setSaving(true); setError(null);
    try {
      const todo = await call('POST', { list, text }) as Todo;
      await qc.cancelQueries({ queryKey: QUERY });
      change(items => [...items, todo]);
      setText('');
      qc.invalidateQueries({ queryKey: QUERY });
    } catch (err) { setError((err as Error).message); }
    setSaving(false);
  }

  async function done(todo: Todo) {
    if (!window.confirm(`Mark as done?\n\n${todo.text}`)) return;
    setFinishing(todo.id); setError(null);
    try {
      await call('DELETE', { list, id: todo.id });
      await qc.cancelQueries({ queryKey: QUERY });
      change(items => items.filter(t => t.id !== todo.id));
      qc.invalidateQueries({ queryKey: QUERY });
    } catch (err) { setError((err as Error).message); }
    setFinishing(null);
  }

  return (
    <section className="min-w-0 rounded-xl border border-gray-200 bg-white p-4 md:p-5">
      <h2 className="text-lg font-bold text-gray-900 mb-3">{title}</h2>

      <form onSubmit={save} className="flex gap-2 mb-4">
        <input value={text} onChange={e => setText(e.target.value)} maxLength={1000}
          placeholder="New to do" aria-label={`New to do for ${title}`}
          className="min-w-0 flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:border-[#2E7D32]" />
        <button type="submit" disabled={saving || !text.trim()}
          className="flex items-center gap-1.5 rounded-lg bg-[#1B5E20] hover:bg-[#164a1a] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
          {saving && <Loader2 size={14} className="animate-spin" />}Save
        </button>
      </form>

      {error && <p className="mb-3 text-sm text-red-700">{error}</p>}

      {loading && <Loader2 size={16} className="animate-spin text-gray-400" />}
      {todos?.length === 0 && <p className="text-sm text-gray-400">Nothing to do.</p>}
      <ul className="divide-y divide-gray-100">
        {todos?.map(todo => (
          <li key={todo.id} className="flex items-start gap-3 py-2">
            <span aria-hidden className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#2E7D32]" />
            <span className="min-w-0 flex-1 break-words text-sm text-gray-900">{todo.text}</span>
            <button onClick={() => done(todo)} disabled={finishing === todo.id}
              className="flex shrink-0 items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs font-semibold text-gray-700 hover:border-[#2E7D32] hover:text-[#1B5E20] disabled:opacity-50">
              {finishing === todo.id ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}Done
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
