// Fixed-window rate limiter for credential endpoints.
//
// Counters live in Postgres (RateLimitBucket) so every app instance counts the
// same attempts. A single atomic upsert does the read-reset-increment, which is
// why two concurrent logins cannot both see a free slot. If the store is
// unreachable the limiter degrades to this process's memory instead of failing
// the sign-in path outright.

import { prisma } from './prisma';

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

// Prune at most once a minute so the sweep cost does not scale with traffic.
let lastPruneAt = Date.now();
const PRUNE_INTERVAL_MS = 60_000;

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

function inMemory(
  key: string,
  limit: number,
  windowMs: number,
  now: number
): RateLimitResult {
  const existing = buckets.get(key);

  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: 0, remaining: limit - 1 };
  }

  if (existing.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      remaining: 0,
    };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSeconds: 0, remaining: limit - existing.count };
}

export async function consume(
  key: string,
  limit: number,
  windowMs: number
): Promise<RateLimitResult> {
  const now = Date.now();
  const nowDate = new Date(now);
  const resetAt = new Date(now + windowMs);

  // Sweep expired windows at most once a minute, from the busiest call path,
  // so the bucket table does not grow without bound.
  if (now - lastPruneAt >= PRUNE_INTERVAL_MS) {
    lastPruneAt = now;
    await prune(new Date(now));
  }

  try {
    const rows = await prisma.$queryRaw<Array<{ count: number; resetAt: Date }>>`
      INSERT INTO "RateLimitBucket" ("key", "count", "resetAt")
      VALUES (${key}, 1, ${resetAt})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE
          WHEN "RateLimitBucket"."resetAt" <= ${nowDate} THEN 1
          ELSE "RateLimitBucket"."count" + 1
        END,
        "resetAt" = CASE
          WHEN "RateLimitBucket"."resetAt" <= ${nowDate} THEN ${resetAt}
          ELSE "RateLimitBucket"."resetAt"
        END
      RETURNING "count", "resetAt"
    `;

    const row = rows[0];
    if (row) {
      const secondsLeft = Math.max(
        0,
        Math.ceil((new Date(row.resetAt).getTime() - now) / 1000)
      );
      const allowed = row.count <= limit;

      return {
        allowed,
        retryAfterSeconds: allowed ? 0 : Math.max(1, secondsLeft),
        remaining: Math.max(0, limit - row.count),
      };
    }
  } catch (error) {
    // A missing table or a database blip must not become a lockout for every
    // user, but it should be visible in the logs.
    console.error('Shared rate-limit store unavailable, using process memory:', error);
  }

  return inMemory(key, limit, windowMs, now);
}

export async function reset(key: string): Promise<void> {
  buckets.delete(key);

  try {
    await prisma.rateLimitBucket.deleteMany({ where: { key } });
  } catch (error) {
    console.error('Could not clear the shared rate-limit bucket:', error);
  }
}

export function retryMessage(retryAfterSeconds: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

// Opportunistic cleanup so old windows do not accumulate forever.
export async function prune(now = new Date()): Promise<void> {
  pruneMemory(now.getTime());

  try {
    await prisma.rateLimitBucket.deleteMany({ where: { resetAt: { lte: now } } });
  } catch (error) {
    console.error('Could not prune rate-limit buckets:', error);
  }
}

function pruneMemory(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}
