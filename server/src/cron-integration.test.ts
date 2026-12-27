import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCronJob, shouldCheckDispenser } from './cron';
import { createTestDatabase } from './test-utils/sqlite';
import type { Env } from './types';

const NOW = Date.UTC(2026, 10, 6, 16);

describe('cron polling capacity', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let logs: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    database = createTestDatabase();
    database.sqlite.exec("UPDATE pool_state SET last_block_time = '100'");
    logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    database.sqlite.close();
  });

  function subscriptions(count: number) {
    const insert = database.sqlite.prepare(
      'INSERT INTO push_subscriptions(push_token, btc_address) VALUES (?, ?)'
    );
    let created = 0;
    for (let i = 0; created < count; i++) {
      const address = `bc1qmaintenance000000000000000000${i}`;
      if (!shouldCheckDispenser(address, NOW)) continue;
      insert.run(`ExpoPushToken[test_${i}]`, address);
      created++;
    }
  }

  function upstream(delay: (address: string) => number) {
    let active = 0;
    let peak = 0;
    const starts: { address: string; at: number }[] = [];
    const finishes: { address: string; at: number }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, options?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/pool-stats') {
        return Response.json({ lastBlockTime: '100', highestDifficulty: '1', hashrate: 1, users: 1, workers: 1 });
      }
      if (url.pathname === '/api/dispenser/tiers') return Response.json([]);
      const isUser = url.pathname.startsWith('/api/user/');
      const address = url.pathname.split('/').at(-1)!;
      if (isUser) starts.push({ address, at: Date.now() });
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
          const timer = setTimeout(() => {
            options?.signal?.removeEventListener('abort', abort);
            resolve();
          }, isUser ? delay(address) : 25);
          options?.signal?.addEventListener('abort', abort, { once: true });
        });
        if (isUser) {
          finishes.push({ address, at: Date.now() });
          return Response.json({ hashrate: 1, workers: 0, workerData: [], bestDifficulty: '1' });
        }
        return new Response(null, { status: 404 });
      } finally {
        active--;
      }
    }));
    return { starts, finishes, peak: () => peak };
  }

  async function run() {
    const pending = runCronJob({ DB: database.db, PARASITE_API_URL: 'https://pool.test' } as Env, NOW);
    await vi.runAllTimersAsync();
    await pending;
  }

  it('respects six outgoing connections when every address also needs a reward check', async () => {
    subscriptions(12);
    const requests = upstream(() => 25);
    await run();
    expect(requests.peak()).toBeLessThanOrEqual(6);
    expect(database.sqlite.prepare('SELECT COUNT(*) AS n FROM user_state').get()?.n).toBe(12);
  });

  it('continues polling other users while an earlier upstream response is slow', async () => {
    subscriptions(12);
    let slowAddress: string | undefined;
    const requests = upstream((address) => {
      slowAddress ??= address;
      return address === slowAddress ? 1_000 : 25;
    });
    await run();
    expect(requests.starts).toHaveLength(12);
    const slowFinished = requests.finishes.find((entry) => entry.address === slowAddress)!;
    expect(requests.starts[6].at).toBeLessThan(slowFinished.at);
  });

  it('stops admitting users at the deadline and isolates upstream timeouts', async () => {
    subscriptions(100);
    const requests = upstream(() => 6_000);
    await run();
    expect(requests.starts.length).toBeGreaterThan(6);
    expect(requests.starts.length).toBeLessThan(100);
    expect(requests.starts.every((entry) => entry.at - NOW < 45_000)).toBe(true);
    const summary = [...logs.mock.calls, ...vi.mocked(console.warn).mock.calls]
      .flat().find((entry) => typeof entry === 'string' && entry.includes('cron_summary'));
    expect(JSON.parse(summary as string)).toMatchObject({
      deadlineReached: true, topLevelError: false, maintenanceFailures: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares the per-user timeout with reward checks while retaining valid stats', async () => {
    subscriptions(1);
    upstream(() => 4_990);
    await run();
    expect(Date.now() - NOW).toBeLessThanOrEqual(5_000);
    expect(database.sqlite.prepare('SELECT COUNT(*) AS n FROM user_state').get()?.n).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('cron database writes', () => {
  const MINUTE = 60_000;
  const ADDRESS = 'bc1qwrites00000000000000000000000000';
  let database: ReturnType<typeof createTestDatabase>;
  let workers: { name: string; lastSubmission: string; hashrate: string }[];
  let best: string;
  let eligibility: Record<string, string[]>;
  let pushes: { to: string; title?: string }[];
  let onUserFetch: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    database = createTestDatabase();
    // SQL must see the fake clock too, or widget pushes come due at the wrong tick.
    database.sqlite.function('unixepoch', () => nowSeconds());
    database.sqlite.exec("UPDATE pool_state SET last_block_time = '100'");
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    best = '1T';
    eligibility = {};
    pushes = [];
    onUserFetch = undefined;
    workers = [online('a'), online('b')];
    vi.stubGlobal('fetch', vi.fn(async (input: string, options?: RequestInit) => {
      const { hostname, pathname } = new URL(input);
      if (hostname !== 'pool.test') {
        const sent = [JSON.parse(options!.body as string)].flat();
        pushes.push(...sent);
        return Response.json({ data: sent.map(() => ({ status: 'ok', id: 'x' })) });
      }
      if (pathname === '/api/pool-stats') {
        return Response.json({ lastBlockTime: '100', highestDifficulty: '1', hashrate: 1, users: 1, workers: 1 });
      }
      if (pathname === '/api/dispenser/tiers') return Response.json([]);
      if (pathname.startsWith('/api/dispenser/')) {
        return Response.json({ assigned_inscription_ids: eligibility });
      }
      onUserFetch?.();
      return Response.json({ hashrate: 1, workers: workers.length, workerData: workers, bestDifficulty: best });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    database.sqlite.close();
  });

  const nowSeconds = () => Math.floor(Date.now() / 1000);
  // Submissions far in the future/past keep a worker's status fixed across ticks.
  const online = (name: string) => ({ name, lastSubmission: '9999999999', hashrate: '1' });
  const offline = (name: string) => ({ name, lastSubmission: '1', hashrate: '0' });

  // Last pushed five minutes ago, so the two-hour fallback comes due between two
  // routine ten-minute snapshot writes rather than on top of one.
  function subscribe(widgets: boolean) {
    database.sqlite.prepare(
      `INSERT INTO push_subscriptions(push_token, btc_address, widget_updates_enabled, last_widget_push_at)
       VALUES ('ExponentPushToken[w]', ?, ?, ?)`
    ).run(ADDRESS, widgets ? 1 : 0, nowSeconds() - 5 * 60);
  }

  /** Run one tick and report which per-address rows it wrote. */
  async function tick() {
    vi.mocked(console.log).mockClear();
    vi.mocked(console.warn).mockClear();
    const pending = runCronJob({ DB: database.db, PARASITE_API_URL: 'https://pool.test' } as Env, Date.now());
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    const summary = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.warn).mock.calls]
      .flat().find((entry) => typeof entry === 'string' && entry.includes('cron_summary'));
    vi.setSystemTime(Date.now() + MINUTE);
    const { stateWrites, snapshotWrites, updatedAddresses } = JSON.parse(summary as string);
    expect(updatedAddresses).toBe(1);
    return { stateWrites, snapshotWrites };
  }

  async function ticks(count: number) {
    const total = { stateWrites: 0, snapshotWrites: 0 };
    for (let i = 0; i < count; i++) {
      const written = await tick();
      total.stateWrites += written.stateWrites;
      total.snapshotWrites += written.snapshotWrites;
    }
    return total;
  }

  const state = () => database.sqlite.prepare('SELECT * FROM user_state').get()!;
  const titles = () => pushes.map((push) => push.title).filter(Boolean);

  it('leaves state alone and refreshes the snapshot every ten minutes when nothing changes', async () => {
    subscribe(false);
    await ticks(6); // first poll plus the first reward check in the rotation
    expect(await ticks(60)).toEqual({ stateWrites: 0, snapshotWrites: 6 });
  });

  it('settles after the offline alert instead of counting up for the whole outage', async () => {
    subscribe(false);
    workers = [online('a'), offline('b')];
    await ticks(6);
    expect(titles()).toEqual(['Worker Offline']);
    expect((await ticks(60)).stateWrites).toBe(0);
    workers = [online('a'), online('b')];
    await tick();
    expect(titles()).toEqual(['Worker Offline', 'Worker Online']);
  });

  it('ignores the order the pool lists workers in', async () => {
    subscribe(false);
    await ticks(6);
    workers = [online('b'), online('a')];
    expect((await tick()).stateWrites).toBe(0);
  });

  it('persists a new best and its snapshot in the same tick', async () => {
    subscribe(false);
    await ticks(6);
    best = '2T';
    expect(await tick()).toEqual({ stateWrites: 1, snapshotWrites: 1 });
    expect(titles()).toEqual(['New Best!']);
    expect(state().best_difficulty).toBe('2T');
  });

  it('persists a new reward and keeps the watermark on unchecked ticks', async () => {
    subscribe(false);
    await ticks(6);
    eligibility = { gold: ['i1'] };
    await ticks(5);
    expect(titles()).toEqual(['Mining Reward Earned!']);
    await ticks(10);
    expect(state().dispenser_state).toBe('{"gold":1}');
    expect(titles()).toHaveLength(1);
  });

  it('writes a fresh snapshot in the tick that sends the fallback widget push', async () => {
    subscribe(true);
    let pushedAtTick = -1;
    for (let i = 0; i < 125; i++) {
      const before = pushes.length;
      const at = Date.now();
      await tick();
      if (pushes.length === before) continue;
      const row = database.sqlite.prepare('SELECT fetched_at FROM widget_user_snapshots').get()!;
      expect(row.fetched_at).toBe(at);
      pushedAtTick = i;
    }
    expect(pushes).toHaveLength(1);
    expect(pushedAtTick).toBe(115);
  });

  it('sends nothing when an overlapping run already claimed the transition', async () => {
    subscribe(false);
    workers = [online('a'), offline('b')];
    await ticks(4);
    // Another run crosses the threshold after this run's bulk load.
    onUserFetch = () => database.sqlite.exec(
      `UPDATE user_state SET worker_statuses = '{"a":{"offlineChecks":0,"notifiedOffline":false},"b":{"offlineChecks":5,"notifiedOffline":true}}'`
    );
    expect((await tick()).stateWrites).toBe(0);
    onUserFetch = undefined;
    await ticks(3);
    expect(titles()).toEqual([]);
  });

  it('aborts the tick without touching stored state when the bulk load fails', async () => {
    subscribe(false);
    await ticks(6);
    const before = state();
    const prepare = database.db.prepare.bind(database.db);
    database.db.prepare = (sql: string) => {
      if (sql.includes('FROM user_state')) throw new Error('D1 unavailable');
      return prepare(sql);
    };
    best = '2T';
    await runCronJob({ DB: database.db, PARASITE_API_URL: 'https://pool.test' } as Env, Date.now());
    expect(state()).toEqual(before);
    expect(titles()).toEqual([]);
  });
});
