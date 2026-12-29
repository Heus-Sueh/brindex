/**
 * Shared media file selection and BR-optimised episode scoring engine.
 * Used by both RealDebridService and TorboxService to pick the best playable
 * file from single-file torrents and multi-episode season packs.
 */

import type { StreamContext } from '../models/source-model.js';

export const MIN_VIDEO_BYTES = 5 * 1024 * 1024; // 5 MB — anything smaller is junk

export const VIDEO_EXTENSIONS =
  /\.(mp4|mkv|mov|avi|ts|m4v|m2ts|wmv|flv|webm|divx|xvid|vob|iso|3gp|ogv|rmvb)$/i;

export const JUNK_EXTENSIONS =
  /\.(txt|url|nfo|jpg|jpeg|png|gif|bmp|ico|md|html?|exe|bat|lnk|srt|sub|ass|ssa|idx|sup|mka|rar|zip|7z|pdf|doc|docx|db|torrent)$/i;

export const JUNK_CONTENT_REGEX =
  /(?:^|[\s._\-[(/\\])(sample|trailer|extras?|bonus|featurette|behind.?the.?scenes|credits?|creditos|poster|rarbg|nfo|subs?|propaganda|anuncio|promo|preview|teaser|1xbet|banner|ad[s_]|screener|watermark)(?:$|[\s._\-\])/\\])/i;

export interface SelectableFile {
  path: string;
  bytes: number;
}

export function isVideoFile(filePath: string): boolean {
  return VIDEO_EXTENSIONS.test(filePath);
}

export function isJunkFile(filePath: string, bytes: number): boolean {
  if (JUNK_EXTENSIONS.test(filePath)) return true;
  if (JUNK_CONTENT_REGEX.test(filePath)) return true;
  if (bytes > 0 && bytes < MIN_VIDEO_BYTES) return true;
  return false;
}

export function normalizeMediaToken(value: string | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

/**
 * Scores how well a file matches a requested episode across standard,
 * bare-number, multiplication-sign (3×02), and Portuguese naming patterns.
 */
export function scoreEpisodeMatch(
  rawPath: string,
  normalizedPath: string,
  context: StreamContext,
): number {
  const episode = context.episode;
  if (episode === undefined) {
    return 0;
  }

  const ep = String(episode);
  const ep2 = ep.padStart(2, '0');
  const season = context.season;

  let matchScore = 0;

  // 1) Normalized-path token matching
  const normalizedTokens: string[] = [
    `e${ep}`,
    `e${ep2}`,
    `ep${ep}`,
    `ep${ep2}`,
    `episode${ep}`,
    `episode${ep2}`,
    `episodio${ep}`,
    `episodio${ep2}`,
    `capitulo${ep}`,
    `capitulo${ep2}`,
    `folge${ep}`,
    `folge${ep2}`,
    `part${ep}`,
    `part${ep2}`,
    `parte${ep}`,
    `parte${ep2}`,
    `cap${ep}`,
    `cap${ep2}`,
  ];

  if (season !== undefined) {
    const s = String(season);
    const s2 = s.padStart(2, '0');
    normalizedTokens.push(
      `s${s}e${ep}`,
      `s${s}e${ep2}`,
      `s${s2}e${ep}`,
      `s${s2}e${ep2}`,
      `season${s}episode${ep}`,
      `season${s2}episode${ep2}`,
      `temporada${s}episodio${ep}`,
      `temporada${s2}episodio${ep2}`,
      `${s}x${ep}`,
      `${s}x${ep2}`,
      `${s2}x${ep}`,
      `${s2}x${ep2}`,
      `${s}${ep2}`,
      `${s2}${ep2}`,
    );
  }

  const processedTokens = normalizedTokens.map((t) => normalizeMediaToken(t)).filter(Boolean);
  for (const token of processedTokens) {
    if (normalizedPath.includes(token)) {
      matchScore += token.length >= 5 ? 12 : token.length >= 3 ? 8 : 5;
    }
  }

  // 2) Raw-path matching (for ×, accented chars, bare numbers)
  const rawLower = rawPath.toLowerCase();

  if (season !== undefined) {
    const s = String(season);
    const s2 = s.padStart(2, '0');
    const crossPatterns = [
      `${s}\u00d7${ep}`,
      `${s}\u00d7${ep2}`,
      `${s2}\u00d7${ep}`,
      `${s2}\u00d7${ep2}`,
    ];
    for (const cp of crossPatterns) {
      if (rawLower.includes(cp)) {
        matchScore += 14;
      }
    }
  }

  // Bare number at start of filename: "2 - Sick.mp4", "02.Title.mkv"
  const bareEpRegex = new RegExp(`(?:^|[/\\\\])0*${episode}\\s*[-._\\s]+[a-z]`, 'i');
  if (bareEpRegex.test(rawPath)) {
    matchScore += 12;
  }

  // Bare number followed directly by extension: "02.mp4"
  const bareExtRegex = new RegExp(`(?:^|[/\\\\])0*${episode}\\.(mkv|mp4|avi|m4v|ts)$`, 'i');
  if (bareExtRegex.test(rawPath)) {
    matchScore += 10;
  }

  // Portuguese ordinal: "Episódio 2", "Capítulo 02"
  const ptRegex = new RegExp(`(?:epis[oó]dio|cap[ií]tulo|cap\\.?)\\s*0*${episode}\\b`, 'i');
  if (ptRegex.test(rawPath)) {
    matchScore += 12;
  }

  // Hash notation: #02
  if (rawLower.includes(`#${ep2}`) || rawLower.includes(`#${ep}`)) {
    matchScore += 8;
  }

  // 3) Wrong-episode penalty
  if (season !== undefined && matchScore > 0) {
    const otherEpMatch =
      rawLower.match(/s\d{1,3}e(\d{1,3})/i) || rawLower.match(/\d{1,2}[x\u00d7](\d{1,3})/i);
    if (otherEpMatch) {
      const detectedEp = parseInt(otherEpMatch[1] ?? '', 10);
      if (!isNaN(detectedEp) && detectedEp !== episode) {
        matchScore -= 20;
      }
    }
  }

  // 4) Episode list bonus
  if (context.episodeList && context.episodeList.includes(episode)) {
    matchScore += 2;
  }

  return matchScore;
}

export function scoreFileAgainstContext(file: SelectableFile, context?: StreamContext): number {
  const rawPath = file.path;
  if (!context) {
    let score = Math.log10(file.bytes + 1);
    if (isJunkFile(rawPath, file.bytes)) {
      score -= 50;
    }
    return score;
  }

  const normalizedPath = normalizeMediaToken(rawPath);
  if (!normalizedPath) {
    return 0;
  }

  let score = 0;

  if (isJunkFile(rawPath, file.bytes)) {
    score -= 50;
  }

  if (context.year && normalizedPath.includes(String(context.year))) {
    score += 4;
  }

  if (context.title) {
    const normalizedTitle = normalizeMediaToken(context.title);
    if (normalizedTitle && normalizedPath.includes(normalizedTitle)) {
      score += 6;
    }
  }

  if (context.episodeTitle) {
    const normalizedEpisodeTitle = normalizeMediaToken(context.episodeTitle);
    if (normalizedEpisodeTitle && normalizedPath.includes(normalizedEpisodeTitle)) {
      score += 14;
    }
  }

  if (context.episode !== undefined) {
    score += scoreEpisodeMatch(rawPath, normalizedPath, context);
  }

  if (context.type === 'movie') {
    if (/\bS\d{1,3}E\d{1,3}\b|\b\d{1,2}[x\u00d7]\d{1,3}\b/i.test(rawPath)) {
      score -= 20;
    }
  }

  if (score > 0) {
    score += Math.log10(file.bytes + 1);
  }

  return score;
}

/**
 * Selects the best playable media file from a list of arbitrary file items.
 */
export function selectBestMediaFile<T>(
  files: T[],
  extractor: (item: T) => SelectableFile,
  context?: StreamContext,
): T | undefined {
  if (files.length === 0) return undefined;

  const items = files.map((raw) => ({ raw, meta: extractor(raw) }));
  const videoItems = items.filter((item) => isVideoFile(item.meta.path));
  const candidates = videoItems.length > 0 ? videoItems : items;

  const cleanCandidates = candidates.filter((item) => !isJunkFile(item.meta.path, item.meta.bytes));
  const pool = cleanCandidates.length > 0 ? cleanCandidates : candidates;

  if (context) {
    const scored = pool
      .map((item) => ({ item, score: scoreFileAgainstContext(item.meta, context) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.item.meta.bytes - a.item.meta.bytes;
      });

    if (scored[0]) {
      return scored[0].item.raw;
    }
  }

  // Fallback: largest clean candidate
  return pool.reduce((max, item) => (item.meta.bytes > max.meta.bytes ? item : max)).raw;
}
