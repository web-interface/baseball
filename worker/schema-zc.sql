-- 좀비 도시 온라인 순위표 (worker/src/zc.ts) — 야구 게임과 같은 계정(users · sessions)을 쓰고, 표는 zc_ 로 시작하는 새 표만.
-- 문서용: 워커가 처음 쓸 때 같은 DDL(CREATE TABLE IF NOT EXISTS)로 스스로 만든다 — 따로 돌릴 필요 없다. 기존 표는 바꾸지 않는다.
-- 판 결과 한 줄씩 (같은 사람 60초에 한 번 — 이 표의 created_at 으로 확인)
CREATE TABLE IF NOT EXISTS zc_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,            -- users.id
  survivor TEXT NOT NULL,              -- 생존자 id (police · firefighter …)
  daily TEXT NOT NULL DEFAULT '',      -- 오늘의 도전 날짜 YYYY-MM-DD (아니면 '')
  nights INTEGER NOT NULL,             -- 버틴 밤 0~30
  kills INTEGER NOT NULL,              -- 처치
  tenths INTEGER NOT NULL,             -- 총 시간 (0.1초 단위)
  level INTEGER NOT NULL,
  infection INTEGER NOT NULL,          -- 감염도 0~10
  created_at INTEGER NOT NULL          -- 올린 때 (초)
);
CREATE INDEX IF NOT EXISTS zc_runs_user ON zc_runs(user_id, created_at);
-- 판(보드)별 사람마다 최고 기록 하나 — 보드: all · survivor:<id> · daily:<YYYY-MM-DD>
-- 순위: 버틴 밤 많이 → 처치 많이 → 총 시간 짧게 → 먼저 세운 기록
CREATE TABLE IF NOT EXISTS zc_best (
  board TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL,              -- 야구 계정 아이디 (이메일 같은 개인 정보 없음)
  survivor TEXT NOT NULL,
  nights INTEGER NOT NULL,
  kills INTEGER NOT NULL,
  tenths INTEGER NOT NULL,
  infection INTEGER NOT NULL,
  run_id INTEGER NOT NULL,             -- zc_runs.id
  updated_at INTEGER NOT NULL,         -- 이 최고 기록을 세운 때 (초)
  PRIMARY KEY (board, user_id)
);
CREATE INDEX IF NOT EXISTS zc_best_order ON zc_best(board, nights DESC, kills DESC, tenths, updated_at);
