import { z } from 'zod'

import type { Json } from '../src/lib/database.types.js'
import type {
  CodexAccountReadResponse,
  CodexRateLimitsResponse,
} from '../src/shared/codex.js'
import {
  accountStateSchema,
  deviceMetadataSchema,
  rateLimitsSchema,
} from './_lib/schemas.js'
import { errorResponse, jsonResponse } from './_lib/http.js'
import { hashToken } from './_lib/security.js'
import { serviceRoleSupabase } from './_lib/supabase.js'
import { persistSnapshotForOwner } from './_lib/persistence.js'

const syncBodySchema = z.object({
  accountState: accountStateSchema,
  device: deviceMetadataSchema.optional(),
  deviceToken: z.string().min(1),
  rateLimits: rateLimitsSchema,
  /** When the reading was taken (ms since epoch), for a reading another process made earlier; absent means now. */
  readAt: z.number().int().positive().optional(),
})

export async function POST(request: Request) {
  try {
    const rawBody = await request.json().catch(() => null)
    const body = syncBodySchema.parse(rawBody)
    const accountState = body.accountState as CodexAccountReadResponse
    const rateLimits = body.rateLimits as CodexRateLimitsResponse

    if (!accountState.account) {
      return errorResponse(
        'Codex is not logged in on this machine yet. Run `codex login` first.',
        409,
      )
    }

    const { data: device, error: deviceError } = await serviceRoleSupabase
      .from('codex_devices')
      .select('*')
      .eq('device_token_hash', hashToken(body.deviceToken))
      .is('revoked_at', null)
      .maybeSingle()

    if (deviceError) {
      throw deviceError
    }

    if (!device) {
      return errorResponse('This device is no longer authorized.', 401)
    }

    const nowIso = new Date().toISOString()
    const nextMetadata = {
      ...(device.metadata && typeof device.metadata === 'object'
        ? device.metadata
        : {}),
      ...(body.device?.metadata ?? {}),
    } as unknown as Json

    await serviceRoleSupabase
      .from('codex_devices')
      .update({
        codex_home: body.device?.codexHome ?? device.codex_home,
        last_seen_at: nowIso,
        machine_name: body.device?.machineName ?? device.machine_name,
        metadata: nextMetadata,
      })
      .eq('id', device.id)

    const { unlinked, older } = await persistSnapshotForOwner({
      accountState,
      device: {
        codexHome: body.device?.codexHome ?? device.codex_home,
        deviceId: device.id,
        deviceKey: device.device_key,
        label: body.device?.label?.trim() || device.label,
        machineName: body.device?.machineName ?? device.machine_name,
        metadata: nextMetadata,
      },
      ownerUserId: device.owner_user_id,
      rateLimits,
      readAt: body.readAt,
    })

    // 12-03 (his words: "make sure things r best redistributed towards when they end"): the owner's plan end dates go
    // back to his Mac, where the Claude switcher spends a plan that ends before its weekly reset first.
    const { data: ending } = await serviceRoleSupabase
      .from('codex_accounts')
      .select('account_key, plan_ends_at')
      .eq('owner_user_id', device.owner_user_id)
      .not('plan_ends_at', 'is', null)
    const planEnds = Object.fromEntries((ending ?? []).map((row) => [row.account_key, row.plan_ends_at]))

    return jsonResponse({
      ok: true,
      planEnds,
      syncedAt: nowIso,
      ...(unlinked ? { unlinked: true } : {}),
      ...(older ? { older: true } : {}),
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues.map((issue) => issue.message).join('; '))
    }

    const message = error instanceof Error ? error.message : 'Unable to sync.'
    return errorResponse(message, 400)
  }
}
