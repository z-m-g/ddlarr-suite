import { ScraperResult, SearchParams, ContentType } from '../models/torznab.js';

export interface BaseScraper {
  readonly name: string;
  readonly baseUrl: string;

  search(params: SearchParams): Promise<ScraperResult[]>;
  searchMovies(params: SearchParams): Promise<ScraperResult[]>;
  searchSeries(params: SearchParams): Promise<ScraperResult[]>;
  searchAnime?(params: SearchParams): Promise<ScraperResult[]>;
  searchEbooks?(params: SearchParams): Promise<ScraperResult[]>;
}

export function parseQuality(title: string): string | undefined {
  const qualityPatterns = [
    /\b(2160p|4K|UHD)\b/i,
    /\b(HDLIGHT\s*1080p)\b/i,
    /\b(HDLIGHT\s*720p)\b/i,
    /\b(1080p|FHD)\b/i,
    /\b(720p)\b/i,
    /\b(HDLIGHT)\b/i,
    /\b(480p|SD)\b/i,
    /\b(HDTV)\b/i,
    /\b(WEB-?DL|WEBDL)\b/i,
    /\b(WEBRip)\b/i,
    /\b(BluRay|BDRip|BRRip)\b/i,
    /\b(DVDRip)\b/i,
    /\b(HDCAM|CAM|TS|TC)\b/i,
  ];

  for (const pattern of qualityPatterns) {
    const match = title.match(pattern);
    if (match) {
      // Radarr/Sonarr ne reconnaissent pas "4K" : on écrit la résolution
      if (/^(4K|UHD)$/i.test(match[1])) return '2160P';
      // Normalise: enlève les espaces et met en majuscules
      return match[1].replace(/\s+/g, '.').toUpperCase();
    }
  }
  return undefined;
}

export function parseLanguage(title: string): string | undefined {
  const languages: string[] = [];

  // Détecte MULTI
  if (/\b(MULTI)\b/i.test(title)) {
    languages.push('MULTI');
  }

  // Détecte la langue française spécifique
  // Un "VF" nu (WawaCity) devient FRENCH, que Radarr/Sonarr reconnaissent
  const frenchMatch = title.match(/\b(TRUEFRENCH|VFQ|VFF|VFI|VF2|FRENCH|VF)\b/i);
  if (frenchMatch) {
    const french = frenchMatch[1].toUpperCase();
    languages.push(french === 'VF' ? 'FRENCH' : french);
  }

  // Détecte VOSTFR
  if (/\b(VOSTFR|SUBFRENCH)\b/i.test(title)) {
    languages.push('VOSTFR');
  }

  // Détecte English si pas de français
  if (languages.length === 0 && /\b(ENGLISH|ENG)\b/i.test(title)) {
    languages.push('English');
  }

  return languages.length > 0 ? languages.join('.') : undefined;
}

export function parseSeasonEpisode(title: string): { season?: number; episode?: number } {
  const seMatch = title.match(/S(\d{1,2})E(\d{1,3})/i);
  if (seMatch) {
    return {
      season: parseInt(seMatch[1], 10),
      episode: parseInt(seMatch[2], 10),
    };
  }

  const seasonMatch = title.match(/Saison\s*(\d{1,2})/i);
  if (seasonMatch) {
    return { season: parseInt(seasonMatch[1], 10) };
  }

  return {};
}

export function parseSize(sizeStr: string): number | undefined {
  const match = sizeStr.match(/([\d.,]+)\s*(Go|Gb|Mo|Mb|Ko|Kb|To|Tb)/i);
  if (!match) return undefined;

  const value = parseFloat(match[1].replace(',', '.'));
  const unit = match[2].toLowerCase();

  const multipliers: Record<string, number> = {
    'ko': 1024,
    'kb': 1024,
    'mo': 1024 * 1024,
    'mb': 1024 * 1024,
    'go': 1024 * 1024 * 1024,
    'gb': 1024 * 1024 * 1024,
    'to': 1024 * 1024 * 1024 * 1024,
    'tb': 1024 * 1024 * 1024 * 1024,
  };

  return Math.round(value * (multipliers[unit] || 1));
}

export function contentTypeToCategory(contentType: ContentType, quality?: string): number {
  if (contentType === 'anime') {
    return 5070;
  }

  if (contentType === 'ebook') {
    return 7020; // BooksEBook par défaut
  }

  const isUHD = quality && /2160p|4K|UHD/i.test(quality);
  const isHD = quality && /1080p|720p|HD|FHD|HDLight|WEB-?DL|WEBDL|WEBRip|BluRay|BDRip|BRRip/i.test(quality);
  const isSD = quality && /480p|SD|DVDRip|CAM|TS|TC|HDCAM/i.test(quality);

  if (contentType === 'movie') {
    if (isUHD) return 2045;
    if (isHD) return 2040;
    return 2030; // SD or unknown quality
  }

  if (contentType === 'series') {
    if (isUHD) return 5045;
    if (isHD) return 5040;
    return 5030; // SD or unknown quality
  }

  return 2030;
}