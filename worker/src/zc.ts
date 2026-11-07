// 좀비 도시(https://web-interface.github.io/zombie-city/) 온라인 순위표 — 야구 게임과 같은 계정(users · sessions)을 쓴다.
//  · 경로는 전부 /zc/ 아래: POST /zc/runs(판 결과 올리기 · 로그인) · GET /zc/rank(순위 — 로그인 없이도, 로그인했으면 내 순위도) · GET /zc/me(내 최고 기록 · 순위 · 로그인).
//    로그인 확인은 index.ts 가 currentUser 로 하고 넘긴다(야구와 같은 토큰). 기존 표는 건드리지 않는다 — 이 파일은 zc_ 로 시작하는 새 표 두 개만 쓴다.
//  · 표는 워커가 처음 쓸 때 스스로 만든다(CREATE TABLE IF NOT EXISTS — 원격 DB 명령을 따로 돌리지 않게). 같은 DDL 문서: schema-zc.sql
//  · 순위 기준: 버틴 밤(많이) → 처치(많이) → 총 시간(짧게) → 먼저 세운 기록. 사람마다 판(보드)별 최고 기록 하나만 순위에 오른다.
//  · 판(보드): all · survivor:<생존자 id> · daily:<YYYY-MM-DD>(오늘의 도전 — 올릴 때는 서버 날짜(UTC) ±1일만, 시간대 차이 때문에).
//  · 막기: 몸통 2KB · 밤 0~30 · 생존자 목록 · 처치 ≤ (밤+1)×3,000 · 총 시간 (밤×150초 ~ (밤+1)×240초) · 같은 사람 60초에 한 번(표로 확인 — 워커가 여러 개여도).
//  · SQL 은 모두 bind 매개변수로만 값을 넣는다(값을 글자로 이어 붙이지 않는다).

type User = { id: number; username: string };
export type ZcOut = { status: number; body: unknown };

/** 생존자 id — 지금 있는 것 + 곧 들어올 것 + 옛 기록(nurse) */
export const ZC_SURVIVORS = [
  'police', 'firefighter', 'courier', 'office_worker', 'batter', 'hunter',
  'taekwondo', 'reservist', 'sanitation', 'clerk', 'nurse',
] as const;
const SURVIVOR_SET = new Set<string>(ZC_SURVIVORS);

const MAX_BODY = 2048; // 판 결과 몸통 (글자)
const MAX_NIGHTS = 30;
const MAX_KILLS_PER_NIGHT = 3000;
const MIN_SECONDS_PER_NIGHT = 150; // 버틴 밤 하나 = 헬기 도착 180초 — 넉넉히 150
const MAX_SECONDS_PER_NIGHT = 240; // 헬기는 205초에 떠난다 — 넉넉히 240
const MAX_LEVEL = 999;
const MAX_INFECTION = 10;
const UPLOAD_GAP_S = 60; // 같은 사람은 60초에 한 번
const RANK_LIMIT = 50;
const DAILY_SLACK_DAYS = 1;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const DDL = [
  `CREATE TABLE IF NOT EXISTS zc_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    survivor TEXT NOT NULL,
    daily TEXT NOT NULL DEFAULT '',
    nights INTEGER NOT NULL,
    kills INTEGER NOT NULL,
    tenths INTEGER NOT NULL,
    level INTEGER NOT NULL,
    infection INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS zc_runs_user ON zc_runs(user_id, created_at)',
  `CREATE TABLE IF NOT EXISTS zc_best (
    board TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    survivor TEXT NOT NULL,
    nights INTEGER NOT NULL,
    kills INTEGER NOT NULL,
    tenths INTEGER NOT NULL,
    infection INTEGER NOT NULL,
    run_id INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (board, user_id)
  )`,
  'CREATE INDEX IF NOT EXISTS zc_best_order ON zc_best(board, nights DESC, kills DESC, tenths, updated_at)',
];
/** 표 만들기 — 이 워커(인스턴스)에서 한 번만. 실패하면 다음 요청에서 다시 (save.ts 와 같은 방식) */
let ready: Promise<unknown> | null = null;
const ensureTables = (db: D1Database) =>
  (ready ??= db.batch(DDL.map((s) => db.prepare(s))).catch((e: unknown) => { ready = null; throw e; }));

const now = () => Math.floor(Date.now() / 1000);
const ok = (body: unknown): ZcOut => ({ status: 200, body });
const fail = (status: number, error: string, extra?: object): ZcOut => ({ status, body: { error, ...extra } });
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const firstN = (r: D1Result) => (r.results as unknown as { n: number }[])[0]?.n ?? 0;

// 'b' 행이 (밤 ?3, 처치 ?4, 0.1초 ?5) 기록보다 앞서나 — 순위 = 앞선 다른 사람 수 + 1 (같은 기록은 같은 순위)
const RANK_SQL = `SELECT COUNT(*) + 1 AS n FROM zc_best b WHERE b.board = ?1 AND b.user_id != ?2
  AND (b.nights > ?3 OR (b.nights = ?3 AND b.kills > ?4) OR (b.nights = ?3 AND b.kills = ?4 AND b.tenths < ?5))`;
const TOTAL_SQL = 'SELECT COUNT(*) AS n FROM zc_best WHERE board = ?';
const MINE_SQL = 'SELECT board, user_id, username, survivor, nights, kills, tenths, infection, updated_at FROM zc_best WHERE board = ? AND user_id = ?';

interface BestRow { board: string; user_id: number; username: string; survivor: string; nights: number; kills: number; tenths: number; infection: number; updated_at: number }
const recordOf = (r: BestRow) =>
  ({ survivor: r.survivor, nights: r.nights, kills: r.kills, seconds: r.tenths / 10, infection: r.infection, updatedAt: r.updated_at });

/** 'YYYY-MM-DD' 가 진짜 날짜인가 (2026-02-30 같은 것은 아니다) — 맞으면 그날 0시(UTC) 밀리초 */
function dateMs(d: string): number | null {
  if (!DATE_RE.test(d)) return null;
  const ms = Date.parse(d + 'T00:00:00Z');
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== d) return null;
  return ms;
}
const todayMs = () => { const t = Date.now(); return t - (t % DAY_MS); };
const nearToday = (ms: number) => Math.abs(ms - todayMs()) <= DAILY_SLACK_DAYS * DAY_MS;

/** 보드 이름이 맞나 — all · survivor:<목록 안 id> · daily:<진짜 날짜> */
function isBoard(board: string): boolean {
  if (board === 'all') return true;
  if (board.startsWith('survivor:')) return SURVIVOR_SET.has(board.slice(9));
  if (board.startsWith('daily:')) return dateMs(board.slice(6)) !== null;
  return false;
}

/**
 * POST /zc/runs · GET /zc/rank · GET /zc/me — user 는 index.ts 가 확인한 로그인 사람(순위 보기는 없어도 됨).
 * 요청이 틀리면 { status, body: { error } } 로 돌려준다 — D1 오류만 위로 던진다(index.ts 가 500).
 */
export async function zcRoute(route: string, url: URL, req: Request, db: D1Database, user: User | null): Promise<ZcOut> {
  await ensureTables(db);
  if (route === 'GET /zc/rank') return rank(url, db, user);
  if (!user) return fail(401, '로그인이 필요해요');
  if (route === 'GET /zc/me') return mine(db, user);
  return submit(req, db, user);
}

interface RunInput { survivor: string; daily: string; nights: number; kills: number; tenths: number; level: number; infection: number }

/** 판 결과 몸통 읽기 · 검사 — 틀리면 ZcOut(오류), 맞으면 RunInput */
async function readRun(req: Request): Promise<RunInput | ZcOut> {
  if (Number(req.headers.get('Content-Length') || 0) > MAX_BODY) return fail(413, '보낸 기록이 너무 커요');
  const text = await req.text();
  if (text.length > MAX_BODY) return fail(413, '보낸 기록이 너무 커요');
  let b: Record<string, unknown>;
  try { b = JSON.parse(text) as Record<string, unknown>; } catch { return fail(400, '요청 형식이 잘못됐어요'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(400, '요청 형식이 잘못됐어요');
  const { survivor, nights, kills, seconds, level, infection } = b;
  if (typeof survivor !== 'string' || !SURVIVOR_SET.has(survivor)) return fail(400, '생존자 이름이 잘못됐어요');
  if (!isInt(nights, 0, MAX_NIGHTS)) return fail(400, `버틴 밤은 0~${MAX_NIGHTS} 이에요`);
  if (!isInt(kills, 0, (nights + 1) * MAX_KILLS_PER_NIGHT)) return fail(400, '처치 수가 말이 안 돼요');
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return fail(400, '총 시간이 잘못됐어요');
  if (seconds < nights * MIN_SECONDS_PER_NIGHT || seconds > (nights + 1) * MAX_SECONDS_PER_NIGHT) return fail(400, '총 시간이 말이 안 돼요');
  if (!isInt(level, 1, MAX_LEVEL)) return fail(400, '레벨이 잘못됐어요');
  if (!isInt(infection, 0, MAX_INFECTION)) return fail(400, `감염도는 0~${MAX_INFECTION} 이에요`);
  let daily = '';
  if (b.daily !== undefined && b.daily !== null && b.daily !== '') {
    const ms = typeof b.daily === 'string' ? dateMs(b.daily) : null;
    if (ms === null || !nearToday(ms)) return fail(400, '오늘의 도전 날짜가 잘못됐어요');
    daily = b.daily as string;
  }
  return { survivor, daily, nights, kills, tenths: Math.round(seconds * 10), level, infection };
}

/** POST /zc/runs — 기록 한 줄 남기고(60초에 한 번), 보드마다 내 최고보다 좋으면 바꾼다. 보드마다 순위를 돌려준다 */
async function submit(req: Request, db: D1Database, u: User): Promise<ZcOut> {
  const run = await readRun(req);
  if ('status' in run) return run;
  const t = now();
  // 60초 막기와 넣기를 한 문장으로 — 같은 사람이 동시에 두 번 보내도 하나만 들어간다
  const inserted = await db.prepare(
    `INSERT INTO zc_runs (user_id, survivor, daily, nights, kills, tenths, level, infection, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE NOT EXISTS (SELECT 1 FROM zc_runs WHERE user_id = ?1 AND created_at > ?10)`,
  ).bind(u.id, run.survivor, run.daily, run.nights, run.kills, run.tenths, run.level, run.infection, t, t - UPLOAD_GAP_S).run();
  if ((inserted.meta.changes ?? 0) !== 1) {
    const last = await db.prepare('SELECT MAX(created_at) AS at FROM zc_runs WHERE user_id = ?').bind(u.id).first<{ at: number | null }>();
    const retryAfter = Math.max(1, UPLOAD_GAP_S - (t - (last?.at ?? t)));
    return fail(429, '기록은 1분에 한 번만 올릴 수 있어요', { retryAfter });
  }
  const runId = Number(inserted.meta.last_row_id);
  const boards = ['all', 'survivor:' + run.survivor, ...(run.daily ? ['daily:' + run.daily] : [])];
  const upserts = await db.batch(boards.map((board) => db.prepare(
    `INSERT INTO zc_best (board, user_id, username, survivor, nights, kills, tenths, infection, run_id, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (board, user_id) DO UPDATE SET username = excluded.username, survivor = excluded.survivor, nights = excluded.nights,
       kills = excluded.kills, tenths = excluded.tenths, infection = excluded.infection, run_id = excluded.run_id, updated_at = excluded.updated_at
     WHERE excluded.nights > zc_best.nights
        OR (excluded.nights = zc_best.nights AND excluded.kills > zc_best.kills)
        OR (excluded.nights = zc_best.nights AND excluded.kills = zc_best.kills AND excluded.tenths < zc_best.tenths)`,
  ).bind(board, u.id, u.username, run.survivor, run.nights, run.kills, run.tenths, run.infection, runId, t)));
  const out = [];
  for (let i = 0; i < boards.length; i++) {
    const standing = await boardStanding(db, boards[i], u.id, run);
    out.push({ board: boards[i], isNewBest: (upserts[i]?.meta.changes ?? 0) === 1, ...standing });
  }
  return ok({ runId, boards: out });
}

/** 한 보드에서: 이번 기록이 다른 사람과 견줘 몇 위인가(runRank) · 내 최고 기록 순위(rank) · 보드 사람 수 */
async function boardStanding(db: D1Database, board: string, userId: number, run: { nights: number; kills: number; tenths: number }) {
  const [runRank, best, total] = await db.batch([
    db.prepare(RANK_SQL).bind(board, userId, run.nights, run.kills, run.tenths),
    db.prepare(MINE_SQL).bind(board, userId),
    db.prepare(TOTAL_SQL).bind(board),
  ]);
  const mine = (best.results as unknown as BestRow[])[0];
  let rank: number | null = null;
  if (mine) rank = (await db.prepare(RANK_SQL).bind(board, userId, mine.nights, mine.kills, mine.tenths).first<{ n: number }>())?.n ?? null;
  return { runRank: firstN(runRank) || 1, rank, best: mine ? recordOf(mine) : null, total: firstN(total) };
}

/** GET /zc/rank?board=all|survivor:<id>|daily:<YYYY-MM-DD>&limit=1~50 — 위 limit 명 + (로그인했으면) 내 순위 */
async function rank(url: URL, db: D1Database, u: User | null): Promise<ZcOut> {
  const board = url.searchParams.get('board') || 'all';
  if (board.length > 40 || !isBoard(board)) return fail(400, '순위 판 이름이 잘못됐어요');
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? RANK_LIMIT : Number(rawLimit);
  if (!isInt(limit, 1, RANK_LIMIT)) return fail(400, `limit 은 1~${RANK_LIMIT} 이에요`);
  const [top, total] = await db.batch([
    db.prepare(
      `SELECT board, user_id, username, survivor, nights, kills, tenths, infection, updated_at FROM zc_best WHERE board = ?
       ORDER BY nights DESC, kills DESC, tenths ASC, updated_at ASC, user_id ASC LIMIT ?`,
    ).bind(board, limit),
    db.prepare(TOTAL_SQL).bind(board),
  ]);
  const rows = rankRows(top.results as unknown as BestRow[], u);
  let me = null;
  if (u) {
    const mine = await db.prepare(MINE_SQL).bind(board, u.id).first<BestRow>();
    if (mine) {
      const r = await db.prepare(RANK_SQL).bind(board, u.id, mine.nights, mine.kills, mine.tenths).first<{ n: number }>();
      me = { rank: r?.n ?? null, username: u.username, ...recordOf(mine) };
    }
  }
  return ok({ board, total: firstN(total), rows, me, loggedIn: !!u });
}

/** 위에서부터 순위 매기기 — 밤 · 처치 · 시간이 모두 같으면 같은 순위 */
function rankRows(list: BestRow[], u: User | null) {
  let prevRank = 0;
  let prev: BestRow | null = null;
  return list.map((r, i) => {
    const same = prev !== null && prev.nights === r.nights && prev.kills === r.kills && prev.tenths === r.tenths;
    const place = same ? prevRank : i + 1;
    prevRank = place;
    prev = r;
    return { rank: place, username: r.username, ...recordOf(r), me: !!u && r.user_id === u.id };
  });
}

/** GET /zc/me — 내 최고 기록(전체 · 생존자별 · 서버 날짜 ±1일 오늘의 도전)과 보드마다 순위 */
async function mine(db: D1Database, u: User): Promise<ZcOut> {
  const days = [-1, 0, 1].map((d) => 'daily:' + new Date(todayMs() + d * DAY_MS).toISOString().slice(0, 10));
  const list = await db.prepare(
    `SELECT board, user_id, username, survivor, nights, kills, tenths, infection, updated_at FROM zc_best
     WHERE user_id = ?1 AND (board = ?2 OR substr(board, 1, 9) = ?3 OR board IN (?4, ?5, ?6))`,
  ).bind(u.id, 'all', 'survivor:', days[0], days[1], days[2]).all<BestRow>();
  const boards = [];
  for (const r of list.results) {
    const [place, total] = await db.batch([
      db.prepare(RANK_SQL).bind(r.board, u.id, r.nights, r.kills, r.tenths),
      db.prepare(TOTAL_SQL).bind(r.board),
    ]);
    boards.push({ board: r.board, rank: firstN(place), total: firstN(total), ...recordOf(r) });
  }
  return ok({ username: u.username, boards });
}
