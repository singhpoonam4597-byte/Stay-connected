import express from 'express';
import { prisma } from './prisma.js';
import { canUserPerformAction } from './permissionService.js';

const router = express.Router();
const include = {
  group: { select: { id: true, name: true, description: true, avatar: true, createdById: true } },
  inviter: { select: { id: true, username: true, displayName: true, avatar: true } },
  invitee: { select: { id: true, username: true, displayName: true, avatar: true } },
};

async function expirePending(userFilter = {}) {
  await prisma.groupInvitation.updateMany({
    where: { status: 'pending', expiresAt: { lte: new Date() }, ...userFilter },
    data: { status: 'expired', respondedAt: new Date() },
  });
}

router.get('/incoming', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    await expirePending({ inviteeId: userId });
    const invitations = await prisma.groupInvitation.findMany({ where: { inviteeId: userId, status: 'pending' }, include, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: { invitations } });
  } catch (error) {
    console.error('Incoming group invitations error:', error);
    res.status(500).json({ error: 'Could not load group invitations', code: 'GROUP_INVITATION_ERROR' });
  }
});

router.get('/outgoing', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    await expirePending({ inviterId: userId });
    const invitations = await prisma.groupInvitation.findMany({ where: { inviterId: userId, status: 'pending' }, include, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: { invitations } });
  } catch (error) {
    console.error('Outgoing group invitations error:', error);
    res.status(500).json({ error: 'Could not load sent group invitations', code: 'GROUP_INVITATION_ERROR' });
  }
});

router.post('/', async (req, res) => {
  const inviterId = req.userId || req.user?.id;
  try {
    const groupId = String(req.body?.groupId || '').trim();
    const raw = String(req.body?.userId || req.body?.inviteeId || req.body?.username || '').trim().replace(/^@/, '');
    if (!groupId || !raw) return res.status(400).json({ error: 'Group and invitee are required', code: 'MISSING_FIELDS' });
    const [group, invitee] = await Promise.all([
      prisma.group.findUnique({ where: { id: groupId }, select: { id: true } }),
      prisma.user.findFirst({ where: { OR: [{ id: raw }, { username: { equals: raw, mode: 'insensitive' } }] }, select: { id: true } }),
    ]);
    if (!group) return res.status(404).json({ error: 'Group not found', code: 'GROUP_NOT_FOUND' });
    if (!invitee) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
    if (invitee.id === inviterId) return res.status(400).json({ error: 'You cannot invite yourself', code: 'SELF_INVITE' });
    const actor = await prisma.groupMember.findFirst({ where: { groupId, userId: inviterId }, select: { role: true } });
    if (!actor || !['admin', 'owner'].includes(actor.role)) return res.status(403).json({ error: 'Only group admins can invite members', code: 'NOT_AUTHORIZED' });
    if (await prisma.groupMember.findFirst({ where: { groupId, userId: invitee.id }, select: { id: true } })) return res.status(409).json({ error: 'User is already a member', code: 'ALREADY_MEMBER' });
    if (!(await canUserPerformAction(prisma, { actorId: inviterId, ownerId: invitee.id, action: 'groupInvitations' }))) {
      return res.status(403).json({ error: 'This user is not accepting group invitations from you', code: 'INVITATION_NOT_ALLOWED' });
    }
    const existing = await prisma.groupInvitation.findUnique({ where: { groupId_inviteeId: { groupId, inviteeId: invitee.id } } });
    if (existing?.status === 'pending' && (!existing.expiresAt || existing.expiresAt > new Date())) return res.status(409).json({ error: 'An invitation is already pending', code: 'INVITATION_PENDING' });
    if (existing?.status === 'accepted') return res.status(409).json({ error: 'This invitation was already accepted', code: 'ALREADY_MEMBER' });
    const data = { inviterId, status: 'pending', expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), respondedAt: null };
    const invitation = existing
      ? await prisma.groupInvitation.update({ where: { id: existing.id }, data, include })
      : await prisma.groupInvitation.create({ data: { groupId, inviteeId: invitee.id, ...data }, include });
    res.status(201).json({ success: true, data: { invitation } });
  } catch (error) {
    console.error('Create group invitation error:', error);
    res.status(500).json({ error: 'Could not create group invitation', code: 'GROUP_INVITATION_ERROR' });
  }
});

router.post('/:invitationId/accept', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const invitation = await prisma.groupInvitation.findUnique({ where: { id: req.params.invitationId } });
    if (!invitation || invitation.inviteeId !== userId || invitation.status !== 'pending') return res.status(404).json({ error: 'Pending invitation not found', code: 'INVITATION_NOT_FOUND' });
    if (invitation.expiresAt && invitation.expiresAt <= new Date()) {
      await prisma.groupInvitation.update({ where: { id: invitation.id }, data: { status: 'expired', respondedAt: new Date() } });
      return res.status(410).json({ error: 'Invitation has expired', code: 'INVITATION_EXPIRED' });
    }
    const accepted = await prisma.$transaction(async (tx) => {
      if (!(await canUserPerformAction(tx, { actorId: invitation.inviterId, ownerId: userId, action: 'groupInvitations' }))) {
        throw Object.assign(new Error('This invitation cannot be accepted while blocked or restricted'), { code: 'INVITATION_NOT_ALLOWED' });
      }
      const claimed = await tx.groupInvitation.updateMany({
        where: { id: invitation.id, inviteeId: userId, status: 'pending', OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        data: { status: 'accepted', respondedAt: new Date() },
      });
      if (!claimed.count) throw Object.assign(new Error('Invitation has already been handled or expired'), { code: 'INVITATION_NOT_PENDING' });
      const member = await tx.groupMember.findFirst({ where: { groupId: invitation.groupId, userId }, select: { id: true } });
      if (!member) await tx.groupMember.create({ data: { groupId: invitation.groupId, userId, role: 'member' } });
      return tx.groupInvitation.findUnique({ where: { id: invitation.id }, include });
    });
    req.app.get('io')?.to(`user:${userId}`).emit('group:member-added', { groupId: invitation.groupId });
    res.json({ success: true, data: { invitation: accepted, joined: true } });
  } catch (error) {
    console.error('Accept group invitation error:', error);
    if (error?.code === 'INVITATION_NOT_ALLOWED') return res.status(403).json({ error: error.message, code: error.code });
    if (error?.code === 'INVITATION_NOT_PENDING') return res.status(409).json({ error: error.message, code: error.code });
    res.status(500).json({ error: 'Could not accept group invitation', code: 'GROUP_INVITATION_ERROR' });
  }
});

router.post('/:invitationId/decline', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const result = await prisma.groupInvitation.updateMany({ where: { id: req.params.invitationId, inviteeId: userId, status: 'pending' }, data: { status: 'declined', respondedAt: new Date() } });
    if (!result.count) return res.status(404).json({ error: 'Pending invitation not found', code: 'INVITATION_NOT_FOUND' });
    res.json({ success: true });
  } catch (error) {
    console.error('Decline group invitation error:', error);
    res.status(500).json({ error: 'Could not decline invitation', code: 'GROUP_INVITATION_ERROR' });
  }
});

router.delete('/:invitationId', async (req, res) => {
  const userId = req.userId || req.user?.id;
  try {
    const result = await prisma.groupInvitation.updateMany({ where: { id: req.params.invitationId, inviterId: userId, status: 'pending' }, data: { status: 'cancelled', respondedAt: new Date() } });
    if (!result.count) return res.status(404).json({ error: 'Sent pending invitation not found', code: 'INVITATION_NOT_FOUND' });
    res.json({ success: true });
  } catch (error) {
    console.error('Cancel group invitation error:', error);
    res.status(500).json({ error: 'Could not cancel invitation', code: 'GROUP_INVITATION_ERROR' });
  }
});

export default router;
