import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase-server';
import {
  addSection, addTodo, archiveCounts, editTodo, finishTodo, GENERAL, isTodoLevel, isTodoList, moveTodo, readArchive, readSections,
  removeSection, restoreTodo,
  SECTION_MAX_LENGTH, TODO_MAX_LENGTH, TodoError,
} from '@/lib/todos';

/** Whose lists: always the login's own, never an id sent by the browser. */
async function currentUser(): Promise<string | null> {
  const { data } = await (await createSupabaseServerClient()).auth.getUser();
  return data.user?.id ?? null;
}
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
const failed = (e: unknown) =>
  fail(e instanceof Error ? e.message : 'Something went wrong.', e instanceof TodoError ? 400 : 500);

// Both lists with the number of archived to-dos · ?archive=<list>&limit=<n> → the newest n archived ones
export async function GET(req: NextRequest) {
  const user = await currentUser();
  if (!user) return fail('Please log in again.', 401);
  const archive = req.nextUrl.searchParams.get('archive');
  if (archive !== null && !isTodoList(archive)) return fail('Unknown list.', 400);
  try {
    if (archive) {
      const limit = Math.max(1, Math.floor(Number(req.nextUrl.searchParams.get('limit'))) || 100);
      return NextResponse.json(await readArchive(user, archive, limit));
    }
    const [d1, priv, archived] = await Promise.all([readSections(user, 'd1'), readSections(user, 'private'), archiveCounts(user)]);
    return NextResponse.json({ d1, private: priv, archived });
  } catch (e) { return failed(e); }
}

// { list, section, text } → adds a to-do · { list, name } → adds a section
export async function POST(req: NextRequest) {
  const user = await currentUser();
  if (!user) return fail('Please log in again.', 401);
  const body = await req.json().catch(() => ({}));
  if (!isTodoList(body.list)) return fail('Unknown list.', 400);
  const isSection = body.name !== undefined;
  const text = String((isSection ? body.name : body.text) ?? '').trim();
  const max = isSection ? SECTION_MAX_LENGTH : TODO_MAX_LENGTH;
  if (!text) return fail('Please enter some text.', 400);
  if (text.length > max) return fail(`Please keep it under ${max} characters.`, 400);
  try {
    return NextResponse.json(isSection
      ? await addSection(user, body.list, text)
      : await addTodo(user, body.list, String(body.section ?? GENERAL), text));
  } catch (e) { return failed(e); }
}

// { list, section, id, text } → changes a to-do's text · { list, section, id, to } → moves it to another section
// { list, section, id, level } → sets its importance: red, amber, green, or null for none
// { list, restore } → brings an archived one back
export async function PATCH(req: NextRequest) {
  const user = await currentUser();
  if (!user) return fail('Please log in again.', 401);
  const body = await req.json().catch(() => ({}));
  if (!isTodoList(body.list)) return fail('Unknown list.', 400);
  if (body.restore !== undefined) {
    try {
      await restoreTodo(user, body.list, String(body.restore));
      return NextResponse.json({ ok: true });
    } catch (e) { return failed(e); }
  }
  if (body.to !== undefined) {
    try {
      return NextResponse.json(await moveTodo(user, body.list, String(body.section ?? GENERAL), String(body.id ?? ''), String(body.to)));
    } catch (e) { return failed(e); }
  }
  if (body.level !== undefined) {
    const { level } = body;
    if (level !== null && !isTodoLevel(level)) return fail('Unknown importance.', 400);
    try {
      return NextResponse.json(await editTodo(user, body.list, String(body.section ?? GENERAL), String(body.id ?? ''), { level }));
    } catch (e) { return failed(e); }
  }
  const text = String(body.text ?? '').trim();
  if (!text) return fail('Please enter some text.', 400);
  if (text.length > TODO_MAX_LENGTH) return fail(`Please keep it under ${TODO_MAX_LENGTH} characters.`, 400);
  try {
    return NextResponse.json(await editTodo(user, body.list, String(body.section ?? GENERAL), String(body.id ?? ''), { text }));
  } catch (e) { return failed(e); }
}

// { list, section, id } → done · { list, section } → removes an empty section
export async function DELETE(req: NextRequest) {
  const user = await currentUser();
  if (!user) return fail('Please log in again.', 401);
  const body = await req.json().catch(() => ({}));
  if (!isTodoList(body.list)) return fail('Unknown list.', 400);
  const section = String(body.section ?? GENERAL);
  try {
    if (body.id === undefined) await removeSection(user, body.list, section);
    else await finishTodo(user, body.list, section, String(body.id));
    return NextResponse.json({ ok: true });
  } catch (e) { return failed(e); }
}
