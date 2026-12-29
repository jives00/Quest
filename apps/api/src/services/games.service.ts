import { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { getPool } from '../db';
import {
  searchGames as igdbSearch,
  searchRecentReleases as igdbSearchRecent,
  getGameById as igdbGetById,
  getTimeToBeat as igdbGetTimeToBeat,
  getGameMedia as igdbGetMedia,
  coverUrl,
  IgdbGame,
} from './igdb.client';
import { upsertGameFromIgdb, deriveSortTitle, setHeroArt, similarity } from './matching.service';
import {
  searchGame as sgdbSearch,
  getGrid as sgdbGetGrid,
  getHeroArt as sgdbGetHero,
  getCapsuleArt as sgdbGetCapsules,
  isSteamGridDbEnabled,
} from './steamgriddb.client';
import { searchGames as rawgSearch, isRawgEnabled } from './rawg.client';
import { fetchAppDetails, fetchReviewSummary } from './steam-store.client';
import { getGameAchievementsV1, getPlayerAchievements } from './steam.client';
import { getTrueSteamAchievementGroups } from './tsa.client';
import { lookupGame, getPriceOverview, isItadEnabled } from './itad.client';
import { resolvePriceSource } from './pricing.service';
import { getMetaPrice, lookupMetaAppId } from './meta-store.client';
import { getPsnStorePrice } from './psn-store.client';
import { getPsnPrice as getNexardaPsnPrice } from './nexarda.client';
import { getDekuPhysicalPsPrice } from './dekudeals.client';
import {
  isFresh,
  readCachedPrice,
  writeCachedPrice,
  type PricePayload,
} from './price-cache.service';
import type { PriceSource } from '../price-sources';
export { isItadEnabled } from './itad.client';

// ---------------------------------------------------------------------------
// IGDB search — returns normalized list, does NOT persist
// ---------------------------------------------------------------------------

export interface GameSearchResult {
  igdbId: number;
  name: string;
  year: number | null;
  coverUrl: string | null;
  platforms: string[];
}

const SEARCH_LIMIT = 30;
const MAX_DROPPED_SEARCH_WORDS = 2;

/**
 * IGDB search only matches when every word is in the title, so "ocarina of time
 * remake" finds nothing. On an empty result, retry without the trailing words.
 */
async function searchDroppingTrailingWords(
  query: string,
): Promise<{ results: IgdbGame[]; matchedQuery: string }> {
  const words = query.split(/\s+/);
  const minWords = Math.max(1, words.length - MAX_DROPPED_SEARCH_WORDS);

  for (let count = words.length; count >= minWords; count--) {
    const matchedQuery = words.slice(0, count).join(' ');
    const results = await igdbSearch(matchedQuery, { limit: SEARCH_LIMIT });
    if (results.length > 0) return { results, matchedQuery };
  }
  return { results: [], matchedQuery: query };
}

export async function searchIgdbGames(query: string): Promise<GameSearchResult[]> {
  const { results, matchedQuery } = await searchDroppingTrailingWords(query);

  // Best-effort: a failure here must not lose the relevance results.
  const recent = await igdbSearchRecent(matchedQuery).catch((err: unknown) => {
    console.error('IGDB recent-release search failed:', err);
    return [] as IgdbGame[];
  });

  const recentIds = new Set(recent.map(g => g.id));
  const merged = [...recent, ...results.filter(g => !recentIds.has(g.id))].slice(0, SEARCH_LIMIT);

  return merged.map((g: IgdbGame) => ({
    igdbId: g.id,
    name: g.name,
    year: g.first_release_date ? new Date(g.first_release_date * 1000).getFullYear() : null,
    coverUrl: g.cover ? coverUrl(g.cover.image_id) : null,
    platforms: g.platforms?.map(p => p.name) ?? [],
  }));
}

// ---------------------------------------------------------------------------
// Materialize a game from IGDB (POST /games body { igdbId })
// ---------------------------------------------------------------------------

export async function materializeGame(igdbId: number): Promise<number> {
  const g = await igdbGetById(igdbId);
  if (!g) throw new Error(`IGDB game ${igdbId} not found`);
  const gameId = await upsertGameFromIgdb(g);
  await setHeroArt(gameId, g.name);
  return gameId;
}

// ---------------------------------------------------------------------------
// Game detail aggregate
// ---------------------------------------------------------------------------

export interface GameDetail {
  id: number;
  igdbId: number | null;
  matchStatus: string;
  title: string;
  sortTitle: string | null;
  firstReleaseDate: string | null;
  summary: string | null;
  genres: string[];
  tags: string[];
  platforms: string[];
  coverPath: string | null;
  heroPath: string | null;
  capsulePath: string | null;
  hltbMainHours: number | null;
  hltbMainExtraHours: number | null;
  hltbCompletionistHours: number | null;
  metacritic: number | null;
  playtime: Array<{ source: string; totalMin: number }>;
  lifetimeMin: number;
  sessions: Array<{
    id: number;
    source: string;
    startedAt: string;
    endedAt: string;
    durationMin: number;
    derived: boolean;
  }>;
  achievements: Array<{
    apiName: string;
    name: string;
    icon: string | null;
    unlockedAt: string | null;
  }>;
  achievementTotal: number;
  achievementEarned: number;
  status: string | null;
  rating: number | null;
  notes: string | null;
  ownership: string[];
  customOwnership: number[];
  lists: number[];
  // --- Enrichment fields ---
  steamAppId: string | null;
  controllerSupport: 'none' | 'partial' | 'full' | null;
  steamReviewDesc: string | null;
  steamReviewPct: number | null;
  steamReviewCount: number | null;
  metacriticUrl: string | null;
  hidden: boolean;
  inWishlist: boolean;
  itadEnabled: boolean;
  vrSupported: boolean;
  trailerVideoIds: string[];
  screenshotImageIds: string[];
}

/** mysql2 auto-parses JSON columns into JS arrays; guard against double-parsing. */
function toStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val as string[];
  if (typeof val === 'string' && val.length) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function getGameDetail(userId: number, gameId: number): Promise<GameDetail | null> {
  const pool = getPool();

  // Core game row (including enrichment columns)
  const [gameRows] = await pool.query<RowDataPacket[]>(
    `SELECT g.id, g.igdb_id, g.match_status, g.title, g.sort_title, g.first_release_date,
            g.summary, g.genres, g.tags, g.platforms, g.cover_path, g.hero_path,
            g.capsule_path,
            g.hltb_main_hours, g.hltb_main_extra_hours, g.hltb_completionist_hours, g.metacritic,
            g.steam_review_desc, g.steam_review_pct, g.steam_review_count,
            g.controller_support, g.metacritic_url, g.vr_supported,
            g.trailer_video_ids, g.screenshot_image_ids,
            (SELECT e.external_id FROM external_game_ids e
               WHERE e.game_id = g.id AND e.source = 'steam_appid' LIMIT 1) AS steam_app_id,
            EXISTS (SELECT 1 FROM hidden_games h
                    WHERE h.user_id = ? AND h.game_id = g.id) AS is_hidden
       FROM games g WHERE g.id = ?`,
    [userId, gameId],
  );
  if (!gameRows.length) return null;
  const g = gameRows[0];

  // Playtime totals per source
  const [ptRows] = await pool.query<RowDataPacket[]>(
    `SELECT source, total_minutes, last_synced_at
       FROM playtime_totals WHERE user_id = ? AND game_id = ?`,
    [userId, gameId],
  );
  const playtime = ptRows.map(r => ({
    source: r.source as string,
    totalMin: r.total_minutes as number,
  }));

  // Sessions (most recent first)
  const [sessRows] = await pool.query<RowDataPacket[]>(
    `SELECT id, source, started_at, ended_at, duration_min, derived
       FROM play_sessions
      WHERE user_id = ? AND game_id = ?
      ORDER BY started_at DESC
      LIMIT 100`,
    [userId, gameId],
  );
  const sessions = sessRows.map(r => ({
    id: r.id as number,
    source: r.source as string,
    startedAt: r.started_at as string,
    endedAt: r.ended_at as string,
    durationMin: r.duration_min as number,
    derived: Boolean(r.derived),
  }));

  // Achievements — prefer steam > psn > any other source when multiple exist
  const [achRows] = await pool.query<RowDataPacket[]>(
    `SELECT a.api_name, a.name, a.description, a.is_hidden, a.icon,
            a.global_pct, a.dlc_app_id, a.dlc_app_name, ua.unlocked_at
       FROM achievements a
       LEFT JOIN user_achievements ua
         ON ua.game_id = a.game_id AND ua.api_name = a.api_name AND ua.user_id = ?
      WHERE a.game_id = ?
        AND a.source = COALESCE(
          (SELECT 'steam' FROM achievements WHERE game_id = ? AND source = 'steam' LIMIT 1),
          (SELECT 'psn'   FROM achievements WHERE game_id = ? AND source = 'psn'   LIMIT 1),
          (SELECT source  FROM achievements WHERE game_id = ?                       LIMIT 1)
        )
      ORDER BY (ua.unlocked_at IS NOT NULL) DESC, a.name`,
    [userId, gameId, gameId, gameId, gameId],
  );
  const achievements = achRows.map(r => ({
    apiName: r.api_name as string,
    name: r.name as string,
    description: r.description as string | null,
    isHidden: Boolean(r.is_hidden),
    icon: r.icon as string | null,
    globalPct: r.global_pct != null ? Number(r.global_pct) : null,
    dlcAppId: r.dlc_app_id as number | null,
    dlcAppName: r.dlc_app_name as string | null,
    unlockedAt: r.unlocked_at as string | null,
  }));
  const achievementTotal = achievements.length;
  const achievementEarned = achievements.filter(a => a.unlockedAt).length;

  // Game status
  const [statusRows] = await pool.query<RowDataPacket[]>(
    `SELECT status FROM game_status WHERE user_id = ? AND game_id = ?`,
    [userId, gameId],
  );
  const status = statusRows.length ? (statusRows[0].status as string) : null;

  // Rating
  const [ratingRows] = await pool.query<RowDataPacket[]>(
    `SELECT rating FROM ratings WHERE user_id = ? AND game_id = ?`,
    [userId, gameId],
  );
  const rating = ratingRows.length ? (ratingRows[0].rating as number) : null;

  // Notes
  const [noteRows] = await pool.query<RowDataPacket[]>(
    `SELECT body FROM notes WHERE user_id = ? AND game_id = ?`,
    [userId, gameId],
  );
  const notes = noteRows.length ? (noteRows[0].body as string) : null;

  // Ownership
  const [ownRows] = await pool.query<RowDataPacket[]>(
    `SELECT platform, acquired_at FROM ownership WHERE user_id = ? AND game_id = ?`,
    [userId, gameId],
  );
  const ownership = ownRows.map(r => r.platform as string);

  const [customOwnRows] = await pool.query<RowDataPacket[]>(
    `SELECT platform_id FROM custom_ownership WHERE user_id = ? AND game_id = ?`,
    [userId, gameId],
  );
  const customOwnership = customOwnRows.map(r => r.platform_id as number);

  // List membership (system + custom via list_items; platform lists derived from ownership)
  const [listRows] = await pool.query<RowDataPacket[]>(
    `SELECT l.id, l.name, l.slug, l.kind
       FROM lists l
       JOIN list_items li ON li.list_id = l.id
      WHERE l.user_id = ? AND li.game_id = ?`,
    [userId, gameId],
  );
  // Per-platform lists are derived — check ownership
  const [platformListRows] = await pool.query<RowDataPacket[]>(
    `SELECT l.id, l.name, l.slug, l.kind
       FROM lists l
       JOIN ownership o ON o.platform = l.platform AND o.user_id = l.user_id
      WHERE l.user_id = ? AND o.game_id = ? AND l.kind = 'platform'`,
    [userId, gameId],
  );
  const lists = [
    ...listRows.map(r => r.id as number),
    ...platformListRows.map(r => r.id as number),
  ];

  // Wishlist is a status now, not a list — one fact, one place.
  const inWishlist = status === 'wishlist';

  return {
    id: g.id as number,
    igdbId: g.igdb_id as number | null,
    matchStatus: g.match_status as string,
    title: g.title as string,
    sortTitle: g.sort_title as string | null,
    firstReleaseDate: g.first_release_date as string | null,
    summary: g.summary as string | null,
    genres: toStringArray(g.genres),
    tags: toStringArray(g.tags),
    platforms: toStringArray(g.platforms),
    coverPath: g.cover_path as string | null,
    heroPath: g.hero_path as string | null,
    capsulePath: g.capsule_path as string | null,
    hltbMainHours: g.hltb_main_hours != null ? Number(g.hltb_main_hours) : null,
    hltbMainExtraHours: g.hltb_main_extra_hours != null ? Number(g.hltb_main_extra_hours) : null,
    hltbCompletionistHours: g.hltb_completionist_hours != null ? Number(g.hltb_completionist_hours) : null,
    metacritic: g.metacritic != null ? Number(g.metacritic) : null,
    playtime,
    lifetimeMin: 0,
    sessions,
    achievements,
    achievementTotal,
    achievementEarned,
    status,
    rating,
    notes,
    ownership,
    customOwnership,
    lists,
    // enrichment
    steamAppId: (g.steam_app_id as string | null) ?? null,
    controllerSupport: (g.controller_support as 'none' | 'partial' | 'full' | null) ?? null,
    steamReviewDesc: (g.steam_review_desc as string | null) ?? null,
    steamReviewPct: g.steam_review_pct != null ? Number(g.steam_review_pct) : null,
    steamReviewCount: g.steam_review_count != null ? Number(g.steam_review_count) : null,
    metacriticUrl: (g.metacritic_url as string | null) ?? null,
    hidden: Boolean(g.is_hidden),
    inWishlist,
    itadEnabled: isItadEnabled(),
    vrSupported: Boolean(g.vr_supported),
    trailerVideoIds: toStringArray(g.trailer_video_ids),
    screenshotImageIds: toStringArray(g.screenshot_image_ids),
  };
}

// ---------------------------------------------------------------------------
// Manual metadata editing
// ---------------------------------------------------------------------------

export interface GameMetadataPatch {
  title?: string;
  sortTitle?: string | null;
  summary?: string | null;
  coverPath?: string | null;
  heroPath?: string | null;
  capsulePath?: string | null;
  firstReleaseDate?: string | null; // YYYY-MM-DD
  metacritic?: number | null;
  hltbMainHours?: number | null;
  hltbMainExtraHours?: number | null;
  hltbCompletionistHours?: number | null;
  genres?: string[];
  tags?: string[];
  trailerVideoIds?: string[];
  screenshotImageIds?: string[];
}

/**
 * Apply a user's manual metadata edits to a game row. Only the provided fields
 * are touched. Editing always flips match_status to 'manual' so the daily
 * backfill sweep (which only re-resolves 'provisional' rows) never clobbers the
 * user's edits. Returns true if the row existed.
 */
export async function updateGameMetadata(
  gameId: number,
  patch: GameMetadataPatch,
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.title !== undefined) {
    const title = patch.title.trim();
    if (title === '') throw new Error('title cannot be empty');
    sets.push('title = ?');
    params.push(title);
    // Auto-derive sort_title from new title only when not explicitly provided
    if (patch.sortTitle === undefined) {
      sets.push('sort_title = ?');
      params.push(deriveSortTitle(title));
    }
  }
  if (patch.sortTitle !== undefined) {
    const st = patch.sortTitle === null ? null : patch.sortTitle.trim() || null;
    sets.push('sort_title = ?');
    params.push(st);
  }
  if (patch.summary !== undefined) {
    sets.push('summary = ?');
    params.push(patch.summary === null ? null : String(patch.summary));
  }
  if (patch.coverPath !== undefined) {
    sets.push('cover_path = ?');
    params.push(patch.coverPath || null);
  }
  if (patch.heroPath !== undefined) {
    sets.push('hero_path = ?');
    params.push(patch.heroPath || null);
  }
  if (patch.capsulePath !== undefined) {
    sets.push('capsule_path = ?');
    params.push(patch.capsulePath || null);
    // Flag the capsule as hand-picked so neither enrichment nor the refresh-all
    // art pass overwrites it. Clearing the field clears the flag too, which hands
    // the game back to the automatic sources.
    sets.push('capsule_manual = ?');
    params.push(patch.capsulePath ? 1 : 0);
  }
  if (patch.firstReleaseDate !== undefined) {
    sets.push('first_release_date = ?');
    params.push(patch.firstReleaseDate || null);
  }
  if (patch.metacritic !== undefined) {
    sets.push('metacritic = ?');
    params.push(patch.metacritic == null ? null : Math.max(0, Math.min(100, Math.round(patch.metacritic))));
  }
  if (patch.hltbMainHours !== undefined) {
    sets.push('hltb_main_hours = ?');
    params.push(patch.hltbMainHours == null ? null : Number(patch.hltbMainHours));
  }
  if (patch.hltbMainExtraHours !== undefined) {
    sets.push('hltb_main_extra_hours = ?');
    params.push(patch.hltbMainExtraHours == null ? null : Number(patch.hltbMainExtraHours));
  }
  if (patch.hltbCompletionistHours !== undefined) {
    sets.push('hltb_completionist_hours = ?');
    params.push(patch.hltbCompletionistHours == null ? null : Number(patch.hltbCompletionistHours));
  }
  if (patch.genres !== undefined) {
    sets.push('genres = CAST(? AS JSON)');
    params.push(JSON.stringify(patch.genres.map(s => s.trim()).filter(Boolean)));
  }
  if (patch.tags !== undefined) {
    sets.push('tags = CAST(? AS JSON)');
    params.push(JSON.stringify(patch.tags.map(s => s.trim()).filter(Boolean)));
  }
  if (patch.trailerVideoIds !== undefined) {
    sets.push('trailer_video_ids = CAST(? AS JSON)');
    params.push(JSON.stringify(patch.trailerVideoIds));
  }
  if (patch.screenshotImageIds !== undefined) {
    sets.push('screenshot_image_ids = CAST(? AS JSON)');
    params.push(JSON.stringify(patch.screenshotImageIds));
  }

  if (sets.length === 0) return true; // nothing to change

  // Lock the row to the user's edits so the backfill sweep leaves it alone.
  sets.push("match_status = 'manual'");

  params.push(gameId);
  const [res] = await getPool().query<ResultSetHeader>(
    `UPDATE games SET ${sets.join(', ')} WHERE id = ?`,
    params,
  );
  return res.affectedRows > 0;
}

// ---------------------------------------------------------------------------
// Artwork candidates (for the metadata editor's image picker)
// ---------------------------------------------------------------------------

export interface ArtworkCandidates {
  grids: string[]; // portrait box-art (cover) options
  heroes: string[]; // wide landscape (hero banner) options
  capsules: string[]; // wide ~460x215 store capsule options
}

/**
 * Gather candidate artwork for a title. Grids/heroes/capsules come from
 * SteamGridDB (community art, ranked by score); RAWG's background_image is added
 * as a hero option. All sources degrade to empty when their API key is absent.
 */
export async function getArtworkCandidates(query: string): Promise<ArtworkCandidates> {
  const grids: string[] = [];
  const heroes: string[] = [];
  const capsules: string[] = [];

  if (isSteamGridDbEnabled()) {
    try {
      const game = await sgdbSearch(query);
      if (game) {
        const [gridImgs, heroImgs, capsuleImgs] = await Promise.all([
          sgdbGetGrid(game.id),
          sgdbGetHero(game.id),
          sgdbGetCapsules(game.id),
        ]);
        if (gridImgs) {
          grids.push(...[...gridImgs].sort((a, b) => b.score - a.score).slice(0, 24).map(i => i.url));
        }
        if (heroImgs) {
          heroes.push(...[...heroImgs].sort((a, b) => b.score - a.score).slice(0, 24).map(i => i.url));
        }
        if (capsuleImgs) {
          capsules.push(...[...capsuleImgs].sort((a, b) => b.score - a.score).slice(0, 24).map(i => i.url));
        }
      }
    } catch (err) {
      console.error('SteamGridDB artwork lookup failed:', err);
    }
  }

  if (isRawgEnabled()) {
    try {
      const rawg = await rawgSearch(query, 5);
      // Only use the first result — results 2-5 are often wrong games that pollute hero options
      const best = rawg[0];
      if (best?.background_image && !heroes.includes(best.background_image)) {
        heroes.push(best.background_image);
      }
    } catch (err) {
      console.error('RAWG artwork lookup failed:', err);
    }
  }

  return { grids, heroes, capsules };
}

/** Look up a game's current title (used to seed artwork search). */
export async function getGameTitle(gameId: number): Promise<string | null> {
  const [rows] = await getPool().query<RowDataPacket[]>(
    `SELECT title FROM games WHERE id = ?`,
    [gameId],
  );
  return rows.length ? (rows[0].title as string) : null;
}

/** Permanently delete a game row (all user data cascades via FK). Returns true if a row was deleted.
 *  Snapshots the game's external IDs into ignored_external_ids first so sync pollers
 *  never re-import the game on the next run. */
export async function deleteGame(gameId: number): Promise<boolean> {
  const pool = getPool();

  // Collect external IDs before the cascade wipes them.
  const [extRows] = await pool.query<RowDataPacket[]>(
    `SELECT source, external_id FROM external_game_ids WHERE game_id = ?`,
    [gameId],
  );
  for (const row of extRows) {
    await pool.query(
      `INSERT IGNORE INTO ignored_external_ids (source, external_id) VALUES (?, ?)`,
      [row.source, row.external_id],
    );
  }

  const [res] = await pool.query<ResultSetHeader>(
    `DELETE FROM games WHERE id = ?`,
    [gameId],
  );
  return res.affectedRows > 0;
}

// ---------------------------------------------------------------------------
// Enrichment — fetch Steam store data and optionally HLTB
// ---------------------------------------------------------------------------

/**
 * Enrich a game from external sources (Steam store + HLTB when enabled).
 * Never overwrites fields that were manually set (match_status = 'manual').
 * Returns true if the game was found and enrichment was attempted.
 */
export async function enrichGame(gameId: number): Promise<boolean> {
  const pool = getPool();

  // Look up the Steam app ID and current game state
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT g.title, g.match_status, g.metacritic, g.hltb_main_hours,
            g.hltb_main_extra_hours, g.hltb_completionist_hours,
            g.igdb_id, g.first_release_date, g.vr_manual, g.capsule_manual,
            g.trailer_video_ids, g.screenshot_image_ids,
            (SELECT e.external_id FROM external_game_ids e
               WHERE e.game_id = g.id AND e.source = 'steam_appid' LIMIT 1) AS steam_app_id
       FROM games g WHERE g.id = ?`,
    [gameId],
  );
  if (!rows.length) return false;

  const row = rows[0];
  const steamAppId = row.steam_app_id as string | null;
  const title = row.title as string;
  const isManual = row.match_status === 'manual';
  const vrManual = Boolean(row.vr_manual);
  const capsuleManual = Boolean(row.capsule_manual);
  const igdbId = row.igdb_id as number | null;
  const currentReleaseDate = row.first_release_date as string | null;
  const hasTrailers = row.trailer_video_ids != null;
  const hasScreenshots = row.screenshot_image_ids != null;

  const sets: string[] = [];
  const params: unknown[] = [];

  // Re-fetch release date from IGDB when it's unknown or still in the future
  if (igdbId && (!currentReleaseDate || new Date(currentReleaseDate) > new Date())) {
    try {
      const igdbGame = await igdbGetById(igdbId);
      if (igdbGame?.first_release_date) {
        const dateStr = new Date(igdbGame.first_release_date * 1000).toISOString().slice(0, 10);
        if (dateStr !== currentReleaseDate) {
          sets.push('first_release_date = ?');
          params.push(dateStr);
        }
      }
    } catch (err) {
      console.error('IGDB release date refresh failed:', err);
    }
  }

  // Fetch trailers + screenshots from IGDB when not yet stored
  if (igdbId && (!hasTrailers || !hasScreenshots)) {
    try {
      const media = await igdbGetMedia(igdbId);
      if (!hasTrailers) {
        sets.push('trailer_video_ids = ?');
        params.push(JSON.stringify(media.trailerVideoIds));
      }
      if (!hasScreenshots) {
        sets.push('screenshot_image_ids = ?');
        params.push(JSON.stringify(media.screenshotImageIds.slice(0, 10)));
      }
    } catch (err) {
      console.error('IGDB media fetch failed:', err);
    }
  }

  if (steamAppId) {
    // Fetch both in parallel
    const [details, reviews] = await Promise.all([
      fetchAppDetails(steamAppId),
      fetchReviewSummary(steamAppId),
    ]);

    if (details) {
      if (details.controllerSupport !== null) {
        sets.push('controller_support = ?');
        params.push(details.controllerSupport);
      }
      // Only set Metacritic if not manually set
      if (!isManual && details.metacritic !== null && row.metacritic == null) {
        sets.push('metacritic = ?');
        params.push(details.metacritic);
      }
      if (details.metacriticUrl !== null) {
        sets.push('metacritic_url = ?');
        params.push(details.metacriticUrl);
      }
      // Refreshed on every enrich rather than only filled when missing: the
      // store URL carries a ?t= cache-buster that changes whenever Valve
      // reissues the art, and newer apps sit under a content-hash directory that
      // 404s outright once the art is reissued. Gated on capsule_manual rather
      // than match_status: only a hand-picked capsule is off limits, so editing
      // a title no longer freezes that game's art at a URL that will rot.
      if (!capsuleManual && details.headerImage !== null) {
        sets.push('capsule_path = ?');
        params.push(details.headerImage);
      }
    }

    if (reviews) {
      sets.push('steam_review_desc = ?', 'steam_review_pct = ?', 'steam_review_count = ?');
      params.push(reviews.desc, reviews.pct, reviews.count);
    }

    if (!vrManual && details?.vrSupported) {
      sets.push('vr_supported = 1');
    }
  }

  // Playtime estimates — IGDB time-to-beat (HowLongToBeat's unofficial API
  // stopped working). Only fills columns that are still empty, so values
  // entered by hand are never overwritten. Columns keep their hltb_* names.
  const needsTimes =
    row.hltb_main_hours == null ||
    row.hltb_main_extra_hours == null ||
    row.hltb_completionist_hours == null;
  if (igdbId && needsTimes && (!isManual || row.hltb_main_hours == null)) {
    try {
      const ttb = await igdbGetTimeToBeat(igdbId);
      if (ttb) {
        if (ttb.mainStoryHours !== null && row.hltb_main_hours == null) {
          sets.push('hltb_main_hours = ?');
          params.push(ttb.mainStoryHours);
        }
        if (ttb.mainExtraHours !== null && row.hltb_main_extra_hours == null) {
          sets.push('hltb_main_extra_hours = ?');
          params.push(ttb.mainExtraHours);
        }
        if (ttb.completionistHours !== null && row.hltb_completionist_hours == null) {
          sets.push('hltb_completionist_hours = ?');
          params.push(ttb.completionistHours);
        }
      }
    } catch (err) {
      console.error('IGDB time-to-beat failed:', err);
    }
  }

  sets.push('store_fetched_at = NOW()');

  params.push(gameId);
  await pool.query<ResultSetHeader>(
    `UPDATE games SET ${sets.join(', ')} WHERE id = ?`,
    params,
  );

  if (steamAppId) await refreshSteamAchievementMeta(gameId, Number(steamAppId));

  return true;
}

/**
 * Achievement metadata (description, hidden flag, global unlock %) + DLC grouping
 * for a game's Steam achievements. Best-effort — logs and returns on failure.
 *
 * Shared by enrichGame and the Steam poller, which runs it as soon as it inserts
 * new achievement rows so rarity doesn't wait for the next enrichment sweep.
 *
 * Scoped to source = 'steam': a game can also carry PSN/Xbox rows (which bring
 * their own rarity), and Steam's schema would otherwise null those out.
 */
export async function refreshSteamAchievementMeta(gameId: number, appId: number): Promise<void> {
  const pool = getPool();
  try {
    const [achRows] = await pool.query<RowDataPacket[]>(
      `SELECT api_name, name FROM achievements WHERE game_id = ? AND source = 'steam'`,
      [gameId],
    );
    if (achRows.length === 0) return;

    // IPlayerService/GetGameAchievements/v1 returns hidden descriptions + global % in one call.
    // It returns [] on failure — skip rather than wipe the stored values.
    const schema = await getGameAchievementsV1(appId);
    if (schema.length > 0) {
      const meta = new Map(schema.map(s => [s.apiName, s]));
      for (const row of achRows) {
        const apiName = row.api_name as string;
        const m = meta.get(apiName);
        await pool.query(
          `UPDATE achievements SET description = ?, is_hidden = ?, global_pct = ?
            WHERE game_id = ? AND source = 'steam' AND api_name = ?`,
          [m?.description ?? null, m?.isHidden ? 1 : 0, m?.globalPct ?? null, gameId, apiName],
        );
      }
    }

    // DLC grouping — TrueSteamAchievements exposes display names, so match
    // those against this game's stored achievement names (Steam doesn't tag
    // achievements by DLC, and dlc_app_id stays null — we only have names).
    const dlcGroups = await getTrueSteamAchievementGroups(appId);
    if (dlcGroups.length > 0) {
      const normalize = (s: string) =>
        s.toLowerCase().replace(/\s+/g, ' ').trim();
      const apiNameByName = new Map<string, string>();
      for (const row of achRows) {
        const nm = row.name as string | null;
        if (nm) apiNameByName.set(normalize(nm), row.api_name as string);
      }

      // Reset any prior grouping so removed/renamed groups don't linger.
      await pool.query(
        `UPDATE achievements SET dlc_app_name = NULL WHERE game_id = ? AND source = 'steam'`,
        [gameId],
      );

      let matched = 0;
      for (const group of dlcGroups) {
        const apiNames = group.achievementNames
          .map((n) => apiNameByName.get(normalize(n)))
          .filter((v): v is string => Boolean(v));
        if (apiNames.length === 0) continue;
        matched += apiNames.length;
        const placeholders = apiNames.map(() => '?').join(', ');
        await pool.query(
          `UPDATE achievements SET dlc_app_name = ?
            WHERE game_id = ? AND source = 'steam' AND api_name IN (${placeholders})`,
          [group.dlcName, gameId, ...apiNames],
        );
      }
      const tsaTotal = dlcGroups.reduce((s, g) => s + g.achievementNames.length, 0);
      if (matched < tsaTotal) {
        console.warn(
          `DLC grouping for game ${gameId}: matched ${matched}/${tsaTotal} TSA achievements by name`,
        );
      }
    }
  } catch (err) {
    console.error(`Achievement enrichment failed for game ${gameId}:`, err);
  }
}

// ---------------------------------------------------------------------------
// Manual / HLTB playtime
// ---------------------------------------------------------------------------

/**
 * Auto-populate a game's playtime from HLTB when a completion is recorded.
 * Only fires when the game has no existing tracked playtime (any source other than 'hltb').
 * Uses the already-stored hltb_main_hours — won't make a live HLTB request.
 */
export async function maybePopulateHltbPlaytime(userId: number, gameId: number): Promise<void> {
  const pool = getPool();

  // Check if any real tracked playtime already exists (ignore prior hltb rows)
  const [[sumRow]] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(total_minutes), 0) AS m
       FROM playtime_totals
      WHERE user_id = ? AND game_id = ? AND source != 'hltb' AND source != 'manual'`,
    [userId, gameId],
  );
  if (Number(sumRow.m) > 0) return;

  // Also skip if a manual entry already exists
  const [[manualRow]] = await pool.query<RowDataPacket[]>(
    `SELECT total_minutes FROM playtime_totals
      WHERE user_id = ? AND game_id = ? AND source = 'manual' LIMIT 1`,
    [userId, gameId],
  );
  if (manualRow) return;

  const [[gameRow]] = await pool.query<RowDataPacket[]>(
    `SELECT hltb_main_hours FROM games WHERE id = ?`,
    [gameId],
  );
  const hours = gameRow?.hltb_main_hours != null ? Number(gameRow.hltb_main_hours) : null;
  if (!hours || hours <= 0) return;

  const minutes = Math.round(hours * 60);
  await pool.query(
    `INSERT INTO playtime_totals (user_id, game_id, source, total_minutes, last_synced_at)
     VALUES (?, ?, 'hltb', ?, NOW())
     ON DUPLICATE KEY UPDATE total_minutes = VALUES(total_minutes), last_synced_at = NOW()`,
    [userId, gameId, minutes],
  );
}

/**
 * Set or clear a user's manual playtime entry for a game.
 * Setting manual time removes any 'hltb' auto-estimate so they don't double-count.
 * Passing null clears the manual entry (and re-exposes any hltb estimate if present).
 */
export async function setManualPlaytime(
  userId: number,
  gameId: number,
  minutes: number | null,
): Promise<void> {
  const pool = getPool();
  if (minutes === null) {
    await pool.query(
      `DELETE FROM playtime_totals WHERE user_id = ? AND game_id = ? AND source = 'manual'`,
      [userId, gameId],
    );
    return;
  }
  const clamped = Math.max(0, Math.round(minutes));
  // Remove hltb estimate since user is providing their own value
  await pool.query(
    `DELETE FROM playtime_totals WHERE user_id = ? AND game_id = ? AND source = 'hltb'`,
    [userId, gameId],
  );
  await pool.query(
    `INSERT INTO playtime_totals (user_id, game_id, source, total_minutes, last_synced_at)
     VALUES (?, ?, 'manual', ?, NOW())
     ON DUPLICATE KEY UPDATE total_minutes = VALUES(total_minutes), last_synced_at = NOW()`,
    [userId, gameId, clamped],
  );
}

// ---------------------------------------------------------------------------
// Hidden games
// ---------------------------------------------------------------------------

/**
 * Hide or unhide a game for the given user.
 */
export async function setHidden(userId: number, gameId: number, hidden: boolean): Promise<void> {
  const pool = getPool();
  if (hidden) {
    await pool.query(
      `INSERT IGNORE INTO hidden_games (user_id, game_id) VALUES (?, ?)`,
      [userId, gameId],
    );
  } else {
    await pool.query(
      `DELETE FROM hidden_games WHERE user_id = ? AND game_id = ?`,
      [userId, gameId],
    );
  }
}

// ---------------------------------------------------------------------------
// VR flag (manual override)
// ---------------------------------------------------------------------------

/** Set or clear the VR flag for a game. Sets vr_manual=1 so syncs don't overwrite. */
export async function setVr(gameId: number, vr: boolean): Promise<void> {
  await getPool().query(
    `UPDATE games SET vr_supported = ?, vr_manual = 1 WHERE id = ?`,
    [vr ? 1 : 0, gameId],
  );
}

// ---------------------------------------------------------------------------
// Wishlist price (ITAD)
// ---------------------------------------------------------------------------

/** How close an ITAD title-search result must be to our own title to be trusted.
 *  Loose enough for punctuation and edition-suffix drift, tight enough to reject
 *  a different game that merely shares a word ("Divinity" → "Divine Divinity"). */
const ITAD_TITLE_MATCH_THRESHOLD = 0.8;

export interface WishlistPrice {
  current: { price: number; regular: number; cut: number; shop: string; url: string } | null;
  lowest: { price: number } | null;
  /** Storefront the price was quoted from, per the user's priority settings. */
  source: PriceSource | null;
  /** Sources this game is available on, in the user's priority order. */
  candidates: PriceSource[];
  /** True when a per-game override chose the source. */
  overridden: boolean;
  /** False when `source` has no price provider implemented yet. */
  supported: boolean;
}

/**
 * Meta Quest price for a game.
 *
 * The Quest CSV import never captured Meta app ids (there are zero
 * `meta_quest` rows in external_game_ids), so the id is resolved from the
 * title once and then persisted, both to skip the OculusDB round-trip next
 * time and to backfill the mapping the import never wrote.
 */
async function fetchMetaPrice(gameId: number): Promise<PricePayload | null> {
  const pool = getPool();

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT g.title,
            (SELECT e.external_id FROM external_game_ids e
               WHERE e.game_id = g.id AND e.source = 'meta_quest' LIMIT 1) AS meta_app_id
       FROM games g WHERE g.id = ?`,
    [gameId],
  );
  if (!rows.length) return null;

  const { title, meta_app_id } = rows[0] as { title: string; meta_app_id: string | null };

  let appId = meta_app_id;
  if (!appId) {
    appId = await lookupMetaAppId(title);
    if (!appId) {
      console.warn(`[Meta] no Meta app id for game ${gameId} ("${title}")`);
      return null;
    }
    await pool.query(
      `INSERT IGNORE INTO external_game_ids (game_id, source, external_id) VALUES (?, ?, ?)`,
      [gameId, 'meta_quest', appId],
    );
  }

  const price = await getMetaPrice(appId);
  if (!price) return null;

  // Meta publishes no price history, so `lowest` stays null and the wishlist
  // renders "No pricing history" rather than inventing an all-time low.
  return {
    current: {
      price: price.price,
      regular: price.regular,
      cut: price.cut,
      shop: price.shop,
      url: price.url,
    },
    lowest: null,
  };
}

/**
 * PlayStation price for a game — the cheapest way to actually buy it, digital
 * or on a disc, looked up by title.
 *
 * Two upstreams, because a PlayStation game has two prices and Sony only knows
 * one of them:
 *  - Digital: Sony's own storefront, which prices the whole PS Store with exact
 *    list and discount figures. NEXARDA backs it up, because the Sony call
 *    depends on a persisted-query hash that only a human can re-capture when it
 *    rotates (see psn-store.client). NEXARDA's catalog is a subset of the
 *    store's, so it is strictly the weaker source and never runs first.
 *  - Physical: Deku Deals, which tracks the disc across Amazon/Best Buy/Walmart
 *    and friends. Discs routinely undercut the digital copy by a wide margin
 *    once a game is a year old, so quoting Sony alone overstated the price.
 *
 * Whichever is cheaper wins, and `shop` says which — "PlayStation Store" or
 * "Amazon (physical)". A failure on either side is not fatal: the other still
 * answers, which is why these are settled independently rather than as a pair.
 *
 * `lowest` comes from Deku Deals' per-retailer history, filtered to the
 * PlayStation columns. Sony publishes no history at all, so before this a PS
 * game never had an all-time low to show.
 */
async function fetchPsnPrice(gameId: number, country: string): Promise<PricePayload | null> {
  const [rows] = await getPool().query<RowDataPacket[]>(
    `SELECT title FROM games WHERE id = ?`,
    [gameId],
  );
  if (!rows.length) return null;

  const title = rows[0].title as string;
  const [digital, physical] = await Promise.all([
    (async () =>
      (await getPsnStorePrice(title, country)) ?? (await getNexardaPsnPrice(title, country)))(),
    getDekuPhysicalPsPrice(title, country),
  ]);

  const cheapest =
    digital && physical ? (physical.price < digital.price ? physical : digital) : digital ?? physical;
  if (!cheapest) return null;

  return {
    current: {
      price: cheapest.price,
      regular: cheapest.regular,
      cut: cheapest.cut,
      shop: cheapest.shop,
      url: cheapest.url,
    },
    // Only Deku Deals knows the history. Clamp to whatever we are quoting so a
    // gap in their data can never read as "all-time low above current price".
    lowest:
      physical?.lowest != null
        ? { price: Math.min(physical.lowest, cheapest.price) }
        : null,
  };
}

/** Store ids that identify a game exactly, per price source. */
const SOURCE_ID_COLUMNS: Record<PriceSource, string[]> = {
  pc: ['steam_appid', 'epic', 'gog'],
  psn: ['psn_concept'],
  xbox: ['xbox'],
  meta: ['meta_quest'],
};

/**
 * True when this game cannot be safely looked up by name on this source.
 *
 * An unannounced game has no store listing anywhere, but every provider's
 * search will still answer with *something* — usually the franchise's previous
 * entry. That is how "God of War Laufey" came back priced at $19.99: it is the
 * 2018 original, which is a title-prefix of it.
 *
 * So: no announced release date AND no exact store id means no lookup. The
 * wishlist renders that as "awaiting store listing", which is the truth.
 * A game with a store id is identified exactly and is never blocked here.
 */
async function isUnidentifiable(source: PriceSource, gameId: number): Promise<boolean> {
  const idSources = SOURCE_ID_COLUMNS[source];
  const [rows] = await getPool().query<RowDataPacket[]>(
    `SELECT g.title, g.first_release_date AS releaseDate,
            (SELECT COUNT(*) FROM external_game_ids e
              WHERE e.game_id = g.id AND e.source IN (?)) AS idCount
       FROM games g WHERE g.id = ?`,
    [idSources, gameId],
  );
  const row = rows[0];
  if (!row) return true;
  if (row.releaseDate != null || Number(row.idCount) > 0) return false;

  console.log(
    `[price] skipping ${source} lookup for unannounced game ${gameId} ("${row.title}")`,
  );
  return true;
}

/**
 * Fetch a price from the upstream provider for `source`.
 *
 * This is the seam every new storefront plugs into: add a case, add the source
 * to IMPLEMENTED_PRICE_SOURCES, and the cache, settings UI, per-game overrides
 * and wishlist rendering all pick it up unchanged.
 *
 * Returns null on any failure, which the caller must treat as "unknown" rather
 * than "no deals" — caching a failure as an answer would hide the price for a
 * full TTL.
 */
async function fetchPriceFromSource(
  source: PriceSource,
  gameId: number,
  country: string,
): Promise<PricePayload | null> {
  if (await isUnidentifiable(source, gameId)) return null;

  if (source === 'meta') return fetchMetaPrice(gameId);
  if (source === 'psn') return fetchPsnPrice(gameId, country);
  if (source !== 'pc') return null;

  if (!isItadEnabled()) {
    console.warn('[ITAD] disabled — ITAD_API_KEY not set');
    return null;
  }

  const [rows] = await getPool().query<RowDataPacket[]>(
    `SELECT g.title,
            (SELECT e.external_id FROM external_game_ids e
               WHERE e.game_id = g.id AND e.source = 'steam_appid' LIMIT 1) AS steam_app_id
       FROM games g WHERE g.id = ?`,
    [gameId],
  );
  if (!rows.length) {
    console.warn(`[ITAD] game ${gameId} not found in DB`);
    return null;
  }

  // The unannounced-game guard that used to live here now runs for every
  // source in fetchPriceFromSource — the failure mode was never ITAD-specific.
  const { title, steam_app_id: appid } = rows[0] as {
    title: string;
    steam_app_id: string | null;
  };

  const itadGame = await lookupGame({ appid: appid ?? undefined, title });
  if (!itadGame) {
    console.warn(`[ITAD] no ITAD id for game ${gameId} ("${title}", appid=${appid ?? 'none'})`);
    return null;
  }

  // Only an appid lookup is an exact identity. A title lookup has to be
  // verified against what ITAD actually returned.
  if (!appid && similarity(title, itadGame.title) < ITAD_TITLE_MATCH_THRESHOLD) {
    console.warn(
      `[ITAD] title lookup for game ${gameId} ("${title}") returned "${itadGame.title}" — rejecting`,
    );
    return null;
  }

  const overview = await getPriceOverview(itadGame.id, country);
  if (!overview) {
    console.warn(
      `[ITAD] no price overview for game ${gameId} ("${title}", itadId=${itadGame.id})`,
    );
    return null;
  }
  return { current: overview.current, lowest: overview.lowest };
}

/**
 * Current + historical low price for a wishlist game, read through the cache.
 *
 * Order: resolve the source the user wants → serve a fresh cached row → else
 * ask the provider and store the result → else fall back to a stale row so a
 * flaky upstream degrades to an old price rather than a blank one.
 */
export async function getWishlistPrice(
  userId: number,
  gameId: number,
  country = 'US',
): Promise<WishlistPrice | null> {
  const resolved = await resolvePriceSource(userId, gameId);
  const base = {
    current: null,
    lowest: null,
    source: resolved.source,
    candidates: resolved.candidates,
    overridden: resolved.overridden,
    supported: resolved.supported,
  } satisfies WishlistPrice;

  // No provider for this storefront yet (PSN/Xbox/Meta), or no store at all.
  // Returning here — rather than falling through to an ITAD *title* search —
  // is what stops a PlayStation-only game being quoted the PC edition's price.
  if (resolved.source == null || !resolved.supported) return base;
  const source = resolved.source;

  const cached = await readCachedPrice(gameId, source, country);
  if (cached && isFresh(cached)) {
    return { ...base, current: cached.current, lowest: cached.lowest };
  }

  const fresh = await fetchPriceFromSource(source, gameId, country);
  if (fresh) {
    await writeCachedPrice(gameId, source, country, fresh);
    return { ...base, current: fresh.current, lowest: fresh.lowest };
  }

  // Upstream failed. A stale price is more useful than none, so long as we
  // don't overwrite the row and reset its TTL.
  if (cached) return { ...base, current: cached.current, lowest: cached.lowest };
  return base;
}

/**
 * Refresh one game's cached price if it has gone stale. Used by the background
 * sweep; returns true when an upstream call was actually made.
 */
export async function refreshPriceIfStale(
  userId: number,
  gameId: number,
  country = 'US',
): Promise<boolean> {
  const resolved = await resolvePriceSource(userId, gameId);
  if (resolved.source == null || !resolved.supported) return false;

  const cached = await readCachedPrice(gameId, resolved.source, country);
  if (cached && isFresh(cached)) return false;

  const fresh = await fetchPriceFromSource(resolved.source, gameId, country);
  if (fresh) await writeCachedPrice(gameId, resolved.source, country, fresh);
  return true;
}
