import { NextRequest, NextResponse } from 'next/server';
import { initSchema } from '@/lib/db';
import { importStravaActivity, parseStravaJson } from '@/lib/strava';

// Strava calls GET to verify the webhook subscription
export async function GET(req: NextRequest) {
  const mode = req.nextUrl.searchParams.get('hub.mode');
  const token = req.nextUrl.searchParams.get('hub.verify_token');
  const challenge = req.nextUrl.searchParams.get('hub.challenge');

  if (mode === 'subscribe' && token === process.env.STRAVA_VERIFY_TOKEN) {
    return NextResponse.json({ 'hub.challenge': challenge });
  }
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
}

// Strava calls POST when a new activity is created
export async function POST(req: NextRequest) {
  const body = parseStravaJson(await req.text());

  if (body.object_type === 'activity' && body.aspect_type === 'create') {
    // Fire-and-forget — respond immediately, Strava requires < 2s
    void Promise.resolve().then(async () => {
      try {
        await initSchema();
        await importStravaActivity(body.owner_id, body.object_id);
      } catch (err) {
        console.error('Strava import error:', err);
      }
    });
  }

  return NextResponse.json({ ok: true });
}
