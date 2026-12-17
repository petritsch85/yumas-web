import { randomUUID } from 'crypto';
import { getSupabaseAdmin } from '@/lib/supabase-admin';

/**
 * The To Do page's lists, one set per login.
 *
 * Two lists (D1, Private), each made of sections: "General", which is always
 * there, and any the user adds. Everything is a small file of its own in a
 * private bucket that only the server can open, so adding in two tabs at once
 * loses nothing:
 *
 *   <user>/<list>/<id>.json             a to-do in General
 *   <user>/<list>-sections/<id>.json    a section, with its name
 *   <user>/<list>-<section>/<id>.json   a to-do in that section
 *
 * "Done" moves the file to <user>/done/<folder>_<id>_<time done>.json, which is
 * what the archive shows. Removed sections go to <user>/done/ as well.
 */
export const TODO_BUCKET = 'todos';
export const TODO_LISTS = ['d1', 'private'] as const;
export type TodoList = (typeof TODO_LISTS)[number];
/** How important a to-do is, as a traffic light: red = high, amber = medium, green = low. */
export const TODO_LEVELS = ['red', 'amber', 'green'] as const;
export type TodoLevel = (typeof TODO_LEVELS)[number];
/** No level: not rated yet. */
export type Todo = { id: string; text: string; level?: TodoLevel };
export type TodoSection = { id: string; name: string; todos: Todo[] };
export const TODO_MAX_LENGTH = 1000;
export const SECTION_MAX_LENGTH = 60;
export const GENERAL = 'general';

/** A mistake the user can act on, as against a failure of the storage. */
export class TodoError extends Error {}

export const isTodoList = (v: unknown): v is TodoList => TODO_LISTS.includes(v as TodoList);
export const isTodoLevel = (v: unknown): v is TodoLevel => TODO_LEVELS.includes(v as TodoLevel);
const ID = /^\d+_[0-9a-f-]{36}$/;

const bucket = () => getSupabaseAdmin().storage.from(TODO_BUCKET);
const sectionsFolder = (list: TodoList) => `${list}-sections`;
const todoFolder = (list: TodoList, section: string) => (section === GENERAL ? list : `${list}-${section}`);

async function ids(userId: string, folder: string): Promise<string[]> {
  const { data, error } = await bucket().list(`${userId}/${folder}`, { limit: 1000, sortBy: { column: 'name', order: 'asc' } });
  if (error) throw new Error(error.message);
  return (data ?? []).filter(f => f.name.endsWith('.json')).map(f => f.name.slice(0, -5)).filter(id => ID.test(id));
}

async function readOne(userId: string, folder: string, id: string): Promise<Todo> {
  const { data, error } = await bucket().download(`${userId}/${folder}/${id}.json`);
  if (error || !data) throw new Error(error?.message ?? 'A to-do could not be read.');
  const { text, level } = JSON.parse(await data.text());
  return { id, text: String(text ?? ''), ...(isTodoLevel(level) && { level }) };
}

/** The files of one folder, oldest first. */
async function read(userId: string, folder: string): Promise<Todo[]> {
  return Promise.all((await ids(userId, folder)).map(id => readOne(userId, folder, id)));
}

async function write(userId: string, folder: string, text: string): Promise<{ id: string; text: string }> {
  const id = `${Date.now()}_${randomUUID()}`;
  const { error } = await bucket().upload(`${userId}/${folder}/${id}.json`,
    Buffer.from(JSON.stringify({ text })), { contentType: 'application/json' });
  if (error) throw new Error(error.message);
  return { id, text };
}

async function retire(userId: string, folder: string, id: string): Promise<void> {
  if (!ID.test(id)) throw new TodoError('Unknown entry.');
  const { error } = await bucket().move(`${userId}/${folder}/${id}.json`, `${userId}/done/${folder}_${id}.json`);
  if (error) throw new Error(error.message);
}

async function requireSection(userId: string, list: TodoList, section: string): Promise<void> {
  if (section === GENERAL) return;
  if (!(await ids(userId, sectionsFolder(list))).includes(section)) {
    throw new TodoError('This section no longer exists. Please reload the page.');
  }
}

export async function readSections(userId: string, list: TodoList): Promise<TodoSection[]> {
  const added = (await read(userId, sectionsFolder(list))).map(s => ({ id: s.id, name: s.text }));
  return Promise.all([{ id: GENERAL, name: 'General' }, ...added]
    .map(async s => ({ ...s, todos: await read(userId, todoFolder(list, s.id)) })));
}

export async function addSection(userId: string, list: TodoList, name: string): Promise<TodoSection> {
  const { id } = await write(userId, sectionsFolder(list), name);
  return { id, name, todos: [] };
}

/** Only an empty section goes: open to-dos must not vanish with it. */
export async function removeSection(userId: string, list: TodoList, section: string): Promise<void> {
  if (!ID.test(section)) throw new TodoError('This section cannot be removed.');
  if ((await ids(userId, todoFolder(list, section))).length) {
    throw new TodoError('This section still has open to-dos.');
  }
  await retire(userId, sectionsFolder(list), section);
}

export async function addTodo(userId: string, list: TodoList, section: string, text: string): Promise<Todo> {
  await requireSection(userId, list, section);
  return write(userId, todoFolder(list, section), text);
}

/**
 * Changes the text or the level (null = not rated) and keeps the other. The
 * result goes into a new file under the same time, so the to-do keeps its
 * place and no cached copy of the old one can come back. The old file moves to
 * <user>/edited/; if it is gone (done in another tab), the edit is undone.
 */
export async function editTodo(userId: string, list: TodoList, section: string, id: string, change: { text?: string; level?: TodoLevel | null }): Promise<Todo> {
  if (!ID.test(id)) throw new TodoError('Unknown to-do.');
  if (section !== GENERAL && !ID.test(section)) throw new TodoError('Unknown section.');
  const folder = todoFolder(list, section);
  const old = await readOne(userId, folder, id).catch(() => {
    throw new TodoError('This to-do could not be changed. Please reload the page.');
  });
  const text = change.text ?? old.text;
  const level = change.level === undefined ? old.level : change.level ?? undefined;
  const next = `${id.split('_')[0]}_${randomUUID()}`;
  const path = `${userId}/${folder}/${next}.json`;
  const { error } = await bucket().upload(path, Buffer.from(JSON.stringify({ text, level })), { contentType: 'application/json' });
  if (error) throw new Error(error.message);
  const { error: moved } = await bucket().move(`${userId}/${folder}/${id}.json`, `${userId}/edited/${folder}_${id}.json`);
  if (moved) {
    await bucket().remove([path]);
    throw new TodoError('This to-do could not be changed. Please reload the page.');
  }
  return { id: next, text, ...(level && { level }) };
}

/** Into another section of the same list, at its end. Returns the to-do's new id. */
export async function moveTodo(userId: string, list: TodoList, section: string, id: string, to: string): Promise<{ id: string }> {
  if (!ID.test(id)) throw new TodoError('Unknown to-do.');
  if (section !== GENERAL && !ID.test(section)) throw new TodoError('Unknown section.');
  if (to === section) throw new TodoError('The to-do is already in this section.');
  await requireSection(userId, list, to);
  const next = `${Date.now()}_${randomUUID()}`;
  const { error } = await bucket().move(
    `${userId}/${todoFolder(list, section)}/${id}.json`, `${userId}/${todoFolder(list, to)}/${next}.json`);
  if (error) throw new TodoError('This to-do could not be moved. Please reload the page.');
  return { id: next };
}

export async function finishTodo(userId: string, list: TodoList, section: string, id: string): Promise<void> {
  if (!ID.test(id)) throw new TodoError('Unknown to-do.');
  if (section !== GENERAL && !ID.test(section)) throw new TodoError('Unknown section.');
  const folder = todoFolder(list, section);
  const { error } = await bucket().move(`${userId}/${folder}/${id}.json`, `${userId}/done/${folder}_${id}_${Date.now()}.json`);
  if (error) throw new TodoError('This to-do could not be marked as done. Please reload the page.');
}

export type ArchivedTodo = { id: string; text: string; section: string; doneAt: number };

// <list>[-<section>]_<id>[_<time done>]; the first to-dos finished have no time in the name.
const ARCHIVED = /^(d1|private)(?:-(\d+_[0-9a-f-]{36}))?_(\d+_[0-9a-f-]{36})(?:_(\d+))?$/;

/** Every finished to-do of both lists, newest first, without its text. */
async function archiveIndex(userId: string) {
  const found: { id: string; list: TodoList; section: string; doneAt: number }[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await bucket().list(`${userId}/done`, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw new Error(error.message);
    for (const f of data ?? []) {
      const id = f.name.replace(/\.json$/, '');
      const m = id.match(ARCHIVED);
      if (m) found.push({ id, list: m[1] as TodoList, section: m[2] ?? GENERAL, doneAt: m[4] ? Number(m[4]) : Date.parse(f.updated_at ?? '') || 0 });
    }
    if ((data ?? []).length < 1000) break;
  }
  return found.sort((a, b) => b.doneAt - a.doneAt);
}

export async function archiveCounts(userId: string): Promise<Record<TodoList, number>> {
  const all = await archiveIndex(userId);
  return { d1: all.filter(t => t.list === 'd1').length, private: all.filter(t => t.list === 'private').length };
}

export async function readArchive(userId: string, list: TodoList, limit: number): Promise<ArchivedTodo[]> {
  const newest = (await archiveIndex(userId)).filter(t => t.list === list).slice(0, limit);
  return Promise.all(newest.map(async ({ id, section, doneAt }) => {
    const { data, error } = await bucket().download(`${userId}/done/${id}.json`);
    if (error || !data) throw new Error(error?.message ?? 'The archive could not be read.');
    return { id, section, doneAt, text: String(JSON.parse(await data.text()).text ?? '') };
  }));
}

/** Back to its old place, or to General if its section has been removed since. */
export async function restoreTodo(userId: string, list: TodoList, archivedId: string): Promise<void> {
  const m = archivedId.match(ARCHIVED);
  if (!m || m[1] !== list) throw new TodoError('Unknown to-do.');
  const section = m[2] && (await ids(userId, sectionsFolder(list))).includes(m[2]) ? m[2] : GENERAL;
  const { error } = await bucket().move(`${userId}/done/${archivedId}.json`, `${userId}/${todoFolder(list, section)}/${m[3]}.json`);
  if (error) throw new TodoError('This to-do could not be restored. Please reload the page.');
}
