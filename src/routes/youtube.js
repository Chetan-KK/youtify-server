import { Router } from 'express';
import { env } from '../config/env.js';

export const youtubeRouter = Router();

const YT_BASE = 'https://www.googleapis.com/youtube/v3';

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
      return res.json({ videos: [], albums: [] });
    }
    if (q.length > 120) {
      return res.status(400).json({ error: 'Search query is too long.' });
    }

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

    return res.json({ videos, albums });
  } catch (err) {
    console.error('youtube search error:', err.message);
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
