import express from 'express';
import { prisma } from './prisma.js';
import { canCreateMessageRequest, canUserPerformAction } from './permissionService.js';
import { rateLimit } from './scale.js';

const router = express.Router();
const requestInclude = {
  sender: { select: { id: true, username: true, displayName: true, avatar: true, avatarColor: true } },
  recipient: { select: { id: true, username: true, displayName: true, avatar: true, avatarColor: true } },
};

router.get('/incoming', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const requests = await prisma.messageRequest.findMany({ where: { recipientId: userId, status: 'pending' }, include: requestInclude, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: { requests } });
  } catch (error) {
    console.error('Incoming message requests error:', error);
    res.status(500).json({ error: 'Could not load message requests', code: 'MESSAGE_REQUEST_ERROR' });
  }
});

router.get('/outgoing', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const requests = await prisma.messageRequest.findMany({ where: { senderId: userId, status: 'pending' }, include: requestInclude, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: { requests } });
  } catch (error) {
    console.error('Outgoing message requests error:', error);
    res.status(500).json({ error: 'Could not load sent requests', code: 'MESSAGE_REQUEST_ERROR' });
  }
});

router.post('/', async (req, res) => {
  const senderId = req.userId || req.user?.id;
  try {
    const limit = rateLimit(`message-request:${senderId}`, { limit: 5, windowMs: 60 * 60 * 1000 });
    if (!limit.ok) return res.status(429).json({ error: 'Too many message requests; try again later', code: 'MESSAGE_REQUEST_RATE_LIMIT' });
    const raw = String(req.body?.recipientId || req.body?.userId || req.body?.username || '').trim().replace(/^@/, '');
    const message = String(req.body?.message || req.body?.content || '').trim();
    if (!raw || !message) return res.status(400).json({ error: 'Recipient and an initial message are required', code: 'MISSING_FIELDS' });
    if (message.length > 2000) return res.status(400).json({ error: 'Message request is too long (max 2000 characters)', code: 'CONTENT_TOO_LONG' });
    const recipient = await prisma.user.findFirst({ where: { OR: [{ id: raw }, { username: { equals: raw, mode: 'insensitive' } }] }, select: { id: true } });
    if (!recipient) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
    if (recipient.id === senderId) return res.status(400).json({ error: 'You cannot message yourself', code: 'SELF_MESSAGE' });
    if (await canUserPerformAction(prisma, { actorId: senderId, ownerId: recipient.id, action: 'messages' })) {
      return res.status(409).json({ error: 'This user accepts direct messages; use the conversation instead', code: 'DIRECT_MESSAGE_ALLOWED' });
    }
    if (!(await canCreateMessageRequest(prisma, { senderId, recipientId: recipient.id }))) {
      return res.status(403).json({ error: 'This user is not accepting message requests from you', code: 'MESSAGE_REQUEST_NOT_ALLOWED' });
    }
    const existing = await prisma.messageRequest.findUnique({ where: { senderId_recipientId: { senderId, recipientId: recipient.id } } });
    if (existing?.status === 'pending') return res.status(409).json({ error: 'A message request is already pending', code: 'REQUEST_PENDING' });
    if (existing?.status === 'accepted') return res.status(409).json({ error: 'This request was already accepted; continue in the existing conversation', code: 'REQUEST_ACCEPTED' });
    let request;
    try {
      request = existing
        ? await prisma.messageRequest.update({ where: { id: existing.id }, data: { status: 'pending', initialMessage: message, respondedAt: null, createdAt: new Date() }, include: requestInclude })
        : await prisma.messageRequest.create({ data: { senderId, recipientId: recipient.id, initialMessage: message }, include: requestInclude });
    } catch (error) {
      if (error?.code === 'P2002') return res.status(409).json({ error: 'A message request already exists', code: 'REQUEST_PENDING' });
      throw error;
    }
    res.status(201).json({ success: true, data: { request } });
  } catch (error) {
    console.error('Create message request error:', error);
    res.status(500).json({ error: 'Could not create message request', code: 'MESSAGE_REQUEST_ERROR' });
  }
});

router.post('/:requestId/accept', async (req, res) => {
  const recipientId = req.userId || req.user?.id;
  try {
    const request = await prisma.messageRequest.findUnique({ where: { id: req.params.requestId } });
    if (!request || request.recipientId !== recipientId || request.status !== 'pending') return res.status(404).json({ error: 'Pending request not found', code: 'REQUEST_NOT_FOUND' });
    if (!(await canCreateMessageRequest(prisma, { senderId: request.senderId, recipientId }))) {
      return res.status(403).json({ error: 'This request cannot be accepted while blocked or restricted', code: 'REQUEST_NOT_ALLOWED' });
    }
    const [user1Id, user2Id] = request.senderId < recipientId ? [request.senderId, recipientId] : [recipientId, request.senderId];
    const accepted = await prisma.$transaction(async (tx) => {
      if (!(await canCreateMessageRequest(tx, { senderId: request.senderId, recipientId }))) {
        throw Object.assign(new Error('This request cannot be accepted while blocked or restricted'), { code: 'REQUEST_NOT_ALLOWED' });
      }
      const claimed = await tx.messageRequest.updateMany({
        where: { id: request.id, recipientId, status: 'pending' },
        data: { status: 'accepted', respondedAt: new Date() },
      });
      if (!claimed.count) throw Object.assign(new Error('Pending request has already been handled'), { code: 'REQUEST_NOT_PENDING' });
      let conversation = await tx.conversation.findFirst({ where: { user1Id, user2Id } });
      if (!conversation) conversation = await tx.conversation.create({ data: { user1Id, user2Id } });
      const initialMessage = request.initialMessage?.trim();
      let message = null;
      if (initialMessage) {
        message = await tx.message.create({ data: { content: initialMessage, senderId: request.senderId, conversationId: conversation.id }, include: { sender: { select: { id: true, username: true, displayName: true, avatar: true, avatarColor: true } } } });
        await tx.conversation.update({ where: { id: conversation.id }, data: { lastMessage: initialMessage.slice(0, 100), lastMessageAt: message.createdAt, lastMessageBy: request.senderId } });
      }
      const updated = await tx.messageRequest.findUnique({ where: { id: request.id }, include: requestInclude });
      return { conversation, message, request: updated };
    });
    if (accepted.message) {
      try {
        const io = req.app.get('io');
        const payload = { message: accepted.message, conversationId: accepted.conversation.id };
        io?.to(`conversation:${accepted.conversation.id}`).emit('message:new', payload);
        io?.to(`user:${request.senderId}`).emit('message:new', payload);
        io?.to(`user:${recipientId}`).emit('message:new', payload);
      } catch (_) {}
    }
    res.json({ success: true, data: accepted });
  } catch (error) {
    console.error('Accept message request error:', error);
    if (error?.code === 'REQUEST_NOT_ALLOWED') return res.status(403).json({ error: error.message, code: error.code });
    if (error?.code === 'REQUEST_NOT_PENDING') return res.status(409).json({ error: error.message, code: error.code });
    res.status(500).json({ error: 'Could not accept message request', code: 'MESSAGE_REQUEST_ERROR' });
  }
});

router.post('/:requestId/decline', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const result = await prisma.messageRequest.updateMany({ where: { id: req.params.requestId, recipientId: userId, status: 'pending' }, data: { status: 'declined', respondedAt: new Date() } });
    if (!result.count) return res.status(404).json({ error: 'Pending request not found', code: 'REQUEST_NOT_FOUND' });
    res.json({ success: true });
  } catch (error) {
    console.error('Decline message request error:', error);
    res.status(500).json({ error: 'Could not decline message request', code: 'MESSAGE_REQUEST_ERROR' });
  }
});

router.delete('/:requestId', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const request = await prisma.messageRequest.findUnique({ where: { id: req.params.requestId }, select: { id: true, senderId: true, recipientId: true, status: true } });
    if (!request || (request.senderId !== userId && request.recipientId !== userId)) return res.status(404).json({ error: 'Request not found', code: 'REQUEST_NOT_FOUND' });
    const status = request.senderId === userId && request.status === 'pending' ? 'cancelled' : 'deleted';
    await prisma.messageRequest.update({ where: { id: request.id }, data: { status, respondedAt: new Date() } });
    res.json({ success: true });
  } catch (error) {
    console.error('Delete message request error:', error);
    res.status(500).json({ error: 'Could not delete message request', code: 'MESSAGE_REQUEST_ERROR' });
  }
});

router.post('/:requestId/block', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const request = await prisma.messageRequest.findUnique({ where: { id: req.params.requestId }, select: { id: true, senderId: true, recipientId: true } });
    if (!request || request.recipientId !== userId) return res.status(404).json({ error: 'Incoming request not found', code: 'REQUEST_NOT_FOUND' });
    await prisma.$transaction([
      prisma.blockedUser.upsert({ where: { blockerId_blockedId: { blockerId: userId, blockedId: request.senderId } }, create: { blockerId: userId, blockedId: request.senderId }, update: {} }),
      prisma.messageRequest.update({ where: { id: request.id }, data: { status: 'declined', respondedAt: new Date() } }),
      prisma.friendship.deleteMany({ where: { OR: [{ initiatorId: userId, receiverId: request.senderId }, { initiatorId: request.senderId, receiverId: userId }] } }),
    ]);
    res.json({ success: true, data: { blocked: true } });
  } catch (error) {
    console.error('Block message requester error:', error);
    res.status(500).json({ error: 'Could not block requester', code: 'MESSAGE_REQUEST_ERROR' });
  }
});

export default router;
