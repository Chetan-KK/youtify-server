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
        tracks: { orderBy: { addedAt: 'desc' } },
      },
    });
    return res.json({ playlists: playlists.map(serializePlaylist) });
  } catch (err) {
    console.error('get playlists error:', err);
    return res.status(500).json({ error: 'Could not load playlists.' });
  }
});

playlistsRouter.post('/', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const isPublic = req.body?.isPublic !== false;
    if (!name || name.length > 80) {
      return res
        .status(400)
        .json({ error: 'Playlist name must be 1 to 80 characters.' });
    }

    const created = await prisma.userPlaylist.create({
      data: {
        userId: req.auth.userId,
        name,
        isPublic,
      },
      include: { tracks: true },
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
      include: { tracks: { orderBy: { addedAt: 'desc' } } },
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
