import jwt from 'jsonwebtoken';
import type { Request, Response, NextFunction } from 'express';
import { ApiError } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface AuthUser { id: string; role: Role }

declare global {
  namespace Express { interface Request { user?: AuthUser } }
}

const secret = () => process.env.JWT_SECRET!;

export const signToken = (u: AuthUser) =>
  jwt.sign({ sub: u.id, role: u.role }, secret(), { expiresIn: '7d' });

export const requireAuth = (req: Request, _res: Response, next: NextFunction) => {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) throw new ApiError(401, 'UNAUTHORIZED', 'Missing bearer token');
  try {
    const p = jwt.verify(h.slice(7), secret()) as jwt.JwtPayload;
    req.user = { id: p.sub as string, role: p.role };
    next();
  } catch {
    throw new ApiError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
};

export const requireRole = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user || !roles.includes(req.user.role))
    throw new ApiError(403, 'FORBIDDEN', 'Insufficient role');
  next();
};