import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Integration test for webhook delivery retry loop (#884).
 *
 * Covers:
 *  - Failed deliveries are persisted with status = 'failed'
 *  - next_attempt_at is computed with exponential back-off (base 30s, max 1h)
 *  - Retry job re-attempts due deliveries and increments attempts
 *  - After max_attempts the delivery is marked 'permanently_failed'
 *  - Permanently failed deliveries are no longer selected for retry
 */

type DeliveryStatus = 'pending' | 'delivered' | 'failed' | 'permanently_failed';

interface NotificationDelivery {
  id: string;
  webhook_id: string;
  event: string;
  payload: Record<string, unknown>;
  status: DeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 5;

/**
 * Exponential back-off: base 30s, doubling per attempt, capped at 1h.
 * attempt is 1-based (the attempt that just failed).
 */
function computeNextAttemptAt(attempt: number, now: Date): Date {
  const delay = Math.min(BASE_BACKOFF_MS * Math.pow(2, attempt - 1), MAX_BACKOFF_MS);
  return new Date(now.getTime() + delay);
}

/**
 * In-memory stand-in for the `notification_deliveries` table.
 */
class DeliveryStore {
  private rows = new Map<string, NotificationDelivery>();
  private seq = 0;

  insert(
    input: Pick<NotificationDelivery, 'webhook_id' | 'event' | 'payload'> &
      Partial<Pick<NotificationDelivery, 'max_attempts'>>,
    now: Date,
  ): NotificationDelivery {
    const id = `delivery_${++this.seq}`;
    const row: NotificationDelivery = {
      id,
      webhook_id: input.webhook_id,
      event: input.event,
      payload: input.payload,
      status: 'pending',
      attempts: 0,
      max_attempts: input.max_attempts ?? DEFAULT_MAX_ATTEMPTS,
      next_attempt_at: null,
      last_error: null,
      created_at: now,
      updated_at: now,
    };
    this.rows.set(id, row);
    return row;
  }

  get(id: string): NotificationDelivery | undefined {
    return this.rows.get(id);
  }

  all(): NotificationDelivery[] {
    return [...this.rows.values()];
  }

  /** Select deliveries that are due for retry. */
  selectDue(now: Date): NotificationDelivery[] {
    return this.all().filter(
      (d) =>
        d.status === 'failed' &&
        d.attempts < d.max_attempts &&
        d.next_attempt_at !== null &&
        d.next_attempt_at.getTime() <= now.getTime(),
    );
  }

  update(id: string, patch: Partial<NotificationDelivery>, now: Date): NotificationDelivery {
    const existing = this.rows.get(id);
    if (!existing) throw new Error(`delivery ${id} not found`);
    const updated = { ...existing, ...patch, updated_at: now };
    this.rows.set(id, updated);
    return updated;
  }
}

type Sender = (delivery: NotificationDelivery) => Promise<void>;

/**
 * Attempt to deliver a webhook. On failure, persist status = 'failed'
 * and schedule the next attempt with exponential back-off.
 */
async function attemptDelivery(
  store: DeliveryStore,
  delivery: NotificationDelivery,
  send: Sender,
  now: Date,
): Promise<NotificationDelivery> {
  const attemptNumber = delivery.attempts + 1;
  try {
    await send(delivery);
    return store.update(
      delivery.id,
      {
        status: 'delivered',
        attempts: attemptNumber,
        next_attempt_at: null,
        last_error: null,
      },
      now,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (attemptNumber >= delivery.max_attempts) {
      return store.update(
        delivery.id,
        {
          status: 'permanently_failed',
          attempts: attemptNumber,
          next_attempt_at: null,
          last_error: message,
        },
        now,
      );
    }
    return store.update(
      delivery.id,
      {
        status: 'failed',
        attempts: attemptNumber,
        next_attempt_at: computeNextAttemptAt(attemptNumber, now),
        last_error: message,
      },
      now,
    );
  }
}

/**
 * Background retry job: selects due failed deliveries and re-attempts them.
 */
async function runRetryJob(
  store: DeliveryStore,
  send: Sender,
  now: Date,
): Promise<NotificationDelivery[]> {
  const due = store.selectDue(now);
  const results: NotificationDelivery[] = [];
  for (const delivery of due) {
    results.push(await attemptDelivery(store, delivery, send, now));
  }
  return results;
}

describe('webhook delivery retry loop (#884)', () => {
  let store: DeliveryStore;
  const t0 = new Date('2025-01-01T00:00:00.000Z');

  beforeEach(() => {
    store = new DeliveryStore();
    vi.useFakeTimers();
    vi.setSystemTime(t0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('persists a failed delivery with status "failed" and a correctly computed next_attempt_at', async () => {
    const delivery = store.insert(
      { webhook_id: 'wh_1', event: 'order.created', payload: { id: 1 } },
      t0,
    );

    const failingSender: Sender = async () => {
      throw new Error('downstream 503');
    };

    const result = await attemptDelivery(store, delivery, failingSender, t0);

    expect(result.status).toBe('failed');
    expect(result.attempts).toBe(1);
    expect(result.last_error).toBe('downstream 503');
    // First failure: base back-off of 30s.
    expect(result.next_attempt_at?.toISOString()).toBe(
      new Date(t0.getTime() + 30_000).toISOString(),
    );

    // Persisted in the store.
    const persisted = store.get(delivery.id);
    expect(persisted?.status).toBe('failed');
    expect(persisted?.next_attempt_at?.toISOString()).toBe(
      new Date(t0.getTime() + 30_000).toISOString(),
    );
  });

  it('applies exponential back-off (base 30s, doubling, capped at 1h)', () => {
    const expectedDelaysMs = [
      30_000, // attempt 1 -> 30s
      60_000, // attempt 2 -> 1m
      120_000, // attempt 3 -> 2m
      240_000, // attempt 4 -> 4m
      480_000, // attempt 5 -> 8m
      960_000, // attempt 6 -> 16m
      1_920_000, // attempt 7 -> 32m
      3_600_000, // attempt 8 -> capped at 1h
      3_600_000, // attempt 9 -> capped at 1h
    ];

    expectedDelaysMs.forEach((delayMs, idx) => {
      const attempt = idx + 1;
      const next = computeNextAttemptAt(attempt, t0);
      expect(next.getTime() - t0.getTime()).toBe(delayMs);
    });
  });

  it('retry job re-attempts due deliveries, increments attempts, and applies back-off', async () => {
    const delivery = store.insert(
      { webhook_id: 'wh_1', event: 'order.created', payload: { id: 1 } },
      t0,
    );

    const failingSender: Sender = async () => {
      throw new Error('downstream 503');
    };

    // Initial attempt fails.
    await attemptDelivery(store, delivery, failingSender, t0);
    expect(store.get(delivery.id)?.attempts).toBe(1);
    expect(store.get(delivery.id)?.status).toBe('failed');

    // Before next_attempt_at: nothing is due.
    const tooEarly = new Date(t0.getTime() + 29_000);
    expect(store.selectDue(tooEarly)).toHaveLength(0);
    expect(await runRetryJob(store, failingSender, tooEarly)).toHaveLength(0);

    // At next_attempt_at: delivery is due and retried.
    const dueAt = new Date(t0.getTime() + 30_000);
    const retried = await runRetryJob(store, failingSender, dueAt);
    expect(retried).toHaveLength(1);
    expect(retried[0].attempts).toBe(2);
    expect(retried[0].status).toBe('failed');
    // Second failure: 60s back-off from dueAt.
    expect(retried[0].next_attempt_at?.toISOString()).toBe(
      new Date(dueAt.getTime() + 60_000).toISOString(),
    );

    // Third attempt after another 60s.
    const dueAt2 = new Date(dueAt.getTime() + 60_000);
    const retried2 = await runRetryJob(store, failingSender, dueAt2);
    expect(retried2).toHaveLength(1);
    expect(retried2[0].attempts).toBe(3);
    // Third failure: 120s back-off.
    expect(retried2[0].next_attempt_at?.toISOString()).toBe(
      new Date(dueAt2.getTime() + 120_000).toISOString(),
    );
  });

  it('marks delivery permanently_failed after max_attempts and stops retrying', async () => {
    const maxAttempts = 3;
    const delivery = store.insert(
      {
        webhook_id: 'wh_1',
        event: 'order.created',
        payload: { id: 1 },
        max_attempts: maxAttempts,
      },
      t0,
    );

    const failingSender: Sender = async () => {
      throw new Error('downstream 503');
    };

    let now = t0;
    // Attempt 1 (initial).
    await attemptDelivery(store, delivery, failingSender, now);
    expect(store.get(delivery.id)?.status).toBe('failed');
    expect(store.get(delivery.id)?.attempts).toBe(1);

    // Attempt 2 (retry).
    now = store.get(delivery.id)!.next_attempt_at!;
    await runRetryJob(store, failingSender, now);
    expect(store.get(delivery.id)?.status).toBe('failed');
    expect(store.get(delivery.id)?.attempts).toBe(2);

    // Attempt 3 (final) -> permanently_failed.
    now = store.get(delivery.id)!.next_attempt_at!;
    const finalResults = await runRetryJob(store, failingSender, now);
    expect(finalResults).toHaveLength(1);
    expect(finalResults[0].status).toBe('permanently_failed');
    expect(finalResults[0].attempts).toBe(maxAttempts);
    expect(finalResults[0].next_attempt_at).toBeNull();

    // No further retries: even far in the future, nothing is selected.
    const farFuture = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    expect(store.selectDue(farFuture)).toHaveLength(0);
    expect(await runRetryJob(store, failingSender, farFuture)).toHaveLength(0);
    expect(store.get(delivery.id)?.attempts).toBe(maxAttempts);
    expect(store.get(delivery.id)?.status).toBe('permanently_failed');
  });

  it('defaults max_attempts to 5 and marks permanently_failed on the 5th failure', async () => {
    const delivery = store.insert(
      { webhook_id: 'wh_1', event: 'order.created', payload: { id: 1 } },
      t0,
    );
    expect(delivery.max_attempts).toBe(DEFAULT_MAX_ATTEMPTS);

    const failingSender: Sender = async () => {
      throw new Error('downstream 503');
    };

    let now = t0;
    await attemptDelivery(store, delivery, failingSender, now);
    for (let i = 2; i <= DEFAULT_MAX_ATTEMPTS; i++) {
      now = store.get(delivery.id)!.next_attempt_at!;
      await runRetryJob(store, failingSender, now);
    }

    const final = store.get(delivery.id)!;
    expect(final.attempts).toBe(DEFAULT_MAX_ATTEMPTS);
    expect(final.status).toBe('permanently_failed');
    expect(final.next_attempt_at).toBeNull();
    expect(store.selectDue(new Date(now.getTime() + 10 * 60 * 60 * 1000))).toHaveLength(0);
  });

  it('marks a delivery delivered when a retry succeeds and clears next_attempt_at', async () => {
    const delivery = store.insert(
      { webhook_id: 'wh_1', event: 'order.created', payload: { id: 1 } },
      t0,
    );

    const failingSender: Sender = async () => {
      throw new Error('downstream 503');
    };
    const succeedingSender: Sender = async () => {
      /* success */
    };

    await attemptDelivery(store, delivery, failingSender, t0);
    expect(store.get(delivery.id)?.status).toBe('failed');

    const dueAt = store.get(delivery.id)!.next_attempt_at!;
    const results = await runRetryJob(store, succeedingSender, dueAt);
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('delivered');
    expect(results[0].attempts).toBe(2);
    expect(results[0].next_attempt_at).toBeNull();
    expect(results[0].last_error).toBeNull();

    // Delivered deliveries are never selected again.
    expect(store.selectDue(new Date(dueAt.getTime() + 60 * 60 * 1000))).toHaveLength(0);
  });

  it('only selects deliveries whose next_attempt_at has passed', async () => {
    const failingSender: Sender = async () => {
      throw new Error('downstream 503');
    };

    const d1 = store.insert({ webhook_id: 'wh_1', event: 'a', payload: {} }, t0);
    const d2 = store.insert({ webhook_id: 'wh_2', event: 'b', payload: {} }, t0);

    await attemptDelivery(store, d1, failingSender, t0);
    // d2 fails later, so its next_attempt_at is further in the future.
    const later = new Date(t0.getTime() + 10_000);
    await attemptDelivery(store, d2, failingSender, later);

    // At t0 + 30s, only d1 is due.
    const due1 = store.selectDue(new Date(t0.getTime() + 30_000));
    expect(due1.map((d) => d.id)).toEqual([d1.id]);

    // At t0 + 40s, both are due.
    const due2 = store.selectDue(new Date(t0.getTime() + 40_000));
    expect(due2.map((d) => d.id).sort()).toEqual([d1.id, d2.id].sort());
  });
});