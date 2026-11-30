import express from 'express';
import { createHmac } from 'node:crypto';
import multer from 'multer';
import { rateLimit } from './scale.js';
import { prisma } from './prisma.js';
import { authenticateToken } from './auth.js';
import { notifyNewMessage } from './notifications.js';
import { translateText } from './ai.js';
import { createAndBroadcastMessage } from './messageService.js';

const router = express.Router();
router.use(authenticateToken);

const LOCATION_DURATIONS = new Set([900, 3600, 28800]);
const DISAPPEARING_DURATIONS = new Set([0, 86400, 604800, 2592000]);

function translationRateLimit(req, res, next) {
  const userId = req.userId || req.user?.id || req.ip;
  const result = rateLimit(`one-to-one-translate:${userId}`, { limit: 20, windowMs: 60 * 60 * 1000 });
  if (!result.ok) return res.status(429).json({ error: 'Translation limit reached. Try again later.', code: 'TRANSLATION_RATE_LIMIT' });
  next();
}

function uploadRateLimit(req, res, next) {
  const userId = req.userId || req.user?.id || req.ip;
  const result = rateLimit(`one-to-one-upload:${userId}`, { limit: 40, windowMs: 15 * 60 * 1000 });
  if (!result.ok) return res.status(429).json({ error: 'Too many uploads. Try again later.', code: 'UPLOAD_RATE_LIMIT' });
  next();
}

async function getConversation(conversationId, userId) {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { id: true, user1Id: true, user2Id: true, disappearingSeconds: true },
  });
  if (!conversation) return { error: 'Conversation not found', status: 404 };
  if (conversation.user1Id !== userId && conversation.user2Id !== userId) {
    return { error: 'You do not have access to this conversation', status: 403 };
  }
  return { conversation };
}

async function getDirectMessage(messageId, userId) {
  const message = await prisma.message.findFirst({
    where: { id: messageId, conversationId: { not: null } },
    include: { conversation: { select: { user1Id: true, user2Id: true } } },
  });
  if (!message) return { error: 'Message not found', status: 404 };
  if (message.conversation.user1Id !== userId && message.conversation.user2Id !== userId) {
    return { error: 'You do not have access to this message', status: 403 };
  }
  return { message };
}

function parseCallMeta(message) {
  if (!message || message.kind !== 'call') return null;
  if (message.callMeta && typeof message.callMeta === 'object') return message.callMeta;
  try {
    const raw = String(message.content || '');
    const jsonPart = raw.split('\n')[0].trim();
    const parsed = JSON.parse(jsonPart);
    if (parsed && typeof parsed === 'object' && parsed.v === 1) return parsed;
  } catch (_) {}
  return null;
}

function serializeMessage(message) {
  if (!message || typeof message !== 'object') return message;
  const callMeta = parseCallMeta(message);
  return {
    ...message,
    ...(callMeta ? { callMeta } : {}),
    attachments: Array.isArray(message.attachments)
      ? message.attachments.map((attachment) => ({
          ...attachment,
          fileSize: typeof attachment.fileSize === 'bigint' ? Number(attachment.fileSize) : attachment.fileSize,
        }))
      : message.attachments,
  };
}

function emitToConversation(io, conversationId, userIds, event, payload) {
  try {
    io?.to(`conversation:${conversationId}`).emit(event, payload);
    for (const id of userIds) if (id) io?.to(`user:${id}`).emit(event, payload);
  } catch (error) {
    console.error(`[one-to-one] ${event} broadcast failed:`, error?.message || error);
  }
}


const dmMimeTypes = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/pdf', 'text/plain', 'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-wav', 'audio/aac', 'audio/x-m4a',
]);
const dmUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => dmMimeTypes.has(String(file.mimetype || '').toLowerCase().split(';')[0])
    ? cb(null, true)
    : cb(new Error('This file type is not supported')),
});

router.post('/upload', uploadRateLimit, (req, res, next) => {
  dmUpload.single('file')(req, res, (error) => {
    if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'File must be under 5MB' : error.message || 'Upload failed' });
    next();
  });
}, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    if (!req.file) return res.status(400).json({ error: 'Choose a file first' });
    const mimeType = String(req.file.mimetype || '').toLowerCase().split(';')[0];
    const fileUrl = `data:${mimeType};base64,${req.file.buffer.toString('base64')}`;
    const attachment = await prisma.attachment.create({
      data: {
        uploadedBy: userId,
        fileName: String(req.file.originalname || 'attachment').slice(0, 255),
        fileSize: BigInt(req.file.size || 0),
        fileType: String(mimeType.split('/')[1] || 'file').slice(0, 100),
        fileUrl,
        mimeType: mimeType.slice(0, 100),
      },
    });
    return res.status(201).json({ success: true, data: { attachment: {
      id: attachment.id, fileUrl: attachment.fileUrl, mimeType: attachment.mimeType,
      fileName: attachment.fileName, fileSize: Number(attachment.fileSize),
    } } });
  } catch (error) {
    console.error('[one-to-one] upload:', error?.message || error);
    return res.status(500).json({ error: 'Could not upload this file' });
  }
});

router.get('/conversations/:conversationId/messages', async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const access = await getConversation(req.params.conversationId, userId);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 80, 1), 100);
    const rows = await prisma.message.findMany({
      where: {
        conversationId: access.conversation.id,
        isDeleted: false,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      orderBy: { createdAt: 'desc' }, take: limit,
      include: {
        sender: { select: { id: true, username: true, displayName: true, avatar: true, avatarColor: true } },
        replyTo: { select: { id: true, content: true, isDeleted: true, sender: { select: { displayName: true } } } },
        reactions: true, attachments: true,
      },
    });
    const ids = rows.map((m) => m.id);
    const [hidden, stars] = await Promise.all([
      prisma.messageHide.findMany({ where: { userId, messageId: { in: ids } }, select: { messageId: true } }),
      prisma.starredMessage.findMany({ where: { userId, messageId: { in: ids } }, select: { messageId: true } }),
    ]);
    const hiddenIds = new Set(hidden.map((x) => x.messageId));
    const starredIds = new Set(stars.map((x) => x.messageId));
    const messages = rows.filter((m) => !hiddenIds.has(m.id)).reverse().map((m) => ({
      ...m, isStarredByMe: starredIds.has(m.id),
      attachments: (m.attachments || []).map((a) => ({ ...a, fileSize: typeof a.fileSize === 'bigint' ? Number(a.fileSize) : a.fileSize })),
    }));
    return res.json({ success: true, data: { messages, total: messages.length, limit } });
  } catch (error) {
    console.error('[one-to-one] load messages:', error?.message || error);
    return res.status(500).json({ error: 'Could not load messages' });
  }
});

router.post('/conversations/:conversationId/messages', async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const access = await getConversation(req.params.conversationId, userId);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const conversation = access.conversation;
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    const replyToId = req.body?.replyToId ? String(req.body.replyToId) : null;
    const requestedKind = String(req.body?.kind || 'text').toLowerCase();
    const attachmentIds = Array.isArray(req.body?.attachmentIds)
      ? [...new Set(req.body.attachmentIds.map((id) => String(id).trim()).filter(Boolean))]
      : [];
    const clientMessageId = req.body?.clientMessageId || req.body?.client_message_id || null;

    if ((!content && !attachmentIds.length) || content.length > 5000) {
      return res.status(400).json({ error: 'Enter a message or attach a file', code: 'EMPTY_CONTENT' });
    }
    if (!attachmentIds.length && !['text', 'sticker'].includes(requestedKind)) {
      return res.status(400).json({ error: 'Unsupported message type', code: 'INVALID_MESSAGE_KIND' });
    }

    if (attachmentIds.length) {
      const pending = await prisma.attachment.findMany({
        where: { id: { in: attachmentIds }, uploadedBy: userId, messageId: null },
      });
      if (pending.length !== attachmentIds.length) {
        return res.status(400).json({ error: 'One or more attachments are unavailable', code: 'ATTACHMENT_UNAVAILABLE' });
      }
      if (pending.some((item) => !dmMimeTypes.has(String(item.mimeType || '').toLowerCase().split(';')[0]))) {
        return res.status(400).json({ error: 'One or more attachments use an unsupported file type', code: 'ATTACHMENT_TYPE_UNSUPPORTED' });
      }
    }

    const now = new Date();
    const expiresAt = conversation.disappearingSeconds
      ? new Date(now.getTime() + conversation.disappearingSeconds * 1000)
      : null;

    let kind = requestedKind === 'sticker' ? 'sticker' : 'text';
    if (attachmentIds.length) kind = 'file';

    const io = req.app.get('io');
    const result = await createAndBroadcastMessage(prisma, io, {
      userId,
      conversationId: conversation.id,
      content,
      replyToId,
      attachmentIds,
      clientMessageId,
      kind,
      expiresAt,
    });

    if (attachmentIds.length && result.message?.attachments?.length && !result.duplicate) {
      try {
        const atts = result.message.attachments;
        const kindForMime = (mime) => {
          if (!mime) return 'file';
          if (String(mime).startsWith('audio/')) return 'audio';
          if (mime === 'image/gif') return 'gif';
          if (String(mime).startsWith('image/')) return 'photo';
          return 'file';
        };
        const refined = atts.length === 1 ? kindForMime(atts[0].mimeType) : 'file';
        if (refined !== result.message.kind) {
          await prisma.message.update({ where: { id: result.message.id }, data: { kind: refined } });
          result.message.kind = refined;
        }
      } catch (_) {}
    }

    const status = result.duplicate ? 200 : 201;
    return res.status(status).json({
      success: true,
      data: { message: { ...result.message, isStarredByMe: false } },
      ...(result.duplicate ? { duplicate: true } : {}),
    });
  } catch (error) {
    if (error?.code === 'ATTACHMENT_UNAVAILABLE') {
      return res.status(400).json({ error: 'One or more attachments are unavailable', code: error.code });
    }
    if (error?.code === 'ATTACHMENT_TYPE_UNSUPPORTED') {
      return res.status(400).json({ error: 'One or more attachments use an unsupported file type', code: error.code });
    }
    if (error?.status && error.status < 500) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    console.error('[one-to-one] send message:', error?.message || error);
    return res.status(500).json({ error: 'Could not send message', code: 'SEND_ERROR' });
  }
});

router.post('/messages/:messageId/translate', translationRateLimit, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const found = await getDirectMessage(req.params.messageId, userId);
    if (found.error) return res.status(found.status).json({ error: found.error });
    if (found.message.isDeleted) return res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
    const targetLanguage = typeof req.body?.targetLanguage === 'string' ? req.body.targetLanguage.trim() : '';
    if (!targetLanguage || targetLanguage.length > 60) {
      return res.status(400).json({ error: 'Choose a target language', code: 'INVALID_TARGET_LANGUAGE' });
    }
    if (!String(found.message.content || '').trim()) {
      return res.status(400).json({ error: 'This message has no text to translate', code: 'NO_TEXT' });
    }
    const translation = await translateText(found.message.content, targetLanguage);
    return res.json({ success: true, data: { messageId: found.message.id, targetLanguage, translation } });
  } catch (error) {
    if (error?.message === 'NO_KEY') {
      return res.status(503).json({ error: 'Translation is not available right now', code: 'AI_NOT_CONFIGURED' });
    }
    if (error?.message === 'INVALID_TRANSLATION_INPUT') {
      return res.status(400).json({ error: 'The message is too long to translate', code: 'INVALID_TRANSLATION_INPUT' });
    }
    console.error('[one-to-one] translate message:', error?.message || error);
    return res.status(502).json({ error: 'Translation is temporarily unavailable', code: 'AI_UPSTREAM' });
  }
});

router.post('/messages/:messageId/star', async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const found = await getDirectMessage(req.params.messageId, userId);
    if (found.error) return res.status(found.status).json({ error: found.error });
    if (found.message.isDeleted) return res.status(404).json({ error: 'Message not found' });
    const star = await prisma.starredMessage.upsert({
      where: { messageId_userId: { messageId: found.message.id, userId } },
      create: { messageId: found.message.id, userId },
      update: {},
    });
    return res.status(200).json({ success: true, data: { starred: true, star } });
  } catch (error) {
    console.error('[one-to-one] star message:', error?.message || error);
    return res.status(500).json({ error: 'Could not star message' });
  }
});

router.delete('/messages/:messageId/star', async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const found = await getDirectMessage(req.params.messageId, userId);
    if (found.error) return res.status(found.status).json({ error: found.error });
    await prisma.starredMessage.deleteMany({ where: { messageId: found.message.id, userId } });
    return res.status(200).json({ success: true, data: { starred: false } });
  } catch (error) {
    console.error('[one-to-one] unstar message:', error?.message || error);
    return res.status(500).json({ error: 'Could not unstar message' });
  }
});

export default router;
