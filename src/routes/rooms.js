import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import { prisma } from '../lib/prisma.js';
import { isFcmConfigured, sendFcmNotification } from '../lib/fcm.js';
import { verifyToken } from '../lib/security.js';

export const roomsRouter = Router();

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 7;
const MAX_MEMBERS = 4;
const MAX_QUEUE_TRACKS = 100;
const ROOM_IDLE_TTL_MS = 4 * 60 * 60 * 1000;
const SEEK_THROTTLE_MS = 200;

const rooms = new Map();

const roomCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many rooms created. Please try again later.' },
});

const roomMutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many room updates. Slow down a bit.' },
});

const roomJoinLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many join attempts. Please wait a moment.' },
});

function generateRoomCode() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').slice(0, ROOM_CODE_LENGTH).toUpperCase();
}

function sanitizeTrack(raw) {
  const id = String(raw?.id || '').trim();
  const title = String(raw?.title || '').trim();
  if (!id || !title) return null;
  return {
    id,
    title: title.slice(0, 160),
    artist: String(raw?.artist || 'YouTube Music').trim().slice(0, 120) || 'YouTube Music',
    views: String(raw?.views || 'YouTube Music').trim().slice(0, 80) || 'YouTube Music',
    duration: String(raw?.duration || '').trim().slice(0, 20),
    ...(raw?.audioUrl ? { audioUrl: String(raw.audioUrl) } : {}),
    ...(raw?.artworkUrl ? { artworkUrl: String(raw.artworkUrl) } : {}),
  };
}

function serializeRoom(room) {
  return {
    code: room.code,
    title: room.title,
    ownerId: room.ownerId,
    ownerName: room.ownerName,
    queue: room.queue,
    currentIndex: room.currentIndex,
    isPlaying: room.isPlaying,
    positionMs: room.positionMs,
    updatedAt: room.updatedAt,
    maxMembers: MAX_MEMBERS,
    members: [...room.members.values()].map((m) => ({
      id: m.id,
      name: m.name,
      avatarUrl: m.avatarUrl ?? null,
      isOwner: m.id === room.ownerId,
    })),
  };
}

function broadcastRoom(room, eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const clientRes of room.clients) {
    if (!clientRes.writableEnded) {
      clientRes.write(frame);
    }
  }
}

function cleanupStaleRooms() {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.lastActivityAt > ROOM_IDLE_TTL_MS) {
      broadcastRoom(room, 'ended', { reason: 'Room expired due to inactivity.' });
      for (const clientRes of room.clients) {
        if (!clientRes.writableEnded) clientRes.end();
      }
      rooms.delete(code);
    }
  }
}

setInterval(cleanupStaleRooms, 5 * 60 * 1000).unref();

function getOptionalUser(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    return verifyToken(header.slice(7));
  } catch {
    return null;
  }
}

roomsRouter.post('/', requireAuth, roomCreateLimiter, async (req, res) => {
  const rawTracks = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
  const queue = [];
  const seen = new Set();
  for (const item of rawTracks.slice(0, MAX_QUEUE_TRACKS)) {
    const clean = sanitizeTrack(item);
    if (clean && !seen.has(clean.id)) {
      seen.add(clean.id);
      queue.push(clean);
    }
  }
  if (queue.length === 0) {
    return res.status(400).json({ error: 'At least one song is required to start a room.' });
  }

  const title =
    String(req.body?.title || queue[0].title || 'Listening Room')
      .trim()
      .slice(0, 80) || 'Listening Room';
  const initialIndex = Math.min(
    Math.max(Number(req.body?.initialIndex) || 0, 0),
    queue.length - 1,
  );
  const now = Date.now();
  const code = generateRoomCode();

  const ownerName =
    String(req.auth.name || req.body?.ownerName || 'Host')
      .trim()
      .slice(0, 40) || 'Host';

  let ownerAvatarUrl =
    typeof req.body?.ownerAvatarUrl === 'string' &&
    req.body.ownerAvatarUrl.trim()
      ? req.body.ownerAvatarUrl.trim()
      : null;
  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: req.auth.userId },
      select: { avatarUrl: true },
    });
    if (dbUser) ownerAvatarUrl = dbUser.avatarUrl ?? null;
  } catch {}

  const room = {
    code,
    title,
    ownerId: req.auth.userId,
    ownerName,
    queue,
    currentIndex: initialIndex,
    isPlaying: true,
    positionMs: Math.max(Number(req.body?.positionMs) || 0, 0),
    updatedAt: now,
    lastActivityAt: now,
    lastSeekAt: 0,
    members: new Map([
      [
        req.auth.userId,
        { id: req.auth.userId, name: ownerName, avatarUrl: ownerAvatarUrl },
      ],
    ]),
    clients: new Set(),
  };

  rooms.set(code, room);
  return res.status(201).json({ room: serializeRoom(room) });
});

roomsRouter.get('/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found or has ended.' });
  }
  return res.json({ room: serializeRoom(room) });
});

roomsRouter.post('/:code/join', roomJoinLimiter, async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found or has ended.' });
  }

  const authUser = getOptionalUser(req);
  const memberId =
    authUser?.userId ||
    String(req.body?.clientId || '').trim().slice(0, 48) ||
    `guest_${crypto.randomBytes(6).toString('hex')}`;
  const memberName =
    String(authUser?.name || req.body?.name || 'Listener')
      .trim()
      .slice(0, 40) || 'Listener';

  if (!room.members.has(memberId) && room.members.size >= MAX_MEMBERS) {
    return res
      .status(409)
      .json({ error: `Room is full (max ${MAX_MEMBERS} users).` });
  }

  let memberAvatarUrl =
    typeof req.body?.avatarUrl === 'string' && req.body.avatarUrl.trim()
      ? req.body.avatarUrl.trim()
      : null;
  if (authUser?.userId) {
    try {
      const dbUser = await prisma.user.findUnique({
        where: { id: authUser.userId },
        select: { avatarUrl: true },
      });
      if (dbUser) memberAvatarUrl = dbUser.avatarUrl ?? null;
    } catch {}
  }

  room.members.set(memberId, {
    id: memberId,
    name: memberName,
    avatarUrl: memberAvatarUrl,
  });
  room.lastActivityAt = Date.now();
  broadcastRoom(room, 'state', serializeRoom(room));
  return res.json({ memberId, room: serializeRoom(room) });
});

roomsRouter.post('/:code/invite', requireAuth, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found or has ended.' });
    }
    const friendId = String(req.body?.friendId || '').trim();
    if (!friendId) {
      return res.status(400).json({ error: 'Friend ID is required.' });
    }
    if (!isFcmConfigured()) {
      return res.status(503).json({
        error: 'Push notifications are not configured on the server yet.',
      });
    }

    const userId = req.auth.userId;
    const friendship = await prisma.friendship.findFirst({
      where: {
        status: 'accepted',
        OR: [
          { requesterId: userId, addresseeId: friendId },
          { requesterId: friendId, addresseeId: userId },
        ],
      },
    });
    if (!friendship) {
      return res.status(403).json({ error: 'You can only invite friends.' });
    }

    const [sender, friend] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { name: true },
      }),
      prisma.user.findUnique({
        where: { id: friendId },
        select: { id: true, name: true, fcmToken: true },
      }),
    ]);

    if (!friend) {
      return res.status(404).json({ error: 'Friend not found.' });
    }
    if (!friend.fcmToken) {
      return res.status(400).json({
        error: `${friend.name} has not enabled notifications yet.`,
      });
    }

    const senderName = sender?.name || room.ownerName || 'A friend';
    const result = await sendFcmNotification({
      token: friend.fcmToken,
      title: `${senderName} invited you to a Room`,
      body: `Tap to join "${room.title}" (${room.code})`,
      data: {
        type: 'room_invite',
        roomCode: room.code,
        senderName,
        roomTitle: room.title,
      },
    });

    if (!result.ok) {
      if (result.unregistered) {
        await prisma.user.update({
          where: { id: friend.id },
          data: { fcmToken: null },
        });
        return res.status(400).json({
          error: `${friend.name}'s notification token expired. Ask them to reopen the app.`,
        });
      }
      return res.status(502).json({
        error: result.error || 'Could not send invite notification.',
      });
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('room invite error:', err);
    return res.status(500).json({ error: 'Could not send room invite.' });
  }
});

roomsRouter.post('/:code/leave', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.json({ ok: true });

  const authUser = getOptionalUser(req);
  const memberId =
    authUser?.userId || String(req.body?.memberId || '').trim();
  if (memberId && memberId !== room.ownerId) {
    room.members.delete(memberId);
    broadcastRoom(room, 'state', serializeRoom(room));
  }
  return res.json({ ok: true });
});

roomsRouter.get('/:code/events', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found or has ended.' });
  }

  const memberId = String(req.query?.memberId || '').trim();
  if (
    !memberId ||
    (!room.members.has(memberId) && room.members.size >= MAX_MEMBERS)
  ) {
    return res
      .status(409)
      .json({ error: `Room is full (max ${MAX_MEMBERS} users).` });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  room.clients.add(res);
  res.write(`event: state\ndata: ${JSON.stringify(serializeRoom(room))}\n\n`);

  const ping = setInterval(() => {
    if (!res.writableEnded) {
      res.write(':ping\n\n');
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(ping);
    room.clients.delete(res);
    if (memberId && memberId !== room.ownerId) {
      room.members.delete(memberId);
      broadcastRoom(room, 'state', serializeRoom(room));
    }
  });
});

roomsRouter.post('/:code/state', requireAuth, roomMutationLimiter, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found.' });
  }
  if (room.ownerId !== req.auth.userId) {
    return res.status(403).json({ error: 'Only the room owner can control playback.' });
  }

  const now = Date.now();
  const isSeekOnly =
    req.body?.forceSeek === true &&
    req.body?.currentIndex === undefined &&
    req.body?.isPlaying === undefined;
  if (isSeekOnly && now - room.lastSeekAt < SEEK_THROTTLE_MS) {
    return res.status(429).json({ error: 'Seek throttled.' });
  }

  if (typeof req.body?.title === 'string' && req.body.title.trim()) {
    room.title = req.body.title.trim().slice(0, 80);
  }
  if (Array.isArray(req.body?.queue)) {
    const nextQueue = [];
    const seen = new Set();
    for (const item of req.body.queue.slice(0, MAX_QUEUE_TRACKS)) {
      const clean = sanitizeTrack(item);
      if (clean && !seen.has(clean.id)) {
        seen.add(clean.id);
        nextQueue.push(clean);
      }
    }
    if (nextQueue.length > 0) {
      room.queue = nextQueue;
      room.currentIndex = 0;
    }
  }
  if (req.body?.currentIndex !== undefined) {
    const idx = Number(req.body.currentIndex);
    if (Number.isInteger(idx) && idx >= 0 && idx < room.queue.length) {
      room.currentIndex = idx;
    }
  }
  if (typeof req.body?.isPlaying === 'boolean') {
    room.isPlaying = req.body.isPlaying;
  }
  if (req.body?.positionMs !== undefined) {
    const pos = Number(req.body.positionMs);
    if (Number.isFinite(pos) && pos >= 0) {
      room.positionMs = Math.round(pos);
    }
  }
  if (req.body?.forceSeek === true) {
    room.lastSeekAt = now;
  }

  room.updatedAt = now;
  room.lastActivityAt = now;

  const snapshot = serializeRoom(room);
  broadcastRoom(room, 'state', {
    ...snapshot,
    forceSeek: req.body?.forceSeek === true,
  });
  return res.json({ room: snapshot });
});

roomsRouter.post('/:code/queue/add', requireAuth, roomMutationLimiter, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found.' });
  }
  if (room.ownerId !== req.auth.userId) {
    return res.status(403).json({ error: 'Only the room owner can add songs.' });
  }

  const track = sanitizeTrack(req.body?.track);
  if (!track) {
    return res.status(400).json({ error: 'Valid track is required.' });
  }
  if (room.queue.length >= MAX_QUEUE_TRACKS) {
    return res.status(400).json({ error: `Room queue limit (${MAX_QUEUE_TRACKS}) reached.` });
  }
  if (!room.queue.some((t) => t.id === track.id)) {
    room.queue.push(track);
  }
  room.lastActivityAt = Date.now();
  const snapshot = serializeRoom(room);
  broadcastRoom(room, 'state', snapshot);
  return res.json({ room: snapshot });
});

roomsRouter.post('/:code/queue/remove', requireAuth, roomMutationLimiter, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found.' });
  }
  if (room.ownerId !== req.auth.userId) {
    return res.status(403).json({ error: 'Only the room owner can remove songs.' });
  }

  const idx = Number(req.body?.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= room.queue.length) {
    return res.status(400).json({ error: 'Invalid track index.' });
  }
  if (room.queue.length <= 1) {
    return res.status(400).json({ error: 'Room must keep at least one song.' });
  }

  room.queue.splice(idx, 1);
  if (idx < room.currentIndex) {
    room.currentIndex -= 1;
  } else if (room.currentIndex >= room.queue.length) {
    room.currentIndex = room.queue.length - 1;
  }
  room.lastActivityAt = Date.now();
  const snapshot = serializeRoom(room);
  broadcastRoom(room, 'state', snapshot);
  return res.json({ room: snapshot });
});

roomsRouter.post('/:code/queue/reorder', requireAuth, roomMutationLimiter, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return res.status(404).json({ error: 'Room not found.' });
  }
  if (room.ownerId !== req.auth.userId) {
    return res.status(403).json({ error: 'Only the room owner can reorder songs.' });
  }

  const oldIndex = Number(req.body?.oldIndex);
  const newIndex = Number(req.body?.newIndex);
  if (
    !Number.isInteger(oldIndex) ||
    !Number.isInteger(newIndex) ||
    oldIndex < 0 ||
    oldIndex >= room.queue.length ||
    newIndex < 0 ||
    newIndex >= room.queue.length
  ) {
    return res.status(400).json({ error: 'Invalid reorder indices.' });
  }

  if (oldIndex !== newIndex) {
    const currentTrackId = room.queue[room.currentIndex]?.id;
    const [moved] = room.queue.splice(oldIndex, 1);
    room.queue.splice(newIndex, 0, moved);
    if (currentTrackId) {
      const nextCurrent = room.queue.findIndex((t) => t.id === currentTrackId);
      if (nextCurrent >= 0) room.currentIndex = nextCurrent;
    }
    room.lastActivityAt = Date.now();
    const snapshot = serializeRoom(room);
    broadcastRoom(room, 'state', snapshot);
    return res.json({ room: snapshot });
  }

  return res.json({ room: serializeRoom(room) });
});

roomsRouter.delete('/:code', requireAuth, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.json({ ok: true });
  if (room.ownerId !== req.auth.userId) {
    return res.status(403).json({ error: 'Only the room owner can end this room.' });
  }

  broadcastRoom(room, 'ended', { reason: 'The host ended the room.' });
  for (const clientRes of room.clients) {
    if (!clientRes.writableEnded) clientRes.end();
  }
  rooms.delete(code);
  return res.json({ ok: true });
});
