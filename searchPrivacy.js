import { areConnected, canSeePresence, canUserPerformAction } from './permissionService.js';

/** Apply CONNECT discovery and profile-visibility policy to DB search matches. */
export async function filterSearchResults(prisma, viewerId, candidates = []) {
  const visibleUsers = [];

  for (const candidate of candidates) {
    const [discoverable, profileVisible, connected] = await Promise.all([
      canUserPerformAction(prisma, { actorId: viewerId, ownerId: candidate.id, action: 'usernameDiscovery' }),
      canUserPerformAction(prisma, { actorId: viewerId, ownerId: candidate.id, action: 'profile' }),
      areConnected(prisma, viewerId, candidate.id),
    ]);
    if (!discoverable) continue;

    let explicitProfileAllow = false;
    if (candidate.isPrivate && !connected) {
      const exception = await prisma.privacyException.findUnique({
        where: {
          ownerId_subjectUserId_category: {
            ownerId: candidate.id,
            subjectUserId: viewerId,
            category: 'profile',
          },
        },
        select: { effect: true },
      });
      explicitProfileAllow = exception?.effect === 'allow';
    }

    // A private account can be found by exact username when discovery permits,
    // but only a connection or explicit profile allow reveals profile details.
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
    if (!(await canUserPerformAction(prisma, { actorId: viewerId, ownerId: candidate.id, action: 'profilePhoto' }))) result.avatar = null;
    if (!(await canUserPerformAction(prisma, { actorId: viewerId, ownerId: candidate.id, action: 'bio' }))) result.bio = null;

    const [canSeeOnline, canSeeLastSeen] = await Promise.all([
      canSeePresence(prisma, { viewerId, ownerId: candidate.id, field: 'onlineStatus' }),
      canSeePresence(prisma, { viewerId, ownerId: candidate.id, field: 'lastSeen' }),
    ]);
    if (!canSeeOnline) result.isOnline = false;
    if (!canSeeLastSeen) result.lastSeen = null;
    visibleUsers.push(result);
  }

  return visibleUsers;
}
