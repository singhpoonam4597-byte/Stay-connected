import express from 'express';
import { prisma } from './prisma.js';

const router = express.Router();
const AUDIENCES = new Set(['everyone', 'connections', 'nobody', 'custom']);
const PRIVACY_FIELDS = [
  'whoCanMessage',
  'whoCanSendConnectionRequests',
  'whoCanInviteToGroups',
  'whoCanVoiceCall',
  'whoCanVideoCall',
  'whoCanSeeProfile',
  'whoCanSeeProfilePhoto',
  'whoCanSeeBio',
  'whoCanSeeOnlineStatus',
  'whoCanSeeLastSeen',
  'usernameDiscovery',
];
const BOOLEAN_FIELDS = ['notificationsEnabled', 'soundEnabled', 'showReadReceipts', 'showOnlineStatus', 'showTypingIndicators'];
const SUPPORTED_LANGUAGES = new Set(['en', 'hi', 'es', 'ja']);

export function validateSettingsPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: { error: 'Settings must be an object', code: 'INVALID_SETTINGS' } };
  }
  const updateData = {};
  for (const field of BOOLEAN_FIELDS) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== 'boolean') return { error: { error: `${field} must be a boolean`, code: 'INVALID_SETTING' } };
      updateData[field] = body[field];
    }
  }
  for (const field of PRIVACY_FIELDS) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== 'string' || !AUDIENCES.has(body[field])) {
        return { error: { error: `${field} must be everyone, connections, nobody, or custom`, code: 'INVALID_PRIVACY_AUDIENCE' } };
      }
      updateData[field] = body[field];
    }
  }
  if (body.allowUnknownMessages !== undefined) {
    if (typeof body.allowUnknownMessages !== 'boolean') return { error: { error: 'allowUnknownMessages must be a boolean', code: 'INVALID_SETTING' } };
    updateData.allowUnknownMessages = body.allowUnknownMessages;
    if (body.whoCanMessage === undefined) updateData.whoCanMessage = body.allowUnknownMessages ? 'everyone' : 'connections';
  }
  if (body.whoCanSeeOnlineStatus !== undefined) {
    updateData.showOnlineStatus = body.whoCanSeeOnlineStatus !== 'nobody';
  } else if (body.showOnlineStatus !== undefined) {
    updateData.whoCanSeeOnlineStatus = body.showOnlineStatus ? 'everyone' : 'nobody';
  }
  if (body.theme !== undefined) {
    if (typeof body.theme !== 'string' || !['light', 'dark', 'auto'].includes(body.theme)) return { error: { error: 'Invalid theme', code: 'INVALID_THEME' } };
    updateData.theme = body.theme;
  }
  if (body.language !== undefined) {
    if (typeof body.language !== 'string' || !SUPPORTED_LANGUAGES.has(body.language)) return { error: { error: 'Unsupported language', code: 'INVALID_LANGUAGE' } };
    updateData.language = body.language;
  }
  if (!Object.keys(updateData).length) return { error: { error: 'No supported settings were provided', code: 'EMPTY_UPDATE' } };
  return { updateData };
}

function currentUserId(req) {
  return req.user?.id || req.userId || null;
}

async function ensureSettings(userId) {
  return prisma.userSettings.upsert({
    where: { userId },
    create: { userId },
    update: {},
  });
}

router.get('/', async (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Unauthorized', code: 'NO_USER' });
  try {
    const settings = await ensureSettings(userId);
    res.status(200).json({ success: true, data: { settings } });
  } catch (error) {
    console.error('Get settings error:', error);
    res.status(500).json({ error: 'Failed to fetch settings', code: 'FETCH_ERROR' });
  }
});

router.patch('/', async (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Unauthorized', code: 'NO_USER' });
  try {
    const validation = validateSettingsPayload(req.body || {});
    if (validation.error) return res.status(400).json(validation.error);
    const updateData = validation.updateData;
    const settings = await prisma.userSettings.upsert({
      where: { userId },
      create: { userId, ...updateData },
      update: updateData,
    });

    // Keep the existing presence cache in sync; presence sockets will re-check
    // the persisted setting before publishing any subsequent updates.
    if (updateData.showOnlineStatus === false || updateData.whoCanSeeOnlineStatus === 'nobody') {
      await prisma.user.update({ where: { id: userId }, data: { isOnline: false } });
    }
    res.status(200).json({ success: true, data: { settings } });
  } catch (error) {
    console.error('Update settings error:', error);
    res.status(500).json({ error: 'Failed to update settings', code: 'UPDATE_ERROR' });
  }
});

export default router;
