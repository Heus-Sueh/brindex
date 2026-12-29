/**
 * Shared types for TorrentIndexerProvider and its submodules.
 */

export interface ParsedIdInfo {
  imdbId?: string;
  query?: string;
  season?: number;
  episode?: number;
}

export interface CinemetaVideo {
  season?: number | string;
  episode?: number | string;
  title?: string;
  name?: string;
}

export interface CinemetaMeta {
  id?: string;
  name?: string;
  title?: string;
  originalTitle?: string;
  year?: number;
  releaseInfo?: string;
  aliases?: string[];
  alternativeTitles?: string[];
  alternative_titles?: string[];
  aka?: string[];
  videos?: CinemetaVideo[];
  translations?: Record<string, unknown>;
  infos?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface TorrentResult {
  title?: string;
  original_title?: string;
  details?: string;
  year?: string | number;
  imdb?: string;
  audio?: string[];
  magnet_link?: string;
  date?: string;
  info_hash?: string;
  trackers?: string[] | null;
  size?: string | number;
  leech_count?: number;
  seed_count?: number;
  similarity?: number;
  indexer?: string;
  indexerName?: string;
  indexer_name?: string;
  source?: string;
  provider?: string;
  origin?: string;
  site?: string;
  files?: Array<{
    path?: string;
    name?: string;
    size?: number | string;
    length?: number;
    index?: number;
  }>;
  [key: string]: unknown;
}

export type TorrentLike = TorrentResult & Record<string, unknown>;

export interface IndexedTorrentFile {
  path: string;
  size?: number;
  originalIndex: number;
}

export interface IndexerQueryProfile {
  supportsImdbQuery: boolean;
}

export interface IndexerFailureState {
  consecutiveFailures: number;
  cooldownUntil: number;
}

export interface IndexerPerformanceEntry {
  avgMs: number;
  samples: number;
  hits: number;
  emptyHits: number;
  lastDurationMs: number;
  lastSeenAt: number;
}

export interface FallbackSearchOptions {
  excludeIndexers?: Set<string>;
  maxIndexers?: number;
  perIndexerLimit?: number;
  targetResults?: number;
  timeoutMs?: number;
  limitQueries?: number;
  excludeNamesWithYear?: boolean;
}

export interface MatchContext {
  parsed: ParsedIdInfo;
  type: string;
  targetTitles: string[];
  releaseYear?: number;
  episodeTitle?: string;
  reqId?: string;
  logName?: string;
}
