import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { retireCertificate } from '@/lib/stellar'
import { fireWebhook } from '@/lib/webhooks'

const MAX_BULK = 100

const BulkRetireSchema = z.object({
  certificate_ids: z.array(z.string().uuid()).min(1).max(MAX_BULK),
  wallet_address: z.string().trim().min(1),
})

/**
 * POST /api/certificates/retire/bulk
 *
 * Retire up to 100 certificates in a single request.
 *
 * ATOMICITY GUARANTEE: this operation is all-or-nothing. All certificates are
 * validated up front (existence, not already retired) and every database write
 * is performed inside a single database transaction. If any single retirement
 * fails, the entire transaction is rolled back and no certificate is left in a
 * partially retired state.
 *
 * On-chain Soroban burn calls (`retireCertificate`) are issued only after the
 * database transaction has committed successfully, so a failed/rolled-back
 * batch never burns on-chain.
 *
 * Response body:
 *   {
 *     status: 'success' | 'failed',
 *     results: [{ id, success, error?, retire_tx_hash? }],
 *     summary: { total, succeeded, failed }
 *   }
 * `status` is 'success' only when every certificate in the batch was retired;
 * otherwise it is 'failed' and no certificate was retired (full rollback).
 *
 * Body: { certificate_ids: string[], wallet_address: string }
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null)
  const parsed = BulkRetireSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  }

  const { certificate_ids, wallet_address } = parsed.data
  const db = createServiceClient()

  const failAll = (
    results: Array<{ id: string; success: boolean; error?: string; retire_tx_hash?: string }>,
    status: number
  ) =>
    NextResponse.json(
      {
        status: 'failed',
        results,
        summary: { total: results.length, succeeded: 0, failed: results.length },
      },
      { status }
    )

  const { data: certs, error: fetchErr } = await db
    .from('certificates')
    .select('*')
    .in('id', certificate_ids)

  if (fetchErr) {
    return NextResponse.json({ error: 'Failed to fetch certificates' }, { status: 500 })
  }

  const certMap = new Map((certs ?? []).map((c) => [c.id, c]))

  // Validate the whole batch before writing anything.
  const validationErrors: Array<{ id: string; success: boolean; error: string }> = []
  for (const id of certificate_ids) {
    const cert = certMap.get(id)
    if (!cert) {
      validationErrors.push({ id, success: false, error: 'Certificate not found' })
    } else if (cert.retired) {
      validationErrors.push({ id, success: false, error: 'Already retired' })
    }
  }

  if (validationErrors.length > 0) {
    const errorById = new Map(validationErrors.map((e) => [e.id, e.error]))
    const results = certificate_ids.map((id) => ({
      id,
      success: false,
      error: errorById.get(id) ?? 'Batch aborted: another certificate in the batch failed validation',
    }))
    return failAll(results, 400)
  }

  // Single database transaction: all-or-nothing.
  const retiredAt = new Date().toISOString()
  const { data: txResult, error: txErr } = await db.rpc('retire_certificates_bulk', {
    p_certificate_ids: certificate_ids,
    p_retired_by: wallet_address,
    p_retired_at: retiredAt,
  })

  if (txErr || !txResult || txResult.success !== true) {
    const reason =
      txResult?.error ?? txErr?.message ?? 'Transaction failed; all retirements rolled back'
    const results = certificate_ids.map((id) => ({ id, success: false, error: reason }))
    return failAll(results, 500)
  }

  const updatedCerts: Array<Record<string, any>> = txResult.certificates ?? []

  // DB transaction committed — now issue on-chain burns.
  const results = await Promise.all(
    updatedCerts.map(async (cert) => {
      try {
        const retireTxHash = await retireCertificate(wallet_address, cert.kwh)

        void fireWebhook(cert.cooperative_id, 'retire', {
          certificate_id: cert.id,
          retired_by: wallet_address,
          retire_tx_hash: retireTxHash,
        })

        return { id: cert.id as string, success: true, retire_tx_hash: retireTxHash }
      } catch (err) {
        return {
          id: cert.id as string,
          success: false,
          error: err instanceof Error ? err.message : 'On-chain retire failed',
        }
      }
    })
  )

  const succeeded = results.filter((r) => r.success).length
  const failed = results.length - succeeded

  return NextResponse.json(
    {
      status: failed === 0 ? 'success' : 'failed',
      results,
      summary: { total: results.length, succeeded, failed },
    },
    { status: failed === 0 ? 200 : 500 }
  )
}
