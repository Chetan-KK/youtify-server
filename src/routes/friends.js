import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';

export const friendsRouter = Router();

friendsRouter.use(requireAuth);

function serializeFriendUser(user) {
  return {
    id: user.id,
    name: user.name,
    avatarUrl: user.avatarUrl ?? null,
  };
}

friendsRouter.get('/', async (req, res) => {
  try {
    const userId = req.auth.userId;
    const rows = await prisma.friendship.findMany({
      where: {
        OR: [{ requesterId: userId }, { addresseeId: userId }],
      },
      include: {
        requester: { select: { id: true, name: true, avatarUrl: true } },
        addressee: { select: { id: true, name: true, avatarUrl: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const friends = [];
    const incomingRequests = [];
    const outgoingRequests = [];

    for (const row of rows) {
      const isRequester = row.requesterId === userId;
      const other = isRequester ? row.addressee : row.requester;
      if (row.status === 'accepted') {
        friends.push({
          ...serializeFriendUser(other),
          friendshipId: row.id,
          since: row.updatedAt,
        });
      } else if (row.status === 'pending') {
        if (isRequester) {
          outgoingRequests.push({
            id: row.id,
            user: serializeFriendUser(other),
            createdAt: row.createdAt,
          });
        } else {
          incomingRequests.push({
            id: row.id,
            user: serializeFriendUser(other),
            createdAt: row.createdAt,
          });
        }
      }
    }

    return res.json({ friends, incomingRequests, outgoingRequests });
  } catch (err) {
    console.error('list friends error:', err);
    return res.status(500).json({ error: 'Could not load friends.' });
  }
});

friendsRouter.get('/search', async (req, res) => {
  try {
    const userId = req.auth.userId;
    const q = String(req.query?.q || '').trim();
    if (q.length < 1) {
      return res.json({ users: [] });
    }
    if (q.length > 60) {
      return res.status(400).json({ error: 'Search query is too long.' });
    }

    const user = await prisma.user.findFirst({
      where: {
        id: { not: userId },
        name: { equals: q, mode: 'insensitive' },
      },
      select: { id: true, name: true, avatarUrl: true },
    });

    if (!user) {
      return res.json({ users: [] });
    }

    const rel = await prisma.friendship.findFirst({
      where: {
        OR: [
          { requesterId: userId, addresseeId: user.id },
          { addresseeId: userId, requesterId: user.id },
        ],
      },
    });

    let relationStatus = 'none';
    if (rel) {
      if (rel.status === 'accepted') {
        relationStatus = 'friends';
      } else if (rel.status === 'pending') {
        relationStatus = rel.requesterId === userId ? 'outgoing' : 'incoming';
      }
    }

    return res.json({
      users: [
        {
          ...serializeFriendUser(user),
          relationStatus,
          friendshipId: rel?.id || null,
        },
      ],
    });
  } catch (err) {
    console.error('search users error:', err);
    return res.status(500).json({ error: 'Could not search users.' });
  }
});

friendsRouter.post('/request', async (req, res) => {
  try {
    const userId = req.auth.userId;
    const targetUserId = String(req.body?.userId || '').trim();
    const targetUsername = String(req.body?.username || '').trim();

    let target = null;
    if (targetUserId) {
      target = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, name: true, avatarUrl: true },
      });
    } else if (targetUsername) {
      target = await prisma.user.findFirst({
        where: { name: { equals: targetUsername, mode: 'insensitive' } },
        select: { id: true, name: true, avatarUrl: true },
      });
    }

    if (!target) {
      return res.status(404).json({ error: 'User not found.' });
    }
    if (target.id === userId) {
      return res.status(400).json({ error: 'You cannot add yourself.' });
    }

    const existing = await prisma.friendship.findFirst({
      where: {
        OR: [
          { requesterId: userId, addresseeId: target.id },
          { requesterId: target.id, addresseeId: userId },
        ],
      },
    });

    if (existing) {
      if (existing.status === 'accepted') {
        return res.status(409).json({ error: 'You are already friends.' });
      }
      if (existing.requesterId === target.id) {
        const accepted = await prisma.friendship.update({
          where: { id: existing.id },
          data: { status: 'accepted' },
        });
        return res.status(200).json({
          status: 'accepted',
          friendshipId: accepted.id,
          user: serializeFriendUser(target),
        });
      }
      return res.status(409).json({ error: 'Friend request already sent.' });
    }

    const created = await prisma.friendship.create({
      data: {
        requesterId: userId,
        addresseeId: target.id,
        status: 'pending',
      },
    });

    return res.status(201).json({
      status: 'pending',
      friendshipId: created.id,
      user: serializeFriendUser(target),
    });
  } catch (err) {
    console.error('send friend request error:', err);
    return res.status(500).json({ error: 'Could not send friend request.' });
  }
});

friendsRouter.post('/requests/:id/accept', async (req, res) => {
  try {
    const userId = req.auth.userId;
    const id = String(req.params.id || '').trim();
    const row = await prisma.friendship.findUnique({ where: { id } });
    if (!row || row.addresseeId !== userId || row.status !== 'pending') {
      return res.status(404).json({ error: 'Friend request not found.' });
    }
    const updated = await prisma.friendship.update({
      where: { id },
      data: { status: 'accepted' },
    });
    return res.json({ status: updated.status, friendshipId: updated.id });
  } catch (err) {
    console.error('accept friend request error:', err);
    return res.status(500).json({ error: 'Could not accept friend request.' });
  }
});

friendsRouter.delete('/:id', async (req, res) => {
  try {
    const userId = req.auth.userId;
    const id = String(req.params.id || '').trim();
    const row = await prisma.friendship.findUnique({ where: { id } });
    if (!row || (row.requesterId !== userId && row.addresseeId !== userId)) {
      return res.status(404).json({ error: 'Friend record not found.' });
    }
    await prisma.friendship.delete({ where: { id } });
    return res.json({ ok: true });
  } catch (err) {
    console.error('remove friend error:', err);
    return res.status(500).json({ error: 'Could not update friendship.' });
  }
});
