import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';

export const favoritesRouter = Router();

favoritesRouter.use(requireAuth);

favoritesRouter.get('/', async (req, res) => {
  try {
    const favorites = await prisma.favorite.findMany({
      where: { userId: req.auth.userId },
      orderBy: { createdAt: 'desc' },
    });
    return res.json({
      favorites: favorites.map((item) => ({
        id: item.videoId,
        title: item.title,
        artist: item.artist,
        views: item.views,
        duration: item.duration,
        audioUrl: item.audioUrl,
        artworkUrl: item.artworkUrl,
      })),
    });
  } catch (err) {
    console.error('get favorites error:', err);
    return res.status(500).json({ error: 'Could not load favorites.' });
  }
});

favoritesRouter.post('/', async (req, res) => {
  try {
    const videoId = String(req.body?.id || '').trim();
    const title = String(req.body?.title || '').trim();
    const artist = String(req.body?.artist || '').trim();
    const views = String(req.body?.views || 'Youtify Audio').trim();
    const duration = String(req.body?.duration || '').trim();
    const audioUrl = req.body?.audioUrl ? String(req.body.audioUrl).trim() : null;
    const artworkUrl = req.body?.artworkUrl
        ? String(req.body.artworkUrl).trim()
        : null;

    if (!videoId || !title) {
      return res.status(400).json({ error: 'Video id and title are required.' });
    }

    const favorite = await prisma.favorite.upsert({
      where: {
        userId_videoId: { userId: req.auth.userId, videoId },
      },
      update: { title, artist, views, duration, audioUrl, artworkUrl },
      create: {
        userId: req.auth.userId,
        videoId,
        title,
        artist: artist || 'Youtify Audio',
        views,
        duration,
        audioUrl,
        artworkUrl,
      },
    });

    return res.status(201).json({
      favorite: {
        id: favorite.videoId,
        title: favorite.title,
        artist: favorite.artist,
        views: favorite.views,
        duration: favorite.duration,
        audioUrl: favorite.audioUrl,
        artworkUrl: favorite.artworkUrl,
      },
    });
  } catch (err) {
    console.error('add favorite error:', err);
    return res.status(500).json({ error: 'Could not save favorite.' });
  }
});

favoritesRouter.delete('/:videoId', async (req, res) => {
  try {
    const videoId = String(req.params.videoId || '').trim();
    if (!videoId) {
      return res.status(400).json({ error: 'Video id is required.' });
    }

    await prisma.favorite.deleteMany({
      where: { userId: req.auth.userId, videoId },
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('delete favorite error:', err);
    return res.status(500).json({ error: 'Could not remove favorite.' });
  }
});

favoritesRouter.get('/playlists', async (req, res) => {
  try {
    const playlists = await prisma.likedPlaylist.findMany({
      where: { userId: req.auth.userId },
      orderBy: { createdAt: 'desc' },
    });
    return res.json({
      playlists: playlists.map((item) => ({
        playlistId: item.playlistId,
        title: item.title,
        artist: item.artist,
        coverVideoId: item.coverVideoId,
        coverUrl: item.coverUrl,
      })),
    });
  } catch (err) {
    console.error('get liked playlists error:', err);
    return res.status(500).json({ error: 'Could not load liked playlists.' });
  }
});

favoritesRouter.post('/playlists', async (req, res) => {
  try {
    const playlistId = String(req.body?.playlistId || '').trim();
    const title = String(req.body?.title || '').trim();
    const artist = String(req.body?.artist || 'YouTube Music').trim();
    const coverVideoId = String(req.body?.coverVideoId || '').trim();
    const coverUrl = req.body?.coverUrl ? String(req.body.coverUrl).trim() : null;

    if (!playlistId || !title) {
      return res
        .status(400)
        .json({ error: 'Playlist id and title are required.' });
    }

    const saved = await prisma.likedPlaylist.upsert({
      where: {
        userId_playlistId: { userId: req.auth.userId, playlistId },
      },
      update: { title, artist, coverVideoId, coverUrl },
      create: {
        userId: req.auth.userId,
        playlistId,
        title,
        artist: artist || 'YouTube Music',
        coverVideoId,
        coverUrl,
      },
    });

    return res.status(201).json({
      playlist: {
        playlistId: saved.playlistId,
        title: saved.title,
        artist: saved.artist,
        coverVideoId: saved.coverVideoId,
        coverUrl: saved.coverUrl,
      },
    });
  } catch (err) {
    console.error('add liked playlist error:', err);
    return res.status(500).json({ error: 'Could not save liked playlist.' });
  }
});

favoritesRouter.delete('/playlists/:playlistId', async (req, res) => {
  try {
    const playlistId = String(req.params.playlistId || '').trim();
    if (!playlistId) {
      return res.status(400).json({ error: 'Playlist id is required.' });
    }

    await prisma.likedPlaylist.deleteMany({
      where: { userId: req.auth.userId, playlistId },
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('delete liked playlist error:', err);
    return res.status(500).json({ error: 'Could not remove liked playlist.' });
  }
});
