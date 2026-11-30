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
    if (!dmMimeTypes.has(mimeType)) return res.status(400).json({ error: 'This file type is not supported' });
    // rest of upload logic continues in full file...
    res.status(501).json({ error: 'Upload handler incomplete in this push - full file required' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
