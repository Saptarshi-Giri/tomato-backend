import { Router } from 'express';
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { requireAuth, requireRole } from '../auth.js';
import { recordLocation } from '../locations.js';

export const ridersRouter = Router();
ridersRouter.use(requireAuth);

const locSchema = z.object({
  lat: z.number().min(-85).max(85),
  lng: z.number().min(-180).max(180),
});

ridersRouter.post('/:id/location', requireRole('rider', 'admin'), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  if (req.user!.role === 'rider' && req.user!.id !== id)
    throw new ApiError(403, 'FORBIDDEN', 'Cannot post location for another rider');
  const { lat, lng } = locSchema.parse(req.body);
  const ts = await recordLocation(id, lat, lng);
  res.status(202).json({ ok: true, ts });
});