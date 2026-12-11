import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import usersRouter from '../users.js';
import discoverRouter from '../discover.js';
import { authenticateToken } from '../jwt.js';
import { prisma } from '../prisma.js';

const testSecret = 'connect-search-route-test-secret-at-least-32-chars';
const foundUser = {
  id: 'alice-id', username: 'Alice_One', displayName: 'Alice', avatar: 'alice.png',
  avatarColor: 7, bio: 'Test profile', isVerified: false, isOnline: true,
  lastSeen: new Date('2026-01-01T00:00:00.000Z'), isPrivate: false,
};

function mockPrismaForSearch() {
  const restorers = [];
  const patch = (object, key, implementation) => {
    const previous = object[key];
    object[key] = implementation;
    restorers.push(() => { object[key] = previous; });
  };
  patch(prisma.user, 'findMany', async () => [foundUser]);
  patch(prisma.blockedUser, 'findMany', async () => []);
  patch(prisma.blockedUser, 'findFirst', async () => null);
  patch(prisma.restrictedUser, 'findFirst', async () => null);
  patch(prisma.friendship, 'findFirst', async () => null);
  patch(prisma.userSettings, 'findUnique', async () => ({
    whoCanSeeProfile: 'everyone',
    whoCanSeeProfilePhoto: 'everyone',
    whoCanSeeBio: 'everyone',
    usernameDiscovery: 'everyone',
    whoCanSeeOnlineStatus: 'everyone',
    whoCanSeeLastSeen: 'everyone',
    showOnlineStatus: true,
  }));
  patch(prisma.privacyException, 'findMany', async () => []);
  patch(prisma.privacyException, 'findUnique', async () => null);
  patch(prisma.messageRequest, 'findFirst', async () => null);
  return () => restorers.reverse().forEach((restore) => restore());
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test('authenticated user-search and discovery routes return compatible user payloads', async (t) => {
  process.env.JWT_SECRET = testSecret;
  const restorePrisma = mockPrismaForSearch();
  t.after(restorePrisma);

  const app = express();
  app.use('/api/users', authenticateToken, usersRouter);
  app.use('/api/discover', discoverRouter);
  const server = http.createServer(app);
  const port = await listen(server);
  t.after(() => close(server));
  const token = jwt.sign({ id: 'viewer-id' }, testSecret);

  for (const [path, collection] of [
    ['/api/users/search?q=%40ALi', 'users'],
    ['/api/discover/people?q=%40ALi', 'people'],
  ]) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.data.query, 'ALi');
    assert.equal(body.data.count, 1);
    assert.deepEqual(body.data[collection].map((user) => user.id), ['alice-id']);
    assert.equal(body.data.users[0].username, 'Alice_One');
    assert.equal(body.data.people[0].displayName, 'Alice');
  }

  const unauthenticated = await fetch(`http://127.0.0.1:${port}/api/discover/people?q=alice`);
  assert.equal(unauthenticated.status, 401);
});
