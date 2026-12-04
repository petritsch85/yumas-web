import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { freezeDay } from '@/lib/forecast-snapshot';

/**
 * Vercel cron (vercel.json), twice each morning at 06:00 and 07:00 UTC: one of
 * the two is the first run at or after 08:00 Berlin time whatever the season,
 * and that one freezes today's forecast (lib/forecast-snapshot.ts freezeDay).
 * The earlier run, before eight, does nothing; a day already frozen is kept.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const now = new Date();
  const date = now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const hour = Number(now.toLocaleString('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hour12: false }));
  if (hour < 8) return NextResponse.json({ date, frozen: false, reason: `before 08:00 Berlin (${hour}:xx)` });
  try {
    const day = await freezeDay(getSupabaseAdmin(), date);
    return NextResponse.json({ date, frozen: true, frozenAt: day.frozenAt, rows: day.rows.length });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'failed' }, { status: 500 });
  }
}
