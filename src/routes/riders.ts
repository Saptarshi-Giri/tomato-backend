import { Router } from 'express';
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { requireAuth, requireRole } from '../auth.js';
import { recordLocation } from '../locations.js';
import { acceptOffer, listOffers } from '../dispatch.js';
import { rateLimit } from '../rateLimit.js';

export const ridersRouter = Router();
ridersRouter.use(requireAuth);

const locSchema = z.object({
  lat: z.number().min(-85).max(85),
  lng: z.number().min(-180).max(180),
});

ridersRouter.post('/:id/location', rateLimit({ name: 'loc', limit: 120, windowSec: 60 }), requireRole('rider', 'admin'), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  if (req.user!.role === 'rider' && req.user!.id !== id)
    throw new ApiError(403, 'FORBIDDEN', 'Cannot post location for another rider');
  const { lat, lng } = locSchema.parse(req.body);
  const ts = await recordLocation(id, lat, lng);
  res.status(202).json({ ok: true, ts });
});

const ownRider = (req: any) => {
  const id = z.string().uuid().parse(req.params.id);
  if (req.user.role === 'rider' && req.user.id !== id)
    throw new ApiError(403, 'FORBIDDEN', 'Not your offers');
  return id;
};

ridersRouter.get('/:id/offers', requireRole('rider', 'admin'), async (req, res) => {
  res.json(await listOffers(ownRider(req)));
});

ridersRouter.post('/:id/offers/:offerId/accept', requireRole('rider', 'admin'), async (req, res) => {
  const id = ownRider(req);
  const offerId = z.string().uuid().parse(req.params.offerId);
  res.json(await acceptOffer(id, offerId));
});