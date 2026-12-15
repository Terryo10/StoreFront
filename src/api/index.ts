import { z } from 'zod'
import { liveBuild } from '@/lib/live-build'
import { ApiError, createHttpClient, type HttpClient } from './client'
import { mockApprove, mockLogin, mockProbe, mockPull, mockPush } from './mock'
import {
  approvalResponseSchema,
  liveLoginResponseSchema,
  liveLookupResponseSchema,
  liveProductPageSchema,
  stocktakeListSchema,
  syncPullResponseSchema,
  syncPushResponseSchema,
  type ApiProduct,
  type ApiStocktake,
  type ApprovalResponse,
  type LoginResponse,
  type PullOutcome,
  type SyncPushRequest,
  type SyncPushResponse,
} from './types'
import type { ApiMode, CartLine, Shift } from '@/db/types'
import type { Role } from '@/lib/permissions'
import { loadToken } from '@/services/secure-token'

export { ApiError, isUnavailableStatus } from './client'

interface ApiConfig {
  mode: ApiMode
  baseUrl: string
}

let config: ApiConfig = {
  mode: liveBuild || import.meta.env.VITE_API_MODE === 'live' ? 'live' : 'mock',
  baseUrl: import.meta.env.VITE_API_BASE_URL || 'http://127.0.0.1:8000',
}
let client: HttpClient | null = null
let unauthorizedHandler: (() => void) | null = null

export function configureApi(next: ApiConfig) {
  config = { ...next, mode: liveBuild ? 'live' : next.mode }
  client = null
}

export function getApiConfig(): ApiConfig {
  return config
}

export function setUnauthorizedHandler(handler: () => void) {
  unauthorizedHandler = handler
}

function http(): HttpClient {
  if (!client) {
    client = createHttpClient({
      baseUrl: config.baseUrl,
      getToken: loadToken,
      onUnauthorized: () => unauthorizedHandler?.(),
    })
  }
  return client
}

const isMock = () => config.mode === 'mock'

/** Integration inventory shown in Settings and Sync. */
export interface IntegrationStatus {
  id: string
  label: string
  endpoint: string
  state: 'mocked' | 'Laravel' | 'live (assumed contract)' | 'not available'
}

export function integrationStatus(): IntegrationStatus[] {
  const live = (endpoint: string, label: string, id: string, inPilot = true): IntegrationStatus => ({
    id,
    label,
    endpoint,
    state: isMock() ? 'mocked' : liveBuild ? (inPilot ? 'Laravel' : 'not available') : 'live (assumed contract)',
  })
  return [
    live('POST /api/v1/auth/login', 'Sign in (Sanctum token)', 'auth'),
    live('POST /api/v1/auth/approve', 'Supervisor approval', 'approve', false),
    live('GET /api/v1/products', 'Catalogue download', 'products'),
    live('GET /api/v1/products/lookup', 'Barcode lookup fallback', 'lookup'),
    live('POST /api/v1/sync/push', 'Event push', 'push'),
    live('GET /api/v1/sync/pull', 'Incremental catalogue updates', 'pull', false),
    live('GET /api/v1/stocktakes', 'Stocktake assignments', 'stocktakes', false),
    { id: 'enrol', label: 'Device enrolment', endpoint: 'none yet', state: 'not available' },
    { id: 'fiscal', label: 'Fiscal device', endpoint: 'extension point only', state: 'not available' },
  ]
}

/**
 * Connectivity is decided by contacting the server, not by navigator.onLine.
 * Laravel exposes GET /up as its health route.
 */
export async function probeServer(timeoutMs = 4000): Promise<{ reachable: boolean; status: number; detail: string; latencyMs: number | null }> {
  const started = performance.now()
  if (isMock()) {
    const ok = await mockProbe()
    return { reachable: ok, status: ok ? 200 : 0, detail: ok ? 'Mock server' : 'Mock server set to unreachable', latencyMs: ok ? Math.round(performance.now() - started) : null }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, '')}/up`, { cache: 'no-store', signal: controller.signal })
    return { reachable: res.ok, status: res.status, detail: `HTTP ${res.status}`, latencyMs: Math.round(performance.now() - started) }
  } catch (err) {
    return { reachable: false, status: 0, detail: controller.signal.aborted ? 'Timed out' : err instanceof Error ? err.message : 'Unreachable', latencyMs: null }
  } finally {
    clearTimeout(timer)
  }
}

export async function login(email: string, password: string): Promise<LoginResponse> {
  if (isMock()) return mockLogin(email, password)
  return http().request('/api/v1/auth/login', {
    method: 'POST',
    body: { email, password, device_name: 'zw-pos-till' },
    schema: liveLoginResponseSchema,
    auth: false,
  })
}

const registerSetupSchema = z.object({
  data: z.object({
    business_id: z.uuid(),
    branch_id: z.uuid(),
    business_name: z.string(),
    location_name: z.string(),
  }),
})

export async function fetchRegisterSetup() {
  const response = await http().request('/api/v1/pos/setup', { schema: registerSetupSchema })
  return response.data
}

export async function logout(): Promise<void> {
  if (isMock()) return
  try {
    await http().request('/api/v1/auth/logout', { method: 'POST', timeoutMs: 4000 })
  } catch {
    /* Local sign-out proceeds regardless; the token is discarded locally. */
  }
}

export async function requestApproval(email: string, pin: string, action: string, required: Role[]): Promise<ApprovalResponse> {
  if (isMock()) return mockApprove(email, pin, required)
  return http().request('/api/v1/auth/approve', {
    method: 'POST',
    body: { email, pin, action },
    schema: approvalResponseSchema,
    timeoutMs: 6000,
  })
}

export async function fetchAllProducts(onPage?: (page: number, last: number) => void): Promise<ApiProduct[]> {
  if (isMock()) throw new ApiError('Mock mode uses the local demo catalogue', 0, 'mock')
  const all: ApiProduct[] = []
  for (let page = 1; ; page++) {
    const res = await http().request(`/api/v1/products?per_page=100&page=${page}`, { schema: liveProductPageSchema })
    all.push(...res.data)
    const last = res.meta?.last_page ?? page
    onPage?.(page, last)
    if (page >= last || res.data.length === 0) break
  }
  return all
}

export async function lookupBarcodeRemote(barcode: string): Promise<ApiProduct | null> {
  if (isMock()) return null
  const res = await http().request(`/api/v1/products/lookup?barcode=${encodeURIComponent(barcode)}`, {
    schema: liveLookupResponseSchema,
    timeoutMs: 3000,
    retries: 0,
  })
  return res.data
}

export async function checkSaleCart(shift: Shift, lines: CartLine[]): Promise<void> {
  await http().request('/api/v1/pos/check-cart', {
    method: 'POST',
    body: {
      device_id: shift.deviceId,
      shift_id: shift.id,
      lines: lines.map((line) => ({ product_id: line.productId, qty: line.qty, unit_price: line.unitPrice })),
    },
    schema: z.object({ data: z.object({ ready: z.literal(true) }) }),
    timeoutMs: 3000,
  })
}

export async function pushEvents(request: SyncPushRequest): Promise<SyncPushResponse> {
  if (isMock()) return mockPush(request)
  return http().request('/api/v1/sync/push', {
    method: 'POST',
    body: request,
    schema: syncPushResponseSchema,
    retries: 0,
    timeoutMs: 20_000,
  })
}

export async function fetchResolvedSaleReviews(eventIds: string[]): Promise<string[]> {
  const params = new URLSearchParams(eventIds.map((id) => ['event_ids[]', id]))
  const response = await http().request(`/api/v1/pos/sale-reviews?${params}`, {
    schema: z.object({ resolved_event_ids: z.array(z.uuid()) }),
    retries: 0,
    timeoutMs: 4000,
  })
  return response.resolved_event_ids
}

export async function pullChanges(checkpoint: string | null): Promise<PullOutcome> {
  if (isMock()) return mockPull()
  try {
    const res = await http().request(`/api/v1/sync/pull${checkpoint ? `?checkpoint=${encodeURIComponent(checkpoint)}` : ''}`, {
      schema: syncPullResponseSchema,
    })
    return { available: true, products: res.products, checkpoint: res.checkpoint ?? null }
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 405 || err.status === 501)) {
      return { available: false, reason: `GET /api/v1/sync/pull is not implemented on the server (HTTP ${err.status}).` }
    }
    throw err
  }
}

export async function fetchStocktakes(): Promise<ApiStocktake[] | null> {
  if (isMock()) return null
  const res = await http().request('/api/v1/stocktakes', { schema: stocktakeListSchema })
  return res.data
}

export async function startStocktakeRemote(id: string): Promise<void> {
  if (isMock()) return
  await http().request(`/api/v1/stocktakes/${encodeURIComponent(id)}/start`, { method: 'POST', retries: 0 })
}
