import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';

export const playlistsRouter = Router();

playlistsRouter.use(requireAuth);

function serializePlaylist(pl) {
  return {
    id: pl.id,
    name: pl.name,
    isPublic: pl.isPublic,
    createdAt: pl.createdAt,
    tracks: (pl.tracks || []).map((t) => ({
      id: t.videoId,
      title: t.title,
      artist: t.artist,
      views: t.views,
      duration: t.duration,
      audioUrl: t.audioUrl,
      artworkUrl: t.artworkUrl,
    })),
  };
}

playlistsRouter.get('/', async (req, res) => {
  try {
    const playlists = await prisma.userPlaylist.findMany({
      where: { userId: req.auth.userId },
      orderBy: { createdAt: 'desc' },
      include: {
        tracks: { orderBy: { addedAt: 'asc' } },
      },
    });
    return res.json({ playlists: playlists.map(serializePlaylist) });
  } catch (err) {
    console.error('get playlists error:', err);
    return res.status(500).json({ error: 'Could not load playlists.' });
  }
});

function normalizeBatchTracks(rawTracks, max = 50) {
  const list = Array.isArray(rawTracks) ? rawTracks : [];
  const seenIds = new Set();
  const validTracks = [];
  const baseTime = Date.now();
  for (const item of list.slice(0, max)) {
    const videoId = String(item?.id || '').trim();
    const title = String(item?.title || '').trim();
    if (!videoId || !title || seenIds.has(videoId)) continue;
    seenIds.add(videoId);
    validTracks.push({
      videoId,
      title,
      artist: String(item?.artist || 'Youtify Audio').trim() || 'Youtify Audio',
      views: String(item?.views || 'Youtify Audio').trim() || 'Youtify Audio',
      duration: String(item?.duration || '').trim(),
      audioUrl: item?.audioUrl ? String(item.audioUrl) : null,
      artworkUrl: item?.artworkUrl ? String(item.artworkUrl) : null,
      addedAt: new Date(baseTime + validTracks.length),
    });
  }
  return validTracks;
}

playlistsRouter.post('/', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const isPublic = req.body?.isPublic === true;
    if (!name || name.length > 80) {
      return res
        .status(400)
        .json({ error: 'Playlist name must be 1 to 80 characters.' });
    }

    const validTracks = normalizeBatchTracks(req.body?.tracks, 50);

    const created = await prisma.userPlaylist.create({
      data: {
        userId: req.auth.userId,
        name,
        isPublic,
        ...(validTracks.length > 0
          ? { tracks: { create: validTracks } }
          : {}),
      },
      include: { tracks: { orderBy: { addedAt: 'asc' } } },
    });
    return res.status(201).json({ playlist: serializePlaylist(created) });
  } catch (err) {
    console.error('create playlist error:', err);
    return res.status(500).json({ error: 'Could not create playlist.' });
  }
});

playlistsRouter.patch('/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const existing = await prisma.userPlaylist.findFirst({
      where: { id, userId: req.auth.userId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Playlist not found.' });
    }

    const data = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name || '').trim();
      if (!name || name.length > 80) {
        return res
          .status(400)
          .json({ error: 'Playlist name must be 1 to 80 characters.' });
      }
      data.name = name;
    }
    if (typeof req.body?.isPublic === 'boolean') {
      data.isPublic = req.body.isPublic;
    }

    const updated = await prisma.userPlaylist.update({
      where: { id },
      data,
      include: { tracks: { orderBy: { addedAt: 'asc' } } },
    });
    return res.json({ playlist: serializePlaylist(updated) });
  } catch (err) {
    console.error('update playlist error:', err);
    return res.status(500).json({ error: 'Could not update playlist.' });
  }
});

playlistsRouter.delete('/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    await prisma.userPlaylist.deleteMany({
      where: { id, userId: req.auth.userId },
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('delete playlist error:', err);
    return res.status(500).json({ error: 'Could not delete playlist.' });
  }
});

playlistsRouter.post('/:id/tracks/batch', async (req, res) => {
  try {
    const playlistId = String(req.params.id || '').trim();
    const playlist = await prisma.userPlaylist.findFirst({
      where: { id: playlistId, userId: req.auth.userId },
    });
    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found.' });
    }

    const validTracks = normalizeBatchTracks(req.body?.tracks, 50);
    if (validTracks.length > 0) {
      await prisma.userPlaylistTrack.createMany({
        data: validTracks.map((t) => ({ ...t, playlistId })),
        skipDuplicates: true,
      });
    }

    const updated = await prisma.userPlaylist.findUnique({
      where: { id: playlistId },
      include: { tracks: { orderBy: { addedAt: 'asc' } } },
    });
    return res.json({ playlist: serializePlaylist(updated) });
  } catch (err) {
    console.error('batch add playlist tracks error:', err);
    return res.status(500).json({ error: 'Could not add tracks to playlist.' });
  }
});

playlistsRouter.post('/:id/tracks', async (req, res) => {
  try {
    const playlistId = String(req.params.id || '').trim();
    const playlist = await prisma.userPlaylist.findFirst({
      where: { id: playlistId, userId: req.auth.userId },
    });
    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found.' });
    }

    const videoId = String(req.body?.id || '').trim();
    const title = String(req.body?.title || '').trim();
    const artist = String(req.body?.artist || 'Youtify Audio').trim();
    const views = String(req.body?.views || 'Youtify Audio').trim();
    const duration = String(req.body?.duration || '').trim();
    const audioUrl = req.body?.audioUrl ? String(req.body.audioUrl).trim() : null;
    const artworkUrl = req.body?.artworkUrl
      ? String(req.body.artworkUrl).trim()
      : null;

    if (!videoId || !title) {
      return res.status(400).json({ error: 'Video id and title are required.' });
    }

    await prisma.userPlaylistTrack.upsert({
      where: { playlistId_videoId: { playlistId, videoId } },
      update: { title, artist, views, duration, audioUrl, artworkUrl },
      create: {
        playlistId,
        videoId,
        title,
        artist: artist || 'Youtify Audio',
        views,
        duration,
        audioUrl,
        artworkUrl,
      },
    });
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('add playlist track error:', err);
    return res.status(500).json({ error: 'Could not add song to playlist.' });
  }
});

playlistsRouter.delete('/:id/tracks/:videoId', async (req, res) => {
  try {
    const playlistId = String(req.params.id || '').trim();
    const videoId = String(req.params.videoId || '').trim();
    const playlist = await prisma.userPlaylist.findFirst({
      where: { id: playlistId, userId: req.auth.userId },
    });
    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found.' });
    }

    await prisma.userPlaylistTrack.deleteMany({
      where: { playlistId, videoId },
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('remove playlist track error:', err);
    return res.status(500).json({ error: 'Could not remove song.' });
  }
});
