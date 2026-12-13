import * as crypto from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  analyzeTorrent,
  computeInfoHash,
  extractCreatedByFromTorrentBuffer,
  extractFilesFromTorrentBuffer,
  extractLinkFromTorrentBuffer,
  extractNameFromTorrentBuffer,
  extractSizeFromTorrentBuffer,
  fetchTorrentFromUrl,
} from '../src/utils/torrent.js';
import { bencode } from './bencode-helper.js';

vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(console, 'error').mockImplementation(() => {});

const LINK = 'https://api.loadix.fun/api/links/b8647072-79a7-4420-b523-5700a79c7091/reveal';

const ddlInfo = { length: 1024, name: 'Héat.1995.1080p', 'piece length': 1024, pieces: Buffer.alloc(20, 1) };
const ddlTorrent = bencode({
  announce: 'http://tracker.fake/announce',
  comment: LINK,
  'created by': 'DDL-Torznab',
  'creation date': 1760000000,
  info: ddlInfo,
  'url-list': LINK,
});

const realInfo = {
  files: [
    { length: 700, path: ['Season 1', 'épisode.01.mkv'] },
    { length: 300, path: ['Season 1', 'episode.02.mkv'], attr: 'p' },
  ],
  name: 'Some.Show.S01',
  'piece length': 16384,
  pieces: Buffer.alloc(20, 2),
};
const realTorrent = bencode({ announce: 'http://tracker/announce', 'created by': 'qBittorrent', info: realInfo });

describe('fake DDL torrents', () => {
  it('reads the fields written by the indexer', () => {
    expect(extractCreatedByFromTorrentBuffer(ddlTorrent)).toBe('DDL-Torznab');
    expect(extractNameFromTorrentBuffer(ddlTorrent)).toBe('Héat.1995.1080p');
    expect(extractSizeFromTorrentBuffer(ddlTorrent)).toBe(1024);
    expect(extractLinkFromTorrentBuffer(ddlTorrent)).toBe(LINK);
  });

  it('computes the info hash over the exact info dictionary bytes', () => {
    const expected = crypto.createHash('sha1').update(bencode(ddlInfo)).digest('hex').toUpperCase();
    expect(computeInfoHash(ddlTorrent)).toBe(expected);
    expect(computeInfoHash(Buffer.from('d3:fooi1ee'))).toBeNull();
  });

  it('analyzes a DDL torrent as such', () => {
    expect(analyzeTorrent(ddlTorrent)).toEqual({
      type: 'ddl',
      name: 'Héat.1995.1080p',
      size: 1024,
      infoHash: computeInfoHash(ddlTorrent),
      ddlLink: LINK,
    });
  });

  it('falls back to url-list when there is no comment', () => {
    const noComment = bencode({ info: ddlInfo, 'url-list': LINK });
    expect(extractLinkFromTorrentBuffer(noComment)).toBe(LINK);
    expect(extractLinkFromTorrentBuffer(bencode({ info: ddlInfo }))).toBeNull();
  });
});

describe('real torrents', () => {
  it('analyzes a multi-file torrent as real and lists its files', () => {
    const analysis = analyzeTorrent(realTorrent);
    expect(analysis?.type).toBe('real');
    expect(analysis?.name).toBe('Some.Show.S01');
    expect(analysis?.ddlLink).toBeUndefined();

    expect(extractFilesFromTorrentBuffer(realTorrent)).toEqual([
      { path: 'Season 1/épisode.01.mkv', size: 700 },
      { path: 'Season 1/episode.02.mkv', size: 300 },
    ]);
  });

  it('lists a single-file torrent as one entry', () => {
    expect(extractFilesFromTorrentBuffer(ddlTorrent)).toEqual([{ path: 'Héat.1995.1080p', size: 1024 }]);
  });

  it('returns null for garbage', () => {
    expect(analyzeTorrent(Buffer.from('not a torrent'))).toBeNull();
  });
});

describe('fetchTorrentFromUrl', () => {
  const torrentBody = Buffer.from('d4:infod4:name4:testee');
  const torrentHeaders = { 'content-type': 'application/x-bittorrent' };

  function fakeFetch(handlers: { head?: () => Response; get: () => Response }) {
    const calls: string[] = [];
    const impl = (async (_url: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      calls.push(method);
      if (method === 'HEAD') {
        if (!handlers.head) throw new Error('HEAD not supported');
        return handlers.head();
      }
      return handlers.get();
    }) as unknown as typeof fetch;
    return { impl, calls };
  }

  it('falls back to GET when HEAD is refused (Prowlarr answers 405)', async () => {
    const { impl, calls } = fakeFetch({
      head: () => new Response(null, { status: 405 }),
      get: () => new Response(torrentBody, { headers: torrentHeaders }),
    });
    const data = await fetchTorrentFromUrl('http://prowlarr:9696/38/download?link=abc', impl);
    expect(data?.equals(torrentBody)).toBe(true);
    expect(calls).toEqual(['HEAD', 'GET']);
  });

  it('recognises a torrent by its Content-Disposition filename', async () => {
    const { impl } = fakeFetch({
      head: () => new Response(null, { status: 405 }),
      get: () => new Response(torrentBody, {
        headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="Game.torrent"' },
      }),
    });
    expect(await fetchTorrentFromUrl('http://prowlarr:9696/1/download?link=x', impl)).not.toBeNull();
  });

  it('returns null without a GET when HEAD says it is not a torrent', async () => {
    const { impl, calls } = fakeFetch({
      head: () => new Response(null, { headers: { 'content-type': 'text/html' } }),
      get: () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    });
    expect(await fetchTorrentFromUrl('https://1fichier.com/?abc', impl)).toBeNull();
    expect(calls).toEqual(['HEAD']);
  });

  it('returns null when the GET fallback is not a torrent', async () => {
    const { impl } = fakeFetch({
      head: () => new Response(null, { status: 405 }),
      get: () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    });
    expect(await fetchTorrentFromUrl('https://hoster.example/file', impl)).toBeNull();
  });

  it('still throws when a .torrent URL cannot be downloaded', async () => {
    const { impl } = fakeFetch({ get: () => new Response(null, { status: 404 }) });
    await expect(fetchTorrentFromUrl('https://site.example/a.torrent', impl)).rejects.toThrow(/torrent/);
  });
});
