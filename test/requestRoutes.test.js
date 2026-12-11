import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import connectionRoutes from '../connections.js';
import messageRequestRoutes from '../messageRequests.js';
import { authenticateToken } from '../jwt.js';
import { prisma } from '../prisma.js';

const testSecret = 'connect-request-route-test-secret-at-least-32-chars';

function patchPrisma(patches) {
  const restorers = [];
  for (const [object, key, implementation] of patches) {
    const previous = object[key];
    object[key] = implementation;
    restorers.push(() => { object[key] = previous; });
  }
  return () => restorers.reverse().forEach((restore) => restore());
}

async function startApp(t, mountPath, router) {
  process.env.JWT_SECRET = testSecret;
  const app = express();
  app.use(express.json());
  app.use(mountPath, authenticateToken, router);
  const server = http.createServer(app);
  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return {
    url: `http://127.0.0.1:${port}${mountPath}`,
    token: jwt.sign({ id: 'viewer-id' }, testSecret),
  };
}

async function send(url, token, path, body) {
  return fetch(`${url}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('resubmitting a closed message request refreshes its list timestamp', async (t) => {
  const changed = [];
  const restore = patchPrisma([
    [prisma.user, 'findFirst', async () => ({ id: 'recipient-id' })],
    [prisma.userSettings, 'findUnique', async () => ({ whoCanMessage: 'connections', allowUnknownMessages: false })],
    [prisma.blockedUser, 'findFirst', async () => null],
    [prisma.restrictedUser, 'findFirst', async () => null],
    [prisma.friendship, 'findFirst', async () => null],
    [prisma.privacyException, 'findMany', async () => []],
    [prisma.privacyException, 'findUnique', async () => null],
    [prisma.messageRequest, 'findFirst', async () => null],
    [prisma.messageRequest, 'findUnique', async () => ({ id: 'request-id', status: 'declined' })],
    [prisma.messageRequest, 'update', async (args) => { changed.push(args); return { id: 'request-id', status: 'pending', ...args.data }; }],
  ]);
  t.after(restore);
  const { url, token } = await startApp(t, '/api/message-requests', messageRequestRoutes);

  const response = await send(url, token, '/', { username: 'recipient', message: 'Hello again' });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.data.request.status, 'pending');
  assert.equal(body.data.request.initialMessage, 'Hello again');
  assert.ok(changed[0].data.createdAt instanceof Date);
});

test('reciprocal connection auto-accept closes the opposite pending duplicate', async (t) => {
  const mutations = [];
  const restore = patchPrisma([
    [prisma.user, 'findFirst', async () => ({ id: 'peer-id', username: 'peer' })],
    [prisma.userSettings, 'findUnique', async () => ({ whoCanSendConnectionRequests: 'everyone' })],
    [prisma.blockedUser, 'findFirst', async () => null],
    [prisma.restrictedUser, 'findFirst', async () => null],
    [prisma.privacyException, 'findMany', async () => []],
    [prisma.friendship, 'findFirst', async ({ where }) => where.status === 'accepted' ? null : ({ id: 'reverse-id', initiatorId: 'peer-id', receiverId: 'viewer-id', status: 'pending' })],
    [prisma.friendship, 'updateMany', async (args) => { mutations.push(args); return { count: 1 }; }],
    [prisma.friendship, 'findUnique', async () => ({ id: 'reverse-id', initiatorId: 'peer-id', receiverId: 'viewer-id', status: 'accepted' })],
    [prisma, '$transaction', async (operation) => operation(prisma)],
  ]);
  t.after(restore);
  const { url, token } = await startApp(t, '/api/connections', connectionRoutes);

  const response = await send(url, token, '/requests', { username: 'peer' });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.connected, true);
  assert.deepEqual(mutations[1].where, { initiatorId: 'viewer-id', receiverId: 'peer-id', status: 'pending' });
  assert.equal(mutations[1].data.status, 'declined');
});

test('a blocked relationship prevents accepting an incoming connection request', async (t) => {
  let updated = false;
  const restore = patchPrisma([
    [prisma.friendship, 'findUnique', async () => ({ id: 'request-id', initiatorId: 'peer-id', receiverId: 'viewer-id', status: 'pending' })],
    [prisma.blockedUser, 'findFirst', async () => ({ id: 'block-id' })],
    [prisma.friendship, 'update', async () => { updated = true; return {}; }],
  ]);
  t.after(restore);
  const { url, token } = await startApp(t, '/api/connections', connectionRoutes);

  const response = await send(url, token, '/requests/request-id/accept', {});
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'USER_BLOCKED');
  assert.equal(updated, false);
});
