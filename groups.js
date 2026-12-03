import express from 'express';
import { prisma } from './prisma.js';
import { authenticateToken } from './jwt.js';
import { canUserPerformAction } from './permissionService.js';

const router = express.Router();

function evictFromGroup(io, groupId, userIds) {
  const removed = new Set(userIds);
  for (const userId of removed) io?.to(`user:${userId}`).emit('group:member-removed', { groupId });
  for (const connectedSocket of io?.sockets?.sockets?.values?.() || []) {
    if (removed.has(connectedSocket.userId)) connectedSocket.leave(`group:${groupId}`);
  }
}

const requireGroupMembership = async (req, res, next) => {
  try {
    const userId = req.user?.id || req.userId;
    const { groupId } = req.params;
    if (!groupId) {
      return res.status(400).json({ error: 'Group ID is required', code: 'MISSING_GROUP_ID' });
    }
    const member = await prisma.groupMember.findFirst({ where: { groupId, userId } });
    if (!member) {
      return res.status(403).json({ error: 'You do not have access to this group', code: 'NO_ACCESS' });
    }
    next();
  } catch (error) {
    next(error);
  }
};

const requireGroupAdmin = async (req, res, next) => {
  try {
    const userId = req.user?.id || req.userId;
    const { groupId } = req.params;
    if (!groupId) {
      return res.status(400).json({ error: 'Group ID is required', code: 'MISSING_GROUP_ID' });
    }
    const member = await prisma.groupMember.findFirst({ where: { groupId, userId } });
    if (!member || !['admin', 'owner'].includes(member.role)) {
      return res.status(403).json({ error: 'You do not have admin permissions for this group', code: 'NOT_AUTHORIZED' });
    }
    next();
  } catch (error) {
    next(error);
  }
};

router.post('/', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized', code: 'NO_USER' });
    }
    const body = req.body || {};
    const name = body.name;
    const description = body.description;
    const isPublic = body.isPublic === true;
    let raw = body.memberIds || body.members || body.userIds || [];
    if (!Array.isArray(raw)) raw = [];
    let memberIds = [
      ...new Set(
        raw
          .map((m) => (typeof m === 'object' && m ? m.id || m.userId : m))
          .filter((id) => id != null && String(id) !== String(userId))
          .map((id) => String(id))
      ),
    ];

    if (!name || String(name).trim().length === 0) {
      return res.status(400).json({ error: 'Group name is required', code: 'MISSING_NAME' });
    }
    if (String(name).length > 100) {
      return res.status(400).json({ error: 'Group name must be less than 100 characters', code: 'NAME_TOO_LONG' });
    }
    if (description && String(description).length > 500) {
      return res.status(400).json({ error: 'Group description must be less than 500 characters', code: 'DESCRIPTION_TOO_LONG' });
    }
    if (memberIds.length === 0) {
      return res.status(400).json({
        error: 'Add at least one member to the group',
        code: 'NO_MEMBERS',
      });
    }

    const found = await prisma.user.findMany({
      where: { id: { in: memberIds } },
      select: { id: true },
    });
    const ok = new Set(found.map((u) => String(u.id)));
    memberIds = memberIds.filter((id) => ok.has(String(id)));
    if (memberIds.length === 0) {
      return res.status(400).json({
        error: 'None of the selected members were found. Search again and pick people from the list.',
        code: 'MEMBERS_NOT_FOUND',
      });
    }

    const eligibleInvitees = [];
    for (const id of memberIds) {
      if (await canUserPerformAction(prisma, { actorId: userId, ownerId: id, action: 'groupInvitations' })) eligibleInvitees.push(id);
    }
    if (!eligibleInvitees.length) return res.status(403).json({ error: 'None of the selected users can receive a group invitation', code: 'INVITATION_NOT_ALLOWED' });

    const group = await prisma.$transaction(async (tx) => {
      const created = await tx.group.create({
        data: {
          name: String(name).trim(),
          description: description ? String(description).trim() : null,
          createdById: userId,
          isPublic,
          members: { create: [{ userId, role: 'owner' }] },
        },
        include: {
          members: { include: { user: { select: { id: true, username: true, displayName: true, avatar: true, avatarColor: true, isOnline: true } } } },
          createdBy: { select: { id: true, username: true, displayName: true, avatar: true } },
          _count: { select: { messages: true, members: true } },
        },
      });
      await tx.groupInvitation.createMany({
        data: eligibleInvitees.map((inviteeId) => ({ groupId: created.id, inviterId: userId, inviteeId, expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) })),
        skipDuplicates: true,
      });
      return created;
    });
    res.status(201).json({ success: true, data: { group, invitationsSent: eligibleInvitees.length } });
  } catch (error) {
    console.error('Create group error:', error);
    res.status(500).json({
      error: error?.message || 'Failed to create group',
      code: 'CREATE_ERROR',
    });
  }
});

router.get('/', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { limit = 50, offset = 0 } = req.query;
    const groups = await prisma.group.findMany({
      where: { members: { some: { userId } } },
      include: {
        createdBy: { select: { id: true, username: true, displayName: true, avatar: true } },
        members: {
          include: {
            user: { select: { id: true, username: true, displayName: true, avatar: true } },
          },
        },
        _count: { select: { messages: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: Math.min(parseInt(limit) || 50, 100),
      skip: Math.max(parseInt(offset) || 0, 0),
    });
    const total = await prisma.group.count({ where: { members: { some: { userId } } } });
    res.status(200).json({
      success: true,
      data: {
        groups,
        total,
        limit: Math.min(parseInt(limit) || 50, 100),
        offset: Math.max(parseInt(offset) || 0, 0),
      },
    });
  } catch (error) {
    console.error('Get groups error:', error);
    res.status(500).json({ error: 'Failed to fetch groups', code: 'FETCH_ERROR' });
  }
});

router.get('/:groupId', authenticateToken, requireGroupMembership, async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await prisma.group.findUnique({
      where: { id: groupId },
      include: {
        createdBy: { select: { id: true, username: true, displayName: true, avatar: true } },
        members: {
          include: {
            user: {
              select: {
                id: true,
                username: true,
                displayName: true,
                avatar: true,
                isOnline: true,
                isVerified: true,
              },
            },
          },
        },
        _count: { select: { messages: true } },
      },
    });
    if (!group) {
      return res.status(404).json({ error: 'Group not found', code: 'NOT_FOUND' });
    }
    res.status(200).json({ success: true, data: { group } });
  } catch (error) {
    console.error('Get group error:', error);
    res.status(500).json({ error: 'Failed to fetch group', code: 'FETCH_ERROR' });
  }
});

router.patch('/:groupId', authenticateToken, requireGroupAdmin, async (req, res) => {
  try {
    const { groupId } = req.params;
    const { name, description, isPublic } = req.body;
    const updateData = {};
    if (name !== undefined) {
      if (name.length > 100) {
        return res.status(400).json({ error: 'Group name must be less than 100 characters', code: 'NAME_TOO_LONG' });
      }
      updateData.name = name.trim();
    }
    if (description !== undefined) {
      if (description.length > 500) {
        return res.status(400).json({
          error: 'Group description must be less than 500 characters',
          code: 'DESCRIPTION_TOO_LONG',
        });
      }
      updateData.description = description.trim();
    }
    if (isPublic !== undefined) updateData.isPublic = isPublic;
    const updatedGroup = await prisma.group.update({
      where: { id: groupId },
      data: updateData,
      include: {
        members: {
          include: {
            user: { select: { id: true, username: true, displayName: true, avatar: true } },
          },
        },
        createdBy: { select: { id: true, username: true, displayName: true } },
        _count: { select: { messages: true } },
      },
    });
    res.status(200).json({ success: true, data: { group: updatedGroup } });
  } catch (error) {
    console.error('Update group error:', error);
    res.status(500).json({ error: 'Failed to update group', code: 'UPDATE_ERROR' });
  }
});

router.delete('/:groupId', authenticateToken, requireGroupAdmin, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { groupId } = req.params;
    const group = await prisma.group.findUnique({ where: { id: groupId } });
    if (group.createdById !== userId) {
      return res.status(403).json({ error: 'Only the group creator can delete the group', code: 'NOT_AUTHORIZED' });
    }
    const members = await prisma.groupMember.findMany({ where: { groupId }, select: { userId: true } });
    await prisma.group.delete({ where: { id: groupId } });
    evictFromGroup(req.app.get('io'), groupId, members.map((member) => member.userId));
    res.status(200).json({ success: true, message: 'Group deleted' });
  } catch (error) {
    console.error('Delete group error:', error);
    res.status(500).json({ error: 'Failed to delete group', code: 'DELETE_ERROR' });
  }
});

router.post('/:groupId/members', authenticateToken, requireGroupAdmin, async (req, res) => {
  try {
    const { groupId } = req.params;
    const body = req.body || {};
    const newMemberId = body.userId || body.memberId || body.id;
    if (!newMemberId) {
      return res.status(400).json({ error: 'User ID is required', code: 'MISSING_USER_ID' });
    }
    const user = await prisma.user.findUnique({ where: { id: newMemberId }, select: { id: true } });
    if (!user) {
      return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
    }
    const existingMember = await prisma.groupMember.findFirst({ where: { groupId, userId: newMemberId } });
    if (existingMember) {
      return res.status(409).json({ error: 'User is already a member of this group', code: 'ALREADY_MEMBER' });
    }
    const inviterId = req.user?.id || req.userId;
    if (!(await canUserPerformAction(prisma, { actorId: inviterId, ownerId: newMemberId, action: 'groupInvitations' }))) {
      return res.status(403).json({ error: 'This user is not accepting group invitations from you', code: 'INVITATION_NOT_ALLOWED' });
    }
    const existingInvitation = await prisma.groupInvitation.findUnique({ where: { groupId_inviteeId: { groupId, inviteeId: newMemberId } } });
    if (existingInvitation?.status === 'pending' && (!existingInvitation.expiresAt || existingInvitation.expiresAt > new Date())) {
      return res.status(409).json({ error: 'An invitation is already pending', code: 'INVITATION_PENDING' });
    }
    const invitationData = { inviterId, status: 'pending', expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), respondedAt: null };
    const invitation = existingInvitation
      ? await prisma.groupInvitation.update({ where: { id: existingInvitation.id }, data: invitationData })
      : await prisma.groupInvitation.create({ data: { groupId, inviteeId: newMemberId, ...invitationData } });
    res.status(202).json({ success: true, data: { invitation, pendingAcceptance: true } });
  } catch (error) {
    console.error('Add member error:', error);
    res.status(500).json({ error: 'Failed to add member', code: 'ADD_ERROR' });
  }
});

router.patch('/:groupId/members/:memberId', authenticateToken, requireGroupAdmin, async (req, res) => {
  try {
    const { groupId, memberId } = req.params;
    const { role } = req.body;
    const actorId = req.user?.id || req.userId;
    if (!['member', 'admin'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role', code: 'INVALID_ROLE' });
    }
    const group = await prisma.group.findUnique({ where: { id: groupId }, select: { createdById: true } });
    if (!group || group.createdById !== actorId) return res.status(403).json({ error: 'Only the group creator may change member roles', code: 'NOT_AUTHORIZED' });
    const member = await prisma.groupMember.findFirst({ where: { id: memberId, groupId } });
    if (!member) {
      return res.status(404).json({ error: 'Member not found', code: 'NOT_FOUND' });
    }
    if (member.userId === group.createdById) return res.status(400).json({ error: 'The creator retains the owner role', code: 'OWNER_ROLE_REQUIRED' });
    const updatedMember = await prisma.groupMember.update({
      where: { id: memberId },
      data: { role },
      include: {
        user: { select: { id: true, username: true, displayName: true, avatar: true } },
      },
    });
    res.status(200).json({ success: true, data: { member: updatedMember } });
  } catch (error) {
    console.error('Update member error:', error);
    res.status(500).json({ error: 'Failed to update member', code: 'UPDATE_ERROR' });
  }
});

router.delete('/:groupId/members/:memberId', authenticateToken, requireGroupAdmin, async (req, res) => {
  try {
    const { groupId, memberId } = req.params;
    const member = await prisma.groupMember.findFirst({ where: { id: memberId, groupId } });
    if (!member) {
      return res.status(404).json({ error: 'Member not found', code: 'NOT_FOUND' });
    }
    const actorId = req.user?.id || req.userId;
    const group = await prisma.group.findUnique({ where: { id: groupId }, select: { createdById: true } });
    const actor = await prisma.groupMember.findFirst({ where: { groupId, userId: actorId }, select: { role: true } });
    if (member.userId === group?.createdById || (member.role === 'admin' && group?.createdById !== actorId) || (actor?.role !== 'owner' && member.role !== 'member')) {
      return res.status(403).json({ error: 'You cannot remove this member', code: 'NOT_AUTHORIZED' });
    }
    await prisma.groupMember.delete({ where: { id: memberId } });
    evictFromGroup(req.app.get('io'), groupId, [member.userId]);
    res.status(200).json({ success: true, message: 'Member removed from group' });
  } catch (error) {
    console.error('Remove member error:', error);
    res.status(500).json({ error: 'Failed to remove member', code: 'REMOVE_ERROR' });
  }
});

router.get('/:groupId/messages', authenticateToken, requireGroupMembership, async (req, res) => {
  try {
    const { groupId } = req.params;
    const take = Math.min(parseInt(req.query.limit, 10) || 40, 80);
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    const where = {
      groupId,
      isDeleted: false,
      ...(before && !Number.isNaN(before.getTime()) ? { createdAt: { lt: before } } : {}),
    };
    const messages = await prisma.message.findMany({
      where,
      select: {
        id: true,
        content: true,
        senderId: true,
        groupId: true,
        conversationId: true,
        replyToId: true,
        isDeleted: true,
        isEdited: true,
        isPinned: true,
        createdAt: true,
        updatedAt: true,
        sender: {
          select: {
            id: true,
            username: true,
            displayName: true,
            avatar: true,
            avatarColor: true,
          },
        },
        replyTo: {
          select: {
            id: true,
            content: true,
            isDeleted: true,
            sender: { select: { displayName: true } },
          },
        },
        reactions: { select: { id: true, emoji: true, userId: true } },
        attachments: {
          select: {
            id: true,
            fileUrl: true,
            mimeType: true,
            fileName: true,
            fileSize: true,
            fileType: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
    const chronological = messages.reverse();
    res.status(200).json({
      success: true,
      data: {
        messages: chronological,
        limit: take,
        hasMore: messages.length >= take,
        nextBefore: chronological.length > 0 ? chronological[0].createdAt : null,
      },
    });
  } catch (error) {
    console.error('Get group messages error:', error);
    res.status(500).json({ error: 'Failed to fetch messages', code: 'FETCH_ERROR' });
  }
});

router.post('/:groupId/leave', authenticateToken, async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { groupId } = req.params;
    const member = await prisma.groupMember.findFirst({ where: { groupId, userId } });
    if (!member) {
      return res.status(404).json({ error: 'You are not a member of this group', code: 'NOT_MEMBER' });
    }
    const group = await prisma.group.findUnique({ where: { id: groupId } });
    if (group.createdById === userId) {
      return res.status(400).json({
        error: 'Group creator cannot leave. Delete the group instead',
        code: 'CREATOR_CANNOT_LEAVE',
      });
    }
    await prisma.groupMember.delete({ where: { id: member.id } });
    evictFromGroup(req.app.get('io'), groupId, [userId]);
    res.status(200).json({ success: true, message: 'You have left the group' });
  } catch (error) {
    console.error('Leave group error:', error);
    res.status(500).json({ error: 'Failed to leave group', code: 'LEAVE_ERROR' });
  }
});

export default router;
