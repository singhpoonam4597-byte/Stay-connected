import express from 'express';
import { prisma } from './prisma.js';
import { authenticateToken } from './auth.js';
import { normalizeSearchTerm, searchUsers } from './userSearch.js';

const router = express.Router();

/**
 * GET /api/discover/people?q=&limit=
 * Privacy-aware people discovery, excluding self and blocked users.
 */
router.get('/people', authenticateToken, async (req, res) => {
  try {
    const currentUserId = req.user?.id || req.userId;
    const { q, limit = 20 } = req.query;
    const searchTerm = normalizeSearchTerm(q);
    if (!searchTerm) {
      return res.status(400).json({
        error: 'Search query is required',
        code: 'MISSING_QUERY',
      });
    }

    const people = await searchUsers(prisma, currentUserId, searchTerm, limit, 50);
    res.status(200).json({
      success: true,
      data: {
        people,
        users: people,
        count: people.length,
        query: searchTerm,
        module: 'discover',
      },
    });
  } catch (error) {
    console.error('Discover people error:', error);
    res.status(500).json({
      error: error?.message || 'Failed to discover people',
      code: 'DISCOVER_ERROR',
    });
  }
});

export default router;
