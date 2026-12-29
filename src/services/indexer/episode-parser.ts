/**
 * Season/episode extraction, relevance filtering, query building, and ranking
 * for TorrentIndexerProvider.
 */

import type { MatchContext, ParsedIdInfo, TorrentLike } from './types.js';
import {
  normalizeForComparison,
  normalizeLooseText,
  sanitizeQuery,
  toNumber,
  toStringValue,
} from './text-utils.js';

export const MAX_TEXT_QUERIES = 12;

export const EPISODIC_HINT_REGEX =
  /(S[0-9]{1,3}(E[0-9]{1,3})?|S[0-9]{1,3}[._ -]?(19|20)[0-9]{2}|[0-9]+[x×][0-9]+|temporadas?|season|seasons|temp\.?\s*\d|epis[oó]dios?|epis[oó]dio|episode|episodes|serie|série|séries|series|minissérie|mini[\s-]?s[eé]rie|ep\.?\s*[0-9]+|cap[ií]tulo|capitulo|cap\.?\s*[0-9]+|completa|completo|complete|collection|cole[çc][aã]o|box\s*set|pack|integral|[0-9]+[ªºa]\s*temp)/i;

export const SEASON_PATTERNS: Array<{ regex: RegExp; group: number }> = [
  { regex: /\bS(\d{1,3})(?:E\d{1,3})?\b/i, group: 1 },
  { regex: /\b(\d{1,2})[x×]\d{1,3}\b/i, group: 1 },
  { regex: /(\d{1,3})[ªºᵃᵒaAoO]\s*temporada/i, group: 1 },
  { regex: /\b(?:temporada|season)\s*(\d{1,3})\b/i, group: 1 },
  { regex: /\btemp\.?\s*(\d{1,3})\b/i, group: 1 },
  { regex: /(\d{1,3})[ªºᵃᵒaAoO]\s*temp\b/i, group: 1 },
  { regex: /(?:^|[\s._\-[(\]])T(\d{1,2})(?:[\s._\-)\]]|$)/i, group: 1 },
  { regex: /\bpack\s+(?:temporada|season|temp\.?)\s*(\d{1,3})\b/i, group: 1 },
  { regex: /\bda\s+(\d{1,3})\s*temporada\b/i, group: 1 },
];

export const SEASON_RANGE_PATTERNS: Array<{
  regex: RegExp;
  startGroup: number;
  endGroup: number;
}> = [
  {
    regex: /(\d{1,3})[ªºᵃᵒaAoO]?\s*(?:a|à|até|ao|~|-)\s*(\d{1,3})[ªºᵃᵒaAoO]?\s*temporada/i,
    startGroup: 1,
    endGroup: 2,
  },
  {
    regex: /temporadas?\s*(\d{1,3})\s*(?:a|à|até|ao|~|-|e)\s*(\d{1,3})/i,
    startGroup: 1,
    endGroup: 2,
  },
  {
    regex: /seasons?\s*(\d{1,3})\s*(?:to|through|thru|~|-)\s*(\d{1,3})/i,
    startGroup: 1,
    endGroup: 2,
  },
  { regex: /\bS(\d{1,3})\s*[-~.]\s*S(\d{1,3})\b/i, startGroup: 1, endGroup: 2 },
  { regex: /\bT(\d{1,2})\s*[-~.]\s*T(\d{1,2})\b/i, startGroup: 1, endGroup: 2 },
  { regex: /\btemp\.?\s*(\d{1,3})\s*(?:a|à|até|ao|~|-)\s*(\d{1,3})/i, startGroup: 1, endGroup: 2 },
];

export const COMPLETE_SERIES_PATTERNS: RegExp[] = [
  /\b(?:s[eé]rie|series)\s+completa\b/i,
  /\bcomplete\s+(?:s[eé]rie|series)\b/i,
  /\btodas?\s+(?:as\s+)?temporadas?\b/i,
  /\ball\s+seasons?\b/i,
  /\bcomplete\s+(?:collection|box\s*set|pack)\b/i,
  /\bcole[çc][ãa]o\s+completa\b/i,
  /\bpack\s+completo\b/i,
  /\bintegral\b/i,
  /\bthe\s+complete\s+series\b/i,
  /\bdiscografia\s+completa\b/i,
];

export const EPISODE_PATTERNS: Array<{ regex: RegExp; group: number }> = [
  { regex: /\bS\d{1,3}E(\d{1,3})\b/i, group: 1 },
  { regex: /\b\d{1,2}[x×](\d{1,3})\b/i, group: 1 },
  { regex: /\bep\.?\s*(\d{1,3})\b/i, group: 1 },
  { regex: /(?<!S\d{0,3})\bE(\d{1,3})\b/i, group: 1 },
  { regex: /\b(?:epis[oó]dio|episodio|episode)\s*(\d{1,3})\b/i, group: 1 },
  { regex: /\b(?:cap[ií]tulo|capitulo|cap)\.?\s*(\d{1,3})\b/i, group: 1 },
  { regex: /\bfolge\s*(\d{1,3})\b/i, group: 1 },
  { regex: /#(\d{1,3})\b/, group: 1 },
  { regex: /(?:^|[/\\])0*(\d{1,3})\s*[-._\s]+[A-Za-z]/, group: 1 },
  { regex: /(?:^|[/\\])0*(\d{1,3})\.(mkv|mp4|avi|m4v|ts)$/i, group: 1 },
  { regex: /(?:^|[/\\])\d(\d{2})\s*[-._\s]+[A-Za-z]/, group: 1 },
];

export function parseStremioId(id: string): ParsedIdInfo {
  const parts = (id || '').split(':');
  const rawId = parts[0] ?? '';
  const season = parts[1];
  const episode = parts[2];

  const info: ParsedIdInfo = {};

  if (/^tt\d+$/.test(rawId)) {
    info.imdbId = rawId;
  } else {
    const sanitized = sanitizeQuery(rawId);
    if (sanitized) {
      info.query = sanitized;
    }
  }

  if (season !== undefined) {
    const parsedSeason = Number(season);
    if (!Number.isNaN(parsedSeason)) {
      info.season = parsedSeason;
    }
  }

  if (episode !== undefined) {
    const parsedEpisode = Number(episode);
    if (!Number.isNaN(parsedEpisode)) {
      info.episode = parsedEpisode;
    }
  }

  return info;
}

export function collectSearchableTexts(torrent: TorrentLike): string[] {
  const record = torrent as Record<string, unknown>;
  const texts: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) texts.push(v.trim());
  };
  add(record.title);
  add(record.original_title);
  add(record.name);
  add(record.filename);
  add(record.release);
  add(record.file);
  add(record.slug);
  add(record.displayName);
  add(record.description);
  add(record.summary);
  add(record.details);
  add(record.category);
  add(record.subcategory);
  const tags = record.tags ?? record.categories;
  if (Array.isArray(tags)) tags.forEach(add);
  return texts;
}

export function collectTorrentTitles(torrent: TorrentLike): string[] {
  const record = torrent as Record<string, unknown>;
  const titles = new Set<string>();

  const add = (value: unknown) => {
    if (typeof value === 'string') {
      const sanitized = sanitizeQuery(value);
      if (sanitized) {
        titles.add(sanitized);
      }
    }
  };

  add(record.title);
  add(record.original_title);
  add(record.name);
  add(record.filename);
  add(record.release);
  add(record.file);
  add(record.slug);
  add(record.displayName);

  const extra = record.titles;
  if (Array.isArray(extra)) {
    extra.forEach(add);
  }

  return Array.from(titles);
}

export function extractImdb(torrent: TorrentLike): string | undefined {
  const record = torrent as Record<string, unknown>;
  const candidates = [
    toStringValue(record.imdb),
    toStringValue(record.imdbId),
    toStringValue(record.imdb_id),
    toStringValue(record['Imdb']),
    toStringValue(record['IMDB']),
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (/^tt\d+$/.test(candidate)) {
      return candidate;
    }
    const match = candidate.match(/tt\d+/);
    if (match) {
      return match[0];
    }
  }

  return undefined;
}

export function extractYear(torrent: TorrentLike): number | undefined {
  const record = torrent as Record<string, unknown>;
  const candidate = record.year ?? record.releaseYear ?? record.release_year ?? record.date;

  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    return candidate;
  }

  if (typeof candidate === 'string') {
    const match = candidate.match(/\d{4}/);
    if (match) {
      return Number(match[0]);
    }
  }

  const texts = collectSearchableTexts(torrent);
  for (const text of texts) {
    if (!text) continue;
    const yearMatch =
      text.match(/[([.\s]((?:19[5-9]\d|20[0-9]\d))[)\].\s]/) ??
      text.match(/\b((?:19[5-9]\d|20[0-9]\d))\b/);
    if (yearMatch?.[1]) {
      const y = Number(yearMatch[1]);
      if (y >= 1950 && y <= 2099) return y;
    }
  }

  return undefined;
}

export function extractSeasonFromTorrent(torrent: TorrentLike): number | undefined {
  const record = torrent as Record<string, unknown>;
  const structured = toNumber(
    record.season ??
      record.seasonNumber ??
      record.season_number ??
      record.seriesSeason ??
      record['Season'],
  );
  if (structured !== undefined) return structured;

  const texts = collectSearchableTexts(torrent);
  for (const text of texts) {
    if (!text) continue;
    for (const { regex, group } of SEASON_PATTERNS) {
      const m = text.match(regex);
      if (m?.[group]) {
        const season = parseInt(m[group], 10);
        if (!isNaN(season) && season > 0 && season < 200) return season;
      }
    }
  }
  return undefined;
}

export function extractSeasonRangeFromTexts(
  texts: string[],
): { start: number; end: number } | undefined {
  for (const text of texts) {
    if (!text) continue;
    for (const { regex, startGroup, endGroup } of SEASON_RANGE_PATTERNS) {
      const m = text.match(regex);
      if (m?.[startGroup] && m?.[endGroup]) {
        const start = parseInt(m[startGroup], 10);
        const end = parseInt(m[endGroup], 10);
        if (!isNaN(start) && !isNaN(end) && start > 0 && end >= start) {
          return { start, end };
        }
      }
    }
  }
  return undefined;
}

export function isCompleteSeriesPack(texts: string[]): boolean {
  for (const text of texts) {
    if (!text) continue;
    for (const pattern of COMPLETE_SERIES_PATTERNS) {
      if (pattern.test(text)) return true;
    }
  }
  return false;
}

export function extractEpisodeFromTorrent(torrent: TorrentLike): number | undefined {
  const record = torrent as Record<string, unknown>;
  const structured = toNumber(
    record.episode ??
      record.episodeNumber ??
      record.episode_number ??
      record.seriesEpisode ??
      record['Episode'],
  );
  if (structured !== undefined) return structured;

  const texts = collectSearchableTexts(torrent);
  for (const text of texts) {
    if (!text) continue;
    for (const { regex, group } of EPISODE_PATTERNS) {
      const m = text.match(regex);
      if (m?.[group]) {
        const episode = parseInt(m[group], 10);
        if (!isNaN(episode) && episode > 0 && episode < 2000) return episode;
      }
    }
  }
  return undefined;
}

export function extractEpisodeList(torrent: TorrentLike): number[] | undefined {
  const record = torrent as Record<string, unknown>;
  const candidates = [
    record.episodes,
    record.episodeList,
    record.episode_list,
    record.episodeNumbers,
    record.episode_numbers,
    record.filesEpisodes,
    record.parts,
  ];

  const numbers = new Set<number>();

  const addValue = (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      numbers.add(Math.floor(value));
      return;
    }

    if (typeof value === 'string') {
      const matches = value.match(/\d+/g);
      if (matches) {
        matches.forEach((match) => {
          const parsed = Number(match);
          if (!Number.isNaN(parsed)) {
            numbers.add(parsed);
          }
        });
      }
      return;
    }

    if (Array.isArray(value)) {
      value.forEach(addValue);
      return;
    }

    if (value && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) {
        addValue(item);
      }
    }
  };

  candidates.forEach(addValue);

  if (numbers.size === 0) {
    const texts = collectSearchableTexts(torrent);
    for (const text of texts) {
      if (!text) continue;
      const rangeMatch = text.match(/\bE(?:P)?\.?\s*(\d{1,3})\s*[-~]\s*E(?:P)?\.?\s*(\d{1,3})\b/i);
      if (rangeMatch?.[1] && rangeMatch?.[2]) {
        const start = parseInt(rangeMatch[1], 10);
        const end = parseInt(rangeMatch[2], 10);
        if (!isNaN(start) && !isNaN(end) && start > 0 && end >= start && end - start < 100) {
          for (let i = start; i <= end; i++) numbers.add(i);
          break;
        }
      }
      const ptRangeMatch = text.match(
        /\b(?:epis[oó]dio|episodio|cap[ií]tulo|capitulo)\s*(\d{1,3})\s*(?:a|ao|até|~|-)\s*(\d{1,3})\b/i,
      );
      if (ptRangeMatch?.[1] && ptRangeMatch?.[2]) {
        const start = parseInt(ptRangeMatch[1], 10);
        const end = parseInt(ptRangeMatch[2], 10);
        if (!isNaN(start) && !isNaN(end) && start > 0 && end >= start && end - start < 100) {
          for (let i = start; i <= end; i++) numbers.add(i);
          break;
        }
      }
    }
  }

  if (numbers.size === 0) {
    return undefined;
  }

  return Array.from(numbers).sort((a, b) => a - b);
}

export function hasEpisodePattern(torrent: TorrentLike): boolean {
  if (
    extractSeasonFromTorrent(torrent) !== undefined ||
    extractEpisodeFromTorrent(torrent) !== undefined ||
    (extractEpisodeList(torrent)?.length ?? 0) > 0
  ) {
    return true;
  }

  const record = torrent as Record<string, unknown>;
  const strings: string[] = [];
  const pushValue = (value: unknown) => {
    if (typeof value !== 'string') return;
    let normalized = value;
    try {
      normalized = decodeURIComponent(value);
    } catch {
      normalized = value;
    }
    normalized = normalized
      .replace(/https?:\/\/[^/]+/gi, ' ')
      .replace(/[/_.\-+]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (normalized) strings.push(normalized);
  };

  for (const key of [
    'title',
    'original_title',
    'description',
    'summary',
    'plot',
    'synopsis',
    'details',
    'slug',
    'category',
    'subcategory',
  ]) {
    pushValue(record[key]);
  }
  const tags = record.tags ?? record.categories;
  if (Array.isArray(tags)) tags.forEach(pushValue);

  return strings.some((value) => EPISODIC_HINT_REGEX.test(value));
}

export function buildLocaleTitleVariants(title: string): string[] {
  const out: string[] = [];
  const add = (value?: string) => {
    if (!value) return;
    const cleaned = sanitizeQuery(value);
    if (!cleaned) return;
    if (!out.includes(cleaned)) out.push(cleaned);
  };

  const base = sanitizeQuery(title);
  if (!base) return out;

  const strippedArticle = base
    .replace(/^(the|a|an|o|os|as)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const remainingWords = strippedArticle.split(/\s+/).length;
  if (strippedArticle && strippedArticle !== base && remainingWords >= 2) {
    add(strippedArticle);
  }

  add(base);
  add(base.replace(/[:|]/g, ' '));

  const enToPt: Array<[RegExp, string]> = [
    [/\bpart\s+two\b/gi, 'parte dois'],
    [/\bpart\s+three\b/gi, 'parte tres'],
    [/\bpart\s+one\b/gi, 'parte um'],
    [/\bpart\s+([0-9]+)\b/gi, 'parte $1'],
    [/\bchapter\b/gi, 'capitulo'],
    [/\bthe\b/gi, ''],
  ];

  const ptToEn: Array<[RegExp, string]> = [
    [/\bparte\s+dois\b/gi, 'part two'],
    [/\bparte\s+tres\b/gi, 'part three'],
    [/\bparte\s+um\b/gi, 'part one'],
    [/\bparte\s+([0-9]+)\b/gi, 'part $1'],
    [/\bcapitulo\b/gi, 'chapter'],
  ];

  let ptVariant = base;
  for (const [regex, replacement] of enToPt) {
    ptVariant = ptVariant.replace(regex, replacement);
  }
  add(ptVariant);

  let enVariant = base;
  for (const [regex, replacement] of ptToEn) {
    enVariant = enVariant.replace(regex, replacement);
  }
  add(enVariant);

  return out;
}

export function buildTextQuery(
  type: string,
  parsed: ParsedIdInfo,
  targetTitle?: string,
  releaseYear?: number,
  episodeTitle?: string,
): string | undefined {
  if (!targetTitle && parsed.query) {
    return parsed.query;
  }
  if (!targetTitle) {
    return undefined;
  }

  if (type.toLowerCase() === 'movie') {
    return releaseYear ? `${targetTitle} ${releaseYear}` : targetTitle;
  }

  if (parsed.season !== undefined) {
    const seasonPart = `temporada ${parsed.season}`;
    if (parsed.episode !== undefined) {
      return `${targetTitle} ${seasonPart} episodio ${parsed.episode}`;
    }
    if (releaseYear) {
      return `${targetTitle} ${seasonPart} ${releaseYear}`;
    }
    return `${targetTitle} ${seasonPart}`;
  }

  if (episodeTitle) {
    return `${targetTitle} ${episodeTitle}`;
  }

  return targetTitle;
}

export function buildTextQueryCandidates(
  type: string,
  parsed: ParsedIdInfo,
  targetTitles: string[],
  releaseYear?: number,
  episodeTitle?: string,
): string[] {
  const out: string[] = [];
  const add = (value?: string) => {
    if (!value) return;
    const cleaned = sanitizeQuery(value);
    if (!cleaned) return;
    if (!out.includes(cleaned)) out.push(cleaned);
  };

  if (parsed.query) {
    add(parsed.query);
  }

  const seenTitles = Array.from(
    new Set(targetTitles.map((t) => sanitizeQuery(t)).filter(Boolean) as string[]),
  );
  const limitedTitles = seenTitles.slice(0, 6);

  const allTitles: string[] = [];
  for (const baseTitle of limitedTitles) {
    allTitles.push(...buildLocaleTitleVariants(baseTitle).slice(0, 5));
  }
  const uniqueTitles = [...new Set(allTitles)];

  if (type.toLowerCase() === 'movie') {
    uniqueTitles.forEach((title) => add(title));
    if (releaseYear) {
      uniqueTitles.forEach((title) => add(`${title} ${releaseYear}`));
    }
  } else {
    const s = parsed.season;
    const e = parsed.episode;
    const sPad = s !== undefined ? String(s).padStart(2, '0') : undefined;
    const ePad = e !== undefined ? String(e).padStart(2, '0') : undefined;

    if (sPad !== undefined && ePad !== undefined) {
      uniqueTitles.forEach((title) => add(`${title} S${sPad}E${ePad}`));
    }
    if (sPad !== undefined) {
      uniqueTitles.forEach((title) => add(`${title} S${sPad}`));
    }
    if (s !== undefined) {
      uniqueTitles.forEach((title) => add(`${title} temporada ${s}`));
    }
    if (s !== undefined && e !== undefined) {
      uniqueTitles.forEach((title) => add(`${title} temporada ${s} episodio ${e}`));
    }
    if (episodeTitle) {
      uniqueTitles.forEach((title) => add(`${title} ${episodeTitle}`));
    }
    uniqueTitles.forEach((title) => add(title));
    if (releaseYear) {
      uniqueTitles.forEach((title) => add(`${title} ${releaseYear}`));
    }
  }

  return out.slice(0, MAX_TEXT_QUERIES);
}

export function tokenizeQuery(value: string): string[] {
  const stopWords = new Set([
    'the',
    'a',
    'an',
    'and',
    'or',
    'of',
    'da',
    'de',
    'do',
    'dos',
    'das',
    'e',
    'temporada',
    'season',
    'episodio',
    'episode',
    'parte',
    'part',
  ]);

  return normalizeLooseText(value)
    .split(' ')
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !stopWords.has(token));
}

export function extractSeasonEpisodeFromText(value: string): {
  season?: number;
  episode?: number;
} {
  const text = value.toLowerCase();
  const sxe = text.match(/s(\d{1,3})e(\d{1,3})/i);
  if (sxe?.[1] && sxe?.[2]) {
    return { season: Number(sxe[1]), episode: Number(sxe[2]) };
  }

  const xFormat = text.match(/(\d{1,3})x(\d{1,3})/i);
  if (xFormat?.[1] && xFormat?.[2]) {
    return { season: Number(xFormat[1]), episode: Number(xFormat[2]) };
  }

  const season = text.match(/(?:temporada|season|temp\.?|t)\s*(\d{1,3})/i);
  const episode = text.match(
    /(?:epis[oó]dio|episodio|episode|ep|cap[ií]tulo|capitulo|cap\.?)[\s._-]*(\d{1,3})/i,
  );

  return {
    season: season?.[1] ? Number(season[1]) : undefined,
    episode: episode?.[1] ? Number(episode[1]) : undefined,
  };
}

export function scoreTorrentForQuery(
  torrent: TorrentLike,
  query: string,
  extractedTitle?: string,
): number {
  const record = torrent as Record<string, unknown>;
  let score = 0;
  const rawQuery = query.trim();
  const rawTitle = extractedTitle ?? toStringValue(record.title) ?? '';
  const rawOriginalTitle = toStringValue(record.original_title) ?? '';
  const normalizedTitle = normalizeLooseText(`${rawTitle} ${rawOriginalTitle}`);

  const similarity = toNumber(record.similarity);
  if (similarity !== undefined) {
    score += Math.max(0, similarity) * 25;
  }

  const seeds = toNumber(record.seed_count ?? record.seeders ?? record.seeds);
  if (seeds !== undefined && seeds > 0) {
    score += Math.min(seeds, 200) / 20;
  }

  if (/^tt\d+$/i.test(rawQuery)) {
    const imdb = extractImdb(torrent);
    if (imdb && imdb.toLowerCase() === rawQuery.toLowerCase()) {
      score += 120;
    } else {
      score -= 20;
    }
    return score;
  }

  const normalizedQuery = normalizeLooseText(rawQuery);
  if (normalizedQuery.length >= 4 && normalizedTitle.includes(normalizedQuery)) {
    score += 55;
  }

  const queryTokens = tokenizeQuery(rawQuery);
  if (queryTokens.length > 0) {
    let matchedTokens = 0;
    for (const token of queryTokens) {
      if (normalizedTitle.includes(token)) {
        matchedTokens += 1;
      }
    }

    score += matchedTokens * 10;
    score += (matchedTokens / queryTokens.length) * 45;

    if (matchedTokens === 0) {
      score -= 15;
    }
  }

  const yearMatch = rawQuery.match(/\b((?:19|20)\d{2})\b/);
  if (yearMatch?.[1]) {
    const yearRe = new RegExp(`\\b${yearMatch[1]}\\b`);
    if (yearRe.test(rawTitle) || yearRe.test(rawOriginalTitle)) {
      score += 8;
    } else {
      score -= 2;
    }
  }

  const querySeasonEpisode = extractSeasonEpisodeFromText(rawQuery);
  if (querySeasonEpisode.season !== undefined) {
    const titleSeasonEpisode = extractSeasonEpisodeFromText(rawTitle);
    if (titleSeasonEpisode.season !== undefined) {
      score += titleSeasonEpisode.season === querySeasonEpisode.season ? 14 : -12;
    }

    if (querySeasonEpisode.episode !== undefined && titleSeasonEpisode.episode !== undefined) {
      score += titleSeasonEpisode.episode === querySeasonEpisode.episode ? 18 : -15;
    }
  }

  if (/\[unsafe\]/i.test(rawTitle)) {
    score -= 6;
  }

  return score;
}

export function isRelevantTorrent(
  torrent: TorrentLike,
  context: MatchContext,
  extractFiles: (t: TorrentLike) => Array<{ path: string }>,
): boolean {
  const { parsed, type, targetTitles, releaseYear } = context;
  const normalizedType = type.toLowerCase();
  const imdb = extractImdb(torrent);

  if (parsed.imdbId && !imdb && targetTitles.length === 0) {
    return false;
  }

  if (!parsed.imdbId || !imdb) {
    const torrentTitles = collectTorrentTitles(torrent);
    if (targetTitles.length > 0 && torrentTitles.length > 0) {
      const normalizedTargets = targetTitles
        .map((title) => normalizeForComparison(title))
        .filter((title) => title.length >= 3);
      const normalizedAlphabeticTargets = normalizedTargets.filter((title) => /[a-z]/.test(title));
      const effectiveTargets =
        normalizedAlphabeticTargets.length > 0 ? normalizedAlphabeticTargets : normalizedTargets;

      if (effectiveTargets.length === 0) {
        return false;
      }

      const normalizedTorrentTitles = torrentTitles.map((title) => normalizeForComparison(title));

      const matchesTitle = normalizedTorrentTitles.some((torrentTitle) =>
        effectiveTargets.some(
          (targetTitle) => torrentTitle.includes(targetTitle) || targetTitle.includes(torrentTitle),
        ),
      );

      if (!matchesTitle) {
        return false;
      }
    }
  } else if (imdb.toLowerCase() !== parsed.imdbId.toLowerCase()) {
    return false;
  }

  if (normalizedType === 'movie') {
    if (hasEpisodePattern(torrent)) {
      return false;
    }
    if (releaseYear !== undefined) {
      const torrentYear = extractYear(torrent);
      if (torrentYear !== undefined && Math.abs(torrentYear - releaseYear) > 1) {
        return false;
      }
    }
  }

  if (normalizedType !== 'movie' && parsed.season !== undefined) {
    const texts = collectSearchableTexts(torrent);

    if (!isCompleteSeriesPack(texts)) {
      const range = extractSeasonRangeFromTexts(texts);
      if (range) {
        if (parsed.season < range.start || parsed.season > range.end) {
          return false;
        }
      } else {
        const torrentSeason = extractSeasonFromTorrent(torrent);
        if (torrentSeason !== undefined && torrentSeason !== parsed.season) {
          return false;
        }

        if (torrentSeason === undefined) {
          const files = extractFiles(torrent);
          if (files.length > 0) {
            const fileSeasonsSet = new Set<number>();
            for (const file of files) {
              const fs = extractSeasonFromTorrent({ title: file.path });
              if (fs !== undefined) fileSeasonsSet.add(fs);
            }
            if (fileSeasonsSet.size > 0 && !fileSeasonsSet.has(parsed.season)) {
              return false;
            }
          }
        }
      }
    }

    if (parsed.episode !== undefined) {
      const torrentEpisode = extractEpisodeFromTorrent(torrent);
      if (torrentEpisode !== undefined && torrentEpisode !== parsed.episode) {
        return false;
      }
      const episodeList = extractEpisodeList(torrent);
      if (episodeList && episodeList.length > 0 && !episodeList.includes(parsed.episode)) {
        return false;
      }
    }
  }

  return true;
}
