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
const ROOM_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const SEEK_THROTTLE_MS = 200;

// In-memory SSE response streams for the current server instance.
// Room state itself is persisted in PostgreSQL so rooms survive across
// serverless instances and server restarts.
const roomClients = new Map();
const memberStreams = new Map();
const disconnectTimers = new Map();
const MEMBER_DISCONNECT_GRACE_MS = 12 * 1000;
const OWNER_DISCONNECT_GRACE_MS = 30 * 1000;

const roomCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many rooms created. Please try again later.' },
});

const roomJoinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many join attempts. Please wait a moment.' },
});

const roomMutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many room updates. Slow down a bit.' },
});

function generateRoomCode() {
  let code = '';
  const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return code;
}

function sanitizeTrack(raw, fallbackAddedBy = null) {
  const id = String(raw?.id || '').trim();
  const title = String(raw?.title || '').trim();
  if (!id || !title) return null;
  const addedById = raw?.addedById
    ? String(raw.addedById).trim()
    : fallbackAddedBy?.id || null;
  const addedByName = raw?.addedByName
    ? String(raw.addedByName).trim()
    : fallbackAddedBy?.name || null;
  return {
    id,
    title,
    artist: String(raw?.artist || 'Youtify Audio').trim() || 'Youtify Audio',
    views: String(raw?.views || 'Youtify Audio').trim() || 'Youtify Audio',
    duration: String(raw?.duration || '').trim(),
    ...(raw?.audioUrl ? { audioUrl: String(raw.audioUrl) } : {}),
    ...(raw?.artworkUrl ? { artworkUrl: String(raw.artworkUrl) } : {}),
    ...(addedById ? { addedById } : {}),
    ...(addedByName ? { addedByName } : {}),
  };
}

function serializeRoom(room) {
  const queue = Array.isArray(room.queue) ? room.queue : [];
  const members = Array.isArray(room.members) ? room.members : [];
  return {
    code: room.code,
    title: room.title,
    ownerId: room.ownerId,
    ownerName: room.ownerName,
    queue,
    currentIndex: room.currentIndex,
    isPlaying: room.isPlaying,
    isShared: Boolean(room.isShared),
    positionMs: room.positionMs,
    updatedAt: Number(room.updatedAtMs),
    maxMembers: MAX_MEMBERS,
    members: members.map((m) => ({
      id: m.id,
      name: m.name,
      avatarUrl: m.avatarUrl ?? null,
      isOwner: m.id === room.ownerId,
    })),
  };
}

function broadcastRoom(code, eventName, payload) {
  const clients = roomClients.get(code);
  if (!clients || clients.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const clientRes of clients) {
    if (!clientRes.writableEnded) {
      clientRes.write(frame);
    }
  }
}

function closeRoomStreams(code) {
  const clients = roomClients.get(code);
  if (!clients) return;
  for (const clientRes of clients) {
    if (!clientRes.writableEnded) clientRes.end();
  }
  roomClients.delete(code);
}

async function getActiveRoom(code) {
  const room = await prisma.room.findUnique({ where: { code } });
  if (!room) return null;
  if (Date.now() - room.lastActivityAt.getTime() > ROOM_IDLE_TTL_MS) {
    await prisma.room.delete({ where: { code } }).catch(() => {});
    broadcastRoom(code, 'ended', { reason: 'Room expired due to inactivity.' });
    closeRoomStreams(code);
    return null;
  }
  return room;
}

async function cleanupStaleRooms() {
  try {
    const cutoff = new Date(Date.now() - ROOM_IDLE_TTL_MS);
    const stale = await prisma.room.findMany({
      where: { lastActivityAt: { lt: cutoff } },
      select: { code: true },
    });
    if (stale.length === 0) return;
    await prisma.room.deleteMany({
      where: { code: { in: stale.map((r) => r.code) } },
    });
    for (const { code } of stale) {
      broadcastRoom(code, 'ended', { reason: 'Room expired due to inactivity.' });
      closeRoomStreams(code);
    }
  } catch {}
}

setInterval(cleanupStaleRooms, 15 * 60 * 1000).unref();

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
  try {
    const isShared = req.body?.isShared === true;
    const ownerName =
      String(req.auth.name || req.body?.ownerName || 'Host')
        .trim()
        .slice(0, 40) || 'Host';
    const rawTracks = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
    const queue = [];
    const seen = new Set();
    for (const item of rawTracks.slice(0, MAX_QUEUE_TRACKS)) {
      const clean = sanitizeTrack(item, {
        id: req.auth.userId,
        name: ownerName,
      });
      if (clean && !seen.has(clean.id)) {
        seen.add(clean.id);
        queue.push(clean);
      }
    }
    if (queue.length === 0 && !isShared) {
      return res
        .status(400)
        .json({ error: 'At least one song is required to start a room.' });
    }

    const title =
      String(
        req.body?.title ||
          queue[0]?.title ||
          (isShared ? `${ownerName}'s Shared Room` : 'Listening Room'),
      )
        .trim()
        .slice(0, 80) || 'Listening Room';
    const initialIndex =
      queue.length > 0
        ? Math.min(
            Math.max(Number(req.body?.initialIndex) || 0, 0),
            queue.length - 1,
          )
        : 0;
    const now = Date.now();
    const code = generateRoomCode();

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

    const room = await prisma.room.create({
      data: {
        code,
        title,
        ownerId: req.auth.userId,
        ownerName,
        queue,
        currentIndex: initialIndex,
        isPlaying: queue.length > 0,
        isShared,
        positionMs: Math.max(Number(req.body?.positionMs) || 0, 0),
        members: [
          { id: req.auth.userId, name: ownerName, avatarUrl: ownerAvatarUrl },
        ],
        lastSeekAt: BigInt(0),
        updatedAtMs: BigInt(now),
        lastActivityAt: new Date(now),
      },
    });

    return res.status(201).json({ room: serializeRoom(room) });
  } catch (err) {
    console.error('create room error:', err);
    return res.status(500).json({ error: 'Could not create room.' });
  }
});

roomsRouter.get('/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    let room = await getActiveRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found or has ended.' });
    }

    const memberId = String(req.query?.memberId || '').trim();
    const now = Date.now();
    const members = Array.isArray(room.members) ? [...room.members] : [];
    let membersChanged = false;

    const updatedMembers = [];
    for (const m of members) {
      if (m.id === memberId) {
        if (!m.lastSeenAt || now - Number(m.lastSeenAt) > 10000) {
          membersChanged = true;
          updatedMembers.push({ ...m, lastSeenAt: now });
        } else {
          updatedMembers.push(m);
        }
      } else if (
        m.id !== room.ownerId &&
        m.lastSeenAt &&
        now - Number(m.lastSeenAt) > 30000
      ) {
        membersChanged = true;
      } else {
        updatedMembers.push(m);
      }
    }

    if (membersChanged) {
      room = await prisma.room.update({
        where: { code },
        data: { members: updatedMembers },
      });
    }

    return res.json({ room: serializeRoom(room) });
  } catch (err) {
    console.error('get room error:', err);
    return res.status(500).json({ error: 'Could not load room.' });
  }
});

roomsRouter.post('/:code/join', roomJoinLimiter, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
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

    const members = Array.isArray(room.members) ? [...room.members] : [];
    const existingIdx = members.findIndex((m) => m.id === memberId);
    if (existingIdx < 0 && members.length >= MAX_MEMBERS) {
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

    const memberObj = {
      id: memberId,
      name: memberName,
      avatarUrl: memberAvatarUrl,
      lastSeenAt: Date.now(),
    };
    if (existingIdx >= 0) {
      members[existingIdx] = memberObj;
    } else {
      members.push(memberObj);
    }

    const updated = await prisma.room.update({
      where: { code },
      data: {
        members,
        lastActivityAt: new Date(),
      },
    });

    const snapshot = serializeRoom(updated);
    broadcastRoom(code, 'state', snapshot);
    return res.json({ memberId, room: snapshot });
  } catch (err) {
    console.error('join room error:', err);
    return res.status(500).json({ error: 'Could not join room.' });
  }
});

roomsRouter.post('/:code/invite', requireAuth, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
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

roomsRouter.post('/:code/leave', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await prisma.room.findUnique({ where: { code } });
    if (!room) return res.json({ ok: true });

    const authUser = getOptionalUser(req);
    const memberId =
      authUser?.userId || String(req.body?.memberId || '').trim();
    if (memberId && memberId !== room.ownerId) {
      const members = Array.isArray(room.members)
        ? room.members.filter((m) => m.id !== memberId)
        : [];
      const updated = await prisma.room.update({
        where: { code },
        data: { members },
      });
      broadcastRoom(code, 'state', serializeRoom(updated));
    }
    return res.json({ ok: true });
  } catch {
    return res.json({ ok: true });
  }
});

roomsRouter.get('/:code/events', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found or has ended.' });
    }

    const memberId = String(req.query?.memberId || '').trim();
    const members = Array.isArray(room.members) ? room.members : [];
    const hasMember = members.some((m) => m.id === memberId);
    if (!memberId || (!hasMember && members.length >= MAX_MEMBERS)) {
      return res
        .status(409)
        .json({ error: `Room is full (max ${MAX_MEMBERS} users).` });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clients = roomClients.get(code);
    if (!clients) {
      clients = new Set();
      roomClients.set(code, clients);
    }
    clients.add(res);

    const streamKey = `${code}:${memberId}`;
    const pendingTimer = disconnectTimers.get(streamKey);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      disconnectTimers.delete(streamKey);
    }
    let mStreams = memberStreams.get(streamKey);
    if (!mStreams) {
      mStreams = new Set();
      memberStreams.set(streamKey, mStreams);
    }
    mStreams.add(res);

    res.write(`event: state\ndata: ${JSON.stringify(serializeRoom(room))}\n\n`);

    const ping = setInterval(() => {
      if (!res.writableEnded) {
        res.write(':ping\n\n');
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
      if (clients.size === 0) {
        roomClients.delete(code);
      }

      const activeStreams = memberStreams.get(streamKey);
      if (activeStreams) {
        activeStreams.delete(res);
        if (activeStreams.size === 0) {
          memberStreams.delete(streamKey);
          const graceMs =
            memberId === room.ownerId
              ? OWNER_DISCONNECT_GRACE_MS
              : MEMBER_DISCONNECT_GRACE_MS;
          const timer = setTimeout(async () => {
            disconnectTimers.delete(streamKey);
            if (memberStreams.has(streamKey)) return;
            try {
              const latest = await prisma.room.findUnique({ where: { code } });
              if (!latest) return;
              if (memberId === latest.ownerId) {
                const idleFor = Date.now() - latest.lastActivityAt.getTime();
                if (idleFor >= OWNER_DISCONNECT_GRACE_MS - 2000) {
                  await prisma.room.delete({ where: { code } }).catch(() => {});
                  broadcastRoom(code, 'ended', {
                    reason: 'The host disconnected.',
                  });
                  closeRoomStreams(code);
                }
                return;
              }
              const currentMembers = Array.isArray(latest.members)
                ? latest.members
                : [];
              const nextMembers = currentMembers.filter(
                (m) => m.id !== memberId,
              );
              if (nextMembers.length === currentMembers.length) return;
              const updated = await prisma.room.update({
                where: { code },
                data: { members: nextMembers },
              });
              broadcastRoom(code, 'state', serializeRoom(updated));
            } catch (_) {}
          }, graceMs);
          timer.unref?.();
          disconnectTimers.set(streamKey, timer);
        }
      }
    });
  } catch (err) {
    console.error('room events error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Could not connect to room.' });
    }
  }
});

roomsRouter.post('/:code/state', requireAuth, roomMutationLimiter, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }
    if (room.ownerId !== req.auth.userId) {
      return res
        .status(403)
        .json({ error: 'Only the room owner can control playback.' });
    }

    const now = Date.now();
    const isSeekOnly =
      req.body?.forceSeek === true &&
      req.body?.currentIndex === undefined &&
      req.body?.isPlaying === undefined;
    if (isSeekOnly && now - Number(room.lastSeekAt) < SEEK_THROTTLE_MS) {
      return res.status(429).json({ error: 'Seek throttled.' });
    }

    let nextTitle = room.title;
    if (typeof req.body?.title === 'string' && req.body.title.trim()) {
      nextTitle = req.body.title.trim().slice(0, 80);
    }

    let nextQueue = Array.isArray(room.queue) ? [...room.queue] : [];
    let nextIndex = room.currentIndex;
    if (Array.isArray(req.body?.queue)) {
      const sanitized = [];
      const seen = new Set();
      for (const item of req.body.queue.slice(0, MAX_QUEUE_TRACKS)) {
        const clean = sanitizeTrack(item);
        if (clean && !seen.has(clean.id)) {
          seen.add(clean.id);
          sanitized.push(clean);
        }
      }
      if (sanitized.length > 0) {
        nextQueue = sanitized;
        nextIndex = 0;
      }
    }
    if (req.body?.currentIndex !== undefined) {
      const idx = Number(req.body.currentIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < nextQueue.length) {
        nextIndex = idx;
      }
    }

    const nextPlaying =
      typeof req.body?.isPlaying === 'boolean'
        ? req.body.isPlaying
        : room.isPlaying;

    let nextPos = room.positionMs;
    if (req.body?.positionMs !== undefined) {
      const pos = Number(req.body.positionMs);
      if (Number.isFinite(pos) && pos >= 0) {
        nextPos = Math.round(pos);
      }
    }

    const updated = await prisma.room.update({
      where: { code },
      data: {
        title: nextTitle,
        queue: nextQueue,
        currentIndex: nextIndex,
        isPlaying: nextPlaying,
        positionMs: nextPos,
        lastSeekAt: req.body?.forceSeek === true ? BigInt(now) : room.lastSeekAt,
        updatedAtMs: BigInt(now),
        lastActivityAt: new Date(now),
      },
    });

    const snapshot = serializeRoom(updated);
    broadcastRoom(code, 'state', {
      ...snapshot,
      forceSeek: req.body?.forceSeek === true,
    });
    return res.json({ room: snapshot });
  } catch (err) {
    console.error('room state error:', err);
    return res.status(500).json({ error: 'Could not update room state.' });
  }
});

roomsRouter.post('/:code/settings', requireAuth, roomMutationLimiter, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }
    if (room.ownerId !== req.auth.userId) {
      return res
        .status(403)
        .json({ error: 'Only the room host can change room settings.' });
    }

    const isShared = req.body?.isShared === true;
    const updated = await prisma.room.update({
      where: { code },
      data: { isShared, lastActivityAt: new Date() },
    });
    const snapshot = serializeRoom(updated);
    broadcastRoom(code, 'state', snapshot);
    return res.json({ room: snapshot });
  } catch (err) {
    console.error('room settings error:', err);
    return res.status(500).json({ error: 'Could not update room settings.' });
  }
});

roomsRouter.post('/:code/queue/add', roomMutationLimiter, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const authUser = getOptionalUser(req);
    const callerId =
      authUser?.userId || String(req.body?.memberId || '').trim();
    const members = Array.isArray(room.members) ? room.members : [];
    const member = members.find((m) => m.id === callerId);
    const isOwner = Boolean(callerId && callerId === room.ownerId);
    if (!isOwner && (!room.isShared || !member)) {
      return res
        .status(403)
        .json({ error: 'Only the room owner can add songs.' });
    }

    const track = sanitizeTrack(req.body?.track, {
      id: callerId || room.ownerId,
      name: member?.name || authUser?.name || room.ownerName,
    });
    if (!track) {
      return res.status(400).json({ error: 'Valid track is required.' });
    }
    const queue = Array.isArray(room.queue) ? [...room.queue] : [];
    if (queue.length >= MAX_QUEUE_TRACKS) {
      return res
        .status(400)
        .json({ error: `Room queue limit (${MAX_QUEUE_TRACKS}) reached.` });
    }
    const wasEmpty = queue.length === 0;
    if (!queue.some((t) => t.id === track.id)) {
      queue.push(track);
    }

    const now = Date.now();
    const updated = await prisma.room.update({
      where: { code },
      data: {
        queue,
        ...(wasEmpty
          ? {
              currentIndex: 0,
              isPlaying: true,
              positionMs: 0,
              updatedAtMs: BigInt(now),
            }
          : {}),
        lastActivityAt: new Date(now),
      },
    });
    const snapshot = serializeRoom(updated);
    broadcastRoom(code, 'state', snapshot);
    return res.json({ room: snapshot });
  } catch (err) {
    console.error('room queue add error:', err);
    return res.status(500).json({ error: 'Could not add song.' });
  }
});

roomsRouter.post('/:code/queue/remove', roomMutationLimiter, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const authUser = getOptionalUser(req);
    const callerId =
      authUser?.userId || String(req.body?.memberId || '').trim();
    const members = Array.isArray(room.members) ? room.members : [];
    const member = members.find((m) => m.id === callerId);
    const isOwner = Boolean(callerId && callerId === room.ownerId);

    const queue = Array.isArray(room.queue) ? [...room.queue] : [];
    const idx = Number(req.body?.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= queue.length) {
      return res.status(400).json({ error: 'Invalid track index.' });
    }

    const targetTrack = queue[idx];
    if (!isOwner) {
      if (!room.isShared || !member) {
        return res
          .status(403)
          .json({ error: 'Only the room owner can remove songs.' });
      }
      if (idx === room.currentIndex) {
        return res
          .status(403)
          .json({ error: 'Only the host can remove the currently playing song.' });
      }
      if (!targetTrack?.addedById || targetTrack.addedById !== callerId) {
        return res
          .status(403)
          .json({ error: 'You can only remove songs you added.' });
      }
    }

    if (queue.length <= 1) {
      return res.status(400).json({ error: 'Room must keep at least one song.' });
    }

    queue.splice(idx, 1);
    let currentIndex = room.currentIndex;
    if (idx < currentIndex) {
      currentIndex -= 1;
    } else if (currentIndex >= queue.length) {
      currentIndex = queue.length - 1;
    }

    const updated = await prisma.room.update({
      where: { code },
      data: { queue, currentIndex, lastActivityAt: new Date() },
    });
    const snapshot = serializeRoom(updated);
    broadcastRoom(code, 'state', snapshot);
    return res.json({ room: snapshot });
  } catch (err) {
    console.error('room queue remove error:', err);
    return res.status(500).json({ error: 'Could not remove song.' });
  }
});

roomsRouter.post('/:code/queue/reorder', roomMutationLimiter, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await getActiveRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const authUser = getOptionalUser(req);
    const callerId =
      authUser?.userId || String(req.body?.memberId || '').trim();
    const members = Array.isArray(room.members) ? room.members : [];
    const member = members.find((m) => m.id === callerId);
    const isOwner = Boolean(callerId && callerId === room.ownerId);

    const queue = Array.isArray(room.queue) ? [...room.queue] : [];
    const oldIndex = Number(req.body?.oldIndex);
    const newIndex = Number(req.body?.newIndex);
    if (
      !Number.isInteger(oldIndex) ||
      !Number.isInteger(newIndex) ||
      oldIndex < 0 ||
      oldIndex >= queue.length ||
      newIndex < 0 ||
      newIndex >= queue.length
    ) {
      return res.status(400).json({ error: 'Invalid reorder indices.' });
    }

    if (!isOwner) {
      return res
          .status(403)
          .json({ error: 'Only the room owner can reorder songs.' });
    }

    if (oldIndex !== newIndex) {
      const currentTrackId = queue[room.currentIndex]?.id;
      const [moved] = queue.splice(oldIndex, 1);
      queue.splice(newIndex, 0, moved);
      let currentIndex = room.currentIndex;
      if (currentTrackId) {
        const nextCurrent = queue.findIndex((t) => t.id === currentTrackId);
        if (nextCurrent >= 0) currentIndex = nextCurrent;
      }
      const updated = await prisma.room.update({
        where: { code },
        data: { queue, currentIndex, lastActivityAt: new Date() },
      });
      const snapshot = serializeRoom(updated);
      broadcastRoom(code, 'state', snapshot);
      return res.json({ room: snapshot });
    }

    return res.json({ room: serializeRoom(room) });
  } catch (err) {
    console.error('room queue reorder error:', err);
    return res.status(500).json({ error: 'Could not reorder queue.' });
  }
});

roomsRouter.delete('/:code', requireAuth, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = await prisma.room.findUnique({ where: { code } });
    if (!room) return res.json({ ok: true });
    if (room.ownerId !== req.auth.userId) {
      return res
        .status(403)
        .json({ error: 'Only the room owner can end this room.' });
    }

    await prisma.room.delete({ where: { code } }).catch(() => {});
    broadcastRoom(code, 'ended', { reason: 'The host ended the room.' });
    closeRoomStreams(code);
    return res.json({ ok: true });
  } catch (err) {
    console.error('delete room error:', err);
    return res.status(500).json({ error: 'Could not end room.' });
  }
});
