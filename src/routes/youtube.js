import { Router } from 'express';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';

export const youtubeRouter = Router();

const YT_BASE = 'https://www.googleapis.com/youtube/v3';
const INNERTUBE_SEARCH_URL = 'https://www.youtube.com/youtubei/v1/search';
const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const SEARCH_CACHE_MAX = 200;
const searchCache = new Map();

function getCachedSearch(key) {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    searchCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedSearch(key, data) {
  if (searchCache.size >= SEARCH_CACHE_MAX) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey !== undefined) searchCache.delete(oldestKey);
  }
  searchCache.set(key, { data, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });
}

function isQuotaOrConfigError(err) {
  return (
    err?.status === 429 ||
    err?.status === 403 ||
    err?.status === 503 ||
    /quota|rate.?limit/i.test(err?.message || '')
  );
}

async function innerTubePost(query, params, continuation) {
  const response = await fetch(INNERTUBE_SEARCH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0',
    },
    body: JSON.stringify({
      context: {
        client: { clientName: 'WEB', clientVersion: '2.20240101.00.00' },
      },
      ...(continuation
        ? { continuation }
        : { query, ...(params ? { params } : {}) }),
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const err = new Error(`InnerTube search error (${response.status})`);
    err.status = response.status;
    throw err;
  }
  return response.json();
}

function extractInnerTubeItems(data) {
  const sections =
    data?.onResponseReceivedCommands?.[0]?.appendContinuationItemsAction
      ?.continuationItems ||
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents ||
    [];
  const items = [];
  for (const section of sections) {
    const contents = section?.itemSectionRenderer?.contents;
    if (Array.isArray(contents)) {
      items.push(...contents);
    } else if (section?.playlistRenderer || section?.lockupViewModel || section?.videoRenderer) {
      items.push(section);
    }
  }
  return items;
}

function extractInnerTubeContinuation(data) {
  const sections =
    data?.onResponseReceivedCommands?.[0]?.appendContinuationItemsAction
      ?.continuationItems ||
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents ||
    [];
  const cont = sections.find((s) => s.continuationItemRenderer);
  return (
    cont?.continuationItemRenderer?.continuationEndpoint?.continuationCommand
      ?.token || null
  );
}

function parseInnerTubePlaylists(items, fallbackCoverVideoId = '', max = 20) {
  const albums = [];
  for (const item of items) {
    const p = item?.playlistRenderer;
    if (p?.playlistId) {
      const thumbs = p?.thumbnails?.[0]?.thumbnails || [];
      const thumbUrl = thumbs[thumbs.length - 1]?.url || null;
      const vidMatch = thumbUrl?.match(/\/vi\/([A-Za-z0-9_-]{11})\//)?.[1];
      albums.push({
        playlistId: p.playlistId,
        title: p?.title?.simpleText || 'Playlist',
        artist:
          p?.shortBylineText?.runs?.[0]?.text ||
          p?.longBylineText?.runs?.[0]?.text ||
          'YouTube Music',
        coverVideoId: vidMatch || fallbackCoverVideoId,
        ...(thumbUrl ? { coverUrl: thumbUrl } : {}),
      });
    } else if (item?.lockupViewModel?.contentId) {
      const l = item.lockupViewModel;
      const sources =
        l?.contentImage?.collectionThumbnailViewModel?.primaryThumbnail
          ?.thumbnailViewModel?.image?.sources || [];
      const thumbUrl = sources[sources.length - 1]?.url || null;
      const vidMatch = thumbUrl?.match(/\/vi\/([A-Za-z0-9_-]{11})\//)?.[1];
      const meta = l?.metadata?.lockupMetadataViewModel;
      albums.push({
        playlistId: l.contentId,
        title: meta?.title?.content || 'Playlist',
        artist:
          meta?.metadata?.contentMetadataViewModel?.metadataRows?.[0]
            ?.metadataParts?.[0]?.text?.content || 'YouTube Music',
        coverVideoId: vidMatch || fallbackCoverVideoId,
        ...(thumbUrl ? { coverUrl: thumbUrl } : {}),
      });
    }
    if (albums.length >= max) break;
  }
  return albums;
}

function buildAudioSearchQuery(q) {
  if (/\b(audio|song|music|lofi|remix|live|cover|video|concert|karaoke)\b/i.test(q)) {
    return q;
  }
  return `${q} audio`;
}

const UNWANTED_SONG_VARIANTS = [
  'lyric',
  'lyrics',
  'lyrical',
  'status',
  'ringtone',
  'shorts',
  'live',
  'concert',
  'reprise',
  'remix',
  'cover',
  'reaction',
  '1 hour',
  'slowed',
  'reverb',
  'lofi',
  'lo fi',
  'sped up',
  'nightcore',
  '8d',
  'bass boosted',
  'karaoke',
  'mashup',
  'unplugged',
  'acoustic',
  'instrumental',
  'tribute',
  'parody',
  'teaser',
  'trailer',
  'official video',
  'music video',
  '4k video',
  'full video',
];

function rankSongSearchResults(videos, rawQuery) {
  const qLower = normalizeMatchText(rawQuery);
  const scored = videos
    .map((v, index) => {
      const titleLower = normalizeMatchText(v.title);
      const artistLower = normalizeMatchText(v.artist);
      const combined = `${titleLower} ${artistLower}`;
      let score = 0;

      if (artistLower.endsWith('topic') || artistLower.includes(' topic')) {
        score += 50;
      }
      if (/\b(full\s+audio|official\s+audio)\b/i.test(v.title || '')) {
        score += 35;
      }

      let hasNoise = false;
      for (const term of UNWANTED_SONG_VARIANTS) {
        if (combined.includes(term) && !qLower.includes(term)) {
          score -= 80;
          hasNoise = true;
        }
      }

      return { v, score, index, hasNoise };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const cleanOnly = scored.filter((item) => !item.hasNoise);
  const finalList = cleanOnly.length >= 5 ? cleanOnly : scored;
  return finalList.map((item) => item.v);
}

async function innerTubeSearch(q) {
  const songQuery = buildAudioSearchQuery(q);
  const [videoRes, playlistRes] = await Promise.all([
    innerTubePost(songQuery, 'EgIQAQ=='),
    innerTubePost(q, 'EgIQAw==').catch(() => ({})),
  ]);

  const rawVideos = [];
  for (const item of extractInnerTubeItems(videoRes)) {
    const v = item?.videoRenderer;
    const id = v?.videoId;
    const title =
      v?.title?.runs?.map((r) => r.text).join('') || v?.title?.simpleText || '';
    if (id && title) {
      rawVideos.push({
        id,
        title,
        artist:
          v?.ownerText?.runs?.[0]?.text ||
          v?.longBylineText?.runs?.[0]?.text ||
          'YouTube Music',
        views: 'YouTube Music',
        duration: v?.lengthText?.simpleText || '',
      });
      if (rawVideos.length >= 24) break;
    }
  }
  const videos = rankSongSearchResults(rawVideos, q);

  const albums = parseInnerTubePlaylists(
    extractInnerTubeItems(playlistRes),
    videos[0]?.id || '',
    10,
  );

  return { videos, albums };
}

async function searchPublicPlaylists(q, { offset = 0, limit = 6 } = {}) {
  try {
    const normalized = q.toLowerCase();
    const tokens = [
      ...new Set(
        normalized
          .split(/\s+/)
          .map((t) => t.trim())
          .filter((t) => t.length >= 2),
      ),
    ].slice(0, 6);

    const orFilters = [
      { name: { contains: q, mode: 'insensitive' } },
      { user: { name: { contains: q, mode: 'insensitive' } } },
      {
        tracks: {
          some: {
            OR: [
              { title: { contains: q, mode: 'insensitive' } },
              { artist: { contains: q, mode: 'insensitive' } },
            ],
          },
        },
      },
    ];

    for (const token of tokens) {
      orFilters.push(
        { name: { contains: token, mode: 'insensitive' } },
        { user: { name: { contains: token, mode: 'insensitive' } } },
        {
          tracks: {
            some: {
              OR: [
                { title: { contains: token, mode: 'insensitive' } },
                { artist: { contains: token, mode: 'insensitive' } },
              ],
            },
          },
        },
      );
    }

    const candidates = await prisma.userPlaylist.findMany({
      where: {
        isPublic: true,
        tracks: { some: {} },
        OR: orFilters,
      },
      include: {
        user: { select: { name: true } },
        tracks: { orderBy: { addedAt: 'asc' }, take: 50 },
      },
      take: 60,
    });

    const scored = candidates
      .map((pl) => {
        const nameLower = normalizeMatchText(pl.name);
        const ownerLower = normalizeMatchText(pl.user?.name);
        const normQuery = normalizeMatchText(q);
        const normTokens = normQuery.split(' ').filter((t) => t.length >= 2);
        let score = 0;
        let isNearSearch = false;

        if (normQuery && nameLower === normQuery) {
          score += 100;
          isNearSearch = true;
        } else if (normQuery && nameLower.startsWith(normQuery)) {
          score += 70;
          isNearSearch = true;
        } else if (normQuery && nameLower.includes(normQuery)) {
          score += 50;
          isNearSearch = true;
        }

        if (normQuery && ownerLower.includes(normQuery)) {
          score += 30;
          isNearSearch = true;
        }

        let nameTokenHits = 0;
        let ownerTokenHits = 0;
        for (const token of normTokens) {
          if (nameLower.includes(token)) {
            score += 15;
            nameTokenHits += 1;
          }
          if (ownerLower.includes(token)) {
            score += 8;
            ownerTokenHits += 1;
          }
        }
        const requiredTokenHits =
          normTokens.length <= 1 ? 1 : Math.ceil(normTokens.length * 0.6);
        if (
          normTokens.length > 0 &&
          (nameTokenHits >= requiredTokenHits ||
            ownerTokenHits >= requiredTokenHits)
        ) {
          isNearSearch = true;
        }

        let exactTrackHits = 0;
        let strongTrackHits = 0;
        for (const t of pl.tracks) {
          const hay = normalizeMatchText(`${t.title} ${t.artist}`);
          if (normQuery && hay.includes(normQuery)) {
            exactTrackHits += 1;
          } else if (normTokens.length >= 2) {
            const hits = normTokens.filter((tok) => hay.includes(tok)).length;
            if (hits >= requiredTokenHits) {
              strongTrackHits += 1;
            }
          }
        }
        score += Math.min(exactTrackHits * 18, 54);
        score += Math.min(strongTrackHits * 10, 30);

        if (exactTrackHits >= 1 && (normQuery.length >= 4 || exactTrackHits >= 2)) {
          isNearSearch = true;
        } else if (strongTrackHits >= 2) {
          isNearSearch = true;
        }

        return { pl, score, isNearSearch };
      })
      .filter((item) => item.isNearSearch && item.score >= 25)
      .sort(
        (a, b) =>
          b.score - a.score || b.pl.tracks.length - a.pl.tracks.length,
      );

    const sliced = scored.slice(offset, offset + limit);
    const hasMore = offset + sliced.length < scored.length;

    return {
      items: sliced.map(({ pl }) => ({
        id: pl.id,
        name: pl.name,
        ownerName: pl.user?.name || 'Youtify User',
        coverVideoId: pl.tracks[0]?.videoId || '',
        coverUrl: pl.tracks[0]?.artworkUrl || null,
        trackCount: pl.tracks.length,
        tracks: pl.tracks.map((t) => ({
          id: t.videoId,
          title: t.title,
          artist: t.artist,
          views: t.views,
          duration: t.duration,
          audioUrl: t.audioUrl,
          artworkUrl: t.artworkUrl,
        })),
      })),
      nextOffset: hasMore ? offset + sliced.length : null,
    };
  } catch (err) {
    console.error('public playlist search error:', err.message);
    return { items: [], nextOffset: null };
  }
}

async function ytGet(path, params) {
  if (!env.youtubeApiKey) {
    const err = new Error('YOUTUBE_API_KEY is not configured on the server.');
    err.status = 503;
    throw err;
  }
  const url = new URL(`${YT_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  url.searchParams.set('key', env.youtubeApiKey);

  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const msg = body?.error?.message || `YouTube API error (${response.status})`;
    const err = new Error(msg);
    err.status = response.status;
    throw err;
  }
  return body;
}

const suggestCache = new Map();
const SUGGEST_CACHE_TTL_MS = 10 * 60 * 1000;

youtubeRouter.get('/suggest', async (req, res) => {
  try {
    const q = String(req.query?.q || '').trim();
    if (q.length < 2 || q.length > 80 || /^https?:\/\//i.test(q)) {
      return res.json({ suggestions: [] });
    }
    const key = q.toLowerCase();
    const cached = suggestCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return res.json({ suggestions: cached.items });
    }

    const url =
      'https://suggestqueries.google.com/complete/search?' +
      new URLSearchParams({ client: 'firefox', ds: 'yt', q }).toString();
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      return res.json({ suggestions: [] });
    }
    const data = await response.json();
    const rawList = Array.isArray(data?.[1]) ? data[1] : [];
    const items = rawList
      .map((s) => String(s || '').trim())
      .filter((s) => s.length > 0)
      .slice(0, 8);

    if (suggestCache.size > 200) {
      const oldestKey = suggestCache.keys().next().value;
      if (oldestKey !== undefined) suggestCache.delete(oldestKey);
    }
    suggestCache.set(key, {
      items,
      expiresAt: Date.now() + SUGGEST_CACHE_TTL_MS,
    });
    return res.json({ suggestions: items });
  } catch {
    return res.json({ suggestions: [] });
  }
});

youtubeRouter.get('/search', async (req, res) => {
  try {
    const q = String(req.query?.q || '').trim();
    if (!q) {
      return res.json({ videos: [], albums: [], communityPlaylists: [] });
    }
    if (q.length > 120) {
      return res.status(400).json({ error: 'Search query is too long.' });
    }

    const cacheKey = q.toLowerCase();
    const cached = getCachedSearch(cacheKey);
    if (cached) {
      const community = await searchPublicPlaylists(q, { limit: 6 });
      return res.json({ ...cached, communityPlaylists: community.items });
    }

    const communityPromise = searchPublicPlaylists(q, { limit: 6 });
    const musicSongsPromise = fetchYouTubeMusicSongCandidates(q, 20);
    let result;
    try {
      const songQuery = buildAudioSearchQuery(q);
      const [musicSongs, playlistData] = await Promise.all([
        musicSongsPromise,
        ytGet('/search', {
          part: 'snippet',
          type: 'playlist',
          maxResults: 10,
          q,
        }).catch(() => ({ items: [] })),
      ]);

      let videos;
      if (musicSongs.length > 0) {
        videos = rankSongSearchResults(
          musicSongs.map((c) => ({
            id: c.id,
            title: c.ytTitle,
            artist: c.ytArtist,
            views: 'YouTube Music',
            duration: c.duration,
          })),
          q,
        );
      } else {
        const videoData = await ytGet('/search', {
          part: 'snippet',
          type: 'video',
          videoCategoryId: '10',
          videoEmbeddable: 'true',
          maxResults: 24,
          q: songQuery,
        });
        const rawVideos = [];
        for (const item of videoData.items || []) {
          const id = item?.id?.videoId;
          const snippet = item?.snippet;
          if (id && snippet) {
            rawVideos.push({
              id,
              title: snippet.title || '',
              artist: snippet.channelTitle || 'YouTube Music',
              views: 'YouTube Music',
            });
          }
        }
        videos = rankSongSearchResults(rawVideos, q);
      }

      const albums = [];
      for (const item of playlistData.items || []) {
        const playlistId = item?.id?.playlistId;
        const snippet = item?.snippet;
        const thumbUrl =
          snippet?.thumbnails?.high?.url || snippet?.thumbnails?.medium?.url || null;
        const vidMatch = thumbUrl?.match(/\/vi\/([A-Za-z0-9_-]{11})\//)?.[1];
        if (playlistId && snippet) {
          albums.push({
            playlistId,
            title: snippet.title || 'Playlist',
            artist: snippet.channelTitle || 'YouTube Music',
            coverVideoId: vidMatch || videos[0]?.id || '',
            ...(thumbUrl ? { coverUrl: thumbUrl } : {}),
          });
        }
      }

      result = { videos, albums };
    } catch (ytErr) {
      if (!isQuotaOrConfigError(ytErr)) {
        throw ytErr;
      }
      console.warn(
        'YouTube Data API unavailable/quota exceeded, falling back to InnerTube:',
        ytErr.message,
      );
      result = await innerTubeSearch(q);
    }

    setCachedSearch(cacheKey, result);
    const community = await communityPromise;
    return res.json({ ...result, communityPlaylists: community.items });
  } catch (err) {
    console.error('youtube search error:', err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
});

youtubeRouter.get('/search/playlists', async (req, res) => {
  try {
    const q = String(req.query?.q || '').trim();
    if (!q) {
      return res.json({
        communityPlaylists: [],
        albums: [],
        nextOffset: null,
        nextPageToken: null,
        hasMore: false,
      });
    }
    if (q.length > 120) {
      return res.status(400).json({ error: 'Search query is too long.' });
    }

    const limit = Math.min(Math.max(Number(req.query?.limit) || 20, 1), 20);
    const offsetParam = req.query?.offset;
    const hasOffsetParam = offsetParam !== undefined && offsetParam !== '';
    const offset = hasOffsetParam ? Math.max(Number(offsetParam) || 0, 0) : 0;
    const pageToken = String(req.query?.pageToken || '').trim() || undefined;

    let communityPlaylists = [];
    let nextOffset = null;
    if (!pageToken) {
      const community = await searchPublicPlaylists(q, { offset, limit });
      communityPlaylists = community.items;
      nextOffset = community.nextOffset;
    }

    let albums = [];
    let nextPageToken = null;
    const remainingForPage = Math.max(limit - communityPlaylists.length, 0);
    if (remainingForPage > 0) {
      try {
        const ytRes = await ytGet('/search', {
          part: 'snippet',
          type: 'playlist',
          maxResults: remainingForPage,
          pageToken,
          q,
        });
        for (const item of ytRes.items || []) {
          const playlistId = item?.id?.playlistId;
          const snippet = item?.snippet;
          const thumbUrl =
            snippet?.thumbnails?.high?.url ||
            snippet?.thumbnails?.medium?.url ||
            null;
          const vidMatch = thumbUrl?.match(/\/vi\/([A-Za-z0-9_-]{11})\//)?.[1];
          if (playlistId && snippet) {
            albums.push({
              playlistId,
              title: snippet.title || 'Playlist',
              artist: snippet.channelTitle || 'YouTube Music',
              coverVideoId: vidMatch || '',
              ...(thumbUrl ? { coverUrl: thumbUrl } : {}),
            });
          }
        }
        nextPageToken = ytRes.nextPageToken || null;
      } catch (ytErr) {
        if (!isQuotaOrConfigError(ytErr)) {
          throw ytErr;
        }
        const itData = pageToken
          ? await innerTubePost(q, 'EgIQAw==', pageToken)
          : await innerTubePost(q, 'EgIQAw==');
        albums = parseInnerTubePlaylists(
          extractInnerTubeItems(itData),
          '',
          remainingForPage,
        );
        nextPageToken = extractInnerTubeContinuation(itData);
      }
    }

    return res.json({
      communityPlaylists,
      albums,
      nextOffset,
      nextPageToken,
      hasMore: nextOffset !== null || nextPageToken !== null,
    });
  } catch (err) {
    console.error('youtube playlist search error:', err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
});

youtubeRouter.get('/playlist', async (req, res) => {
  try {
    const id = String(req.query?.id || '').trim();
    const pageToken = String(req.query?.pageToken || '').trim() || undefined;
    if (!id) {
      return res.status(400).json({ error: 'Playlist id is required.' });
    }

    const [metaData, itemsData] = await Promise.all([
      pageToken
        ? Promise.resolve(null)
        : ytGet('/playlists', { part: 'snippet', id }).catch(() => null),
      ytGet('/playlistItems', {
        part: 'snippet,contentDetails',
        playlistId: id,
        maxResults: 50,
        pageToken,
      }),
    ]);

    const metaSnippet = metaData?.items?.[0]?.snippet;
    const tracks = [];
    for (const item of itemsData.items || []) {
      const snippet = item?.snippet;
      const videoId = snippet?.resourceId?.videoId;
      const title = snippet?.title || '';
      if (
        videoId &&
        title &&
        title !== 'Deleted video' &&
        title !== 'Private video'
      ) {
        tracks.push({
          id: videoId,
          title,
          artist:
            snippet.videoOwnerChannelTitle ||
            snippet.channelTitle ||
            metaSnippet?.channelTitle ||
            'YouTube Music',
        });
      }
    }

    return res.json({
      title: metaSnippet?.title || null,
      artist: metaSnippet?.channelTitle || null,
      coverVideoId: tracks[0]?.id || null,
      tracks,
      nextPageToken: itemsData.nextPageToken || null,
    });
  } catch (err) {
    console.error('youtube playlist error:', err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
});

youtubeRouter.get('/availability/videos', async (req, res) => {
  try {
    const ids = String(req.query?.ids || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    if (ids.length === 0) return res.json({ unavailableIds: [] });

    const data = await ytGet('/videos', {
      part: 'status',
      id: ids.join(','),
    });
    const available = new Set();
    for (const item of data.items || []) {
      const st = item?.status || {};
      const ok =
        item?.id &&
        st.privacyStatus !== 'private' &&
        st.uploadStatus !== 'deleted' &&
        st.uploadStatus !== 'rejected' &&
        st.embeddable !== false;
      if (ok) available.add(item.id);
    }
    const unavailableIds = ids.filter((id) => !available.has(id));
    return res.json({ unavailableIds });
  } catch (err) {
    console.error('youtube video availability error:', err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
});

youtubeRouter.get('/availability/playlists', async (req, res) => {
  try {
    const ids = String(req.query?.ids || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    if (ids.length === 0) return res.json({ unavailableIds: [] });

    const data = await ytGet('/playlists', {
      part: 'status',
      id: ids.join(','),
    });
    const available = new Set();
    for (const item of data.items || []) {
      if (item?.id && item?.status?.privacyStatus !== 'private') {
        available.add(item.id);
      }
    }
    const unavailableIds = ids.filter((id) => !available.has(id));
    return res.json({ unavailableIds });
  } catch (err) {
    console.error('youtube playlist availability error:', err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
});

function extractSpotifyCollection(input) {
  const raw = String(input || '').trim();
  const urlMatch = raw.match(
    /open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album|artist)\/([A-Za-z0-9]+)/i,
  );
  if (urlMatch) {
    return { type: urlMatch[1].toLowerCase(), id: urlMatch[2] };
  }
  const uriMatch = raw.match(/spotify:(playlist|album|artist):([A-Za-z0-9]+)/i);
  if (uriMatch) {
    return { type: uriMatch[1].toLowerCase(), id: uriMatch[2] };
  }
  if (/^[A-Za-z0-9]{22}$/.test(raw)) {
    return { type: 'playlist', id: raw };
  }
  return null;
}

async function resolveSpotifyCollection(input) {
  const direct = extractSpotifyCollection(input);
  if (direct) return direct;
  const shortMatch = String(input || '').match(
    /https?:\/\/(?:spotify\.link|spotify\.app\.link|spoti\.fi)\/[^\s]+/i,
  );
  if (!shortMatch) return null;
  try {
    const res = await fetch(shortMatch[0], {
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const fromFinalUrl = extractSpotifyCollection(res.url);
    if (fromFinalUrl) return fromFinalUrl;
    const html = await res.text();
    const fromHtml = extractSpotifyCollection(html);
    if (fromHtml) return fromHtml;
  } catch {}
  return null;
}

function normalizeMatchText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSpotifyTitleForSearch(title) {
  return String(title || '')
    .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|with|from\s+["']?[^)\]]*["']?|remaster(?:ed)?(?:\s+\d{4})?)\s*[^)\]]*[\)\]]/gi, '')
    .replace(/\s*-\s*(?:remaster(?:ed)?(?:\s+\d{4})?|from\s+["']?.*|original\s+motion\s+picture\s+soundtrack|radio\s+edit|single\s+version)\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDurationSeconds(text) {
  const parts = String(text || '')
    .trim()
    .split(':')
    .map(Number);
  if (parts.some((n) => Number.isNaN(n)) || parts.length < 2 || parts.length > 3) {
    return null;
  }
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

function scoreYouTubeCandidate(
  spotifyTitle,
  spotifyArtist,
  durationMs,
  ytTitle,
  ytChannel,
  ytDurationText,
  { isMusicSong = false } = {},
) {
  const rawSTitle = normalizeMatchText(spotifyTitle);
  const sTitle = normalizeMatchText(cleanSpotifyTitleForSearch(spotifyTitle)) || rawSTitle;
  const sArtist = normalizeMatchText(spotifyArtist);
  const primaryArtist = normalizeMatchText(
    String(spotifyArtist || '').split(',')[0],
  );
  const yTitle = normalizeMatchText(ytTitle);
  const yCleanTitle = normalizeMatchText(cleanSpotifyTitleForSearch(ytTitle)) || yTitle;
  const yChannel = normalizeMatchText(ytChannel);
  const yCombined = `${yTitle} ${yChannel}`;

  let score = isMusicSong ? 45 : 0;
  let titleMatched = false;
  if (sTitle && (yTitle === sTitle || yCleanTitle === sTitle || (rawSTitle && yTitle === rawSTitle))) {
    score += 85;
    titleMatched = true;
  } else if (sTitle && (yTitle.includes(sTitle) || yCleanTitle.includes(sTitle))) {
    score += 55;
    titleMatched = true;
  }

  const titleTokens = sTitle.split(' ').filter((t) => t.length >= 2);
  let matchedTitleTokens = 0;
  for (const tok of titleTokens) {
    if (yTitle.includes(tok)) {
      score += 10;
      matchedTitleTokens += 1;
    }
  }
  if (titleTokens.length > 0 && matchedTitleTokens === 0 && !titleMatched) {
    score -= 60;
  } else if (titleTokens.length >= 2 && matchedTitleTokens < Math.ceil(titleTokens.length / 2)) {
    score -= 25;
  }

  if (primaryArtist && yChannel.includes(primaryArtist)) {
    score += 50;
  } else if (sArtist && yCombined.includes(sArtist)) {
    score += 38;
  } else if (primaryArtist && yCombined.includes(primaryArtist)) {
    score += 32;
  } else if (primaryArtist) {
    const artistTokens = primaryArtist.split(' ').filter((t) => t.length >= 2);
    let matchedArtistTokens = 0;
    for (const tok of artistTokens) {
      if (yCombined.includes(tok)) {
        score += 8;
        matchedArtistTokens += 1;
      }
    }
    if (artistTokens.length > 0 && matchedArtistTokens === 0) {
      score -= 35;
    }
  }

  if (durationMs > 0 && ytDurationText) {
    const ytSec = parseDurationSeconds(ytDurationText);
    if (ytSec !== null) {
      const diff = Math.abs(ytSec - Math.round(durationMs / 1000));
      if (diff <= 2) score += 55;
      else if (diff <= 5) score += 40;
      else if (diff <= 10) score += 20;
      else if (diff > 90) score -= 100;
      else if (diff > 30) score -= 45;
    }
  }

  if (yChannel.endsWith('topic') || yChannel.includes(' topic')) {
    score += 60;
  } else if (/\bofficial audio\b/i.test(ytTitle)) {
    score += 40;
  } else if (!isMusicSong && /\baudio\b/i.test(yTitle)) {
    score += 18;
  }

  for (const noisy of UNWANTED_SONG_VARIANTS) {
    if (yCombined.includes(noisy) && !rawSTitle.includes(noisy)) {
      score -= 90;
    }
  }
  return score;
}

async function fetchYouTubeMusicSongCandidates(query, maxResults = 12) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(
      'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: '1.20241127.01.00',
            },
          },
          query,
          // Filter specifically to YouTube Music "Songs" (studio audio tracks).
          params: 'EgWKAQIIAWoKEAoQAxAEEAkQBQ%3D%3D',
        }),
        signal: controller.signal,
      },
    );
    if (!res.ok) return [];
    const data = await res.json();
    const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs || [];
    const sections =
      tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    const candidates = [];
    for (const sec of sections) {
      const shelf = sec?.musicShelfRenderer;
      if (!shelf) continue;
      for (const item of shelf.contents || []) {
        const r = item?.musicResponsiveListItemRenderer;
        const id =
          r?.playlistItemData?.videoId ||
          r?.overlay?.musicItemThumbnailOverlayRenderer?.content
            ?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint
            ?.videoId;
        const cols = r?.flexColumns || [];
        const ytTitle =
          cols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs
            ?.map((x) => x.text)
            .join('')
            .trim() || '';
        const subtitle =
          cols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs
            ?.map((x) => x.text)
            .join('')
            .trim() || '';
        if (!id || !ytTitle) continue;
        const parts = subtitle
          .split('•')
          .map((p) => p.trim())
          .filter(Boolean);
        const lastPart = parts[parts.length - 1] || '';
        const duration = /^\d{1,2}:\d{2}(?::\d{2})?$/.test(lastPart)
          ? lastPart
          : '';
        const artistParts = duration ? parts.slice(0, -1) : parts;
        const ytArtist =
          (artistParts[0]?.toLowerCase() === 'song'
            ? artistParts[1]
            : artistParts[0]) || 'YouTube Music';
        candidates.push({
          id,
          ytTitle,
          ytArtist,
          duration,
          isMusicSong: true,
        });
        if (candidates.length >= maxResults) return candidates;
      }
    }
    return candidates;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchYouTubeCandidatesForTrack(query) {
  try {
    const data = await ytGet('/search', {
      part: 'snippet',
      type: 'video',
      videoCategoryId: '10',
      maxResults: 10,
      q: query,
    });
    return (data.items || [])
      .map((item) => ({
        id: item?.id?.videoId,
        ytTitle: item?.snippet?.title || '',
        ytArtist: item?.snippet?.channelTitle || 'YouTube Music',
        duration: '',
      }))
      .filter((c) => c.id && c.ytTitle);
  } catch (ytErr) {
    if (!isQuotaOrConfigError(ytErr)) {
      throw ytErr;
    }
    const data = await innerTubePost(query, 'EgIQAQ==');
    const items = extractInnerTubeItems(data);
    const candidates = [];
    for (let idx = 0; idx < items.length && candidates.length < 10; idx++) {
      const v = items[idx]?.videoRenderer;
      const id = v?.videoId;
      const ytTitle =
        v?.title?.runs?.map((r) => r.text).join('') || v?.title?.simpleText || '';
      if (!id || !ytTitle) continue;
      candidates.push({
        id,
        ytTitle,
        ytArtist:
          v?.ownerText?.runs?.[0]?.text ||
          v?.longBylineText?.runs?.[0]?.text ||
          'YouTube Music',
        duration: v?.lengthText?.simpleText || '',
      });
    }
    return candidates;
  }
}

async function findNearestYouTubeTrack({
  title,
  artist,
  durationMs,
  excludeIds,
}) {
  try {
    const cleanTitle = cleanSpotifyTitleForSearch(title) || title;
    const primaryArtist = String(artist || '').split(',')[0].trim();
    const musicQuery = primaryArtist
      ? `${cleanTitle} ${primaryArtist}`
      : cleanTitle;

    let candidates = await fetchYouTubeMusicSongCandidates(musicQuery.trim());
    let best = null;
    let bestScore = -Infinity;

    const evaluate = (list) => {
      for (const c of list) {
        if (excludeIds?.has(c.id)) continue;
        const score = scoreYouTubeCandidate(
          title,
          artist,
          durationMs,
          c.ytTitle,
          c.ytArtist,
          c.duration,
          { isMusicSong: c.isMusicSong === true },
        );
        if (score > bestScore) {
          bestScore = score;
          best = {
            id: c.id,
            title: c.ytTitle,
            artist: c.ytArtist,
            views: 'YouTube Music',
            duration: c.duration,
          };
        }
      }
    };

    evaluate(candidates);

    // Fall back to regular YouTube search only if YouTube Music Songs had no strong match.
    if (!best || bestScore < 60) {
      const ytQuery = primaryArtist
        ? `${cleanTitle} ${primaryArtist} official audio`
        : `${cleanTitle} official audio`;
      const ytCandidates = await fetchYouTubeCandidatesForTrack(ytQuery.trim());
      evaluate(ytCandidates);
    }

    if (best && !best.duration && durationMs) {
      const totalSec = Math.round(durationMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = String(totalSec % 60).padStart(2, '0');
      best.duration = `${mins}:${secs}`;
    }
    return best;
  } catch {
    return null;
  }
}

const SPOTIFY_PATHFINDER_URL =
  'https://api-partner.spotify.com/pathfinder/v2/query';
let spotifyPlaylistHash =
  '9d10e82a075b6d371a5a8161fc8b1b802ca55971d52bb79d127a0251a432c57e';

async function refreshSpotifyPlaylistHash(playlistId) {
  try {
    const html = await fetch(`https://open.spotify.com/playlist/${playlistId}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(10000),
    }).then((r) => r.text());
    const scriptUrls = [
      ...html.matchAll(
        /https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[^"']+\.js/g,
      ),
    ].map((m) => m[0]);
    for (const scriptUrl of scriptUrls) {
      const js = await fetch(scriptUrl, {
        signal: AbortSignal.timeout(10000),
      }).then((r) => r.text());
      const hashMatch = js.match(
        /"fetchPlaylistContents","query","([a-f0-9]{64})"/,
      );
      if (hashMatch?.[1]) {
        spotifyPlaylistHash = hashMatch[1];
        return spotifyPlaylistHash;
      }
    }
  } catch {}
  return spotifyPlaylistHash;
}

async function fetchSpotifyRemainingTracks(
  playlistId,
  sessionToken,
  spotifyTracks,
) {
  if (!sessionToken || spotifyTracks.length < 100) return;
  let offset = spotifyTracks.length;
  let refreshedHash = false;

  while (spotifyTracks.length < 5000) {
    try {
      const res = await fetch(SPOTIFY_PATHFINDER_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0',
        },
        body: JSON.stringify({
          variables: {
            uri: `spotify:playlist:${playlistId}`,
            offset,
            limit: 100,
            enableWatchFeedEntrypoint: false,
          },
          operationName: 'fetchPlaylistContents',
          extensions: {
            persistedQuery: {
              version: 1,
              sha256Hash: spotifyPlaylistHash,
            },
          },
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (res.status === 412 && !refreshedHash) {
        refreshedHash = true;
        await refreshSpotifyPlaylistHash(playlistId);
        continue;
      }
      if (!res.ok) break;

      const data = await res.json();
      const content = data?.data?.playlistV2?.content;
      const items = Array.isArray(content?.items) ? content.items : [];
      if (items.length === 0) break;

      for (const item of items) {
        const trackData = item?.itemV2?.data;
        const title = String(trackData?.name || '').trim();
        if (!title) continue;
        const artistItems =
          trackData?.artists?.items ||
          trackData?.albumOfTrack?.artists?.items ||
          [];
        const artist = artistItems
          .map((a) => a?.profile?.name)
          .filter(Boolean)
          .join(', ');
        spotifyTracks.push({
          title,
          artist,
          durationMs: Number(trackData?.trackDuration?.totalMilliseconds) || 0,
        });
        if (spotifyTracks.length >= 5000) break;
      }

      offset += items.length;
      const totalCount = Number(content?.totalCount) || 0;
      if (totalCount > 0 && offset >= totalCount) break;
    } catch {
      break;
    }
  }
}

async function fetchSpotifyEmbedData(rawUrl) {
  const collection = await resolveSpotifyCollection(rawUrl);
  if (!collection) {
    const err = new Error(
      'Please enter a valid public Spotify playlist, album, or artist URL.',
    );
    err.status = 400;
    throw err;
  }

  const response = await fetch(
    `https://open.spotify.com/embed/${collection.type}/${collection.id}`,
    {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok) {
    const err = new Error(
      `Could not fetch Spotify ${collection.type}. Make sure it is public.`,
    );
    err.status = 404;
    throw err;
  }

  const html = await response.text();
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s);
  if (!match) {
    const err = new Error(
      `Could not read Spotify ${collection.type} data. Make sure it is public.`,
    );
    err.status = 404;
    throw err;
  }

  const parsed = JSON.parse(match[1]);
  const entity = parsed?.props?.pageProps?.state?.data?.entity;
  const rawTracks = Array.isArray(entity?.trackList) ? entity.trackList : [];
  if (rawTracks.length === 0) {
    const err = new Error(`No tracks found in this Spotify ${collection.type}.`);
    err.status = 404;
    throw err;
  }

  const coverUrl =
    entity?.coverArt?.sources?.[0]?.url ||
    entity?.images?.[0]?.url ||
    null;

  return {
    collectionType: collection.type,
    playlistId: collection.id,
    parsed,
    entity,
    rawTracks,
    coverUrl,
  };
}

youtubeRouter.post('/spotify-preview', async (req, res) => {
  try {
    const { playlistId, entity, rawTracks, coverUrl } =
      await fetchSpotifyEmbedData(req.body?.url);
    return res.json({
      playlistId,
      name: String(entity?.name || 'Spotify Playlist').trim(),
      ownerName: String(entity?.subtitle || '').trim(),
      coverUrl,
      trackCount: rawTracks.length,
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      error: err.message || 'Could not load Spotify playlist info.',
    });
  }
});

youtubeRouter.post('/import-spotify', async (req, res) => {
  try {
    const { collectionType, playlistId, parsed, entity, rawTracks } =
      await fetchSpotifyEmbedData(req.body?.url);

    const spotifyTracks = rawTracks
      .map((t) => ({
        title: String(t?.title || '').trim(),
        artist: String(t?.subtitle || '').trim(),
        durationMs: Number(t?.duration) || 0,
      }))
      .filter((t) => t.title.length > 0);

    const sessionToken =
      parsed?.props?.pageProps?.state?.settings?.session?.accessToken;
    if (collectionType === 'playlist') {
      await fetchSpotifyRemainingTracks(
        playlistId,
        sessionToken,
        spotifyTracks,
      );
    }

    if (spotifyTracks.length > 5000) {
      spotifyTracks.length = 5000;
    }

    const playlistName = String(
      entity?.name || 'Imported Spotify Playlist',
    ).trim();
    const shouldStream = req.body?.stream === true;
    const sendLine = (obj) => {
      if (shouldStream && !res.writableEnded) {
        res.write(`${JSON.stringify(obj)}\n`);
      }
    };

    if (shouldStream) {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Accel-Buffering', 'no');
      sendLine({
        type: 'meta',
        name: playlistName,
        total: spotifyTracks.length,
      });
    }

    const matched = [];
    const seenIds = new Set();
    const batchSize = 5;
    for (let i = 0; i < spotifyTracks.length; i += batchSize) {
      const batch = spotifyTracks.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (spTrack) => {
          const ytTrack = await findNearestYouTubeTrack({
            ...spTrack,
            excludeIds: seenIds,
          });
          return { spTrack, ytTrack };
        }),
      );
      for (let j = 0; j < results.length; j++) {
        const { spTrack, ytTrack } = results[j];
        if (ytTrack && !seenIds.has(ytTrack.id)) {
          seenIds.add(ytTrack.id);
          matched.push(ytTrack);
        }
        sendLine({
          type: 'progress',
          current: Math.min(i + j + 1, spotifyTracks.length),
          total: spotifyTracks.length,
          songTitle: spTrack.title,
        });
      }
    }

    const payload = {
      name: playlistName,
      totalSpotifyTracks: spotifyTracks.length,
      matchedCount: matched.length,
      tracks: matched,
    };
    if (shouldStream) {
      sendLine({ type: 'done', ...payload });
      return res.end();
    }
    return res.json(payload);
  } catch (err) {
    console.error('spotify import error:', err.message);
    if (req.body?.stream === true && res.headersSent) {
      res.write(
        `${JSON.stringify({ type: 'error', error: 'Failed to import Spotify playlist.' })}\n`,
      );
      return res.end();
    }
    return res.status(500).json({ error: 'Failed to import Spotify playlist.' });
  }
});
