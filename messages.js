import express from 'express';
import { prisma } from './prisma.js';
import { authenticateToken } from './auth.js';
import { createAndBroadcastMessage, serializeMessage } from './messageService.js';
import { authorizeMessageAccess } from './permissionService.js';

const router = express.Router();

function getIo(req) {
  try {
    return req.app.get('io');
  } catch {
    return null;
  }
}

async function canAccessMessage(req, res, message) {
  const userId = req.user?.id || req.userId;
  if (await authorizeMessageAccess(prisma, message, userId)) return true;
  res.status(403).json({ error: 'You do not have access to this message', code: 'NO_ACCESS' });
  return false;
}

async function sendConversationMessage(req, res) {
  try {
    const userId = req.user?.id || req.userId;
    const body = req.body || {};
    const conversationId = body.conversationId || body.conversation_id;
    const content = body.content || body.text || body.message;
    const replyToId = body.replyToId || body.reply_to_id || null;
    const attachmentIds = body.attachmentIds || body.attachment_ids || [];
    const clientMessageId = body.clientMessageId || body.client_message_id || null;

    const result = await createAndBroadcastMessage(prisma, getIo(req), {
      userId,
      conversationId,
      content,
      replyToId,
      attachmentIds,
      clientMessageId,
    });

    const status = result.duplicate ? 200 : 201;
    res.status(status).json({
      success: true,
      data: { message: result.message },
      ...(result.duplicate ? { duplicate: true } : {}),
    });
  } catch (error) {
    const status = error.status || 500;
    const code = error.code || 'SEND_ERROR';
    if (status >= 500) console.error('Send message error:', error);
    res.status(status).json({ error: error.message || 'Failed to send message', code });
  }
}

async function sendGroupMessage(req, res) {
  try {
    const userId = req.user?.id || req.userId;
    const body = req.body || {};
    const groupId = body.groupId || body.group_id;
    const content = body.content || body.text || body.message;
    const replyToId = body.replyToId || body.reply_to_id || null;
    const attachmentIds = body.attachmentIds || body.attachment_ids || [];
    const clientMessageId = body.clientMessageId || body.client_message_id || null;

    const result = await createAndBroadcastMessage(prisma, getIo(req), {
      userId,
      groupId,
      content,
      replyToId,
      attachmentIds,
      clientMessageId,
    });

    const status = result.duplicate ? 200 : 201;
    res.status(status).json({
      success: true,
      data: { message: result.message },
      ...(result.duplicate ? { duplicate: true } : {}),
    });
  } catch (error) {
    const status = error.status || 500;
    const code = error.code || 'SEND_ERROR';
    if (status >= 500) console.error('Send group message error:', error);
    res.status(status).json({ error: error.message || 'Failed to send message', code });
  }
}

router.post('/', authenticateToken, async (req, res) => {
  if (req.body?.groupId || req.body?.group_id) return sendGroupMessage(req, res);
  return sendConversationMessage(req, res);
});

router.post('/conversation', authenticateToken, sendConversationMessage);
router.post('/group', authenticateToken, sendGroupMessage);

router.patch('/:messageId', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { messageId } = req.params;
    const content = req.body?.content || req.body?.text;

    if (!content || String(content).trim().length === 0) {
      return res.status(400).json({ error: 'Message content is required', code: 'EMPTY_CONTENT' });
    }
    if (String(content).length > 5000) {
      return res.status(400).json({ error: 'Message is too long (max 5000 characters)', code: 'CONTENT_TOO_LONG' });
    }

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message || message.isDeleted) {
      return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    }
    if (!(await canAccessMessage(req, res, message))) return;
    if (message.senderId !== userId) {
      return res.status(403).json({ error: 'You can only edit your own messages', code: 'NOT_AUTHORIZED' });
    }

    const updatedMessage = await prisma.message.update({
      where: { id: messageId },
      data: {
        content: String(content).trim(),
        isEdited: true,
        editedAt: new Date(),
      },
      include: {
        sender: { select: { id: true, username: true, displayName: true, avatar: true } },
        reactions: true,
        attachments: true,
      },
    });

    const room = message.conversationId
      ? `conversation:${message.conversationId}`
      : `group:${message.groupId}`;
    const safe = serializeMessage(updatedMessage);
    try {
      const io = getIo(req);
      if (io) io.to(room).emit('message:edited', { message: safe, messageId });
    } catch (_) {}

    res.status(200).json({ success: true, data: { message: safe } });
  } catch (error) {
    console.error('Edit message error:', error);
    res.status(500).json({ error: 'Failed to edit message', code: 'EDIT_ERROR' });
  }
});

router.delete('/:messageId', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { messageId } = req.params;
    const scope = String(req.query.scope || req.body?.scope || 'everyone');

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message) {
      return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    }

    if (!(await canAccessMessage(req, res, message))) return;

    if (scope === 'me' || scope === 'forMe') {
      await prisma.messageHide.upsert({
        where: { messageId_userId: { messageId, userId } },
        create: { messageId, userId },
        update: {},
      });
      return res.status(200).json({
        success: true,
        message: 'Message deleted for you',
        data: { messageId, scope: 'me' },
      });
    }

    if (message.isDeleted) {
      return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    }
    if (message.senderId !== userId) {
      return res.status(403).json({
        error: 'You can only delete your own messages for everyone',
        code: 'NOT_AUTHORIZED',
      });
    }

    await prisma.message.update({
      where: { id: messageId },
      data: { isDeleted: true, deletedAt: new Date(), content: '' },
    });

    const room = message.conversationId
      ? `conversation:${message.conversationId}`
      : `group:${message.groupId}`;
    try {
      const io = getIo(req);
      if (io) io.to(room).emit('message:deleted', { messageId, scope: 'everyone' });
    } catch (_) {}

    res.status(200).json({
      success: true,
      message: 'Message deleted for everyone',
      data: { messageId, scope: 'everyone' },
    });
  } catch (error) {
    console.error('Delete message error:', error);
    res.status(500).json({ error: 'Failed to delete message', code: 'DELETE_ERROR' });
  }
});

router.post('/:messageId/react', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { messageId } = req.params;
    const { emoji } = req.body;

    if (!emoji) {
      return res.status(400).json({ error: 'Emoji is required', code: 'MISSING_EMOJI' });
    }

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message || message.isDeleted) {
      return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    }
    if (!(await canAccessMessage(req, res, message))) return;

    const existingReaction = await prisma.reaction.findUnique({
      where: { messageId_userId_emoji: { messageId, userId, emoji } },
    });
    if (existingReaction) {
      return res.status(409).json({ error: 'You have already reacted with this emoji', code: 'REACTION_EXISTS' });
    }

    const reaction = await prisma.reaction.create({
      data: { messageId, userId, emoji },
    });

    const updatedMessage = await prisma.message.findUnique({
      where: { id: messageId },
      include: {
        reactions: { include: { user: { select: { id: true, displayName: true } } } },
      },
    });

    const room = message.conversationId
      ? `conversation:${message.conversationId}`
      : `group:${message.groupId}`;
    try {
      const io = getIo(req);
      if (io) io.to(room).emit('message:reaction', { message: updatedMessage, messageId });
    } catch (_) {}

    res.status(201).json({ success: true, data: { reaction, message: updatedMessage } });
  } catch (error) {
    console.error('Add reaction error:', error);
    res.status(500).json({ error: 'Failed to add reaction', code: 'REACTION_ERROR' });
  }
});

router.delete('/:messageId/react/:emoji', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { messageId, emoji } = req.params;

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message || message.isDeleted) return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    if (!(await canAccessMessage(req, res, message))) return;

    const reaction = await prisma.reaction.findUnique({
      where: { messageId_userId_emoji: { messageId, userId, emoji } },
    });
    if (!reaction) {
      return res.status(404).json({ error: 'Reaction not found', code: 'NOT_FOUND' });
    }

    await prisma.reaction.delete({
      where: { messageId_userId_emoji: { messageId, userId, emoji } },
    });

    const updatedMessage = await prisma.message.findUnique({
      where: { id: messageId },
      include: {
        reactions: { include: { user: { select: { id: true, displayName: true } } } },
      },
    });

    const room = message.conversationId ? `conversation:${message.conversationId}` : `group:${message.groupId}`;
    try { getIo(req)?.to(room).emit('message:reaction', { message: updatedMessage, messageId }); } catch (_) {}

    res.status(200).json({ success: true, data: { message: updatedMessage } });
  } catch (error) {
    console.error('Remove reaction error:', error);
    res.status(500).json({ error: 'Failed to remove reaction', code: 'REACTION_ERROR' });
  }
});

router.post('/:messageId/pin', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { messageId } = req.params;

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message || message.isDeleted) {
      return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    }

    if (!(await canAccessMessage(req, res, message))) return;

    if (message.groupId) {
      const group = await prisma.group.findUnique({
        where: { id: message.groupId },
        include: { members: true },
      });
      const member = group?.members.find((m) => m.userId === userId);
      if (!member || (member.role !== 'admin' && group.createdById !== userId)) {
        return res.status(403).json({ error: 'You do not have permission to pin messages', code: 'NOT_AUTHORIZED' });
      }
    }

    const pinnedMessage = await prisma.message.update({
      where: { id: messageId },
      data: { isPinned: true, pinnedBy: userId, pinnedAt: new Date() },
    });

    res.status(200).json({ success: true, data: { message: pinnedMessage } });
  } catch (error) {
    console.error('Pin message error:', error);
    res.status(500).json({ error: 'Failed to pin message', code: 'PIN_ERROR' });
  }
});

router.delete('/:messageId/pin', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { messageId } = req.params;

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message) {
      return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    }
    if (!(await canAccessMessage(req, res, message))) return;
    if (!message.isPinned) {
      return res.status(400).json({ error: 'Message is not pinned', code: 'NOT_PINNED' });
    }

    if (message.groupId) {
      const group = await prisma.group.findUnique({ where: { id: message.groupId }, select: { createdById: true } });
      const member = await prisma.groupMember.findFirst({ where: { groupId: message.groupId, userId }, select: { role: true } });
      if (!member || (member.role !== 'admin' && group?.createdById !== userId)) return res.status(403).json({ error: 'You do not have permission to unpin messages', code: 'NOT_AUTHORIZED' });
    }

    const unpinnedMessage = await prisma.message.update({
      where: { id: messageId },
      data: { isPinned: false, pinnedBy: null, pinnedAt: null },
    });

    res.status(200).json({ success: true, data: { message: unpinnedMessage } });
  } catch (error) {
    console.error('Unpin message error:', error);
    res.status(500).json({ error: 'Failed to unpin message', code: 'UNPIN_ERROR' });
  }
});

export default router;
