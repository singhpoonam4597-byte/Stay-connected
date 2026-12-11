import express from 'express';
import { prisma } from './prisma.js';
import { canUserPerformAction } from './permissionService.js';

const router = express.Router();
const userSelect = { id: true, username: true, displayName: true, avatar: true, avatarColor: true };

async function resolveUser(value) {
  const raw = String(value || '').trim().replace(/^@/, '');
  if (!raw) return null;
  return prisma.user.findFirst({
    where: { OR: [{ id: raw }, { username: { equals: raw, mode: 'insensitive' } }] },
    select: { id: true, username: true },
  });
}

router.get('/', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const rows = await prisma.friendship.findMany({
      where: { status: 'accepted', OR: [{ initiatorId: userId }, { receiverId: userId }] },
      include: { initiator: { select: userSelect }, receiver: { select: userSelect } },
      orderBy: { updatedAt: 'desc' },
    });
    res.json({ success: true, data: { connections: rows.map((row) => row.initiatorId === userId ? row.receiver : row.initiator) } });
  } catch (error) {
    console.error('List connections error:', error);
    res.status(500).json({ error: 'Could not load connections', code: 'CONNECTIONS_ERROR' });
  }
});

router.get('/requests/incoming', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const requests = await prisma.friendship.findMany({ where: { receiverId: userId, status: 'pending' }, include: { initiator: { select: userSelect } }, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: { requests } });
  } catch (error) {
    console.error('Incoming connections error:', error);
    res.status(500).json({ error: 'Could not load incoming requests', code: 'CONNECTIONS_ERROR' });
  }
});

router.get('/requests/outgoing', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const requests = await prisma.friendship.findMany({ where: { initiatorId: userId, status: 'pending' }, include: { receiver: { select: userSelect } }, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: { requests } });
  } catch (error) {
    console.error('Outgoing connections error:', error);
    res.status(500).json({ error: 'Could not load sent requests', code: 'CONNECTIONS_ERROR' });
  }
});

router.post('/requests', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const target = await resolveUser(req.body?.userId || req.body?.username || req.body?.handle);
    if (!target) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
    if (target.id === userId) return res.status(400).json({ error: 'You cannot connect to yourself', code: 'SELF_REQUEST' });
    if (!(await canUserPerformAction(prisma, { actorId: userId, ownerId: target.id, action: 'connectionRequests' }))) {
      return res.status(403).json({ error: 'This user is not accepting connection requests from you', code: 'REQUEST_NOT_ALLOWED' });
    }
    const reverse = await prisma.friendship.findFirst({ where: { initiatorId: target.id, receiverId: userId } });
    if (reverse?.status === 'accepted' || reverse?.status === 'pending') {
      const accepted = await prisma.$transaction(async (tx) => {
        let connection = reverse;
        if (reverse.status === 'pending') {
          const claimed = await tx.friendship.updateMany({ where: { id: reverse.id, status: 'pending' }, data: { status: 'accepted' } });
          if (!claimed.count) throw Object.assign(new Error('Connection request has already been handled'), { code: 'REQUEST_CHANGED' });
          connection = await tx.friendship.findUnique({ where: { id: reverse.id }, include: { initiator: { select: userSelect }, receiver: { select: userSelect } } });
        }
        await tx.friendship.updateMany({ where: { initiatorId: userId, receiverId: target.id, status: 'pending' }, data: { status: 'declined' } });
        return connection;
      });
      return res.status(200).json({ success: true, data: { request: accepted, connected: true } });
    }
    const existing = await prisma.friendship.findFirst({ where: { initiatorId: userId, receiverId: target.id } });
    if (existing?.status === 'accepted') return res.status(200).json({ success: true, data: { request: existing, connected: true } });
    const request = existing
      ? await prisma.friendship.update({ where: { id: existing.id }, data: { status: 'pending' }, include: { receiver: { select: userSelect } } })
      : await prisma.friendship.create({ data: { initiatorId: userId, receiverId: target.id, status: 'pending' }, include: { receiver: { select: userSelect } } });
    res.status(201).json({ success: true, data: { request } });
  } catch (error) {
    console.error('Create connection request error:', error);
    res.status(500).json({ error: 'Could not send connection request', code: 'REQUEST_ERROR' });
  }
});

router.post('/requests/:requestId/accept', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const request = await prisma.friendship.findUnique({ where: { id: req.params.requestId } });
    if (!request || request.receiverId !== userId || request.status !== 'pending') return res.status(404).json({ error: 'Incoming request not found', code: 'REQUEST_NOT_FOUND' });
    const blocked = await prisma.blockedUser.findFirst({
      where: { OR: [{ blockerId: userId, blockedId: request.initiatorId }, { blockerId: request.initiatorId, blockedId: userId }] },
      select: { id: true },
    });
    if (blocked) return res.status(403).json({ error: 'A blocked relationship cannot be accepted', code: 'USER_BLOCKED' });
    const updated = await prisma.friendship.update({ where: { id: request.id }, data: { status: 'accepted' }, include: { initiator: { select: userSelect }, receiver: { select: userSelect } } });
    await prisma.friendship.updateMany({ where: { initiatorId: userId, receiverId: request.initiatorId, status: 'pending' }, data: { status: 'declined' } });
    res.json({ success: true, data: { connection: updated } });
  } catch (error) {
    console.error('Accept connection request error:', error);
    if (error?.code === 'REQUEST_CHANGED') return res.status(409).json({ error: error.message, code: error.code });
    res.status(500).json({ error: 'Could not accept request', code: 'REQUEST_ERROR' });
  }
});

router.post('/requests/:requestId/decline', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const result = await prisma.friendship.updateMany({ where: { id: req.params.requestId, receiverId: userId, status: 'pending' }, data: { status: 'declined' } });
    if (!result.count) return res.status(404).json({ error: 'Incoming request not found', code: 'REQUEST_NOT_FOUND' });
    res.json({ success: true });
  } catch (error) {
    console.error('Decline connection request error:', error);
    res.status(500).json({ error: 'Could not decline request', code: 'REQUEST_ERROR' });
  }
});

router.delete('/requests/:requestId', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const result = await prisma.friendship.updateMany({ where: { id: req.params.requestId, initiatorId: userId, status: 'pending' }, data: { status: 'cancelled' } });
    if (!result.count) return res.status(404).json({ error: 'Sent request not found', code: 'REQUEST_NOT_FOUND' });
    res.json({ success: true });
  } catch (error) {
    console.error('Cancel connection request error:', error);
    res.status(500).json({ error: 'Could not cancel request', code: 'REQUEST_ERROR' });
  }
});

router.delete('/:userId', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const target = await resolveUser(req.params.userId);
    if (!target) return res.status(404).json({ error: 'Connection not found', code: 'USER_NOT_FOUND' });
    const result = await prisma.friendship.deleteMany({ where: { status: 'accepted', OR: [{ initiatorId: userId, receiverId: target.id }, { initiatorId: target.id, receiverId: userId }] } });
    if (!result.count) return res.status(404).json({ error: 'Connection not found', code: 'CONNECTION_NOT_FOUND' });
    res.json({ success: true, data: { removed: true } });
  } catch (error) {
    console.error('Remove connection error:', error);
    res.status(500).json({ error: 'Could not remove connection', code: 'CONNECTIONS_ERROR' });
  }
});

export default router;
