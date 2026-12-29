/**
 * Pure text, title-cleaning, size, quality, URL, and payload normalization utilities
 * for Brazilian torrent indexers.
 */

import type { TorrentLike } from './types.js';

export const LANGUAGE_FLAG_MAP: Record<string, string> = {
  portugues: '🇧🇷',
  portuguese: '🇧🇷',
  'brazilian portuguese': '🇧🇷',
  ingles: '🇺🇸',
  english: '🇺🇸',
  espanhol: '🇪🇸',
  spanish: '🇪🇸',
  frances: '🇫🇷',
  french: '🇫🇷',
  italiano: '🇮🇹',
  italian: '🇮🇹',
  alemao: '🇩🇪',
  german: '🇩🇪',
  japones: '🇯🇵',
  japanese: '🇯🇵',
  coreano: '🇰🇷',
  korean: '🇰🇷',
  chines: '🇨🇳',
  chinese: '🇨🇳',
  mandarim: '🇨🇳',
  mandarin: '🇨🇳',
  cantones: '🇭🇰',
  cantonese: '🇭🇰',
  russo: '🇷🇺',
  russian: '🇷🇺',
  hindi: '🇮🇳',
  arabe: '🇸🇦',
  arabic: '🇸🇦',
  turco: '🇹🇷',
  turkish: '🇹🇷',
  polones: '🇵🇱',
  polish: '🇵🇱',
  sueco: '🇸🇪',
  swedish: '🇸🇪',
  noruegues: '🇳🇴',
  norwegian: '🇳🇴',
  dinamarques: '🇩🇰',
  danish: '🇩🇰',
  finlandes: '🇫🇮',
  finnish: '🇫🇮',
  tcheco: '🇨🇿',
  czech: '🇨🇿',
  hungaro: '🇭🇺',
  hungarian: '🇭🇺',
  ucraniano: '🇺🇦',
  ukrainian: '🇺🇦',
  tailandes: '🇹🇭',
  thai: '🇹🇭',
  vietnamita: '🇻🇳',
  vietnamese: '🇻🇳',
  holandes: '🇳🇱',
  dutch: '🇳🇱',
  grego: '🇬🇷',
  greek: '🇬🇷',
  hebraico: '🇮🇱',
  hebrew: '🇮🇱',
  romeno: '🇷🇴',
  romanian: '🇷🇴',
  bulgaro: '🇧🇬',
  bulgarian: '🇧🇬',
  croata: '🇭🇷',
  croatian: '🇭🇷',
  islandes: '🇮🇸',
  icelandic: '🇮🇸',
  persa: '🇮🇷',
  persian: '🇮🇷',
  farsi: '🇮🇷',
  latin: '🇻🇦',
  latim: '🇻🇦',
};

export const LANGUAGE_ALIASES: Record<string, string> = {
  portuguese: 'Portuguese',
  portugues: 'Portuguese',
  'pt-br': 'Portuguese',
  'pt br': 'Portuguese',
  ptbr: 'Portuguese',
  brazilian: 'Portuguese',
  'brazilian portuguese': 'Portuguese',
  dublado: 'Portuguese',
  dublada: 'Portuguese',
  english: 'English',
  ingles: 'English',
  eng: 'English',
  en: 'English',
  spanish: 'Spanish',
  espanhol: 'Spanish',
  espanol: 'Spanish',
  spa: 'Spanish',
  es: 'Spanish',
  castellano: 'Spanish',
  latino: 'Spanish',
  french: 'French',
  frances: 'French',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  italian: 'Italian',
  italiano: 'Italian',
  ita: 'Italian',
  it: 'Italian',
  german: 'German',
  alemao: 'German',
  ger: 'German',
  deu: 'German',
  de: 'German',
  japanese: 'Japanese',
  japones: 'Japanese',
  jpn: 'Japanese',
  ja: 'Japanese',
  korean: 'Korean',
  coreano: 'Korean',
  kor: 'Korean',
  ko: 'Korean',
  chinese: 'Chinese',
  chines: 'Chinese',
  mandarim: 'Chinese',
  mandarin: 'Chinese',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  cantonese: 'Cantonese',
  cantones: 'Cantonese',
  russian: 'Russian',
  russo: 'Russian',
  rus: 'Russian',
  ru: 'Russian',
  hindi: 'Hindi',
  hin: 'Hindi',
  hi: 'Hindi',
  arabic: 'Arabic',
  arabe: 'Arabic',
  turkish: 'Turkish',
  turco: 'Turkish',
  polish: 'Polish',
  polones: 'Polish',
  swedish: 'Swedish',
  sueco: 'Swedish',
  norwegian: 'Norwegian',
  noruegues: 'Norwegian',
  danish: 'Danish',
  dinamarques: 'Danish',
  finnish: 'Finnish',
  finlandes: 'Finnish',
  czech: 'Czech',
  tcheco: 'Czech',
  hungarian: 'Hungarian',
  hungaro: 'Hungarian',
  ukrainian: 'Ukrainian',
  ucraniano: 'Ukrainian',
  thai: 'Thai',
  tailandes: 'Thai',
  vietnamese: 'Vietnamese',
  vietnamita: 'Vietnamese',
  dutch: 'Dutch',
  holandes: 'Dutch',
  greek: 'Greek',
  grego: 'Greek',
  hebrew: 'Hebrew',
  hebraico: 'Hebrew',
  romanian: 'Romanian',
  romeno: 'Romanian',
  bulgarian: 'Bulgarian',
  bulgaro: 'Bulgarian',
  croatian: 'Croatian',
  croata: 'Croatian',
  icelandic: 'Icelandic',
  islandes: 'Icelandic',
  persian: 'Persian',
  persa: 'Persian',
  farsi: 'Persian',
  latin: 'Latin',
  latim: 'Latin',
  nacional: 'Portuguese',
  'audio nacional': 'Portuguese',
  dub: 'Portuguese',
  'audio original': 'English',
};

export const SITE_LABEL_MAP: Record<string, string> = {
  'comando.la': 'Comando',
  'comando.to': 'Comando',
  'comandofilmes.net': 'Comando',
  'comandotorrents.com': 'Comando',
  'bludv.xyz': 'BluDV',
  'bludv1.xyz': 'BluDV',
  'bludv.org': 'BluDV',
  'bludv.net': 'BluDV',
  'bludv-v1.xyz': 'BluDV',
  'bludv.tv': 'BluDV',
  'bludv.in': 'BluDV',
  'redetorrent.com': 'Rede Torrent',
  'vacatorrent.com': 'Vaca Torrent',
  'vacatorrentmov.com': 'Vaca Torrent',
  'lapumia.org': 'LAPUMiA',
  'ondebaixa.com': 'Onde Baixa',
  'torrentdosfilmes.se': 'Torrent dos Filmes',
  'torrentdosfilmes.net': 'Torrent dos Filmes',
  'torrentdosfilmes.com': 'Torrent dos Filmes',
  'torrentdosfilmes.tv': 'Torrent dos Filmes',
  'torrentdosfilmes.site': 'Torrent dos Filmes',
  'thepiratefilmes.com': 'The Pirate Filmes',
  'starckfilmes.com': 'Starck Filmes',
  'torrentmovies.co': 'Torrent Movies',
  'sitedetorrents.com': 'Site de Torrents',
  'ytsbr.com': 'YTSBR',
  'limaotorrent.org': 'Limão Torrent',
  'baixarfilmetorrent.net': 'Baixar Filme',
  'thepiratebay.org': 'TPB',
  'rarbg.to': 'RARBG',
  '1337x.to': '1337x',
  'nyaa.si': 'Nyaa',
  'yts.mx': 'YTS',
};

export function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(/[^0-9.-]/g, ''));
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

export function toStringValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  return undefined;
}

export function sanitizeQuery(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }

  const withoutParenthesis = decoded.replace(/\s*\([^)]*\)/g, '');
  const cleaned = withoutParenthesis.replace(/[-_.]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || undefined;
}

export function normalizeForComparison(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

export function normalizeLooseText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeLanguageKey(language: string): string {
  return language
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function mapLanguageToDisplay(language: string): string {
  const key = normalizeLanguageKey(language);
  return LANGUAGE_FLAG_MAP[key] ?? language;
}

export function normalizeIndexerSlug(value: string): string {
  const cleaned = sanitizeQuery(value)?.toLowerCase() ?? value.toLowerCase();
  return cleaned
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_-]+/g, '')
    .trim();
}

export function titleize(value: string): string {
  return value
    .split(' ')
    .filter((part) => part.trim().length > 0)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(' ');
}

export function isVideoPath(filePath: string): boolean {
  return /\.(mkv|mp4|avi|m4v|ts|m2ts|mov|wmv|flv|webm|mpg|mpeg|iso)$/i.test(filePath);
}

export function extractInfoHash(magnet: string): string | undefined {
  const match = magnet.match(/btih:([^&]+)/i);
  return match?.[1];
}

export function normalizeToUrl(raw: string): string | undefined {
  let candidate = raw.trim();
  if (!candidate) {
    return undefined;
  }

  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    return new URL(candidate).toString();
  } catch {
    return undefined;
  }
}

export function parseHostname(raw: string): string | undefined {
  let candidate = raw.trim();
  if (!candidate) {
    return undefined;
  }

  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    const url = new URL(candidate);
    const hostname = url.hostname.replace(/^www\./i, '');
    return hostname ? hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export function parseSizeString(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const numOnly = parseFloat(trimmed);
  if (!isNaN(numOnly) && !/[a-zA-Z]/.test(trimmed)) {
    return Math.round(numOnly);
  }

  const match = trimmed.match(/([\d.]+)\s*(TB|GB|MB|KB|B)/i);
  if (!match || !match[1] || !match[2]) return undefined;

  const num = parseFloat(match[1]);
  if (isNaN(num)) return undefined;

  const unit = match[2].toUpperCase();
  switch (unit) {
    case 'TB':
      return Math.round(num * 1024 * 1024 * 1024 * 1024);
    case 'GB':
      return Math.round(num * 1024 * 1024 * 1024);
    case 'MB':
      return Math.round(num * 1024 * 1024);
    case 'KB':
      return Math.round(num * 1024);
    default:
      return Math.round(num);
  }
}

export function toBytes(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const numeric = Number(trimmed.replace(/[^0-9.]/g, ''));
  if (Number.isNaN(numeric)) {
    return undefined;
  }

  if (/\b(tb|terabyte)/i.test(trimmed)) return Math.round(numeric * 1024 * 1024 * 1024 * 1024);
  if (/\b(gb|gigabyte)/i.test(trimmed)) return Math.round(numeric * 1024 * 1024 * 1024);
  if (/\b(mb|megabyte)/i.test(trimmed)) return Math.round(numeric * 1024 * 1024);
  if (/\b(kb|kilobyte)/i.test(trimmed)) return Math.round(numeric * 1024);
  return Math.round(numeric);
}

export function formatSize(size: number): string {
  if (!Number.isFinite(size) || size <= 0) {
    return 'Unknown size';
  }

  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = size;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  if (unitIndex === 0) {
    return `${Math.round(value)} ${units[unitIndex]}`;
  }

  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

export function normalizeQuality(quality: unknown): string | undefined {
  if (typeof quality !== 'string') {
    return undefined;
  }

  const trimmed = quality.trim();
  if (!trimmed) {
    return undefined;
  }

  if (/\b(4k|UHD|2160p)\b/i.test(trimmed)) return '4K';
  if (/\b(FHD|FULLHD)\b/i.test(trimmed)) return '1080p';
  if (/\bSD\b/i.test(trimmed)) return '480p';

  const match = trimmed.match(/(\d{3,4}p)/i);
  if (match?.[1]) {
    return match[1].toLowerCase();
  }

  return trimmed.replace(/\s+/g, ' ');
}

export function inferQualityFromTitle(title: string): string | undefined {
  const match = title.match(/(4k|UHD|2160p|1440p|FHD|FULLHD|1080p|HD|720p|480p|360p)/i);
  if (match?.[1]) {
    const q = match[1].toLowerCase();
    if (q === '4k' || q === 'uhd') return '4K';
    if (q === 'fhd' || q === 'fullhd') return '1080p';
    if (q === 'hd') return '720p';
    return q;
  }

  if (/\b(blu[\s.-]?ray|bdrip|bdremux|remux)\b/i.test(title)) return '1080p';
  if (/\b(web[\s.-]?dl|webrip)\b/i.test(title)) return '720p';
  if (/\b(hdtv|hdrip)\b/i.test(title)) return '720p';
  if (/\b(dvdrip|dvdscr)\b/i.test(title)) return '480p';
  if (/\b(cam|hdcam|telesync|telecine)\b/i.test(title)) return 'CAM';

  return undefined;
}

/**
 * Clean dirty titles from Brazilian indexer sites.
 * Removes site slug prefixes, double dots, duplicate extensions, etc.
 */
export function cleanIndexerTitle(title: string): string {
  let cleaned = title;

  cleaned = cleaned.replace(/^\[(?:EVITE|BAIXE|DOWNLOAD|WWW)[^\]]*\]\s*/gi, '');
  cleaned = cleaned.replace(/^EVITE\.COPIAS\.[^.]*\./i, '');
  cleaned = cleaned.replace(
    /^(SITEDETORRENTS\.COM\.?|WWW\.BLUDV\.(COM|TV|IN)\.?|BLUDV\.(COM|TV|IN)\.?|WWW\.THEPIRATEFILMES\.COM\.?|THEPIRATEFILMES\.COM\.?|YTSBR\.COM\.?|WWW\.COMANDOTORRENTS\.COM\.?|COMANDOTORRENTS\.COM\.?)/gi,
    '',
  );
  cleaned = cleaned.replace(/^[.\-_\s]+/, '');

  const doubleDotIdx = cleaned.indexOf('..');
  if (doubleDotIdx > 0) {
    const afterDoubleDot = cleaned.slice(doubleDotIdx).replace(/^\.+/, '');
    if (afterDoubleDot && /^[A-Za-z]/.test(afterDoubleDot)) {
      cleaned = afterDoubleDot;
    }
  }

  cleaned = cleaned.replace(/\.(MKV|MP4|AVI|M4V|TS)\.\1\./gi, '.$1.');
  cleaned = cleaned.replace(/\.(mkv|mp4|avi|m4v|ts|m2ts|iso)$/i, '');
  cleaned = cleaned.replace(
    /\s*\((brazilian|eng|portuguese|portugues|english|spanish|espanhol|dublado|legendado|nacional)(?:\s*,\s*(brazilian|eng|portuguese|portugues|english|spanish|espanhol|dublado|legendado|nacional))*\)\s*$/i,
    '',
  );
  cleaned = cleaned.replace(/\.-([A-Z]+)-\./g, ' $1 ');
  cleaned = cleaned.replace(
    /[-.](?:www\.)?(?:comando(?:torrents|filmes)?\.(?:la|com|net)|bludv\.[a-z]+|thepiratefilmes\.com|sitedetorrents\.com)$/i,
    '',
  );
  cleaned = cleaned
    .replace(/\.{2,}/g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();
  cleaned = cleaned.replace(/^[.\-_\s]+/, '');

  return cleaned || title;
}

/**
 * Normalizes API payloads from /search or /indexers/{name} and decodes BLUDV Base64 adware links.
 */
export function normalizeTorrentPayload(payload: unknown): TorrentLike[] {
  let items: TorrentLike[] = [];
  if (!payload) {
    return items;
  }

  if (Array.isArray(payload)) {
    items = payload as TorrentLike[];
  } else if (typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const possibleKeys = ['results', 'data', 'items', 'torrents', 'entries'];
    for (const key of possibleKeys) {
      const value = record[key];
      if (Array.isArray(value)) {
        items = value as TorrentLike[];
        break;
      }
    }
    if (items.length === 0 && record.torrent) {
      items = [record.torrent as TorrentLike];
    }
  }

  for (const item of items) {
    if (!item) continue;
    const rec = item as Record<string, unknown>;
    const url =
      typeof rec.url === 'string' ? rec.url : typeof rec.link === 'string' ? rec.link : undefined;
    const magnet = rec.magnet;

    if (url && !magnet && url.includes('get.php?id=')) {
      if (
        /systemads\.org|superadsgo\.xyz|superadsgo1\.xyz|systemads\.xyz|seuvideo\.xyz/.test(url)
      ) {
        try {
          const urlObj = new URL(url);
          const idVal = urlObj.searchParams.get('id');
          if (idVal) {
            const reversedId = idVal.split('').reverse().join('');
            const decoded = Buffer.from(reversedId, 'base64').toString('utf-8');
            if (decoded.startsWith('magnet:')) {
              rec.magnet = decoded;
            } else if (decoded.startsWith('http')) {
              rec.url = decoded;
            }
          }
        } catch {
          // Ignore malformed adware URLs
        }
      }
    }
  }

  return items;
}
