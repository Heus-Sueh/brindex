/**
 * Torrent Indexer Source Provider
 *
 * Orchestrates 2-phase search (Meilisearch fast-path + live indexer mid-path),
 * Cinemeta/TMDB metadata resolution, background warming queue, and Debrid cache checks.
 * Pure parsing, title cleaning, episode matching, and scoring live in ./indexer/*.
 */

import { request } from 'undici';
import { BaseSourceProvider, type SourceFetchOptions } from './base-source-provider.js';
import { RealDebridService } from './realdebrid-service.js';
import { TorboxService } from './torbox-service.js';
import { BoundedTtlCache } from '../utils/ttl-cache.js';
import type { SourceStream, StreamContext } from '../models/source-model.js';
import type {
  CinemetaMeta,
  FallbackSearchOptions,
  IndexedTorrentFile,
  IndexerFailureState,
  IndexerPerformanceEntry,
  IndexerQueryProfile,
  MatchContext,
  TorrentLike,
} from './indexer/types.js';
import {
  cleanIndexerTitle,
  extractInfoHash,
  formatSize,
  inferQualityFromTitle,
  isVideoPath,
  LANGUAGE_ALIASES,
  mapLanguageToDisplay,
  normalizeForComparison,
  normalizeIndexerSlug,
  normalizeLanguageKey,
  normalizeQuality,
  normalizeTorrentPayload,
  normalizeToUrl,
  parseHostname,
  parseSizeString,
  sanitizeQuery,
  SITE_LABEL_MAP,
  titleize,
  toBytes,
  toNumber,
  toStringValue,
} from './indexer/text-utils.js';
import {
  buildTextQuery,
  buildTextQueryCandidates,
  collectSearchableTexts,
  EPISODIC_HINT_REGEX,
  extractEpisodeFromTorrent,
  extractEpisodeList,
  extractSeasonFromTorrent,
  extractSeasonRangeFromTexts,
  extractYear,
  isCompleteSeriesPack,
  isRelevantTorrent,
  MAX_TEXT_QUERIES,
  parseStremioId,
  scoreTorrentForQuery,
} from './indexer/episode-parser.js';

const parsePositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const parseNonNegativeInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
};

const parseCsvSet = (value: string | undefined, defaults: string[] = []): Set<string> => {
  const raw = value ?? defaults.join(',');
  const out = new Set<string>();
  for (const item of raw.split(',')) {
    const normalized = normalizeIndexerSlug(item);
    if (normalized) {
      out.add(normalized);
    }
  }
  return out;
};

const parseBoolean = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
};

const readEnv = (primary: string, legacy?: string): string | undefined => {
  const primaryValue = process.env[primary];
  if (primaryValue !== undefined) {
    return primaryValue;
  }
  return legacy ? process.env[legacy] : undefined;
};

const MAX_STREAMS = 240;
const MAX_STREAMS_PER_SOURCE = parsePositiveInt(
  process.env.TORRENT_INDEXER_MAX_STREAMS_PER_SOURCE,
  50,
);
const INDEXER_QUERY_PROFILES: Record<string, IndexerQueryProfile> = {
  comando_torrents: { supportsImdbQuery: false },
  bludv: { supportsImdbQuery: false },
  filme_torrent: { supportsImdbQuery: false },
  'starck-filmes': { supportsImdbQuery: false },
  vaca_torrent: { supportsImdbQuery: false },
  rede_torrent: { supportsImdbQuery: false },
};

export function logReq(context: MatchContext | undefined, message: string): void {
  const ts = new Date().toISOString();
  const req = context?.reqId ? `[Req: ${context.reqId}]` : '';
  const name = context?.logName ? `[${context.logName}]` : '';
  console.info(`[${ts}] [Brindex] ${req} ${name} ${message}`.replace(/\s+/g, ' '));
}

class GlobalIndexerQueue {
  private queue: Array<() => Promise<void>> = [];
  private activeWorkers = 0;
  private readonly delayMs: number;
  private readonly concurrency: number;

  constructor() {
    this.delayMs = parseNonNegativeInt(process.env.TORRENT_INDEXER_GLOBAL_QUEUE_DELAY_MS, 1500);
    this.concurrency = parsePositiveInt(process.env.TORRENT_INDEXER_GLOBAL_QUEUE_CONCURRENCY, 1);
  }

  add(task: () => Promise<void>, label: string, context?: MatchContext): void {
    logReq(
      context,
      `📥 [Fila Global] Adicionado na fila: ${label}. Tamanho atual: ${this.queue.length + 1}`,
    );
    this.queue.push(async () => {
      logReq(context, `⚙️ [Fila Global] Processando: ${label}`);
      try {
        await task();
      } catch (e) {
        console.error(`[Brindex] ❌ [Fila Global] Erro ao processar ${label}:`, e);
      }
    });
    void this.process();
  }

  private async process(): Promise<void> {
    if (this.activeWorkers >= this.concurrency) return;
    this.activeWorkers++;

    while (this.queue.length > 0) {
      const task = this.queue.shift();
      if (task) {
        await task();
        if (this.delayMs > 0) {
          await new Promise((r) => setTimeout(r, this.delayMs));
        }
      }
    }

    this.activeWorkers--;
    if (this.activeWorkers === 0 && this.queue.length === 0) {
      logReq(undefined, `✅ [Fila Global] Fila esvaziada! Servidor descansando.`);
    }
  }
}

const globalQueue = new GlobalIndexerQueue();

export class TorrentIndexerProvider extends BaseSourceProvider {
  private readonly baseUrl: string;

  private static readonly MIN_VIDEO_SIZE = 5 * 1024 * 1024; // 5 MB
  private static readonly CINEMETA_TTL = 5 * 60 * 1000;
  private static readonly SEARCH_CACHE_TTL_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_SEARCH_CACHE_TTL_MS,
    120_000,
  );
  private static readonly INDEXER_NAMES_CACHE_TTL_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_INDEXERS_CACHE_TTL_MS,
    600_000,
  );
  private static readonly LOCALIZED_TITLE_CACHE_TTL_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_LOCALIZED_TITLE_CACHE_TTL_MS,
    7 * 24 * 60 * 60 * 1000,
  );
  private static cinemetaCache = new BoundedTtlCache<string, CinemetaMeta>({
    maxEntries: 1_000,
    defaultTtlMs: TorrentIndexerProvider.CINEMETA_TTL,
  });
  private static searchCache = new BoundedTtlCache<string, TorrentLike[]>({
    maxEntries: 500,
    defaultTtlMs: TorrentIndexerProvider.SEARCH_CACHE_TTL_MS,
  });
  private static localizedTitleCache = new BoundedTtlCache<string, string[]>({
    maxEntries: 2_000,
    defaultTtlMs: TorrentIndexerProvider.LOCALIZED_TITLE_CACHE_TTL_MS,
  });
  private static indexerNamesCache: { ts: number; names: string[] } | undefined;
  private static readonly TMDB_TIMEOUT_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_TMDB_TIMEOUT_MS,
    5000,
  );
  private static readonly TMDB_API_READ_ACCESS_TOKEN = readEnv(
    'TMDB_API_READ_ACCESS_TOKEN',
    'TMDB_READ_ACCESS_TOKEN',
  );
  private static readonly TMDB_API_KEY = readEnv('TMDB_API_KEY');
  private static readonly ENABLE_FALLBACK_INDEXER_SEARCH = parseBoolean(
    process.env.TORRENT_INDEXER_ENABLE_FALLBACK,
    true,
  );
  private static readonly ENABLE_BULK_SEARCH_ENDPOINT = parseBoolean(
    process.env.TORRENT_INDEXER_ENABLE_BULK_ENDPOINT,
    false,
  );
  private static readonly FALLBACK_MAX_INDEXERS = parseNonNegativeInt(
    process.env.TORRENT_INDEXER_FALLBACK_MAX_INDEXERS,
    0,
  );
  private static readonly FALLBACK_INDEXER_CONCURRENCY = parsePositiveInt(
    process.env.TORRENT_INDEXER_FALLBACK_CONCURRENCY,
    5,
  );
  private static readonly FALLBACK_REQUEST_TIMEOUT_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_FALLBACK_TIMEOUT_MS,
    12000,
  );
  private static readonly HYBRID_MIN_RESULTS = parsePositiveInt(
    process.env.TORRENT_INDEXER_HYBRID_MIN_RESULTS,
    2,
  );
  private static readonly HYBRID_MIN_INDEXERS = parsePositiveInt(
    process.env.TORRENT_INDEXER_HYBRID_MIN_INDEXERS,
    2,
  );
  private static readonly DISABLED_INDEXERS = parseCsvSet(
    readEnv('TORRENT_INDEXER_DISABLED_INDEXERS'),
    [],
  );
  private static readonly INDEXER_FAILURE_THRESHOLD = parsePositiveInt(
    readEnv('TORRENT_INDEXER_FAILURE_THRESHOLD', 'TORRENT_INDEXER_INDEXER_FAILURE_THRESHOLD'),
    2,
  );
  private static readonly INDEXER_FAILURE_COOLDOWN_MS = parsePositiveInt(
    readEnv('TORRENT_INDEXER_FAILURE_COOLDOWN_MS', 'TORRENT_INDEXER_INDEXER_FAILURE_COOLDOWN_MS'),
    900_000,
  );
  private static readonly indexerPerformance = new Map<string, IndexerPerformanceEntry>();
  private static readonly indexerFailureState = new Map<string, IndexerFailureState>();

  constructor(name: string, baseUrl: string) {
    super(name);
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async getStreams(
    type: string,
    id: string,
    options?: SourceFetchOptions,
  ): Promise<SourceStream[]> {
    const forceFresh = options?.forceFresh === true;
    const parsed = parseStremioId(id);
    const metaLookupId = parsed.imdbId ?? parsed.query ?? (id || '').split(':')[0] ?? id;

    // Fetch Cinemeta and TMDB PT-BR titles in parallel to cut cold-path latency
    const [meta, localizedTitles] = await Promise.all([
      this.fetchCinemetaMeta(type, metaLookupId, forceFresh),
      parsed.imdbId
        ? this.fetchLocalizedTitleCandidates(parsed.imdbId, forceFresh)
        : Promise.resolve([] as string[]),
    ]);

    let displayTitles = this.collectMetaTitles(meta);

    if (localizedTitles.length > 0) {
      for (let i = localizedTitles.length - 1; i >= 0; i--) {
        const title = localizedTitles[i];
        if (title) {
          const existingIdx = displayTitles.indexOf(title);
          if (existingIdx !== -1) {
            displayTitles.splice(existingIdx, 1);
          }
          displayTitles.unshift(title);
        }
      }
    }

    displayTitles = [...new Set(displayTitles)];
    if (parsed.query && !displayTitles.includes(parsed.query)) {
      displayTitles.push(parsed.query);
    }

    const targetTitle = displayTitles[0];
    const releaseYear = this.extractReleaseYear(meta);
    const episodeTitle =
      parsed.season !== undefined && parsed.episode !== undefined
        ? this.findEpisodeTitle(meta, parsed.season, parsed.episode)
        : undefined;

    const imdbQuery = parsed.imdbId;
    const textQuery = buildTextQuery(type, parsed, targetTitle, releaseYear, episodeTitle);
    const textQueries = buildTextQueryCandidates(
      type,
      parsed,
      displayTitles,
      releaseYear,
      episodeTitle,
    );

    const midPathQueries: string[] = [];
    if (imdbQuery) midPathQueries.push(imdbQuery);
    if (targetTitle) midPathQueries.push(targetTitle);

    const ptTitle = localizedTitles.find((t) => t && t !== targetTitle);
    if (ptTitle) midPathQueries.push(ptTitle);

    const queries: string[] = [];
    if (forceFresh) {
      queries.push(...midPathQueries);
      logReq(undefined, `🔍 Modo Mid-Patch (Bulk): Queries otimizadas: ${queries.join(' | ')}`);
    } else {
      queries.push(...midPathQueries);
      if (type.toLowerCase() !== 'movie' && parsed.season !== undefined && targetTitle) {
        const sPad = String(parsed.season).padStart(2, '0');
        const eCode =
          parsed.episode !== undefined ? `E${String(parsed.episode).padStart(2, '0')}` : '';
        const epQuery = `${targetTitle} S${sPad}${eCode}`;
        if (!queries.includes(epQuery)) queries.push(epQuery);
      }
      if (textQuery && !queries.includes(textQuery)) queries.push(textQuery);
      for (const q of textQueries) {
        if (!queries.includes(q)) queries.push(q);
      }
    }

    if (queries.length === 0) return [];

    const reqId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const context: MatchContext = {
      parsed,
      type,
      targetTitles: displayTitles,
      reqId,
      logName: targetTitle || queries[0] || id,
      releaseYear,
      episodeTitle,
    };

    const seen = new Set<string>();
    const sourceCounts = new Map<string, number>();

    const uniqueQueries = [...new Set(queries.filter((q) => q.trim().length > 0))];
    logReq(context, `🚀 Iniciando busca multi-query (Bulk) para: [${uniqueQueries.join(', ')}]`);

    const fallbackTitle = targetTitle || queries[0] || id;

    // FASE 1 — Fast Path: Meilisearch (cache local)
    const fastPathTorrents = await this.fetchBulkMeilisearchResults(uniqueQueries);
    const fastPathStreams = this.collectStreamsFromTorrents(
      fastPathTorrents,
      fallbackTitle,
      context,
      seen,
      sourceCounts,
      150,
    );

    if (!forceFresh && uniqueQueries.length < MAX_TEXT_QUERIES) {
      const remainingQueries = textQueries.slice(uniqueQueries.length, MAX_TEXT_QUERIES);
      if (remainingQueries.length > 0) {
        this.warmRemainingQueriesInBackground(remainingQueries, context);
      }
    }

    if (fastPathStreams.length > 0) {
      if (!forceFresh) {
        this.warmIndexerCacheInBackground(fallbackTitle, context);
      }
      await this.decorateWithDebrid(fastPathStreams, options);
      logReq(context, `✅ [Fast-Path] Retornando ${fastPathStreams.length} streams para '${id}'`);
      return fastPathStreams;
    }

    // FASE 2 — Mid Path: Live scrape com deadline global
    logReq(context, `⏳ [Mid-Path] Fast-path vazio. Iniciando live scrape...`);
    const midPathResults = await this.fetchBulkSearchResultsFromIndexers(
      midPathQueries,
      { timeoutMs: 10_000 },
      context,
    );

    const midPathStreams = this.collectStreamsFromTorrents(
      midPathResults,
      fallbackTitle,
      context,
      seen,
      sourceCounts,
      150,
    );

    if (midPathStreams.length > 0) {
      await this.decorateWithDebrid(midPathStreams, options);
      logReq(context, `✅ [Mid-Path] Retornando ${midPathStreams.length} streams para '${id}'`);
      return midPathStreams;
    }

    // FASE 2.5 — Fallback: busca síncrona ampla
    const broadQueries = [
      ...new Set([...midPathQueries, ...textQueries].filter((q) => q.trim().length > 0)),
    ];
    if (broadQueries.length > midPathQueries.length) {
      logReq(
        context,
        `🔁 [Fallback] Mid-path vazio; tentando busca ampla com ${broadQueries.length} queries.`,
      );
      const fallbackResults = await this.fetchMultiSearchResults(
        broadQueries,
        false,
        context,
        forceFresh,
      );
      const fallbackStreams = this.collectStreamsFromTorrents(
        fallbackResults,
        fallbackTitle,
        context,
        seen,
        sourceCounts,
        150,
      );

      if (fallbackStreams.length > 0) {
        await this.decorateWithDebrid(fallbackStreams, options);
        logReq(context, `✅ [Fallback] Retornando ${fallbackStreams.length} streams para '${id}'`);
        return fallbackStreams;
      }
    }

    if (!forceFresh) {
      this.warmIndexerCacheInBackground(fallbackTitle, context);
    }

    logReq(context, `⚠️ Nenhum resultado encontrado para '${id}' após todas as fases.`);
    return [];
  }

  async getSearchStreams(query: string, options?: SourceFetchOptions): Promise<SourceStream[]> {
    const forceFresh = options?.forceFresh === true;
    const sanitized = sanitizeQuery(query);
    if (!sanitized) return [];

    const context: MatchContext = {
      parsed: { query: sanitized },
      type: 'movie',
      targetTitles: [sanitized],
      reqId: 'SEARCH',
      logName: sanitized,
    };

    logReq(context, `🔍 Iniciando busca genérica para: '${sanitized}'`);

    const rawTorrents = await this.fetchMultiSearchResults([sanitized], false, context, forceFresh);
    const seen = new Set<string>();
    const streams: SourceStream[] = [];

    for (const torrent of rawTorrents) {
      const stream = this.mapTorrentToStream(torrent, sanitized, context);
      if (!stream) continue;

      const dedupeKey = this.getDedupeKey(stream);
      if (dedupeKey && seen.has(dedupeKey)) continue;

      streams.push(stream);
      if (dedupeKey) seen.add(dedupeKey);
      if (streams.length >= 100) break;
    }

    if (streams.length > 0) {
      await this.decorateWithDebrid(streams, options);
    }

    return streams;
  }

  // ── Stream Collection & Debrid Decoration ───────────────────────────────

  private getDedupeKey(stream: SourceStream): string | undefined {
    let base: string | undefined;
    if (stream.infoHash) {
      base = stream.infoHash.toLowerCase();
    } else if (stream.magnet) {
      const infoHash = extractInfoHash(stream.magnet);
      base = infoHash ? infoHash.toLowerCase() : stream.magnet;
    }
    if (!base) return undefined;
    return stream.fileIdx !== undefined && stream.fileIdx >= 0 ? `${base}:${stream.fileIdx}` : base;
  }

  private getTorrentDedupKey(torrent: TorrentLike): string | undefined {
    const infoHash = toStringValue(torrent.info_hash ?? torrent.infoHash ?? torrent.hash);
    if (infoHash) return infoHash.toLowerCase();

    const magnet = toStringValue(torrent.magnet_link ?? torrent.magnet);
    if (magnet) {
      const hash = extractInfoHash(magnet);
      return hash ? hash.toLowerCase() : magnet;
    }

    const title = toStringValue(torrent.title ?? torrent.original_title ?? torrent.details);
    return title ? title.toLowerCase() : undefined;
  }

  private collectStreamsFromTorrents(
    torrents: TorrentLike[],
    fallbackTitle: string,
    context: MatchContext,
    seen: Set<string>,
    sourceCounts: Map<string, number>,
    maxStreams: number,
  ): SourceStream[] {
    const streams: SourceStream[] = [];

    for (const torrent of torrents) {
      if (!isRelevantTorrent(torrent, context, (t) => this.extractFilesFromTorrent(t))) continue;
      const stream = this.mapTorrentToStream(torrent, fallbackTitle, context);
      if (!stream) continue;

      const dedupeKey = this.getDedupeKey(stream);
      if (dedupeKey && seen.has(dedupeKey)) continue;

      const sourceKey = (stream.source ?? 'unknown').toLowerCase();
      const sourceCount = sourceCounts.get(sourceKey) ?? 0;
      if (sourceCount >= MAX_STREAMS_PER_SOURCE) continue;

      streams.push(stream);
      sourceCounts.set(sourceKey, sourceCount + 1);
      if (dedupeKey) seen.add(dedupeKey);

      if (streams.length >= maxStreams) break;
    }

    return streams;
  }

  private async decorateWithDebrid(
    streams: SourceStream[],
    options?: SourceFetchOptions,
  ): Promise<void> {
    const hashToStreams = new Map<string, SourceStream[]>();

    for (const stream of streams) {
      const hash = this.getStreamInfoHash(stream);
      if (!hash) {
        stream.cached = false;
        continue;
      }

      const normalized = hash.toLowerCase();
      if (!hashToStreams.has(normalized)) {
        hashToStreams.set(normalized, []);
      }
      hashToStreams.get(normalized)!.push(stream);
    }

    if (hashToStreams.size === 0) return;

    let cachedHashes = new Set<string>();
    try {
      cachedHashes = await this.fetchDebridCachedHashes([...hashToStreams.keys()], options);
    } catch {
      cachedHashes = new Set<string>();
    }

    const badgeProvider =
      options?.debridProvider ??
      (options?.torboxToken && !options?.realdebridToken ? 'torbox' : 'realdebrid');

    for (const [hash, relatedStreams] of hashToStreams.entries()) {
      const isCached = cachedHashes.has(hash);
      for (const s of relatedStreams) {
        s.cached = isCached;
        if (isCached) {
          this.applyDebridBadge(s, badgeProvider);
        }
      }
    }
  }

  private async fetchDebridCachedHashes(
    hashes: string[],
    options?: SourceFetchOptions,
  ): Promise<Set<string>> {
    const provider = options?.debridProvider;
    const rdToken = options?.realdebridToken;
    const tbToken = options?.torboxToken;

    if (provider === 'torbox') return TorboxService.fetchCachedInfoHashes(hashes, tbToken);
    if (provider === 'realdebrid') return RealDebridService.fetchCachedInfoHashes(hashes, rdToken);
    if (tbToken) return TorboxService.fetchCachedInfoHashes(hashes, tbToken);
    if (rdToken) return RealDebridService.fetchCachedInfoHashes(hashes, rdToken);
    return new Set<string>();
  }

  private getStreamInfoHash(stream: SourceStream): string | undefined {
    if (typeof stream.infoHash === 'string' && stream.infoHash.trim()) {
      return stream.infoHash.trim().toLowerCase();
    }
    if (typeof stream.magnet === 'string' && stream.magnet.startsWith('magnet:')) {
      return extractInfoHash(stream.magnet)?.toLowerCase();
    }
    return undefined;
  }

  private applyDebridBadge(stream: SourceStream, provider: 'realdebrid' | 'torbox'): void {
    if (typeof stream.name === 'string' && stream.name.length > 0) {
      const nameLines = stream.name.split('\n');
      const firstLine = nameLines[0] ?? '';

      let cleaned = firstLine
        .replace(/\[RD\]/gi, '')
        .replace(/RD\+/gi, '')
        .replace(/\bRD\b/gi, '')
        .replace(/\[TB\]/gi, '')
        .replace(/\[?Brindex\]?/gi, '')
        .trim();

      if (!cleaned) cleaned = 'Brindex';
      const qualityStr = nameLines.slice(1).join('\n');
      stream.name =
        provider === 'torbox'
          ? `[TB] ${cleaned}\n${qualityStr}`.trim()
          : `[RD+] ${cleaned}\n${qualityStr}`.trim();
    }
  }

  // ── Indexer Network & Hybrid Search ─────────────────────────────────────

  private hasSufficientResults(
    results: TorrentLike[],
    query: string,
    context: MatchContext,
  ): boolean {
    if (results.length === 0) return false;
    const relevantResults = results.filter((r) =>
      isRelevantTorrent(r, context, (t) => this.extractFilesFromTorrent(t)),
    );
    if (relevantResults.length < TorrentIndexerProvider.HYBRID_MIN_RESULTS) return false;

    const uniqueIndexers = this.collectIndexerSlugs(relevantResults);
    const isSufficient = uniqueIndexers.size >= TorrentIndexerProvider.HYBRID_MIN_INDEXERS;
    if (isSufficient) {
      logReq(
        context,
        `⚡ Fast-path aprovou '${query}': ${relevantResults.length} resultados válidos em ${uniqueIndexers.size} indexadores.`,
      );
    }
    return isSufficient;
  }

  private warmIndexerCacheInBackground(query: string, context?: MatchContext): void {
    globalQueue.add(
      async () => {
        await this.fetchSearchResultsFromIndexers(query, undefined, context);
      },
      `Atualização de Fundo para '${query}'`,
      context,
    );
  }

  private warmRemainingQueriesInBackground(queries: string[], context: MatchContext): void {
    if (queries.length === 0) return;

    logReq(
      context,
      `🔍 Enviando ${queries.length} queries para a Fila Global de raspagem em background.`,
    );

    for (const query of queries) {
      if (!query) continue;
      globalQueue.add(
        async () => {
          const cacheKey = this.getSearchCacheKey(query);
          if (TorrentIndexerProvider.searchCache.get(cacheKey)) return;
          await this.fetchSearchResultsFromIndexers(query, undefined, context);
        },
        `Raspagem Restante '${query}'`,
        context,
      );
    }
  }

  private async fetchSearchResultsFromIndexers(
    query: string,
    options?: FallbackSearchOptions,
    context?: MatchContext,
  ): Promise<TorrentLike[]> {
    if (!TorrentIndexerProvider.ENABLE_FALLBACK_INDEXER_SEARCH) return [];

    const indexers = await this.fetchIndexerNames();
    if (indexers.length === 0) return [];

    const configuredMax = TorrentIndexerProvider.FALLBACK_MAX_INDEXERS;
    const defaultMaxIndexers =
      configuredMax > 0 ? Math.min(configuredMax, indexers.length) : indexers.length;
    const maxIndexers = options?.maxIndexers ?? defaultMaxIndexers;
    const excluded = options?.excludeIndexers;

    const selected = indexers
      .filter((name) => {
        if (this.shouldSkipIndexer(name)) return false;
        if (!excluded || excluded.size === 0) return true;
        return !excluded.has(normalizeIndexerSlug(name));
      })
      .sort((a, b) => this.compareIndexerPriority(a, b))
      .slice(0, maxIndexers);

    if (selected.length === 0) return [];

    logReq(
      context,
      `🐢 Slow-path iniciado: Buscando '${query}' ao vivo em ${selected.length} indexadores.`,
    );

    const settled: PromiseSettledResult<TorrentLike[]>[] = [];
    for (let i = 0; i < selected.length; i += TorrentIndexerProvider.FALLBACK_INDEXER_CONCURRENCY) {
      const batch = selected.slice(i, i + TorrentIndexerProvider.FALLBACK_INDEXER_CONCURRENCY);
      const batchSettled = await Promise.allSettled(
        batch.map((name) => this.fetchSingleIndexerSearch(name, query)),
      );
      settled.push(...batchSettled);
    }

    const merged: TorrentLike[] = [];
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value.length > 0) {
        merged.push(...item.value);
      }
    }

    return this.rankTorrentsByQuery(merged, query);
  }

  private async fetchIndexerNames(): Promise<string[]> {
    const cached = TorrentIndexerProvider.indexerNamesCache;
    if (
      cached &&
      Date.now() - cached.ts < TorrentIndexerProvider.INDEXER_NAMES_CACHE_TTL_MS &&
      cached.names.length > 0
    ) {
      return cached.names;
    }

    try {
      // Upstream felipemarinho97/torrent-indexer exposes indexer_names at GET /
      const response = await request(`${this.baseUrl}/`, {
        signal: AbortSignal.timeout(7000),
        headers: { Accept: 'application/json' },
      });
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        return [];
      }

      const payload = (await response.body.json()) as Record<string, unknown>;
      const names = payload?.indexer_names;
      if (!Array.isArray(names)) return [];

      const parsedNames = names
        .filter((name): name is string => typeof name === 'string' && name.length > 0)
        .filter((name) => !this.shouldSkipIndexer(name));
      const sorted = [...parsedNames].sort((a, b) => this.compareIndexerPriority(a, b));
      TorrentIndexerProvider.indexerNamesCache = { ts: Date.now(), names: sorted };
      return sorted;
    } catch {
      return [];
    }
  }

  private getSearchCacheKey(query: string): string {
    return `${this.baseUrl}|${query.trim().toLowerCase()}`;
  }

  private async fetchMultiSearchResults(
    queries: string[],
    fastPathOnly = false,
    context: MatchContext,
    forceFresh = false,
    midPathQueries?: string[],
  ): Promise<TorrentLike[]> {
    if (!queries || queries.length === 0) return [];

    const cacheKey = this.getSearchCacheKey(queries.join('|'));
    const cached = forceFresh ? undefined : TorrentIndexerProvider.searchCache.get(cacheKey);
    if (cached) return cached;

    const searchResults = await this.fetchBulkMeilisearchResults(queries);
    const primaryQuery = queries[0] ?? '';

    if (fastPathOnly || this.hasSufficientResults(searchResults, primaryQuery, context)) {
      if (!fastPathOnly && !forceFresh) {
        const ranked = this.rankTorrentsByQuery(searchResults, primaryQuery);
        TorrentIndexerProvider.searchCache.set(cacheKey, ranked);
      }
      return searchResults;
    }

    const queriesToUse =
      midPathQueries && midPathQueries.length > 0 ? midPathQueries : queries.slice(0, 3);
    const indexerResults = await this.fetchBulkSearchResultsFromIndexers(
      queriesToUse,
      { timeoutMs: 8000 },
      context,
    );

    const merged = this.rankTorrentsByQuery(
      this.mergeTorrentResults(searchResults, indexerResults),
      primaryQuery,
    );

    if (!forceFresh) {
      TorrentIndexerProvider.searchCache.set(cacheKey, merged);
      this.warmIndexerCacheInBackground(primaryQuery, context);
    }

    return merged;
  }

  /**
   * Upstream torrent-indexer /search reads only a single `q` param (r.URL.Query().Get("q"))
   * and caps `limit` at 100. Fan out in parallel across top unique queries and merge results.
   */
  private async fetchBulkMeilisearchResults(queries: string[]): Promise<TorrentLike[]> {
    if (queries.length === 0) return [];

    const uniqueQueries = [
      ...new Set(queries.map((q) => q.trim()).filter((q) => q.length > 0)),
    ].slice(0, 5);
    if (uniqueQueries.length === 0) return [];

    const settled = await Promise.allSettled(
      uniqueQueries.map(async (q) => {
        const url = new URL(`${this.baseUrl}/search`);
        url.searchParams.set('q', q);
        url.searchParams.set('limit', '100');

        const response = await request(url.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (response.statusCode >= 400) {
          await response.body.dump().catch(() => undefined);
          return [] as TorrentLike[];
        }
        const payload = await response.body.json();
        return normalizeTorrentPayload(payload);
      }),
    );

    const merged: TorrentLike[] = [];
    const seen = new Set<string>();
    for (const item of settled) {
      if (item.status !== 'fulfilled') continue;
      for (const torrent of item.value) {
        const key = this.buildTorrentMergeKey(torrent);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(torrent);
      }
    }

    return merged;
  }

  private async fetchBulkSearchResultsFromIndexers(
    queries: string[],
    options?: FallbackSearchOptions,
    context?: MatchContext,
  ): Promise<TorrentLike[]> {
    if (!TorrentIndexerProvider.ENABLE_FALLBACK_INDEXER_SEARCH) return [];
    if (!queries || queries.length === 0) return [];

    const globalDeadlineMs = options?.timeoutMs ?? 10_000;
    const topQueries = queries.slice(0, 3);

    let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
    const deadlineTimer = new Promise<TorrentLike[]>((resolve) => {
      deadlineHandle = setTimeout(() => {
        logReq(context, `⏰ Mid-path deadline global de ${globalDeadlineMs}ms atingido.`);
        resolve([]);
      }, globalDeadlineMs);
    });

    const doSearch = async (): Promise<TorrentLike[]> => {
      const indexers = await this.fetchIndexerNames();
      if (indexers.length === 0) return [];

      const avgTimes = Array.from(TorrentIndexerProvider.indexerPerformance.values())
        .map((s) => s.avgMs)
        .filter((ms) => ms > 0);
      const overallAvg =
        avgTimes.length > 0 ? avgTimes.reduce((a, b) => a + b, 0) / avgTimes.length : 500;
      const maxAllowedMs = overallAvg * 1.3;

      const selected = indexers
        .filter((name) => {
          if (this.shouldSkipIndexer(name)) return false;
          const perf = TorrentIndexerProvider.indexerPerformance.get(normalizeIndexerSlug(name));
          if (!perf || perf.avgMs === 0) return true;
          return perf.avgMs <= maxAllowedMs;
        })
        .sort((a, b) => this.compareIndexerPriority(a, b))
        .slice(0, 4);

      const fallbackCandidates =
        selected.length > 0
          ? selected
          : indexers
              .filter((name) => !this.shouldSkipIndexer(name))
              .sort((a, b) => this.compareIndexerPriority(a, b))
              .slice(0, 6);

      if (fallbackCandidates.length === 0) return [];

      // Optional bulk endpoint (only present on custom forks; disabled by default for upstream compatibility)
      if (TorrentIndexerProvider.ENABLE_BULK_SEARCH_ENDPOINT) {
        const indexersList = selected.join(',');
        logReq(
          context,
          `🐢 Bulk-Search: [${topQueries.join(', ')}] em [${indexersList || fallbackCandidates.join(',')}] (Deadline: ${globalDeadlineMs}ms)`,
        );

        try {
          const url = new URL(`${this.baseUrl}/indexers/search`);
          for (const q of topQueries) {
            url.searchParams.append('q', q);
          }
          url.searchParams.set('indexers', indexersList || fallbackCandidates.join(','));

          const response = await request(url.toString(), {
            signal: AbortSignal.timeout(globalDeadlineMs - 1000),
            headers: { Accept: 'application/json' },
          });
          if (response.statusCode < 400) {
            const payload = await response.body.json();
            const normalized = normalizeTorrentPayload(payload);
            if (normalized.length > 0) return normalized;
          } else {
            await response.body.dump().catch(() => undefined);
          }
        } catch (err) {
          logReq(
            context,
            `⚠️ Bulk-Search falhou: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      logReq(
        context,
        `🐢 Live scrape em ${fallbackCandidates.length} indexadores (Deadline: ${globalDeadlineMs}ms).`,
      );
      return await this.fetchSearchResultsFromCandidates(topQueries, fallbackCandidates, context);
    };

    try {
      return await Promise.race([doSearch(), deadlineTimer]);
    } finally {
      if (deadlineHandle !== undefined) {
        clearTimeout(deadlineHandle);
      }
    }
  }

  private async fetchSearchResultsFromCandidates(
    queries: string[],
    indexers: string[],
    context?: MatchContext,
  ): Promise<TorrentLike[]> {
    const merged: TorrentLike[] = [];
    const seen = new Set<string>();

    for (const query of queries) {
      for (
        let i = 0;
        i < indexers.length;
        i += TorrentIndexerProvider.FALLBACK_INDEXER_CONCURRENCY
      ) {
        const batch = indexers.slice(i, i + TorrentIndexerProvider.FALLBACK_INDEXER_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map((name) => this.fetchSingleIndexerSearch(name, query)),
        );

        for (const item of settled) {
          if (item.status !== 'fulfilled' || item.value.length === 0) continue;
          for (const torrent of item.value) {
            const key = this.getTorrentDedupKey(torrent);
            if (key && seen.has(key)) continue;
            merged.push(torrent);
            if (key) seen.add(key);
          }
        }

        if (merged.length >= MAX_STREAMS) break;
      }

      if (merged.length >= MAX_STREAMS) break;
    }

    if (merged.length > 0) {
      logReq(context, `✅ Fallback por indexer recuperou ${merged.length} torrents brutos.`);
    }

    return this.rankTorrentsByQuery(merged, queries[0] ?? '');
  }

  private async fetchSingleIndexerSearch(
    indexerName: string,
    query: string,
  ): Promise<TorrentLike[]> {
    const normalizedIndexer = indexerName.trim().toLowerCase();
    if (this.shouldSkipIndexer(normalizedIndexer)) return [];

    const profile = INDEXER_QUERY_PROFILES[normalizedIndexer];
    const isImdbQuery = /^tt\d+$/i.test(query.trim());
    if (isImdbQuery && profile && !profile.supportsImdbQuery) {
      return [];
    }

    const startedAt = Date.now();
    const url = new URL(`${this.baseUrl}/indexers/${encodeURIComponent(indexerName)}`);
    url.searchParams.set('q', query);
    // Upstream torrent-indexer supports filter_results=true to drop 0-similarity noise in Go
    if (!isImdbQuery) {
      url.searchParams.set('filter_results', 'true');
    }

    try {
      const response = await request(url.toString(), {
        signal: AbortSignal.timeout(TorrentIndexerProvider.FALLBACK_REQUEST_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });
      if (response.statusCode >= 500) {
        await response.body.dump().catch(() => undefined);
        this.recordIndexerFailure(normalizedIndexer);
        this.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, 0);
        return [];
      }
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        this.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, 0);
        return [];
      }

      const payload = await response.body.json();
      const results = normalizeTorrentPayload(payload);
      this.clearIndexerFailure(normalizedIndexer);
      this.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, results.length);
      return results;
    } catch {
      this.recordIndexerFailure(normalizedIndexer);
      this.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, 0);
      return [];
    }
  }

  // ── Indexer Health, Priority & Ranking ──────────────────────────────────

  private compareIndexerPriority(a: string, b: string): number {
    const statsA = TorrentIndexerProvider.indexerPerformance.get(normalizeIndexerSlug(a));
    const statsB = TorrentIndexerProvider.indexerPerformance.get(normalizeIndexerSlug(b));

    if (statsA && statsB) {
      const rateA = (statsA.hits + 1) / (statsA.samples + 2);
      const rateB = (statsB.hits + 1) / (statsB.samples + 2);
      const emptyRateA = statsA.samples > 0 ? statsA.emptyHits / statsA.samples : 0;
      const emptyRateB = statsB.samples > 0 ? statsB.emptyHits / statsB.samples : 0;
      const scoreA = rateA * 1000 - statsA.avgMs - emptyRateA * 120;
      const scoreB = rateB * 1000 - statsB.avgMs - emptyRateB * 120;

      if (scoreA !== scoreB) return scoreB - scoreA;
      if (statsA.lastDurationMs !== statsB.lastDurationMs) {
        return statsA.lastDurationMs - statsB.lastDurationMs;
      }
    } else if (statsA) {
      return -1;
    } else if (statsB) {
      return 1;
    }

    return a.localeCompare(b);
  }

  private collectIndexerSlugs(results: TorrentLike[]): Set<string> {
    const names = new Set<string>();
    for (const torrent of results) {
      const raw = this.extractIndexerRawName(torrent);
      if (!raw) continue;
      const normalized = normalizeIndexerSlug(raw);
      if (normalized) names.add(normalized);
    }
    return names;
  }

  private getDomainToIndexerMap(): Record<string, string> {
    const map: Record<string, string> = {
      torrentdosfilmes: 'torrent-dos-filmes',
      starckfilmes: 'starck-filmes',
      vacatorrent: 'vaca_torrent',
      redetorrent: 'rede_torrent',
      comandotorrents: 'comando_torrents',
      bludv: 'bludv',
      filmetorrent: 'filme_torrent',
    };

    const cachedNames = TorrentIndexerProvider.indexerNamesCache?.names;
    if (Array.isArray(cachedNames)) {
      for (const name of cachedNames) {
        const slug = normalizeIndexerSlug(name);
        const baseDomain = slug.replace(/[^a-z0-9]/g, '');
        if (baseDomain && !map[baseDomain]) {
          map[baseDomain] = slug;
        }
      }
    }
    return map;
  }

  private extractIndexerRawName(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    const candidate =
      record.indexer ||
      record.indexerName ||
      record.indexer_name ||
      record.source ||
      record.provider ||
      record.origin ||
      record.site;

    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }

    const detailsUrl = record.details;
    if (typeof detailsUrl === 'string' && detailsUrl.startsWith('http')) {
      try {
        const host = new URL(detailsUrl).hostname.replace(/^www\./, '');
        const baseDomain = host
          .replace(/\.[^.]+$/, '')
          .replace(/-v?\d+$/, '')
          .replace(/[.-]/g, '')
          .toLowerCase();
        return this.getDomainToIndexerMap()[baseDomain] || baseDomain || undefined;
      } catch {
        /* ignore invalid URLs */
      }
    }

    return undefined;
  }

  private shouldSkipIndexer(indexerName: string): boolean {
    const slug = normalizeIndexerSlug(indexerName);
    if (!slug) return true;
    if (TorrentIndexerProvider.DISABLED_INDEXERS.has(slug)) return true;

    const state = TorrentIndexerProvider.indexerFailureState.get(slug);
    return Boolean(state && state.cooldownUntil > Date.now());
  }

  private recordIndexerFailure(indexerSlug: string): void {
    const current = TorrentIndexerProvider.indexerFailureState.get(indexerSlug);
    const nextFailures = (current?.consecutiveFailures ?? 0) + 1;
    const shouldCooldown = nextFailures >= TorrentIndexerProvider.INDEXER_FAILURE_THRESHOLD;

    TorrentIndexerProvider.indexerFailureState.set(indexerSlug, {
      consecutiveFailures: nextFailures,
      cooldownUntil: shouldCooldown
        ? Date.now() + TorrentIndexerProvider.INDEXER_FAILURE_COOLDOWN_MS
        : 0,
    });
  }

  private clearIndexerFailure(indexerSlug: string): void {
    const current = TorrentIndexerProvider.indexerFailureState.get(indexerSlug);
    if (!current || (current.consecutiveFailures === 0 && current.cooldownUntil === 0)) return;
    TorrentIndexerProvider.indexerFailureState.set(indexerSlug, {
      consecutiveFailures: 0,
      cooldownUntil: 0,
    });
  }

  private recordIndexerPerformance(
    indexerSlug: string,
    durationMs: number,
    resultCount: number,
  ): void {
    const current = TorrentIndexerProvider.indexerPerformance.get(indexerSlug);
    const next: IndexerPerformanceEntry = current
      ? {
          avgMs: current.avgMs * 0.7 + durationMs * 0.3,
          samples: current.samples + 1,
          hits: current.hits + (resultCount > 0 ? 1 : 0),
          emptyHits: current.emptyHits + (resultCount === 0 ? 1 : 0),
          lastDurationMs: durationMs,
          lastSeenAt: Date.now(),
        }
      : {
          avgMs: durationMs,
          samples: 1,
          hits: resultCount > 0 ? 1 : 0,
          emptyHits: resultCount === 0 ? 1 : 0,
          lastDurationMs: durationMs,
          lastSeenAt: Date.now(),
        };

    TorrentIndexerProvider.indexerPerformance.set(indexerSlug, next);
  }

  private rankTorrentsByQuery(results: TorrentLike[], query: string): TorrentLike[] {
    if (results.length <= 1) return results;
    return [...results].sort(
      (a, b) =>
        scoreTorrentForQuery(b, query, this.extractTitle(b)) -
        scoreTorrentForQuery(a, query, this.extractTitle(a)),
    );
  }

  private mergeTorrentResults(primary: TorrentLike[], secondary: TorrentLike[]): TorrentLike[] {
    if (secondary.length === 0) return [...primary];

    const merged = [...primary];
    const seen = new Set<string>(primary.map((t) => this.buildTorrentMergeKey(t)));

    for (const torrent of secondary) {
      const key = this.buildTorrentMergeKey(torrent);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(torrent);
    }

    return merged;
  }

  private buildTorrentMergeKey(torrent: TorrentLike): string {
    const record = torrent as Record<string, unknown>;
    const magnet = toStringValue(record.magnet_link) || toStringValue(record.magnet);
    if (magnet) return `magnet:${magnet}`;

    const hash =
      toStringValue(record.info_hash) ||
      toStringValue(record.infoHash) ||
      toStringValue(record.hash) ||
      toStringValue(record.btih);
    if (hash) return `hash:${hash.toLowerCase()}`;

    const details =
      toStringValue(record.details) || toStringValue(record.url) || toStringValue(record.link);
    if (details) return `details:${details}`;

    const title =
      toStringValue(record.title) ||
      toStringValue(record.original_title) ||
      toStringValue(record.name) ||
      '';
    const size = toStringValue(record.size) || toStringValue(record.size_bytes) || '';
    return `title:${title.toLowerCase()}|size:${size}`;
  }

  // ── Metadata Resolution (Cinemeta & TMDB) ───────────────────────────────

  private async fetchCinemetaMeta(
    type: string,
    id: string,
    forceFresh = false,
  ): Promise<CinemetaMeta | undefined> {
    const cacheKey = `${type}:${id}`;
    const cached = forceFresh ? undefined : TorrentIndexerProvider.cinemetaCache.get(cacheKey);
    if (cached) return cached;

    const url = `https://v3-cinemeta.strem.io/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`;
    try {
      const response = await request(url, { signal: AbortSignal.timeout(5000) });
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        return undefined;
      }

      const payload = (await response.body.json()) as Record<string, unknown>;
      const meta = payload?.meta ?? payload;
      if (meta && typeof meta === 'object') {
        const result = meta as CinemetaMeta;
        if (!forceFresh) {
          TorrentIndexerProvider.cinemetaCache.set(cacheKey, result);
        }
        return result;
      }
    } catch {
      // Ignore Cinemeta errors
    }

    return undefined;
  }

  private async fetchLocalizedTitleCandidates(
    imdbId: string,
    forceFresh = false,
  ): Promise<string[]> {
    const normalizedImdb = imdbId.trim().toLowerCase();
    if (!/^tt\d+$/.test(normalizedImdb)) return [];

    const cached = forceFresh
      ? undefined
      : TorrentIndexerProvider.localizedTitleCache.get(normalizedImdb);
    if (cached) return cached;

    const readToken = TorrentIndexerProvider.TMDB_API_READ_ACCESS_TOKEN;
    const apiKey = TorrentIndexerProvider.TMDB_API_KEY;
    if (!readToken && !apiKey) {
      TorrentIndexerProvider.localizedTitleCache.set(normalizedImdb, []);
      return [];
    }

    const url = new URL(`https://api.themoviedb.org/3/find/${encodeURIComponent(normalizedImdb)}`);
    url.searchParams.set('external_source', 'imdb_id');
    url.searchParams.set('language', 'pt-BR');
    if (apiKey) url.searchParams.set('api_key', apiKey);

    const titles = new Set<string>();
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (readToken) headers.Authorization = `Bearer ${readToken}`;

      const response = await request(url.toString(), {
        signal: AbortSignal.timeout(TorrentIndexerProvider.TMDB_TIMEOUT_MS),
        headers,
      });

      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        TorrentIndexerProvider.localizedTitleCache.set(normalizedImdb, []);
        return [];
      }

      const payload = (await response.body.json()) as {
        movie_results?: Array<Record<string, unknown>>;
        tv_results?: Array<Record<string, unknown>>;
      };

      const resultEntries = [...(payload.movie_results ?? []), ...(payload.tv_results ?? [])];
      for (const entry of resultEntries) {
        for (const candidate of [
          toStringValue(entry.title),
          toStringValue(entry.name),
          toStringValue(entry.original_title),
          toStringValue(entry.original_name),
        ]) {
          const label = sanitizeQuery(candidate ?? '');
          if (label) titles.add(label);
        }
      }
    } catch {
      // Ignore TMDB failures
    }

    const result = Array.from(titles);
    if (!forceFresh) {
      TorrentIndexerProvider.localizedTitleCache.set(normalizedImdb, result);
    }
    return result;
  }

  private collectMetaTitles(meta?: CinemetaMeta): string[] {
    if (!meta) return [];
    const titles = new Set<string>();
    const addIfString = (value?: unknown) => {
      if (typeof value === 'string') {
        const sanitized = sanitizeQuery(value);
        if (sanitized) titles.add(sanitized);
      }
    };

    const explore = (value: unknown, depth = 0) => {
      if (depth > 3 || !value) return;
      if (Array.isArray(value)) {
        value.forEach((item) => explore(item, depth + 1));
        return;
      }
      if (typeof value === 'object') {
        for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
          if (/title|name/i.test(key)) {
            if (typeof val === 'string') addIfString(val);
            else explore(val, depth + 1);
          }
        }
      }
    };

    addIfString(meta.name);
    addIfString(meta.title);
    addIfString(meta.originalTitle);

    for (const key of ['aliases', 'alternativeTitles', 'alternative_titles', 'aka']) {
      const value = (meta as Record<string, unknown>)[key];
      if (Array.isArray(value)) value.forEach(addIfString);
    }

    explore(meta.translations);
    explore(meta.infos);
    return Array.from(titles);
  }

  private extractReleaseYear(meta?: CinemetaMeta): number | undefined {
    if (!meta) return undefined;
    const directYear = (meta.year ??
      (meta as Record<string, unknown>).releaseYear ??
      (meta as Record<string, unknown>).released) as unknown;

    if (typeof directYear === 'number' && Number.isFinite(directYear)) return directYear;
    if (typeof directYear === 'string') {
      const match = directYear.match(/\d{4}/);
      if (match) return Number(match[0]);
    }
    if (typeof meta.releaseInfo === 'string') {
      const match = meta.releaseInfo.match(/\d{4}/);
      if (match) return Number(match[0]);
    }
    return undefined;
  }

  private findEpisodeTitle(
    meta: CinemetaMeta | undefined,
    season: number,
    episode: number,
  ): string | undefined {
    if (!meta || !Array.isArray(meta.videos)) return undefined;
    const match = meta.videos.find((video) => {
      const vs = typeof video.season === 'number' ? video.season : Number(video.season);
      const ve = typeof video.episode === 'number' ? video.episode : Number(video.episode);
      return vs === season && ve === episode;
    });
    if (!match) return undefined;

    for (const candidate of [match.title, match.name]) {
      const sanitized = sanitizeQuery(candidate);
      if (sanitized) return sanitized;
    }
    return undefined;
  }

  // ── Torrent → SourceStream Mapping ──────────────────────────────────────

  private mapTorrentToStream(
    torrent: TorrentLike,
    fallbackTitle: string,
    context: MatchContext,
  ): SourceStream | undefined {
    if (!torrent || typeof torrent !== 'object') return undefined;

    const magnet = this.extractMagnet(torrent);
    if (!magnet) return undefined;

    const totalSize = this.extractSize(torrent);
    if (
      typeof totalSize === 'number' &&
      totalSize > 0 &&
      totalSize < TorrentIndexerProvider.MIN_VIDEO_SIZE
    ) {
      return undefined;
    }

    const rawTitle = this.extractTitle(torrent) || fallbackTitle || `${this.name} Torrent`;
    const detailUrl = this.extractDetailUrl(torrent);
    const sourceLabel =
      this.extractSourceDomain(torrent) || this.extractIndexerName(torrent) || titleize(this.name);

    const selectedFile = this.selectBestTorrentFile(torrent, context);
    const selectedFileName = selectedFile?.path;
    const fileIdx = selectedFile?.originalIndex;

    const displayTitle = selectedFileName
      ? cleanIndexerTitle(selectedFileName.replace(/^.*[/\\]/, ''))
      : cleanIndexerTitle(this.buildDisplayTitle(torrent, rawTitle));

    const rawSize = selectedFile?.size ?? this.extractSize(torrent);
    const size = typeof rawSize === 'number' ? rawSize : parseSizeString(rawSize);
    const releaseYear = extractYear(torrent);
    const seeds = this.extractSeeders(torrent);
    const seedCount = seeds !== undefined ? Math.max(0, Math.floor(seeds)) : 0;

    const infoSegments: string[] = [`Seeders: ${seedCount}`];
    if (size !== undefined && size > 0) infoSegments.push(`Size: ${formatSize(size)}`);
    infoSegments.push(`[${sourceLabel}]`);

    const rawQuality =
      (torrent as Record<string, unknown>).quality ||
      (torrent as Record<string, unknown>).resolution ||
      inferQualityFromTitle(displayTitle) ||
      inferQualityFromTitle(rawTitle);
    const quality = normalizeQuality(rawQuality);
    const releaseGroup =
      (torrent as Record<string, unknown>).releaseGroup ||
      (torrent as Record<string, unknown>).group ||
      (torrent as Record<string, unknown>).uploader ||
      (torrent as Record<string, unknown>).source;

    const languages = this.extractAudioLanguages(torrent);
    const audioLine =
      languages.length > 0 ? languages.map((l) => mapLanguageToDisplay(l)).join(' / ') : undefined;

    const titleLines = [displayTitle];
    if (infoSegments.some((segment) => segment.trim().length > 0)) {
      titleLines.push(infoSegments.join(' | '));
    }
    if (audioLine) titleLines.push(audioLine);

    const nameLines = ['Brindex', quality ?? 'Auto'];
    const rawIndexer = this.extractIndexerRawName(torrent);
    const indexerSlug = rawIndexer ? normalizeIndexerSlug(rawIndexer) : undefined;

    const stream: SourceStream = {
      name: nameLines.join('\n'),
      title: titleLines.join('\n'),
      fileName: this.buildStreamFileName(selectedFileName, rawTitle, displayTitle, torrent),
      source: sourceLabel,
      indexer: indexerSlug,
      magnet,
      cached: false,
    };

    if (detailUrl) stream.detailUrl = detailUrl;
    if (languages.length > 0) stream.languages = languages;

    const infoHash =
      (torrent as Record<string, unknown>).infoHash ||
      (torrent as Record<string, unknown>).info_hash ||
      (torrent as Record<string, unknown>).hash ||
      (torrent as Record<string, unknown>).btih ||
      extractInfoHash(magnet);
    if (typeof infoHash === 'string' && infoHash) {
      stream.infoHash = infoHash.trim().toLowerCase();
    }

    if (fileIdx !== undefined && fileIdx >= 0) {
      stream.fileIdx = fileIdx;
    } else if (
      context.parsed.season !== undefined &&
      context.parsed.episode !== undefined &&
      context.parsed.episode > 0 &&
      this.looksLikeSeasonPack(torrent, context)
    ) {
      stream.fileIdx = context.parsed.episode - 1;
      if (!selectedFileName) {
        const sPad = String(context.parsed.season).padStart(2, '0');
        const ePad = String(context.parsed.episode).padStart(2, '0');
        stream.fileName = `${cleanIndexerTitle(rawTitle)}/S${sPad}E${ePad}.mkv`;
      }
    }

    if (size !== undefined) stream.size = size;
    if (seeds !== undefined) stream.seeders = seeds;
    if (quality) stream.quality = quality;
    if (typeof releaseGroup === 'string' && releaseGroup.trim()) {
      stream.releaseGroup = releaseGroup.trim();
    }

    const episodeList = extractEpisodeList(torrent);
    const streamContext: StreamContext = {};
    if (context.type) streamContext.type = context.type;
    if (context.parsed.season !== undefined) streamContext.season = context.parsed.season;
    if (context.parsed.episode !== undefined) streamContext.episode = context.parsed.episode;
    if (context.episodeTitle) streamContext.episodeTitle = context.episodeTitle;
    if (displayTitle) streamContext.title = displayTitle;
    const combinedYear = releaseYear ?? context.releaseYear;
    if (combinedYear !== undefined) streamContext.year = combinedYear;
    if (episodeList && episodeList.length > 0) streamContext.episodeList = episodeList;
    if (Object.keys(streamContext).length > 0) stream.context = streamContext;

    const rec = torrent as Record<string, unknown>;
    if (typeof rec.video_quality === 'string' && rec.video_quality.trim()) {
      stream.videoQuality = rec.video_quality.trim();
    } else {
      const matchVq = rawTitle.match(/\b(10|9|8)[^a-z0-9]/i);
      if (matchVq?.[1]) stream.videoQuality = matchVq[1];
    }

    if (typeof rec.audio_quality === 'string' && rec.audio_quality.trim()) {
      stream.audioQuality = rec.audio_quality.trim();
    } else {
      const matchAq = rawTitle.match(/\baudio\s?(10|9|8)\b/i);
      if (matchAq?.[1]) stream.audioQuality = matchAq[1];
    }

    if (Array.isArray(rec.genres) && rec.genres.length > 0) stream.genres = rec.genres as string[];
    if (Array.isArray(rec.subtitles) && rec.subtitles.length > 0) {
      stream.subtitles = rec.subtitles as string[];
    }
    if (typeof rec.duration === 'string' && rec.duration.trim()) {
      stream.duration = rec.duration.trim();
    }
    if (typeof rec.classification === 'string' && rec.classification.trim()) {
      stream.classification = rec.classification.trim();
    }
    if (typeof rec.context === 'string' && rec.context.trim()) {
      stream.contextString = rec.context.trim();
    }

    const similarity = toNumber(rec.similarity);
    if (similarity !== undefined && similarity > 0) {
      stream.similarity = similarity;
    }

    return stream;
  }

  private buildStreamFileName(
    selectedFilePath: string | undefined,
    rawTorrentTitle: string,
    displayTitle: string,
    torrent: TorrentLike,
  ): string {
    const fallback = displayTitle || this.extractFileName(torrent) || rawTorrentTitle;
    if (!selectedFilePath) return fallback;
    if (/[/\\]/.test(selectedFilePath)) return selectedFilePath;

    const folderName = cleanIndexerTitle(rawTorrentTitle)
      .replace(/\.(mkv|mp4|avi|m4v|ts|m2ts|iso)$/i, '')
      .replace(/[<>:"|?*]/g, '')
      .trim();

    return folderName ? `${folderName}/${selectedFilePath}` : selectedFilePath;
  }

  private looksLikeSeasonPack(torrent: TorrentLike, context: MatchContext): boolean {
    const filesRaw = (torrent as Record<string, unknown>).files;
    if (Array.isArray(filesRaw) && filesRaw.length > 0) return false;

    const texts = collectSearchableTexts(torrent);
    const combined = texts.join(' ');
    if (isCompleteSeriesPack(texts)) return true;

    const range = extractSeasonRangeFromTexts(texts);
    if (range && context.parsed.season !== undefined) {
      return context.parsed.season >= range.start && context.parsed.season <= range.end;
    }

    const hasSeason = /\b(temporada|season|S\d{1,2}(?!E\d)|T\d{1,2}|\d{1,2}[ªºa]\s*temp)/i.test(
      combined,
    );
    const hasSingleEp =
      /\bS\d{1,3}E\d{1,3}\b/i.test(combined) ||
      /\b\d{1,2}[x×]\d{1,3}\b/i.test(combined) ||
      /\bE(?:P)?\.?\s*\d{1,3}\b/i.test(combined);

    return hasSeason && !hasSingleEp;
  }

  private buildDisplayTitle(torrent: TorrentLike, fallbackTitle: string): string {
    let title = this.extractTitle(torrent)?.trim() || fallbackTitle;
    const year = extractYear(torrent);
    if (year !== undefined && !new RegExp(`\\b${year}\\b`).test(title)) {
      title = `${title} (${year})`;
    }

    const season = extractSeasonFromTorrent(torrent);
    if (season !== undefined) {
      const seasonToken = `S${String(season).padStart(2, '0')}`;
      const episode = extractEpisodeFromTorrent(torrent);
      const episodeToken =
        episode !== undefined ? `E${String(episode).padStart(2, '0')}` : undefined;
      const code = episodeToken ? `${seasonToken}${episodeToken}` : seasonToken;

      if (
        !new RegExp(seasonToken, 'i').test(title) &&
        (!episodeToken || !new RegExp(episodeToken, 'i').test(title))
      ) {
        title = `${title} ${code}`;
      }
    }

    return title;
  }

  private extractAudioLanguages(torrent: TorrentLike): string[] {
    const record = torrent as Record<string, unknown>;
    const languages = new Set<string>();
    let sawDualAudio = false;

    const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const addFromText = (text: string) => {
      const normalized = normalizeLanguageKey(text);
      const tokenized = normalized.replace(/[^a-z0-9]+/g, ' ').trim();

      if (/\bdual\s*audio\b|\bmulti\s*audio\b/.test(tokenized)) {
        sawDualAudio = true;
      }

      for (const [alias, canonical] of Object.entries(LANGUAGE_ALIASES)) {
        const pattern = new RegExp(`\\b${escapeRegex(alias)}\\b`, 'i');
        if (pattern.test(normalized) || pattern.test(tokenized)) {
          languages.add(canonical);
        }
      }
    };

    const addLanguage = (value: unknown) => {
      if (!value) return;
      if (Array.isArray(value)) {
        value.forEach(addLanguage);
        return;
      }
      if (typeof value === 'string') addFromText(value);
    };

    for (const key of [
      'audio',
      'audios',
      'audio_tracks',
      'audioTracks',
      'audio_languages',
      'audioLanguages',
      'languages',
      'language',
      'lang',
      'title',
      'original_title',
      'name',
      'filename',
      'release',
      'file',
      'displayName',
      'description',
      'summary',
      'plot',
      'synopsis',
      'details',
      'slug',
      'category',
      'subcategory',
    ]) {
      addLanguage(record[key]);
    }

    const tags = record.tags ?? record.categories;
    if (Array.isArray(tags)) tags.forEach(addLanguage);

    if (sawDualAudio) {
      languages.add('English');
      languages.add('Portuguese');
    }

    return Array.from(languages);
  }

  private selectBestTorrentFile(
    torrent: TorrentLike,
    context: MatchContext,
  ): IndexedTorrentFile | undefined {
    const files = this.extractFilesFromTorrent(torrent);
    if (files.length === 0) return undefined;

    const scored = files
      .map((file) => ({ file, score: this.scoreTorrentFile(file, context) }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.file.size ?? 0) - (a.file.size ?? 0);
      });

    const best = scored[0]?.file;
    if (best && best.size !== undefined && best.size < TorrentIndexerProvider.MIN_VIDEO_SIZE) {
      return undefined;
    }

    return best;
  }

  private scoreTorrentFile(file: IndexedTorrentFile, context: MatchContext): number {
    const normalizedPath = normalizeForComparison(file.path);
    const normalizedType = context.type.toLowerCase();
    let score = 0;

    if (isVideoPath(file.path)) score += 30;
    if (
      /\b(sample|trailer|extras?|bonus|featurette|behindthescenes|creditos|poster|rarbg|nfo|subs?|propaganda|anuncio|promo|preview|teaser)\b/i.test(
        file.path,
      )
    ) {
      score -= 25;
    }
    if (
      /\.(txt|url|nfo|jpg|jpeg|png|gif|bmp|ico|md|html|htm|exe|bat|lnk|srt|sub|ass|ssa|idx)$/i.test(
        file.path,
      )
    ) {
      score -= 40;
    }
    if (file.size !== undefined && file.size < TorrentIndexerProvider.MIN_VIDEO_SIZE) {
      score -= 50;
    }

    for (const title of context.targetTitles) {
      const normalizedTitle = normalizeForComparison(title);
      if (normalizedTitle && normalizedPath.includes(normalizedTitle)) {
        score += 10;
        break;
      }
    }

    if (context.releaseYear && normalizedPath.includes(String(context.releaseYear))) {
      score += 6;
    }

    const fileSeason = extractSeasonFromTorrent({ title: file.path });
    const fileEpisode = extractEpisodeFromTorrent({ title: file.path });
    const episodeList = extractEpisodeList({ title: file.path, filesEpisodes: file.path });

    if (normalizedType === 'movie') {
      if (fileSeason !== undefined || fileEpisode !== undefined) score -= 20;
      if (EPISODIC_HINT_REGEX.test(file.path)) score -= 12;
    } else if (context.parsed.season !== undefined) {
      if (fileSeason !== undefined) {
        score += fileSeason === context.parsed.season ? 12 : -18;
      }
      if (context.parsed.episode !== undefined) {
        if (fileEpisode !== undefined) {
          score += fileEpisode === context.parsed.episode ? 18 : -24;
        }
        if (episodeList && episodeList.length > 0) {
          score += episodeList.includes(context.parsed.episode) ? 14 : -24;
        }
      }
    }

    score += Math.log10((file.size ?? 0) + 1);

    const lowerPath = file.path.toLowerCase();
    if (/\b(dublado|dublada|dual|ptbr|pt[\s._-]?br|nacional)\b/i.test(lowerPath)) {
      score += 8;
    } else if (/\b(legendado|leg)\b/i.test(lowerPath)) {
      score += 3;
    }

    return score;
  }

  private extractFilesFromTorrent(torrent: TorrentLike): IndexedTorrentFile[] {
    const filesRaw = (torrent as Record<string, unknown>).files;
    if (!Array.isArray(filesRaw)) return [];

    const files: IndexedTorrentFile[] = [];
    for (let i = 0; i < filesRaw.length; i++) {
      const entry = filesRaw[i];
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const pathCandidate =
        toStringValue(record.path) || toStringValue(record.name) || toStringValue(record.file);
      if (!pathCandidate || !pathCandidate.trim()) continue;

      const sizeRaw = record.size ?? record.sizeBytes ?? record.size_bytes ?? record.bytes;
      files.push({ path: pathCandidate.trim(), size: toBytes(sizeRaw), originalIndex: i });
    }
    return files;
  }

  private extractDetailUrl(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    for (const candidate of [
      toStringValue(record.details),
      toStringValue(record.detail_url),
      toStringValue(record.detailUrl),
      toStringValue(record.page),
    ]) {
      if (!candidate) continue;
      const normalized = normalizeToUrl(candidate);
      if (normalized) return normalized;
    }
    return undefined;
  }

  private extractFileName(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    for (const candidate of [
      toStringValue(record.filename),
      toStringValue(record.file),
      toStringValue(record.path),
      toStringValue(record.name),
      toStringValue(record.title),
    ]) {
      if (candidate?.trim()) return candidate.trim();
    }
    return undefined;
  }

  private extractSourceDomain(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    for (const candidate of [
      toStringValue(record.details),
      toStringValue(record.detail_url),
      toStringValue(record.detailUrl),
      toStringValue(record.page),
    ]) {
      if (!candidate) continue;
      const hostname = parseHostname(candidate);
      if (!hostname) continue;

      const baseHost = hostname
        .replace(/^(www\.)?/, '')
        .replace(/-v\d+/, '')
        .replace(/\d+\./, '.');
      const mapped = SITE_LABEL_MAP[hostname] ?? SITE_LABEL_MAP[baseHost];
      if (mapped) return mapped;

      const mainPart = baseHost.split('.')[0];
      if (mainPart && mainPart.length > 2) {
        return mainPart.charAt(0).toUpperCase() + mainPart.slice(1);
      }
      return hostname;
    }
    return undefined;
  }

  private extractIndexerName(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    const candidate =
      record.indexer ||
      record.indexerName ||
      record.indexer_name ||
      record.source ||
      record.provider ||
      record.origin ||
      record.site;

    if (typeof candidate === 'string' && candidate.trim()) {
      const val = candidate.trim();
      if (val.includes('.') || val.includes('/') || val.includes(':')) {
        const hostname = parseHostname(val);
        if (hostname) {
          const baseHost = hostname
            .replace(/^(www\.)?/, '')
            .replace(/-v\d+/, '')
            .replace(/\d+\./, '.');
          const mapped = SITE_LABEL_MAP[hostname] ?? SITE_LABEL_MAP[baseHost];
          if (mapped) return mapped;

          const mainPart = baseHost.split('.')[0];
          if (mainPart && mainPart.length > 2) {
            return mainPart.charAt(0).toUpperCase() + mainPart.slice(1);
          }
        }
      }

      return titleize(sanitizeQuery(val) ?? val);
    }

    return undefined;
  }

  private extractMagnet(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    const magnet =
      toStringValue(record.magnet_link) ||
      toStringValue(record.magnet) ||
      toStringValue(record.url) ||
      toStringValue(record.link);
    return magnet && magnet.startsWith('magnet:') ? magnet : undefined;
  }

  private extractTitle(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    const title =
      toStringValue(record.title) ||
      toStringValue(record.original_title) ||
      toStringValue(record.name) ||
      toStringValue(record.filename) ||
      toStringValue(record.release) ||
      toStringValue(record.file) ||
      toStringValue(record.slug) ||
      toStringValue(record.displayName);
    return title?.trim() || undefined;
  }

  private extractSeeders(torrent: TorrentLike): number | undefined {
    const record = torrent as Record<string, unknown>;
    return toNumber(
      record.seeders ??
        record.seed ??
        record.seeds ??
        record.seedCount ??
        record.seed_count ??
        record.peers ??
        record.peer ??
        record.peerCount,
    );
  }

  private extractSize(torrent: TorrentLike): number | undefined {
    const record = torrent as Record<string, unknown>;
    const candidate =
      record.size ??
      record.sizeBytes ??
      record.size_bytes ??
      record.bytes ??
      record.filesize ??
      record.length ??
      record.totalSize;
    return typeof candidate === 'number' ? candidate : parseSizeString(candidate);
  }
}
