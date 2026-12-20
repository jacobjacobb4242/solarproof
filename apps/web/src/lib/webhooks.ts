import { createHmac } from 'crypto'
import { promises as dns } from 'dns'
import { isIP } from 'net'
import { createServiceClient } from '@/lib/supabase'
import type { Json } from '@/lib/database.types'

export type WebhookEvent =
  | 'anchor'
  | 'mint'
  | 'retire'
  | 'mint_failed'
  | 'certificate.minted'
  | 'certificate.transferred'
  | 'certificate.retired'
  | 'certificate.verified'
  | 'certificate.failed'

export interface WebhookPayload {
  event: WebhookEvent
  cooperative_id: string
  data: Record<string, unknown>
  timestamp: string
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

/**
 * Returns true if the given IP address is in a blocked range:
 * RFC1918 private, loopback, link-local, unique-local, or cloud metadata.
 */
function isBlockedIp(ip: string): boolean {
  const family = isIP(ip)

  if (family === 4) {
    const parts = ip.split('.').map((p) => Number(p))
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return true
    const [a, b] = parts

    // Loopback 127.0.0.0/8
    if (a === 127) return true
    // Link-local 169.254.0.0/16 (includes cloud metadata 169.254.169.254)
    if (a === 169 && b === 254) return true
    // RFC1918 private ranges
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    // "This" network 0.0.0.0/8
    if (a === 0) return true
    // Carrier-grade NAT 100.64.0.0/10
    if (a === 100 && b >= 64 && b <= 127) return true
    // Broadcast / reserved
    if (a >= 224) return true

    return false
  }

  if (family === 6) {
    const normalized = ip.toLowerCase()
    // Loopback ::1
    if (normalized === '::1') return true
    // Unspecified ::
    if (normalized === '::') return true
    // Link-local fe80::/10
    if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true
    // Unique-local fc00::/7
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true
    // IPv4-mapped addresses (::ffff:a.b.c.d) — re-check the embedded IPv4
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isBlockedIp(mapped[1])
    return false
  }

  // Not a valid IP — treat as blocked to fail safe
  return true
}

/**
 * Validate a webhook URL against SSRF attacks.
 *
 * - Requires http/https scheme
 * - Resolves the hostname (all addresses) and rejects any resolved IP that is
 *   private, loopback, link-local, unique-local, or a cloud metadata address.
 *
 * Throws a descriptive error when the URL is blocked.
 */
export async function validateWebhookUrl(url: string): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Invalid webhook URL: ${url}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Webhook URL must use http or https (got ${parsed.protocol})`)
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!hostname) {
    throw new Error('Webhook URL is missing a hostname')
  }

  // If the hostname is already an IP literal, check it directly.
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new Error(`Webhook URL resolves to a blocked IP address: ${hostname}`)
    }
    return
  }

  let addresses: { address: string; family: number }[]
  try {
    addresses = await dns.lookup(hostname, { all: true })
  } catch {
    throw new Error(`Unable to resolve webhook hostname: ${hostname}`)
  }

  if (!addresses.length) {
    throw new Error(`Unable to resolve webhook hostname: ${hostname}`)
  }

  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new Error(`Webhook URL resolves to a blocked IP address: ${address}`)
    }
  }
}

export const DEFAULT_MAX_ATTEMPTS = 5
export const BACKOFF_BASE_SECONDS = 30
export const BACKOFF_MAX_SECONDS = 3600

/**
 * Exponential back-off delay (in seconds) before the next retry, given the
 * number of attempts already made: min(30s * 2^(attempts-1), 1h).
 */
export function computeBackoffSeconds(attempts: number): number {
  const exponent = Math.max(0, attempts - 1)
  return Math.min(BACKOFF_BASE_SECONDS * 2 ** exponent, BACKOFF_MAX_SECONDS)
}

/**
 * Compute the timestamp for the next retry attempt after a failure.
 */
export function computeNextAttemptAt(attempts: number, now: Date = new Date()): string {
  return new Date(now.getTime() + computeBackoffSeconds(attempts) * 1000).toISOString()
}

interface DeliveryResult {
  ok: boolean
  status: number | null
  error?: string
}

/**
 * Perform a single delivery attempt. Never throws.
 */
async function deliverOnce(url: string, secret: string, payload: WebhookPayload): Promise<DeliveryResult> {
  const body = JSON.stringify(payload)
  const sig = sign(secret, body)

  try {
    // Re-validate on every attempt to mitigate DNS rebinding attacks.
    await validateWebhookUrl(url)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SolarProof-Signature': sig },
      body,
      signal: AbortSignal.timeout(10_000),
    })
    return { ok: res.ok, status: res.status }
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Fire a webhook event to all active endpoints subscribed to it.
 * Logs each delivery attempt and persists failed deliveries to
 * `notification_deliveries` for background retry. Never throws.
 */
export async function fireWebhook(
  cooperative_id: string,
  event: WebhookEvent,
  data: Record<string, unknown>
): Promise<void> {
  const db = createServiceClient()

  const { data: endpoints } = await db
    .from('webhook_endpoints')
    .select('id, url, secret')
    .eq('cooperative_id', cooperative_id)
    .eq('active', true)
    .contains('events', [event])

  if (!endpoints?.length) return

  const payload: WebhookPayload = { event, cooperative_id, data, timestamp: new Date().toISOString() }

  await Promise.allSettled(
    endpoints.map(async (ep) => {
      const result = await deliverOnce(ep.url, ep.secret, payload)
      const attempts = 1
      const status = result.ok ? 'delivered' : 'failed'

      if (!result.ok) {
        console.error(`Webhook delivery failed for endpoint ${ep.id}:`, result.error ?? `HTTP ${result.status}`)
      }

      await db.from('webhook_logs').insert({
        endpoint_id: ep.id,
        event,
        payload: payload as unknown as Json,
        status,
        attempts,
        response_status: result.status,
      })

      if (!result.ok) {
        try {
          await db.from('notification_deliveries').insert({
            endpoint_id: ep.id,
            cooperative_id,
            event,
            payload: payload as unknown as Json,
            status: 'failed',
            attempts,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            response_status: result.status,
            last_error: result.error ?? (result.status ? `HTTP ${result.status}` : null),
            next_attempt_at: computeNextAttemptAt(attempts),
          })
        } catch (err) {
          console.error(`Failed to persist failed webhook delivery for endpoint ${ep.id}:`, err)
        }
      }
    })
  )
}

/**
 * Background retry job: selects failed deliveries that are due and re-attempts
 * them. Increments `attempts`, schedules `next_attempt_at` with exponential
 * back-off on failure, and marks the delivery `permanently_failed` once
 * `max_attempts` is exhausted. Never throws.
 */
export async function retryFailedDeliveries(limit = 50): Promise<{ retried: number; delivered: number; failed: number; permanentlyFailed: number }> {
  const summary = { retried: 0, delivered: 0, failed: 0, permanentlyFailed: 0 }
  const db = createServiceClient()
  const nowIso = new Date().toISOString()

  const { data: due, error } = await db
    .from('notification_deliveries')
    .select('id, endpoint_id, cooperative_id, event, payload, attempts, max_attempts')
    .eq('status', 'failed')
    .lte('next_attempt_at', nowIso)
    .order('next_attempt_at', { ascending: true })
    .limit(limit)

  if (error) {
    console.error('Failed to load due webhook deliveries:', error)
    return summary
  }
  if (!due?.length) return summary

  for (const row of due) {
    summary.retried++

    const { data: endpoint } = await db
      .from('webhook_endpoints')
      .select('id, url, secret, active')
      .eq('id', row.endpoint_id)
      .maybeSingle()

    const maxAttempts = row.max_attempts ?? DEFAULT_MAX_ATTEMPTS
    const previousAttempts = row.attempts ?? 0
    const attempts = previousAttempts + 1

    let result: DeliveryResult
    if (!endpoint || !endpoint.active) {
      result = { ok: false, status: null, error: 'Endpoint missing or inactive' }
    } else {
      result = await deliverOnce(endpoint.url, endpoint.secret, row.payload as unknown as WebhookPayload)
    }

    if (result.ok) {
      summary.delivered++
      await db
        .from('notification_deliveries')
        .update({
          status: 'delivered',
          attempts,
          response_status: result.status,
          last_error: null,
          next_attempt_at: null,
          delivered_at: new Date().toISOString(),
        })
        .eq('id', row.id)
      continue
    }

    const exhausted = attempts >= maxAttempts
    if (exhausted) summary.permanentlyFailed++
    else summary.failed++

    await db
      .from('notification_deliveries')
      .update({
        status: exhausted ? 'permanently_failed' : 'failed',
        attempts,
        response_status: result.status,
        last_error: result.error ?? (result.status ? `HTTP ${result.status}` : null),
        next_attempt_at: exhausted ? null : computeNextAttemptAt(attempts),
      })
      .eq('id', row.id)
  }

  return summary
}
