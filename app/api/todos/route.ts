import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase-server';
import { addTodo, finishTodo, isTodoList, readTodos, TODO_MAX_LENGTH } from '@/lib/todos';

/** Whose lists: always the login's own, never an id sent by the browser. */
async function currentUser(): Promise<string | null> {
  const { data } = await (await createSupabaseServerClient()).auth.getUser();
  return data.user?.id ?? null;
}
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
const message = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');

export async function GET() {
  const user = await currentUser();
  if (!user) return fail('Please log in again.', 401);
  try {
    const [d1, priv] = await Promise.all([readTodos(user, 'd1'), readTodos(user, 'private')]);
    return NextResponse.json({ d1, private: priv });
  } catch (e) { return fail(message(e), 500); }
}

// { list, text } → adds a to-do
export async function POST(req: NextRequest) {
  const user = await currentUser();
  if (!user) return fail('Please log in again.', 401);
  const body = await req.json().catch(() => ({}));
  const text = String(body.text ?? '').trim();
  if (!isTodoList(body.list)) return fail('Unknown list.', 400);
  if (!text) return fail('Please enter some text.', 400);
  if (text.length > TODO_MAX_LENGTH) return fail(`Please keep it under ${TODO_MAX_LENGTH} characters.`, 400);
  try { return NextResponse.json(await addTodo(user, body.list, text)); }
  catch (e) { return fail(message(e), 500); }
}

// { list, id } → done
export async function DELETE(req: NextRequest) {
  const user = await currentUser();
  if (!user) return fail('Please log in again.', 401);
  const body = await req.json().catch(() => ({}));
  if (!isTodoList(body.list)) return fail('Unknown list.', 400);
  try {
    await finishTodo(user, body.list, String(body.id ?? ''));
    return NextResponse.json({ ok: true });
  } catch (e) { return fail(message(e), 500); }
}
