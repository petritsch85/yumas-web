import { randomUUID } from 'crypto';
import { getSupabaseAdmin } from '@/lib/supabase-admin';

/**
 * The To Do page's lists, one set per login.
 *
 * Each to-do is a small file of its own in a private bucket that only the
 * server can open: <user>/<list>/<time>_<id>.json. One file each, so adding in
 * two tabs at once loses nothing. "Done" moves the file to <user>/done/ rather
 * than deleting it, so a mistaken click can be undone by hand.
 */
export const TODO_BUCKET = 'todos';
export const TODO_LISTS = ['d1', 'private'] as const;
export type TodoList = (typeof TODO_LISTS)[number];
export type Todo = { id: string; text: string };
export const TODO_MAX_LENGTH = 1000;

export const isTodoList = (v: unknown): v is TodoList => TODO_LISTS.includes(v as TodoList);
const ID = /^\d+_[0-9a-f-]{36}$/;

const bucket = () => getSupabaseAdmin().storage.from(TODO_BUCKET);

export async function readTodos(userId: string, list: TodoList): Promise<Todo[]> {
  const { data, error } = await bucket().list(`${userId}/${list}`, { limit: 1000, sortBy: { column: 'name', order: 'asc' } });
  if (error) throw new Error(error.message);
  const ids = (data ?? []).map(f => f.name.replace(/\.json$/, '')).filter(id => ID.test(id));
  const todos = await Promise.all(ids.map(async id => {
    const { data: file, error: e } = await bucket().download(`${userId}/${list}/${id}.json`);
    if (e || !file) throw new Error(e?.message ?? 'A to-do could not be read.');
    return { id, text: String(JSON.parse(await file.text()).text ?? '') };
  }));
  return todos;
}

export async function addTodo(userId: string, list: TodoList, text: string): Promise<Todo> {
  const id = `${Date.now()}_${randomUUID()}`;
  const { error } = await bucket().upload(`${userId}/${list}/${id}.json`,
    Buffer.from(JSON.stringify({ text })), { contentType: 'application/json' });
  if (error) throw new Error(error.message);
  return { id, text };
}

export async function finishTodo(userId: string, list: TodoList, id: string): Promise<void> {
  if (!ID.test(id)) throw new Error('Unknown to-do.');
  const { error } = await bucket().move(`${userId}/${list}/${id}.json`, `${userId}/done/${list}_${id}.json`);
  if (error) throw new Error(error.message);
}
