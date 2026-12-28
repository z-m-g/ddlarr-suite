import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import * as fs from 'fs';
import * as path from 'path';
import { downloadManager } from '../services/download-manager.js';
import { parseTags } from '../utils/tags.js';
import { getConfig } from '../config.js';
import { extractFilesFromTorrentBuffer } from '../utils/torrent.js';
import type { Download, DownloadState } from '../types/download.js';
import type { QBTorrentInfo, QBTorrentState, QBTorrentProperties } from '../types/qbittorrent.js';

// Map internal states to qBittorrent states
function mapState(state: DownloadState): QBTorrentState {
  switch (state) {
    case 'queued': return 'queuedDL';
    case 'checking': return 'checkingDL';
    case 'downloading': return 'downloading';
    case 'paused': return 'pausedDL';
    case 'completed': return 'stoppedUP'; // Must be pausedUP or stoppedUP for Radarr/Sonarr to remove
    case 'error': return 'error';
    case 'stalled': return 'stalledDL';
    default: return 'unknown';
  }
}

// Convert internal Download to qBittorrent format
function toQBTorrentInfo(download: Download): QBTorrentInfo {
  // Force 100% progress when completed, regardless of byte counts
  const progress = download.state === 'completed'
    ? 1.0
    : (download.totalSize > 0 ? download.downloadedSize / download.totalSize : 0);

  const eta = download.state === 'completed'
    ? 0
    : (download.downloadSpeed > 0 && download.totalSize > 0
      ? Math.ceil((download.totalSize - download.downloadedSize) / download.downloadSpeed)
      : 8640000); // Infinity

  // Use totalSize for completed downloads if downloadedSize is incomplete
  const effectiveDownloaded = download.state === 'completed' && download.totalSize > 0
    ? download.totalSize
    : download.downloadedSize;

  return {
    hash: download.hash,
    name: download.name,
    size: download.totalSize,
    progress,
    dlspeed: download.state === 'completed' ? 0 : download.downloadSpeed,
    upspeed: 0,
    priority: download.priority,
    num_seeds: 0,
    num_complete: 0,
    num_leechs: 0,
    num_incomplete: 0,
    ratio: download.state === 'completed' ? 999 : 0,  // High ratio for completed downloads
    eta,
    state: mapState(download.state),
    seq_dl: false,
    f_l_piece_prio: false,
    category: download.category || '',
    tags: download.tags.join(', '),
    super_seeding: false,
    force_start: false,
    save_path: download.savePath,
    added_on: Math.floor(download.addedAt / 1000),
    completion_on: download.completedAt ? Math.floor(download.completedAt / 1000) : -1,
    tracker: download.state === 'error' && download.errorMessage
      ? `DDL Error: ${download.errorMessage}`
      : '',
    dl_limit: 0,
    up_limit: 0,
    downloaded: effectiveDownloaded,
    uploaded: 0,
    downloaded_session: effectiveDownloaded,
    uploaded_session: 0,
    amount_left: download.state === 'completed' ? 0 : download.totalSize - download.downloadedSize,
    completed: effectiveDownloaded,
    ratio_limit: download.state === 'completed' ? 1 : -1,  // 1 = target ratio (already exceeded with ratio=999)
    seeding_time_limit: download.state === 'completed' ? 0 : -1,  // 0 minutes = immediately met
    seen_complete: download.completedAt ? Math.floor(download.completedAt / 1000) : -1,
    last_activity: Math.floor(Date.now() / 1000),
    total_size: download.totalSize,
    time_active: download.startedAt
      ? Math.floor((Date.now() - download.startedAt) / 1000)
      : 0,
    seeding_time: download.state === 'completed' && download.completedAt
      ? Math.floor((Date.now() - download.completedAt) / 1000)
      : 0,
    content_path: `${download.savePath}/${download.name}`,
    magnet_uri: '',
    // Custom fields for DDL-qBittorrent UI
    status_message: download.statusMessage || undefined,
    error_message: download.errorMessage || undefined,
  };
}

export async function torrentsRoutes(fastify: FastifyInstance): Promise<void> {
  // Get torrent list
  fastify.get('/api/v2/torrents/info', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as {
      filter?: string;
      category?: string;
      tag?: string;
      hashes?: string;
      sort?: string;
      reverse?: string;
      limit?: string;
      offset?: string;
    };

    let downloads = downloadManager.getAll();
    console.log(`[Torrents] GET /info filter=${query.filter || 'all'} hashes=${query.hashes || '-'} count=${downloads.length}`);

    // Filter by state
    if (query.filter && query.filter !== 'all') {
      downloads = downloads.filter(d => {
        switch (query.filter) {
          case 'downloading': return d.state === 'downloading';
          case 'seeding': return d.state === 'completed';
          case 'completed': return d.state === 'completed';
          case 'paused': return d.state === 'paused';
          case 'active': return d.state === 'downloading';
          case 'inactive': return d.state !== 'downloading';
          case 'resumed': return d.state !== 'paused';
          case 'stalled': return d.state === 'stalled';
          case 'stalled_downloading': return d.state === 'stalled';
          case 'errored': return d.state === 'error';
          default: return true;
        }
      });
    }

    // Filter by category
    if (query.category) {
      downloads = downloads.filter(d => d.category === query.category);
    }

    // Filter by tag (an empty value means "without tags", like qBittorrent)
    if (query.tag !== undefined) {
      const tag = query.tag.trim();
      downloads = downloads.filter(d => tag ? d.tags.includes(tag) : d.tags.length === 0);
    }

    // Filter by hashes (normalize to uppercase)
    if (query.hashes) {
      const hashList = query.hashes.split('|').map(h => h.toUpperCase());
      downloads = downloads.filter(d => hashList.includes(d.hash));
    }

    // Sort
    if (query.sort) {
      const sortField = query.sort as keyof Download;
      const reverse = query.reverse === 'true';
      downloads.sort((a, b) => {
        const aVal = a[sortField];
        const bVal = b[sortField];
        if (aVal === null || aVal === undefined) return 1;
        if (bVal === null || bVal === undefined) return -1;
        if (aVal < bVal) return reverse ? 1 : -1;
        if (aVal > bVal) return reverse ? -1 : 1;
        return 0;
      });
    }

    // Pagination
    if (query.offset) {
      const offset = parseInt(query.offset, 10);
      downloads = downloads.slice(offset);
    }
    if (query.limit) {
      const limit = parseInt(query.limit, 10);
      downloads = downloads.slice(0, limit);
    }

    const result = downloads.map(toQBTorrentInfo);
    return reply.send(result);
  });

  // Get torrent properties
  fastify.get('/api/v2/torrents/properties', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as { hash?: string };
    const hash = query.hash?.toUpperCase();
    console.log(`[Torrents] GET /properties hash=${hash}`);
    if (!hash) {
      return reply.status(400).send('Missing hash');
    }

    const download = downloadManager.getByHash(hash);
    if (!download) {
      return reply.status(404).send('Not found');
    }

    const eta = download.downloadSpeed > 0 && download.totalSize > 0
      ? Math.ceil((download.totalSize - download.downloadedSize) / download.downloadSpeed)
      : 8640000;

    const properties: QBTorrentProperties = {
      hash: download.hash,
      name: download.name,
      save_path: download.savePath,
      creation_date: Math.floor(download.addedAt / 1000),
      piece_size: 0,
      comment: download.originalLink,
      total_wasted: 0,
      total_uploaded: 0,
      total_uploaded_session: 0,
      total_downloaded: download.downloadedSize,
      total_downloaded_session: download.downloadedSize,
      up_limit: 0,
      dl_limit: 0,
      time_elapsed: download.startedAt
        ? Math.floor((Date.now() - download.startedAt) / 1000)
        : 0,
      seeding_time: download.state === 'completed' && download.completedAt
        ? Math.floor((Date.now() - download.completedAt) / 1000)
        : 0,
      nb_connections: 0,
      nb_connections_limit: 0,
      share_ratio: download.state === 'completed' ? 999 : 0,
      addition_date: Math.floor(download.addedAt / 1000),
      completion_date: download.completedAt ? Math.floor(download.completedAt / 1000) : -1,
      created_by: 'DDL-qBittorrent',
      dl_speed_avg: download.downloadSpeed,
      dl_speed: download.downloadSpeed,
      eta,
      last_seen: Math.floor(Date.now() / 1000),
      peers: 0,
      peers_total: 0,
      pieces_have: 0,
      pieces_num: 0,
      reannounce: 0,
      seeds: 0,
      seeds_total: 0,
      total_size: download.totalSize,
      up_speed_avg: 0,
      up_speed: 0,
    };

    return reply.send(properties);
  });

  // Add torrent
  fastify.post('/api/v2/torrents/add', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const torrents: Buffer[] = [];
      let urls = '';
      let savepath: string | undefined = undefined;  // Don't default - let download-manager handle category path
      let category = '';
      let tags: string[] = [];
      let paused = false;

      const contentType = request.headers['content-type'] || '';

      if (contentType.includes('multipart/form-data')) {
        // Handle multipart/form-data (file uploads + fields)
        const parts = request.parts();
        for await (const part of parts) {
          if (part.type === 'file' && part.fieldname === 'torrents') {
            const chunks: Buffer[] = [];
            for await (const chunk of part.file) {
              chunks.push(chunk);
            }
            torrents.push(Buffer.concat(chunks));
          } else if (part.type === 'field') {
            switch (part.fieldname) {
              case 'urls':
                urls = part.value as string;
                break;
              case 'savepath':
                savepath = part.value as string;
                break;
              case 'category':
                category = part.value as string;
                break;
              case 'tags':
                tags = parseTags(part.value as string);
                break;
              case 'paused':
                paused = part.value === 'true';
                break;
            }
          }
        }
      } else {
        // Handle application/x-www-form-urlencoded or other content types
        const body = request.body as Record<string, string> || {};
        urls = body.urls || '';
        savepath = body.savepath || undefined;
        category = body.category || '';
        tags = parseTags(body.tags);
        paused = body.paused === 'true';
      }

      // Process torrent files
      for (const torrentData of torrents) {
        await downloadManager.addTorrent(torrentData, {
          savePath: savepath,
          category,
          tags,
          paused,
        });
      }

      // Process URLs
      if (urls) {
        const urlList = urls.split('\n').filter(u => u.trim());
        for (const url of urlList) {
          await downloadManager.addUrl(url.trim(), {
            savePath: savepath,
            category,
            tags,
            paused,
          });
        }
      }

      return reply.send('Ok.');
    } catch (error: any) {
      console.error('[Torrents] Add error:', error.message);
      return reply.status(415).send('Fails.');
    }
  });

  // Pause torrents
  fastify.post('/api/v2/torrents/pause', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as { hashes?: string };
    const hashesParam = body.hashes || '';
    console.log(`[Torrents] POST /pause hashes=${hashesParam}`);

    let hashes: string[];
    if (hashesParam === 'all') {
      hashes = downloadManager.getAll().map(d => d.hash);
    } else {
      // Normalize hashes to uppercase (Sonarr/Radarr may send lowercase)
      hashes = hashesParam.split('|').filter(h => h).map(h => h.toUpperCase());
    }

    downloadManager.pause(hashes);
    return reply.send();
  });

  // Resume torrents
  fastify.post('/api/v2/torrents/resume', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as { hashes?: string };
    const hashesParam = body.hashes || '';
    console.log(`[Torrents] POST /resume hashes=${hashesParam}`);

    let hashes: string[];
    if (hashesParam === 'all') {
      hashes = downloadManager.getAll().map(d => d.hash);
    } else {
      // Normalize hashes to uppercase (Sonarr/Radarr may send lowercase)
      hashes = hashesParam.split('|').filter(h => h).map(h => h.toUpperCase());
    }

    downloadManager.resume(hashes);
    return reply.send();
  });

  // Force start torrents (bypass the concurrency limit)
  fastify.post('/api/v2/torrents/setForceStart', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as { hashes?: string; value?: string };
    const hashesParam = body.hashes || '';
    console.log(`[Torrents] POST /setForceStart hashes=${hashesParam}`);

    let hashes: string[];
    if (hashesParam === 'all') {
      hashes = downloadManager.getAll().map(d => d.hash);
    } else {
      // Normalize hashes to uppercase (Sonarr/Radarr may send lowercase)
      hashes = hashesParam.split('|').filter(h => h).map(h => h.toUpperCase());
    }

    downloadManager.forceStart(hashes);
    return reply.send();
  });

  // Delete torrents
  fastify.post('/api/v2/torrents/delete', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as { hashes?: string; deleteFiles?: string };
    const hashesParam = body.hashes || '';
    const deleteFiles = body.deleteFiles === 'true';

    console.log(`[Torrents] Delete request received: hashes=${hashesParam}, deleteFiles=${deleteFiles}`);

    let hashes: string[];
    if (hashesParam === 'all') {
      hashes = downloadManager.getAll().map(d => d.hash);
    } else {
      // Normalize hashes to uppercase (Sonarr/Radarr may send lowercase)
      hashes = hashesParam.split('|').filter(h => h).map(h => h.toUpperCase());
    }

    await downloadManager.delete(hashes, deleteFiles);
    console.log(`[Torrents] Deleted ${hashes.length} download(s)`);
    return reply.send();
  });

  // Get torrent files
  fastify.get('/api/v2/torrents/files', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as { hash?: string };
    const hash = query.hash?.toUpperCase();
    console.log(`[Torrents] GET /files hash=${hash}`);
    if (!hash) {
      return reply.status(400).send('Missing hash');
    }

    const download = downloadManager.getByHash(hash);
    if (!download) {
      return reply.status(404).send('Not found');
    }

    // For real torrents, try to extract the actual file list from the .torrent file
    if (download.type === 'real') {
      const config = getConfig();
      const torrentPath = path.join(config.dataPath, 'torrents', `${hash}.torrent`);

      if (fs.existsSync(torrentPath)) {
        try {
          const torrentData = fs.readFileSync(torrentPath);
          const files = extractFilesFromTorrentBuffer(torrentData);

          if (files && files.length > 0) {
            const totalSize = files.reduce((sum, f) => sum + f.size, 0);
            const globalProgress = download.totalSize > 0
              ? download.downloadedSize / download.totalSize
              : (download.state === 'completed' ? 1 : 0);

            console.log(`[Torrents] Returning ${files.length} files for real torrent ${download.name}`);

            return reply.send(files.map((file, index) => ({
              index,
              name: file.path,
              size: file.size,
              progress: globalProgress, // Same progress for all files (we download as a whole)
              priority: 1,
              is_seed: false,
              piece_range: [0, 0],
              availability: 1,
            })));
          }
        } catch (error: any) {
          console.error(`[Torrents] Error reading torrent file: ${error.message}`);
        }
      }
    }

    // Fallback: DDL downloads or failed torrent parsing - return single file
    return reply.send([{
      index: 0,
      name: download.name,
      size: download.totalSize,
      progress: download.totalSize > 0
        ? download.downloadedSize / download.totalSize
        : (download.state === 'completed' ? 1 : 0),
      priority: 1,
      is_seed: false,
      piece_range: [0, 0],
      availability: 1,
    }]);
  });

  // Store created categories in memory (persists until restart)
  const createdCategories: Map<string, string> = new Map();

  // Get categories
  fastify.get('/api/v2/torrents/categories', async (request: FastifyRequest, reply: FastifyReply) => {
    console.log(`[Torrents] GET /categories`);
    const config = getConfig();

    // Get all unique categories from downloads
    const downloads = downloadManager.getAll();
    const categoriesFromDownloads = new Set(downloads.map(d => d.category).filter(c => c));

    // Build categories object in qBittorrent format
    const categories: Record<string, { name: string; savePath: string }> = {};

    // Add categories from existing downloads
    for (const cat of categoriesFromDownloads) {
      if (cat) {
        categories[cat] = {
          name: cat,
          savePath: `${config.downloadPath}/${cat}`,
        };
      }
    }

    // Add categories that were explicitly created
    for (const [cat, savePath] of createdCategories) {
      if (!categories[cat]) {
        categories[cat] = {
          name: cat,
          savePath: savePath || `${config.downloadPath}/${cat}`,
        };
      }
    }

    return reply.send(categories);
  });

  // Create category - accepts any category name and creates the folder
  fastify.post('/api/v2/torrents/createCategory', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as { category?: string; savePath?: string };
    const config = getConfig();
    const fs = await import('fs');

    if (body.category) {
      const savePath = body.savePath || `${config.downloadPath}/${body.category}`;
      createdCategories.set(body.category, savePath);

      // Create the directory if it doesn't exist
      try {
        if (!fs.existsSync(savePath)) {
          fs.mkdirSync(savePath, { recursive: true });
          console.log(`[Torrents] Created category folder: ${savePath}`);
        }
      } catch (error: any) {
        console.error(`[Torrents] Failed to create category folder: ${error.message}`);
      }

      console.log(`[Torrents] Created category: ${body.category} -> ${savePath}`);
    }

    return reply.send();
  });

  // Get tags
  fastify.get('/api/v2/torrents/tags', async (request, reply) => {
    return reply.send([...new Set(downloadManager.getAll().flatMap(d => d.tags))].sort());
  });

  // Add / remove tags
  for (const action of ['addTags', 'removeTags'] as const) {
    fastify.post(`/api/v2/torrents/${action}`, async (request, reply) => {
      const body = (request.body || {}) as { hashes?: string; tags?: string };
      if (body.tags === undefined) return reply.status(400).send('Missing tags');
      const hashesParam = body.hashes || '';
      console.log(`[Torrents] POST /${action} hashes=${hashesParam} tags=${body.tags || ''}`);
      const hashes = hashesParam === 'all'
        ? downloadManager.getAll().map(d => d.hash)
        : hashesParam.split('|').filter(h => h).map(h => h.toUpperCase());
      downloadManager[action](hashes, parseTags(body.tags));
      return reply.send();
    });
  }

  // Set category
  fastify.post('/api/v2/torrents/setCategory', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as { hashes?: string; category?: string };
    console.log(`[Torrents] Set category: ${body.category} for hashes: ${body.hashes}`);
    // For now, we don't persist category changes after creation
    return reply.send();
  });
}
