import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSearchTerm, searchUsers } from '../userSearch.js';

const candidates = [
  {
    id: 'public-match', username: 'mukund_dev', displayName: 'Mukund', avatar: 'avatar.png',
    avatarColor: 4, bio: 'Hello', isVerified: false, isOnline: true,
    lastSeen: new Date('2026-01-01T00:00:00Z'), isPrivate: false,
  },
  {
    id: 'private-exact', username: 'mukund', displayName: 'Private Mukund', avatar: 'private.png',
    avatarColor: 3, bio: 'Private', isVerified: false, isOnline: true,
    lastSeen: new Date('2026-01-01T00:00:00Z'), isPrivate: true,
  },
];

function makePrisma({ candidates: rows = candidates, ownerSettings = {} } = {}) {
  const calls = { userSearch: null, blockQuery: null };
  const prisma = {
    calls,
    blockedUser: {
      findMany: async (args) => { calls.blockQuery = args; return []; },
      findFirst: async () => null,
    },
    restrictedUser: { findFirst: async () => null },
    friendship: { findFirst: async () => null },
    userSettings: {
      findUnique: async ({ where }) => ownerSettings[where.userId] ?? {
        whoCanSeeProfile: 'everyone',
        whoCanSeeProfilePhoto: 'everyone',
        whoCanSeeBio: 'everyone',
        usernameDiscovery: 'everyone',
        whoCanSeeOnlineStatus: 'everyone',
        whoCanSeeLastSeen: 'everyone',
        showOnlineStatus: true,
      },
    },
    privacyException: {
      findMany: async () => [],
      findUnique: async () => null,
    },
    messageRequest: { findFirst: async () => null },
    user: {
      findMany: async (args) => {
        calls.userSearch = args;
        const searchCondition = args.where.AND.at(-1);
        const searchTerm = searchCondition.OR[0].AND[1].OR[0].username.contains.toLowerCase();
        const exactUsername = searchCondition.OR[1].AND[1].username.equals.toLowerCase();
        const excludedIds = new Set(args.where.AND.flatMap((condition) => condition.id?.notIn ?? []));
        return rows.filter((user) => {
          if (user.id === args.where.AND[0].id.not || excludedIds.has(user.id)) return false;
          return user.isPrivate
            ? user.username.toLowerCase() === exactUsername
            : user.username.toLowerCase().includes(searchTerm) || user.displayName.toLowerCase().includes(searchTerm);
        }).slice(0, args.take);
      },
    },
  };
  return prisma;
}

test('normalizes optional @ prefixes, whitespace, and non-string values', () => {
  assert.equal(normalizeSearchTerm('  @Mukund  '), 'Mukund');
  assert.equal(normalizeSearchTerm('@@Mukund'), '@Mukund');
  assert.equal(normalizeSearchTerm(null), '');
  assert.equal(normalizeSearchTerm(42), '42');
});

test('search uses case-insensitive partial matches for public users and exact usernames for private users', async () => {
  const prisma = makePrisma();
  const result = await searchUsers(prisma, 'viewer', 'muk', '12', 50);

  assert.equal(prisma.calls.userSearch.take, 12);
  assert.deepEqual(prisma.calls.userSearch.orderBy, [{ isVerified: 'desc' }, { lastSeen: 'desc' }]);
  const query = JSON.stringify(prisma.calls.userSearch.where);
  assert.match(query, /contains/);
  assert.match(query, /equals/);
  assert.match(query, /insensitive/);
  assert.match(query, /viewer/);
  assert.equal(prisma.calls.blockQuery.where.OR.length, 2);
  assert.deepEqual(result.map((user) => user.id), ['public-match']);
  assert.equal(result[0].username, 'mukund_dev');
});

test('an exact private username may be returned as a minimal discoverable result only', async () => {
  const privateOnly = candidates.filter((user) => user.isPrivate);
  const prisma = makePrisma({ candidates: privateOnly });
  const result = await searchUsers(prisma, 'viewer', 'mukund', 20, 50);

  assert.deepEqual(result, [{ id: 'private-exact', username: 'mukund', isPrivate: true }]);
});

test('discovery privacy of nobody removes a candidate even when the database matched it', async () => {
  const prisma = makePrisma({
    candidates: candidates.slice(0, 1),
    ownerSettings: { 'public-match': { usernameDiscovery: 'nobody' } },
  });
  const result = await searchUsers(prisma, 'viewer', 'muk', 20, 50);
  assert.deepEqual(result, []);
});

test('search limit is bounded to its route maximum', async () => {
  const prisma = makePrisma();
  await searchUsers(prisma, 'viewer', 'muk', '999', 50);
  assert.equal(prisma.calls.userSearch.take, 50);
});
