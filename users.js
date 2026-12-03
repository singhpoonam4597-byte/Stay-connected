import express from 'express';
import { prisma } from './prisma.js';
import { areConnected, canSeePresence, canUserPerformAction } from './permissionService.js';

const router = express.Router();

async function checkNotBlocked(req, res, next) {
  try {
    const userId = req.user?.id || req.userId;
    const targetUserId = req.params.userId;
    if (!targetUserId || targetUserId === userId) return next();
    const blocked = await prisma.blockedUser.findFirst({
      where: {
        OR: [
          { blockerId: userId, blockedId: targetUserId },
          { blockerId: targetUserId, blockedId: userId },
        ],
      },
    });
    if (blocked) {
      return res.status(403).json({ error: 'You cannot perform this action with this user', code: 'USER_BLOCKED' });
    }
    next();
  } catch (error) {
    return res.status(500).json({ error: 'Database error', code: 'DB_ERROR' });
  }
}

async function getBlockedRelatedIds(currentUserId) {
  const rows = await prisma.blockedUser.findMany({
    where: { OR: [{ blockerId: currentUserId }, { blockedId: currentUserId }] },
    select: { blockerId: true, blockedId: true },
  });
  const ids = new Set();
  for (const r of rows) {
    if (r.blockerId !== currentUserId) ids.add(r.blockerId);
    if (r.blockedId !== currentUserId) ids.add(r.blockedId);
  }
  return [...ids];
}

const publicUserSelect = {
  id: true, username: true, displayName: true, avatar: true, avatarColor: true,
  bio: true, isVerified: true, isOnline: true, lastSeen: true, isPrivate: true,
};

router.get('/search', async (req, res) => {
  try {
    const { q, limit = 20 } = req.query;
    const currentUserId = req.user?.id || req.userId;
    if (!q || q.trim().length === 0) {
      return res.status(400).json({ error: 'Search query is required', code: 'MISSING_QUERY' });
    }
    const searchTerm = String(q).trim();
    const maxLimit = Math.min(parseInt(limit) || 20, 100);
    const excludedIds = await getBlockedRelatedIds(currentUserId);
    // Privacy: public users fuzzy-match; private users exact username only
    const users = await prisma.user.findMany({
      where: {
        AND: [
          { id: { not: currentUserId } },
          ...(excludedIds.length ? [{ id: { notIn: excludedIds } }] : []),
          {
            OR: [
              {
                AND: [
                  { isPrivate: false },
                  {
                    OR: [
                      { username: { contains: searchTerm, mode: 'insensitive' } },
                      { displayName: { contains: searchTerm, mode: 'insensitive' } },
                    ],
                  },
                ],
              },
              {
                AND: [
                  { isPrivate: true },
                  { username: { equals: searchTerm, mode: 'insensitive' } },
                ],
              },
            ],
          },
        ],
      },
      select: publicUserSelect,
      take: maxLimit,
      orderBy: [{ isVerified: 'desc' }, { lastSeen: 'desc' }],
    });
    const visibleUsers = [];
    for (const candidate of users) {
      if (!(await canUserPerformAction(prisma, { actorId: currentUserId, ownerId: candidate.id, action: 'usernameDiscovery' }))) continue;
      const profileVisible = await canUserPerformAction(prisma, { actorId: currentUserId, ownerId: candidate.id, action: 'profile' });
      const connected = await areConnected(prisma, currentUserId, candidate.id);
      let explicitProfileAllow = false;
      if (candidate.isPrivate && !connected) {
        const exception = await prisma.privacyException.findUnique({ where: { ownerId_subjectUserId_category: { ownerId: candidate.id, subjectUserId: currentUserId, category: 'profile' } }, select: { effect: true } });
        explicitProfileAllow = exception?.effect === 'allow';
      }
      if (candidate.isPrivate && !connected && !explicitProfileAllow) {
        visibleUsers.push({ id: candidate.id, username: candidate.username, isPrivate: true });
        continue;
      }
      const result = { ...candidate };
      if (!profileVisible) {
        result.displayName = null;
        result.avatar = null;
        result.avatarColor = null;
        result.bio = null;
      }
      if (!(await canUserPerformAction(prisma, { actorId: currentUserId, ownerId: candidate.id, action: 'profilePhoto' }))) result.avatar = null;
      if (!(await canUserPerformAction(prisma, { actorId: currentUserId, ownerId: candidate.id, action: 'bio' }))) result.bio = null;
      const [canSeeOnline, canSeeLastSeen] = await Promise.all([
        canSeePresence(prisma, { viewerId: currentUserId, ownerId: candidate.id, field: 'onlineStatus' }),
        canSeePresence(prisma, { viewerId: currentUserId, ownerId: candidate.id, field: 'lastSeen' }),
      ]);
      if (!canSeeOnline) result.isOnline = false;
      if (!canSeeLastSeen) result.lastSeen = null;
      visibleUsers.push(result);
    }
    res.status(200).json({ success: true, data: { users: visibleUsers, count: visibleUsers.length, query: searchTerm } });
  } catch (error) {
    console.error('Search users error:', error);
    res.status(500).json({ error: 'Failed to search users', code: 'SEARCH_ERROR' });
  }
});

router.get('/me/blocked', async (req, res) => {
  try {
    const currentUserId = req.user?.id || req.userId;
    const blockedUsers = await prisma.blockedUser.findMany({
      where: { blockerId: currentUserId },
      include: { blocked: { select: publicUserSelect } },
      orderBy: { createdAt: 'desc' },
    });
    res.status(200).json({
      success: true,
      data: {
        blockedUsers: blockedUsers.map((b) => ({
          blockId: b.id, user: b.blocked, blockedAt: b.createdAt,
        })),
        count: blockedUsers.length,
      },
    });
  } catch (error) {
    console.error('Get blocked users error:', error);
    res.status(500).json({ error: 'Failed to fetch blocked users' });
  }
});

router.patch('/me/profile', async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    const { displayName, bio, isPrivate, avatar, avatarColor, username } = req.body || {};
    const updateData = {};

    if (username !== undefined) {
      const u = String(username).trim().replace(/^@/, '').toLowerCase();
      if (u.length < 3 || u.length > 30) {
        return res.status(400).json({ error: 'Username must be 3–30 characters' });
      }
      if (!/^[a-z0-9_]+$/.test(u)) {
        return res.status(400).json({ error: 'Username: letters, numbers, underscore only' });
      }
      const taken = await prisma.user.findFirst({
        where: { username: u, id: { not: userId } },
        select: { id: true },
      });
      if (taken) return res.status(409).json({ error: 'Username is already taken' });
      updateData.username = u;
    }

    if (displayName !== undefined) {
      if (typeof displayName !== 'string' || displayName.trim().length === 0) {
        return res.status(400).json({ error: 'Display name cannot be empty' });
      }
      if (displayName.length > 100) {
        return res.status(400).json({ error: 'Display name is too long (max 100)' });
      }
      updateData.displayName = displayName.trim();
    }
    if (bio !== undefined) {
      if (typeof bio === 'string' && bio.length > 500) {
        return res.status(400).json({ error: 'Bio is too long (max 500)' });
      }
      updateData.bio = bio;
    }
    if (isPrivate !== undefined) {
      if (typeof isPrivate !== 'boolean') return res.status(400).json({ error: 'isPrivate must be a boolean' });
      updateData.isPrivate = isPrivate;
    }
    if (avatar !== undefined) {
      if (avatar === null || avatar === '') updateData.avatar = null;
      else if (typeof avatar === 'string' && avatar.length < 2000) updateData.avatar = avatar;
      else return res.status(400).json({ error: 'Invalid avatar value' });
    }
    if (avatarColor !== undefined) {
      if (avatarColor === null) updateData.avatarColor = null;
      else {
        const n = Number(avatarColor);
        if (!Number.isInteger(n) || n < 0 || n > 11) {
          return res.status(400).json({ error: 'avatarColor must be an integer 0–11' });
        }
        updateData.avatarColor = n;
      }
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: updateData,
      select: {
        id: true, username: true, displayName: true, avatar: true, avatarColor: true,
        bio: true, isPrivate: true, isVerified: true, createdAt: true,
      },
    });
    res.status(200).json({ success: true, data: { user: updatedUser } });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Failed to update profile', code: 'UPDATE_ERROR' });
  }
});

router.delete('/me', async (req, res) => {
  try {
    const userId = req.user?.id || req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    await prisma.user.delete({ where: { id: userId } });
    res.status(200).json({ success: true, message: 'Account deleted' });
  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({ error: 'Failed to delete account', detail: String(error?.message || error) });
  }
});

router.get('/:userId', checkNotBlocked, async (req, res) => {
  try {
    const { userId } = req.params;
    const currentUserId = req.user?.id || req.userId;
    let user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true, username: true, displayName: true, avatar: true, avatarColor: true,
        bio: true, isPrivate: true, isVerified: true, isOnline: true, lastSeen: true, createdAt: true,
      },
    });
    if (!user) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
    if (userId !== currentUserId) {
      const canSeeProfile = await canUserPerformAction(prisma, { actorId: currentUserId, ownerId: userId, action: 'profile' });
      const connected = await areConnected(prisma, currentUserId, userId);
      let explicitProfileAllow = false;
      try {
        const exception = await prisma.privacyException.findUnique({ where: { ownerId_subjectUserId_category: { ownerId: userId, subjectUserId: currentUserId, category: 'profile' } }, select: { effect: true } });
        explicitProfileAllow = exception?.effect === 'allow';
      } catch (_) {}
      if (!canSeeProfile || (user.isPrivate && !connected && !explicitProfileAllow)) {
        return res.status(403).json({ error: 'This profile is private', code: 'PROFILE_PRIVATE' });
      }
      if (!(await canUserPerformAction(prisma, { actorId: currentUserId, ownerId: userId, action: 'profilePhoto' }))) user.avatar = null;
      if (!(await canUserPerformAction(prisma, { actorId: currentUserId, ownerId: userId, action: 'bio' }))) user.bio = null;
      const [canSeeOnline, canSeeLastSeen] = await Promise.all([
        canSeePresence(prisma, { viewerId: currentUserId, ownerId: userId, field: 'onlineStatus' }),
        canSeePresence(prisma, { viewerId: currentUserId, ownerId: userId, field: 'lastSeen' }),
      ]);
      if (!canSeeOnline) user.isOnline = false;
      if (!canSeeLastSeen) user.lastSeen = null;
    }
    res.status(200).json({
      success: true,
      data: { profile: user, isCurrentUser: userId === currentUserId },
    });
  } catch (error) {
    console.error('Get user profile error:', error);
    res.status(500).json({ error: 'Failed to fetch user profile', code: 'FETCH_ERROR' });
  }
});

router.post('/:userId/block', async (req, res) => {
  try {
    const currentUserId = req.user?.id || req.userId;
    const { userId } = req.params;
    if (!currentUserId) return res.status(401).json({ error: 'Unauthorized', code: 'NO_USER' });
    if (currentUserId === userId) return res.status(400).json({ error: 'You cannot block yourself' });
    const targetUser = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!targetUser) return res.status(404).json({ error: 'User not found' });
    const existing = await prisma.blockedUser.findFirst({
      where: { blockerId: currentUserId, blockedId: userId },
    });
    if (existing) {
      return res.status(200).json({ success: true, data: { blocked: existing }, already: true });
    }
    const blocked = await prisma.blockedUser.create({
      data: { blockerId: currentUserId, blockedId: userId },
    });
    try {
      await prisma.friendship.deleteMany({
        where: {
          OR: [
            { initiatorId: currentUserId, receiverId: userId },
            { initiatorId: userId, receiverId: currentUserId },
          ],
        },
      });
    } catch (e) {
      console.error('Friendship cleanup on block failed (non-fatal)', e?.message);
    }
    res.status(201).json({ success: true, data: { blocked } });
  } catch (error) {
    console.error('Block user error:', error);
    res.status(500).json({ error: 'Failed to block user', detail: String(error?.message || error) });
  }
});

router.delete('/:userId/block', async (req, res) => {
  try {
    const currentUserId = req.user?.id || req.userId;
    const { userId } = req.params;
    const blocked = await prisma.blockedUser.findFirst({
      where: { blockerId: currentUserId, blockedId: userId },
    });
    if (!blocked) return res.status(404).json({ error: 'User is not blocked' });
    await prisma.blockedUser.delete({ where: { id: blocked.id } });
    res.status(200).json({ success: true, message: 'User unblocked' });
  } catch (error) {
    console.error('Unblock user error:', error);
    res.status(500).json({ error: 'Failed to unblock user' });
  }
});

export default router;
