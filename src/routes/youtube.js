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

async function innerTubeSearch(q) {
  const [videoRes, playlistRes] = await Promise.all([
    innerTubePost(q, 'EgIQAQ=='),
    innerTubePost(q, 'EgIQAw==').catch(() => ({})),
  ]);

  const videos = [];
  for (const item of extractInnerTubeItems(videoRes)) {
    const v = item?.videoRenderer;
    const id = v?.videoId;
    const title =
      v?.title?.runs?.map((r) => r.text).join('') || v?.title?.simpleText || '';
    if (id && title) {
      videos.push({
        id,
        title,
        artist:
          v?.ownerText?.runs?.[0]?.text ||
          v?.longBylineText?.runs?.[0]?.text ||
          'YouTube Music',
        views: 'YouTube Music',
      });
      if (videos.length >= 24) break;
    }
  }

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
        tracks: { orderBy: { addedAt: 'desc' }, take: 50 },
      },
      take: 60,
    });

    const scored = candidates
      .map((pl) => {
        const nameLower = (pl.name || '').toLowerCase();
        const ownerLower = (pl.user?.name || '').toLowerCase();
        let score = 0;

        if (nameLower === normalized) score += 100;
        else if (nameLower.startsWith(normalized)) score += 60;
        else if (nameLower.includes(normalized)) score += 40;

        if (ownerLower.includes(normalized)) score += 20;

        for (const token of tokens) {
          if (nameLower.includes(token)) score += 15;
          if (ownerLower.includes(token)) score += 8;
        }

        let exactTrackHits = 0;
        let tokenTrackHits = 0;
        for (const t of pl.tracks) {
          const hay = `${t.title} ${t.artist}`.toLowerCase();
          if (hay.includes(normalized)) {
            exactTrackHits += 1;
          } else if (tokens.some((tok) => hay.includes(tok))) {
            tokenTrackHits += 1;
          }
        }
        score += Math.min(exactTrackHits * 12, 36);
        score += Math.min(tokenTrackHits * 5, 20);

        return { pl, score };
      })
      .filter((item) => item.score > 0)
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
    let result;
    try {
      const [videoData, playlistData] = await Promise.all([
        ytGet('/search', {
          part: 'snippet',
          type: 'video',
          videoCategoryId: '10',
          videoEmbeddable: 'true',
          maxResults: 24,
          q,
        }),
        ytGet('/search', {
          part: 'snippet',
          type: 'playlist',
          maxResults: 10,
          q,
        }).catch(() => ({ items: [] })),
      ]);

      const videos = [];
      for (const item of videoData.items || []) {
        const id = item?.id?.videoId;
        const snippet = item?.snippet;
        if (id && snippet) {
          videos.push({
            id,
            title: snippet.title || '',
            artist: snippet.channelTitle || 'YouTube Music',
            views: 'YouTube Music',
          });
        }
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
