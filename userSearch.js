import { filterSearchResults } from './searchPrivacy.js';

export const publicUserSelect = {
  id: true,
  username: true,
  displayName: true,
  avatar: true,
  avatarColor: true,
  bio: true,
  isVerified: true,
  isOnline: true,
  lastSeen: true,
  isPrivate: true,
};

export function normalizeSearchTerm(value) {
  return String(value ?? '').trim().replace(/^@/, '').trim();
}

async function getBlockedRelatedIds(prisma, viewerId) {
  const rows = await prisma.blockedUser.findMany({
    where: { OR: [{ blockerId: viewerId }, { blockedId: viewerId }] },
    select: { blockerId: true, blockedId: true },
  });
  const ids = new Set();
  for (const row of rows) {
    if (row.blockerId !== viewerId) ids.add(row.blockerId);
    if (row.blockedId !== viewerId) ids.add(row.blockedId);
  }
  return [...ids];
}

/** Run one privacy-aware username/display-name search for all discovery APIs. */
export async function searchUsers(prisma, viewerId, searchTerm, requestedLimit = 20, maxAllowed = 100) {
  const parsedLimit = Number.parseInt(String(requestedLimit), 10);
  const limit = Math.max(1, Math.min(Number.isFinite(parsedLimit) ? parsedLimit : 20, maxAllowed));
  const excludedIds = await getBlockedRelatedIds(prisma, viewerId);
  const candidates = await prisma.user.findMany({
    where: {
      AND: [
        { id: { not: viewerId } },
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
    take: limit,
    orderBy: [{ isVerified: 'desc' }, { lastSeen: 'desc' }],
  });
  return filterSearchResults(prisma, viewerId, candidates);
}
