import { RowDataPacket } from 'mysql2/promise';
import { getPool } from '../db';
import {
  isXboxEnabled,
  getTitleHistory,
  getPresence,
  getAchievements,
} from './xbox.client';
import { resolveExternalId } from './matching.service';
import { recordOwnership } from './library.service';
import { upsertAchievements } from './sessions.service';
import {
  updateNowPlaying,
  clearNowPlaying,
  getCurrentNowPlayingSource,
} from './now-playing.service';
import { IGDB_PLATFORM_HINT } from '../platforms';

const PRESENCE_INTERVAL_MS = 5 * 60_000; // ~5min (OpenXBL free tier is 150 req/hr)
const LIBRARY_INTERVAL_MS = 30 * 60_000; // ~30min

let presenceTimer: NodeJS.Timeout | null = null;
let libraryTimer: NodeJS.Timeout | null = null;
// Guards against overlapping library syncs (boot run + 15-min timer + manual "Connect
// & sync" can otherwise race and create duplicate provisional rows for the same game).
let libraryBusy = false;
/** Start time of each account's last library poll that reached every title without hitting the
 *  rate limit. Unlocks require playing, so a title only needs its achievements re-fetched when
 *  its lastPlayed is newer than this. In memory: after a restart we look back LOOKBACK_MS. */
const lastCompleteLibraryPoll = new Map<number, number>();
const LOOKBACK_MS = 24 * 3600_000;
const PLAYED_MARGIN_MS = 60 * 60_000;

interface XboxAccount {
  id: number;
  userId: number;
  xuid: string;
}

async function getEnabledXboxAccounts(userId?: number): Promise<XboxAccount[]> {
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, user_id, xuid FROM platform_accounts
      WHERE platform = 'xbox' AND enabled = 1 AND xuid IS NOT NULL
        ${userId != null ? 'AND user_id = ?' : ''}`,
    userId != null ? [userId] : [],
  );
  return rows.map(r => ({
    id: r.id as number,
    userId: r.user_id as number,
    xuid: r.xuid as string,
  }));
}

async function setHealth(
  accountId: number,
  health: 'green' | 'amber' | 'red',
  error: string | null,
  markSynced: boolean,
): Promise<void> {
  const pool = getPool();
  await pool.query(
    `UPDATE platform_accounts
        SET health = ?, last_error = ?
            ${markSynced ? ', last_synced_at = NOW()' : ''}
      WHERE id = ?`,
    [health, error, accountId],
  );
}

/** Titles whose achievements predate rarity capture, re-fetched per poll. OpenXBL's
 *  request quota is shared with presence polling, so the catch-up is paced. */
const RARITY_BACKFILL_PER_POLL = 10;
/** Titles with no stored achievements that were never fetched, fetched once each. */
const FIRST_FETCH_PER_POLL = 10;
/** Games whose rarity backfill was already attempted — persisted so restarts don't repeat it
 *  (Xbox 360 titles never carry rarity, so they'd be re-fetched every boot otherwise). */
async function loadRarityTried(userId: number): Promise<Set<number>> {
  const [rows] = await getPool().query<RowDataPacket[]>(
    'SELECT game_id FROM xbox_rarity_tried WHERE user_id = ?',
    [userId],
  );
  return new Set(rows.map(r => Number(r.game_id)));
}

async function markRarityTried(userId: number, gameId: number): Promise<void> {
  await getPool().query(
    'INSERT IGNORE INTO xbox_rarity_tried (user_id, game_id) VALUES (?, ?)',
    [userId, gameId],
  );
}

/** What we already hold for a game's Xbox achievements (gates the per-title fetch). */
async function xboxAchievementState(
  userId: number,
  gameId: number,
): Promise<{ stored: number; earned: number; withPct: number }> {
  const [rows] = await getPool().query<RowDataPacket[]>(
    `SELECT COUNT(*) AS stored_count, COUNT(ua.id) AS earned, COUNT(a.global_pct) AS with_pct
       FROM achievements a
       LEFT JOIN user_achievements ua
         ON ua.game_id = a.game_id AND ua.api_name = a.api_name AND ua.user_id = ?
      WHERE a.game_id = ? AND a.source = 'xbox'`,
    [userId, gameId],
  );
  return {
    stored: Number(rows[0]?.stored_count ?? 0),
    earned: Number(rows[0]?.earned ?? 0),
    withPct: Number(rows[0]?.with_pct ?? 0),
  };
}

function titleKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// ---------------------------------------------------------------------------
// Sync units — Xbox contributes ownership + achievements (with timestamps).
// No minutes are available from Xbox, so there are no playtime deltas/sessions.
// ---------------------------------------------------------------------------

async function syncLibrary(account: XboxAccount): Promise<Map<string, number>> {
  const titles = await getTitleHistory();
  const nameToGame = new Map<string, number>();
  let rarityBackfills = 0;
  let firstFetches = 0;
  const rarityTried = await loadRarityTried(account.userId);
  let throttled = false;
  const pollStart = Date.now();
  const since = (lastCompleteLibraryPoll.get(account.id) ?? pollStart - LOOKBACK_MS) - PLAYED_MARGIN_MS;

  for (const t of titles) {
    if (!t.name) continue;
    const resolved = await resolveExternalId({
      source: 'xbox',
      externalId: t.titleId,
      title: t.name,
      platformId: IGDB_PLATFORM_HINT.xbox,
    });
    if (!resolved) continue;
    const { gameId } = resolved;
    await recordOwnership(account.userId, gameId, 'xbox', t.lastPlayed);
    nameToGame.set(titleKey(t.name), gameId);

    // One OpenXBL call per title, against a quota presence polling also draws on —
    // fetching every title each poll ran it dry and 429'd most of them. So only
    // fetch a title that was played since the last complete poll, one never fetched before
    // (xbox_rarity_tried doubles as the "fetched once" marker, so a title that returns no
    // achievements isn't retried forever), or one whose rarity is still missing.
    if (t.currentAchievements > 0 && !throttled) {
      const state = await xboxAchievementState(account.userId, gameId);
      const playedRecently = t.lastPlayed != null && t.lastPlayed.getTime() >= since;
      // Never fetched = nothing stored AND not in xbox_rarity_tried. Paced so a large
      // backlog can't burst through the quota in one poll.
      const neverFetched =
        state.stored === 0 && !rarityTried.has(gameId) && firstFetches < FIRST_FETCH_PER_POLL;
      if (neverFetched && !playedRecently) firstFetches++;
      let fetch = playedRecently || neverFetched;
      if (
        !fetch &&
        state.withPct === 0 &&
        !rarityTried.has(gameId) &&
        rarityBackfills < RARITY_BACKFILL_PER_POLL
      ) {
        rarityBackfills++;
        fetch = true;
      }
      if (fetch) {
        try {
          const achievements = await getAchievements(account.xuid, t.titleId);
          await upsertAchievements(account.userId, gameId, 'xbox', achievements);
          // Any successful fetch counts as tried, whatever it stored (even 0 achievements).
          if (!rarityTried.has(gameId)) {
            await markRarityTried(account.userId, gameId);
            rarityTried.add(gameId);
          }
        } catch (err) {
          if (isRateLimit(err)) {
            // Out of quota — the rest would fail too. Pick up next poll.
            throttled = true;
            console.warn(`Xbox achievements: OpenXBL rate limit hit at title ${t.titleId}, resuming next poll`);
          } else {
            console.error(`Xbox achievements sync failed for title ${t.titleId}:`, err);
          }
        }
      }
    }
  }

  if (!throttled) lastCompleteLibraryPoll.set(account.id, pollStart);
  return nameToGame;
}

async function syncPresence(account: XboxAccount, nameToGame?: Map<string, number>): Promise<void> {
  const presence = await getPresence(account.xuid);
  if (presence.titleName) {
    let gameId = nameToGame?.get(titleKey(presence.titleName));
    if (!gameId) {
      const r = await resolveExternalId({
        source: 'xbox',
        externalId: presence.titleId ?? presence.titleName,
        title: presence.titleName,
        platformId: IGDB_PLATFORM_HINT.xbox,
      });
      if (!r) return;
      gameId = r.gameId;
    }
    await updateNowPlaying(account.userId, gameId, 'xbox');
  } else if ((await getCurrentNowPlayingSource(account.userId)) === 'xbox') {
    await clearNowPlaying(account.userId);
  }
}

// ---------------------------------------------------------------------------
// Loop runners
// ---------------------------------------------------------------------------

/** OpenXBL 429 = out of quota for now; the next poll recovers on its own. */
const isRateLimit = (err: unknown) => String(err).includes('429');

/**
 * Log a poll failure. A rate limit is a warning without the word "error" in it, because DevDash
 * counts any log line matching /error/i as an error.
 */
function logPollFailure(what: string, accountId: number, err: unknown): void {
  if (isRateLimit(err)) {
    console.warn(`Xbox ${what} (account ${accountId}): OpenXBL rate limit hit, retrying next poll`);
  } else {
    console.error(`Xbox ${what} failed (account ${accountId}):`, err);
  }
}

async function runLibraryForAll(): Promise<void> {
  if (libraryBusy) {
    console.log('⏭️  Xbox library sync already in progress — skipping this run');
    return;
  }
  libraryBusy = true;
  try {
    const accounts = await getEnabledXboxAccounts();
    for (const account of accounts) {
      try {
        await syncLibrary(account);
        await setHealth(account.id, 'green', null, true);
      } catch (err) {
        logPollFailure('library poll', account.id, err);
        await setHealth(account.id, isRateLimit(err) ? 'amber' : 'red', String(err), false);
      }
    }
  } finally {
    libraryBusy = false;
  }
}

async function runPresenceForAll(): Promise<void> {
  const accounts = await getEnabledXboxAccounts();
  for (const account of accounts) {
    try {
      await syncPresence(account);
    } catch (err) {
      logPollFailure('presence poll', account.id, err);
    }
  }
}

/** Manual immediate sync (POST /api/sync/xbox). */
export async function runXboxSync(userId?: number): Promise<{ accounts: number; ok: boolean }> {
  if (libraryBusy) {
    console.log('⏭️  Xbox sync requested but a library sync is already running — skipping');
    return { accounts: 0, ok: true };
  }
  libraryBusy = true;
  try {
    return await runXboxSyncInner(userId);
  } finally {
    libraryBusy = false;
  }
}

async function runXboxSyncInner(userId?: number): Promise<{ accounts: number; ok: boolean }> {
  const accounts = await getEnabledXboxAccounts(userId);
  let ok = true;
  for (const account of accounts) {
    try {
      const nameToGame = await syncLibrary(account);
      await syncPresence(account, nameToGame);
      await setHealth(account.id, 'green', null, true);
    } catch (err) {
      ok = false;
      logPollFailure('manual sync', account.id, err);
      await setHealth(account.id, isRateLimit(err) ? 'amber' : 'red', String(err), false);
    }
  }
  return { accounts: accounts.length, ok };
}

export function startXboxPoller(): void {
  if (presenceTimer || libraryTimer) return;
  if (!isXboxEnabled()) {
    console.log('⏭️  Xbox poller skipped — OPENXBL_API_KEY not set');
    return;
  }
  console.log('📡 Xbox poller started');
  runLibraryForAll().catch(err => console.error('Xbox library poll error:', err));
  runPresenceForAll().catch(err => console.error('Xbox presence poll error:', err));
  presenceTimer = setInterval(() => {
    runPresenceForAll().catch(err => console.error('Xbox presence poll error:', err));
  }, PRESENCE_INTERVAL_MS);
  libraryTimer = setInterval(() => {
    runLibraryForAll().catch(err => console.error('Xbox library poll error:', err));
  }, LIBRARY_INTERVAL_MS);
}

export function stopXboxPoller(): void {
  if (presenceTimer) clearInterval(presenceTimer);
  if (libraryTimer) clearInterval(libraryTimer);
  presenceTimer = null;
  libraryTimer = null;
}
