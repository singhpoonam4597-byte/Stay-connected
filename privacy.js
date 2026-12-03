import express from 'express';
import { prisma } from './prisma.js';
import { PRIVACY_ACTIONS } from './permissionService.js';

const router = express.Router();
const userSelect = { id: true, username: true, displayName: true, avatar: true };

async function resolveUser(rawValue) {
  const raw = String(rawValue || '').trim().replace(/^@/, '');
  if (!raw) return null;
  return prisma.user.findFirst({ where: { OR: [{ id: raw }, { username: { equals: raw, mode: 'insensitive' } }] }, select: { id: true, username: true } });
}

router.get('/checkup', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const [settings, blockedCount, restrictedCount, exceptionCount, pendingMessageRequests, pendingGroupInvitations] = await Promise.all([
      prisma.userSettings.findUnique({ where: { userId } }),
      prisma.blockedUser.count({ where: { blockerId: userId } }),
      prisma.restrictedUser.count({ where: { restrictorId: userId } }),
      prisma.privacyException.count({ where: { ownerId: userId } }),
      prisma.messageRequest.count({ where: { recipientId: userId, status: 'pending' } }),
      prisma.groupInvitation.count({ where: { inviteeId: userId, status: 'pending' } }),
    ]);
    res.json({ success: true, data: { settings, counts: { blockedUsers: blockedCount, restrictedUsers: restrictedCount, exceptions: exceptionCount, pendingMessageRequests, pendingGroupInvitations } } });
  } catch (error) {
    console.error('Privacy checkup error:', error);
    res.status(500).json({ error: 'Could not load privacy checkup', code: 'PRIVACY_ERROR' });
  }
});

router.get('/exceptions', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const exceptions = await prisma.privacyException.findMany({ where: { ownerId: userId }, include: { subject: { select: userSelect } }, orderBy: [{ category: 'asc' }, { createdAt: 'desc' }] });
    res.json({ success: true, data: { exceptions } });
  } catch (error) {
    console.error('List privacy exceptions error:', error);
    res.status(500).json({ error: 'Could not load privacy exceptions', code: 'PRIVACY_ERROR' });
  }
});

router.post('/exceptions', async (req, res) => {
  const ownerId = req.userId || req.user?.id;
  try {
    const subject = await resolveUser(req.body?.userId || req.body?.username);
    const { category, effect } = req.body || {};
    if (!subject) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
    if (subject.id === ownerId) return res.status(400).json({ error: 'A privacy exception cannot target yourself', code: 'SELF_EXCEPTION' });
    if (!PRIVACY_ACTIONS.includes(category)) return res.status(400).json({ error: 'Unsupported privacy category', code: 'INVALID_CATEGORY' });
    if (!['allow', 'deny'].includes(effect)) return res.status(400).json({ error: 'Effect must be allow or deny', code: 'INVALID_EFFECT' });
    const exception = await prisma.privacyException.upsert({
      where: { ownerId_subjectUserId_category: { ownerId, subjectUserId: subject.id, category } },
      create: { ownerId, subjectUserId: subject.id, category, effect },
      update: { effect },
      include: { subject: { select: userSelect } },
    });
    res.status(201).json({ success: true, data: { exception } });
  } catch (error) {
    console.error('Create privacy exception error:', error);
    res.status(500).json({ error: 'Could not save privacy exception', code: 'PRIVACY_ERROR' });
  }
});

router.patch('/exceptions/:exceptionId', async (req, res) => {
  const ownerId = req.userId || req.user?.id;
  const { category, effect } = req.body || {};
  if (category !== undefined && !PRIVACY_ACTIONS.includes(category)) return res.status(400).json({ error: 'Unsupported privacy category', code: 'INVALID_CATEGORY' });
  if (effect !== undefined && !['allow', 'deny'].includes(effect)) return res.status(400).json({ error: 'Effect must be allow or deny', code: 'INVALID_EFFECT' });
  if (category === undefined && effect === undefined) return res.status(400).json({ error: 'No exception changes provided', code: 'EMPTY_UPDATE' });
  try {
    const updated = await prisma.privacyException.updateMany({ where: { id: req.params.exceptionId, ownerId }, data: { ...(category !== undefined ? { category } : {}), ...(effect !== undefined ? { effect } : {}) } });
    if (!updated.count) return res.status(404).json({ error: 'Privacy exception not found', code: 'EXCEPTION_NOT_FOUND' });
    const exception = await prisma.privacyException.findUnique({ where: { id: req.params.exceptionId }, include: { subject: { select: userSelect } } });
    res.json({ success: true, data: { exception } });
  } catch (error) {
    console.error('Update privacy exception error:', error);
    res.status(500).json({ error: 'Could not update privacy exception', code: 'PRIVACY_ERROR' });
  }
});

router.delete('/exceptions/:exceptionId', async (req, res) => {
  const ownerId = req.userId || req.user?.id;
  try {
    const result = await prisma.privacyException.deleteMany({ where: { id: req.params.exceptionId, ownerId } });
    if (!result.count) return res.status(404).json({ error: 'Privacy exception not found', code: 'EXCEPTION_NOT_FOUND' });
    res.json({ success: true });
  } catch (error) {
    console.error('Delete privacy exception error:', error);
    res.status(500).json({ error: 'Could not delete privacy exception', code: 'PRIVACY_ERROR' });
  }
});

router.get('/restricted', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const users = await prisma.restrictedUser.findMany({ where: { restrictorId: userId }, include: { restricted: { select: userSelect } }, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: { restrictedUsers: users } });
  } catch (error) {
    console.error('List restricted users error:', error);
    res.status(500).json({ error: 'Could not load restricted users', code: 'PRIVACY_ERROR' });
  }
});

router.post('/restricted', async (req, res) => {
  const restrictorId = req.userId || req.user?.id;
  try {
    const target = await resolveUser(req.body?.userId || req.body?.username);
    if (!target) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
    if (target.id === restrictorId) return res.status(400).json({ error: 'You cannot restrict yourself', code: 'SELF_RESTRICT' });
    const restricted = await prisma.restrictedUser.upsert({ where: { restrictorId_restrictedId: { restrictorId, restrictedId: target.id } }, create: { restrictorId, restrictedId: target.id }, update: {}, include: { restricted: { select: userSelect } } });
    res.status(201).json({ success: true, data: { restrictedUser: restricted } });
  } catch (error) {
    console.error('Restrict user error:', error);
    res.status(500).json({ error: 'Could not restrict user', code: 'PRIVACY_ERROR' });
  }
});

router.delete('/restricted/:userId', async (req, res) => {
  const restrictorId = req.userId || req.user?.id;
  try {
    const target = await resolveUser(req.params.userId);
    if (!target) return res.status(404).json({ error: 'Restricted user not found', code: 'USER_NOT_FOUND' });
    const result = await prisma.restrictedUser.deleteMany({ where: { restrictorId, restrictedId: target.id } });
    if (!result.count) return res.status(404).json({ error: 'User is not restricted', code: 'NOT_RESTRICTED' });
    res.json({ success: true });
  } catch (error) {
    console.error('Unrestrict user error:', error);
    res.status(500).json({ error: 'Could not remove restriction', code: 'PRIVACY_ERROR' });
  }
});

export default router;
