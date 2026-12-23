import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../auth.js';
import { ask } from '../support/agent.js';
import { delaySummary } from '../support/tools.js';

export const supportRouter = Router();
supportRouter.use(requireAuth);

supportRouter.post('/ask', requireRole('customer', 'admin'), async (req, res) => {
  const b = z.object({
    question: z.string().min(1).max(500),
    order_id: z.string().uuid().optional(),
  }).parse(req.body);
  res.json(await ask(req.user!, b.question, b.order_id));
});

// ops: delay reasons across all active orders
supportRouter.get('/delays', requireRole('admin'), async (_req, res) => {
  res.json(await delaySummary());
});