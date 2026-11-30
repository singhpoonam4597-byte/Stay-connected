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
