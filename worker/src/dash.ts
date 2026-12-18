import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
const KST = 9 * 60 * 60 * 1000;

const kstDay = (t: number) => new Date(t + KST).toISOString().slice(0, 10);

async function week(db: D1Database) {
  const now = Date.now();
  const days = Array.from({ length: 7 }, (_, i) => kstDay(now - (6 - i) * DAY_MS));
  const start = now - ((now + KST) % DAY_MS) - 6 * DAY_MS;
  const { results } = await db
    .prepare(
      `SELECT date((created_at + ?2) / 1000, 'unixepoch') AS d, COUNT(*) AS jobs,
              SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM jobs WHERE created_at >= ?1 GROUP BY d`,
    )
    .bind(start, KST)
    .all<{ d: string; jobs: number; sent: number; failed: number }>();
  const pick = (k: 'jobs' | 'sent' | 'failed') => days.map((d) => Number(results.find((r) => r.d === d)?.[k] ?? 0));
  return { days, jobs: pick('jobs'), sent: pick('sent'), failed: pick('failed') };
}

// 대시보드 Worker 가 Service Binding 으로만 부른다. 공개 주소가 없어 바깥에서는 부를 수 없다. 키 이름을 바꾸면 대시보드도 같이 바꿔야 한다.
export class DashStats extends WorkerEntrypoint<Env> {
  async summary() {
    const db = this.env.DB;
    const now = Date.now();
    const todayStart = now - ((now + KST) % DAY_MS);
    const [jobs, gateways, last] = await db.batch([
      db
        .prepare(
          `SELECT SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END) AS today,
                  SUM(CASE WHEN created_at >= ?1 AND status = 'sent' THEN 1 ELSE 0 END) AS sent,
                  SUM(CASE WHEN created_at >= ?1 AND status = 'failed' THEN 1 ELSE 0 END) AS failed,
                  SUM(CASE WHEN status IN ('queued', 'dispatched', 'sending') THEN 1 ELSE 0 END) AS waiting,
                  COUNT(*) AS total
             FROM jobs`,
        )
        .bind(todayStart),
      db.prepare('SELECT id FROM gateways'),
      db.prepare("SELECT MAX(updated_at) AS t FROM jobs WHERE status = 'sent'"),
    ]);
    const j = (jobs.results[0] ?? {}) as Record<string, number | null>;
    const ids = (gateways.results as { id: string }[]).map((g) => g.id);
    const online = await Promise.all(ids.map((id) => this.env.GATEWAY_HUB.get(this.env.GATEWAY_HUB.idFromName(id)).info().then((i) => i.online, () => false)));
    const t = (last.results[0] as { t: number | null } | undefined)?.t ?? null;
    return {
      today_jobs: j.today ?? 0,
      today_sent: j.sent ?? 0,
      today_failed: j.failed ?? 0,
      waiting: j.waiting ?? 0,
      total: j.total ?? 0,
      gateways: ids.length,
      offline: online.filter((o) => !o).length,
      last_sent_at: t ? new Date(t).toISOString() : null,
      week: await week(db),
    };
  }
}
