export type P = { lat: number; lng: number };

const SPEED_KMH = 20;      // assumed average rider speed
const ROAD_FACTOR = 1.3;   // straight line -> road distance
const PREP_SEC = 15 * 60;  // assumed prep time from order creation

export function haversineKm(a: P, b: P) {
  const R = 6371, rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const travelSec = (a: P, b: P) => (haversineKm(a, b) * ROAD_FACTOR / SPEED_KMH) * 3600;

export function computeEta(i: { status: string; createdAt: Date; rest: P; dest: P; rider: P | null }): number | null {
  switch (i.status) {
    case 'DELIVERED': return 0;
    case 'CANCELLED': return null;
    case 'PICKED_UP': return Math.round(travelSec(i.rider ?? i.rest, i.dest));
    case 'READY': {
      const toRestaurant = i.rider ? travelSec(i.rider, i.rest) : 300;   // 5 min guess until assigned
      return Math.round(toRestaurant + 120 + travelSec(i.rest, i.dest)); // +2 min handover
    }
    default: {                                                            // PLACED / ACCEPTED
      const prepLeft = Math.max(0, PREP_SEC - (Date.now() - i.createdAt.getTime()) / 1000);
      return Math.round(prepLeft + 300 + travelSec(i.rest, i.dest));
    }
  }
}