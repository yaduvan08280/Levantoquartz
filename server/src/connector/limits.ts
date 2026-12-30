/**
 * A brake on how fast the connector may be used: so many calls in a moving
 * minute (or hour), counted per connection for the tools and per address for
 * the sign-in's own endpoints, which anyone on the internet can reach.
 */
const hits = new Map<string, number[]>();

/** True if this call is within the limit (and counts it); false if it must wait. */
export function allow(key: string, max: number, windowMs = 60000): boolean {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) { hits.set(key, list); return false; }
  list.push(now);
  if (hits.size > 20000) hits.clear();          // under flood: forget rather than grow
  hits.set(key, list);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, list] of hits) if (!list.length || now - list[list.length - 1] > 3600000) hits.delete(k);
}, 300000).unref();
