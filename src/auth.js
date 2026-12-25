import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { ApiError, forbidden } from './errors.js';

const derive = promisify(scrypt);

export async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

export const signToken = (app, user) => app.jwt.sign({ sub: user.id, role: user.role }, { expiresIn: '24h' });

/** Route preHandler. With no roles given, any signed-in user passes. */
export const requireRole = (...roles) => async (req) => {
  try {
    await req.jwtVerify();
  } catch {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Missing or invalid token');
  }
  if (roles.length && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
};

export const uuidParam = (...names) => ({
  type: 'object',
  required: names,
  properties: Object.fromEntries(names.map((n) => [n, { type: 'string', format: 'uuid' }])),
});

export const latLng = {
  lat: { type: 'number', minimum: -85, maximum: 85 }, // Redis GEO latitude limit
  lng: { type: 'number', minimum: -180, maximum: 180 },
};
export const point = { type: 'object', required: ['lat', 'lng'], properties: latLng };
export const bearer = [{ bearer: [] }];
