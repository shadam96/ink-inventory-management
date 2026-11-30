import axios, { AxiosError, AxiosInstance } from 'axios'

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1'

// Create axios instance
const api: AxiosInstance = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
})

// Request interceptor - add auth token
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('access_token')
    if (token) {
      config.headers.Authorization = `Bearer ${token}`
    }
    return config
  },
  (error) => Promise.reject(error)
)

// Single-flight lock for token refresh: concurrent 401s (e.g. several
// requests firing around the same time) share one in-flight refresh call
// instead of each independently POSTing /auth/refresh. Without this, if
// the backend rotates/invalidates the refresh token on use, the first
// concurrent refresh succeeds but the second fails (using the
// already-consumed token) and logs the user out even though a valid
// refreshed session exists from the first call.
let refreshPromise: Promise<string> | null = null

async function refreshAccessToken(): Promise<string> {
  const refreshToken = localStorage.getItem('refresh_token')
  if (!refreshToken) {
    throw new Error('No refresh token available')
  }

  const response = await axios.post(`${API_URL}/auth/refresh`, {
    refresh_token: refreshToken,
  })

  const { access_token, refresh_token: newRefreshToken } = response.data
  localStorage.setItem('access_token', access_token)
  localStorage.setItem('refresh_token', newRefreshToken)
  return access_token
}

// Response interceptor - handle errors and token refresh
api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as
      | (typeof error.config & { _retried?: boolean })
      | undefined

    // A 401 from the login endpoint means wrong credentials, not an
    // expired session - let the caller show the error instead of trying
    // to refresh and hard-redirecting. A request that already got a fresh
    // token and still 401s must not loop through refresh again.
    const isLoginRequest = originalRequest?.url?.includes('/auth/login')

    // Handle 401 - try token refresh
    if (
      error.response?.status === 401 &&
      originalRequest &&
      !isLoginRequest &&
      !originalRequest._retried
    ) {
      originalRequest._retried = true
      try {
        if (!refreshPromise) {
          refreshPromise = refreshAccessToken().finally(() => {
            refreshPromise = null
          })
        }
        const accessToken = await refreshPromise

        // Retry original request
        originalRequest.headers.Authorization = `Bearer ${accessToken}`
        return api(originalRequest)
      } catch {
        // Refresh failed - clear tokens and redirect to login
        localStorage.removeItem('access_token')
        localStorage.removeItem('refresh_token')
        window.location.href = '/login'
      }
    }

    return Promise.reject(error)
  }
)

// API Response types
export interface PaginatedResponse<T> {
  items: T[]
  total: number
  page: number
  page_size: number
  pages: number
}

export interface ApiError {
  detail: string
}

// Auth API
export const authApi = {
  login: async (username: string, password: string) => {
    const response = await api.post('/auth/login', { username, password })
    return response.data
  },
  
  refresh: async (refreshToken: string) => {
    const response = await api.post('/auth/refresh', { refresh_token: refreshToken })
    return response.data
  },
  
  me: async () => {
    const response = await api.get('/auth/me')
    return response.data
  },

  register: async (data: CreateUserData) => {
    const response = await api.post('/auth/register', data)
    return response.data as ManagedUser
  },
}

// Items API
export const itemsApi = {
  list: async (params?: { page?: number; page_size?: number; search?: string; sort_by?: string; sort_order?: 'asc' | 'desc' }) => {
    const response = await api.get('/items', { params })
    return response.data as PaginatedResponse<Item>
  },
  
  get: async (id: string) => {
    const response = await api.get(`/items/${id}`)
    return response.data as Item
  },
  
  create: async (data: CreateItemData) => {
    const response = await api.post('/items', data)
    return response.data
  },
  
  update: async (id: string, data: Partial<CreateItemData>) => {
    const response = await api.put(`/items/${id}`, data)
    return response.data
  },
  
  delete: async (id: string) => {
    await api.delete(`/items/${id}`)
  },
}

// Inventory View API
export const inventoryApi = {
  list: async (params?: { page?: number; page_size?: number; search?: string; sort_by?: string; sort_order?: 'asc' | 'desc' }) => {
    const response = await api.get('/inventory', { params })
    return response.data as PaginatedResponse<InventoryRow>
  },

  totalCost: async (params?: { search?: string }) => {
    const response = await api.get('/inventory/total-cost', { params })
    return response.data as InventoryTotalCost
  },
}

// Batches API
export const batchesApi = {
  list: async (params?: { page?: number; page_size?: number; item_id?: string; status_filter?: string; sort_by?: string; sort_order?: 'asc' | 'desc' }) => {
    const response = await api.get('/batches', { params })
    return response.data
  },
  
  get: async (id: string) => {
    const response = await api.get(`/batches/${id}`)
    return response.data
  },
}

// Receiving API
export const receivingApi = {
  receive: async (data: ReceiveItemData) => {
    const response = await api.post('/receiving/receive', data)
    return response.data
  },
  
  receiveMultiple: async (data: ReceiveMultipleData) => {
    const response = await api.post('/receiving/receive-multiple', data)
    return response.data
  },
  
  validateBarcode: async (barcode: string) => {
    const response = await api.post('/receiving/validate-barcode', { barcode })
    return response.data
  },
  
  generateBatchNumber: async () => {
    const response = await api.get('/receiving/generate-batch-number')
    return response.data
  },
}

// Picking API
export const pickingApi = {
  suggestBatches: async (itemId: string, quantity: number = 0) => {
    const response = await api.post('/picking/suggest-batches', { item_id: itemId, quantity_needed: quantity })
    return response.data
  },

  executePick: async (data: ExecutePickData) => {
    const response = await api.post('/picking/execute-pick', data)
    return response.data
  },

  dispatch: async (data: DispatchData) => {
    const response = await api.post('/picking/dispatch', data)
    return response.data as DispatchResponse
  },

  consume: async (data: { batch_id: string; quantity: number; notes?: string }) => {
    const response = await api.post('/picking/consume', data)
    return response.data
  },

  generateDispatchDocument: async (
    referenceNumber: string,
    documentType: 'pick_note' | 'delivery_note',
    action: 'print' | 'email',
  ) => {
    const response = await api.post(
      `/picking/dispatches/${encodeURIComponent(referenceNumber)}/document`,
      { document_type: documentType, action },
    )
    return response.data as DispatchDocumentResponse
  },
}

// Dashboard API
export const dashboardApi = {
  getKpis: async () => {
    const response = await api.get('/dashboard/kpis')
    return response.data as DashboardKPIs
  },
  
  getMovementTrend: async (days = 7) => {
    const response = await api.get('/dashboard/movement-trend', { params: { days } })
    return response.data as MovementTrend
  },

  getExpiryTimeline: async () => {
    const response = await api.get('/dashboard/expiry-timeline')
    return response.data as ExpiryTimeline
  },

  getStockCoverage: async () => {
    const response = await api.get('/dashboard/stock-coverage')
    return response.data as StockCoverage
  },

  getAttention: async () => {
    const response = await api.get('/dashboard/attention')
    return response.data as AttentionItems
  },
}

// System settings API (FX rates are read-only - the daily scheduler is the
// writer; min_shelf_life_days is editable via update()).
export const systemSettingsApi = {
  get: async () => {
    const response = await api.get('/settings/system')
    return response.data as SystemSettings
  },

  update: async (data: { min_shelf_life_days: number }) => {
    const response = await api.put('/settings/system', data)
    return response.data as SystemSettings
  },
}

// Alerts API
export const alertsApi = {
  getSummary: async () => {
    const response = await api.get('/alerts/summary')
    return response.data
  },
  
  list: async (params?: { unread_only?: boolean }) => {
    const response = await api.get('/alerts', { params })
    return response.data
  },
  
  markRead: async (id: string) => {
    const response = await api.put(`/alerts/${id}/read`)
    return response.data
  },
  
  markAllRead: async () => {
    const response = await api.put('/alerts/read-all')
    return response.data
  },
}

// Delivery Notes API
export const deliveryNotesApi = {
  list: async (params?: { page?: number; page_size?: number; customer_id?: string; sort_by?: string; sort_order?: 'asc' | 'desc' }) => {
    const response = await api.get('/delivery-notes', { params })
    return response.data
  },
  
  get: async (id: string) => {
    const response = await api.get(`/delivery-notes/${id}`)
    return response.data
  },
  
  create: async (data: CreateDeliveryNoteData) => {
    const response = await api.post('/delivery-notes', data)
    return response.data
  },
  
  updateStatus: async (id: string, status: 'issued' | 'delivered' | 'cancelled') => {
    const response = await api.put(`/delivery-notes/${id}/status`, { status })
    return response.data
  },

  downloadPdf: async (id: string) => {
    const response = await api.get(`/delivery-notes/${id}/pdf`, {
      responseType: 'blob',
    })
    return response.data
  },
}

// Customers API
export const customersApi = {
  list: async (params?: { page?: number; page_size?: number; search?: string; is_active?: boolean; is_vmi?: boolean }) => {
    const response = await api.get('/customers', { params })
    return response.data as PaginatedResponse<Customer>
  },

  get: async (id: string) => {
    const response = await api.get(`/customers/${id}`)
    return response.data as Customer
  },

  create: async (data: CreateCustomerData) => {
    const response = await api.post('/customers', data)
    return response.data
  },

  update: async (id: string, data: Partial<CreateCustomerData> & { is_active?: boolean }) => {
    const response = await api.put(`/customers/${id}`, data)
    return response.data
  },

  delete: async (id: string) => {
    const response = await api.delete(`/customers/${id}`)
    return response.data
  },
}

// Users API (admin-only management)
export const usersApi = {
  list: async (params?: { page?: number; page_size?: number; role?: string; search?: string; is_active?: boolean }) => {
    const response = await api.get('/users', { params })
    return response.data as PaginatedResponse<ManagedUser>
  },

  get: async (id: string) => {
    const response = await api.get(`/users/${id}`)
    return response.data as ManagedUser
  },

  update: async (id: string, data: UpdateUserData) => {
    const response = await api.put(`/users/${id}`, data)
    return response.data as ManagedUser
  },

  updateLocations: async (id: string, locationIds: string[]) => {
    const response = await api.put(`/users/${id}/locations`, { location_ids: locationIds })
    return response.data as ManagedUser
  },
}

// Locations API
export const locationsApi = {
  list: async (params?: { page?: number; page_size?: number; warehouse?: string; is_active?: boolean }) => {
    const response = await api.get('/locations', { params })
    return response.data as PaginatedResponse<Location>
  },
}

// Types
export type ItemColor = 'cyan' | 'magenta' | 'yellow' | 'black' | 'white' | 'other'

export interface Item {
  id: string
  sku: string
  barcode?: string
  name: string
  description?: string
  supplier: string
  unit_of_measure: string
  color: ItemColor
  cost_price: number | null // null when the viewer is a customer
  currency: 'ILS' | 'USD' | 'EUR' | 'TRY'
  reorder_point: number
  min_stock: number
  max_stock: number
  total_quantity_available?: number
  created_at: string
  updated_at: string
}

export interface CreateItemData {
  sku: string
  barcode?: string
  name: string
  description?: string
  supplier: string
  unit_of_measure: string
  color?: ItemColor
  cost_price: number
  currency: 'ILS' | 'USD' | 'EUR' | 'TRY'
  reorder_point?: number
  min_stock?: number
  max_stock?: number
}

export interface Batch {
  id: string
  item_id: string
  batch_number: string
  quantity_available: number
  quantity_received: number
  expiration_date: string
  receipt_date: string
  status: string
}

export interface ReceiveItemData {
  item_id: string
  quantity: number
  expiration_date: string
  manufacturing_date?: string
  batch_number?: string
  supplier_batch_number?: string
  location_id?: string
  notes?: string
}

export interface ReceiveMultipleData {
  items: ReceiveItemData[]
}

export interface ExecutePickData {
  batch_id: string
  quantity: number
  reference_number?: string
  notes?: string
}

export interface DispatchData {
  items: { batch_id: string; quantity: number }[]
  customer_id?: string
  reference_number?: string
  notes?: string
}

export interface DispatchResponse {
  success: boolean
  reference_number: string
  items_dispatched: number
  total_quantity: number
  movements: { movement_id: string; batch_id: string; quantity: number; quantity_remaining: number }[]
}

export interface DispatchDocumentResponse {
  success: boolean
  document_type: 'pick_note' | 'delivery_note'
  action: 'print' | 'email'
  reference_number: string
  message: string
  /** Only set for a successful action="print" - base64-encoded PDF bytes. */
  pdf_base64?: string | null
}

/** Cost values keyed by the per-item currency they were entered in. */
export type CurrencyTotals = Partial<Record<'ILS' | 'USD' | 'EUR' | 'TRY', number>>

export interface DashboardKPIs {
  inventory_value_by_currency: CurrencyTotals
  items_in_stock: number
  low_stock_items: number
  critical_low_stock: number
  unread_alerts: number
  inventory_value_30d_ago_by_currency: CurrencyTotals
  /** Value of stock scrapped in the trailing 90 days. */
  write_off_90d_value_by_currency: CurrencyTotals
  /** Write-off as a % of average inventory value over the same 90 days. */
  write_off_90d_rate: number
  /** Annualized: trailing-90-day outbound cost / average inventory value. */
  turnover_annualized: number
  /** Average inventory / daily outbound cost; null when nothing went out. */
  days_on_hand: number | null
}

export interface MovementTrendPoint {
  date: string
  receipts: number
  dispatches: number
  consumptions: number
  scraps: number
  receipts_value_by_currency: CurrencyTotals
  /** Dispatch + consumption, at cost. */
  outbound_value_by_currency: CurrencyTotals
}

export type ExpiryBucketKey = 'expired' | 'd0_30' | 'd31_60' | 'd61_90' | 'd91_180' | 'd181_plus'

export interface ExpiryBucket {
  key: ExpiryBucketKey
  value_by_currency: CurrencyTotals
  /** Keyed by unit of measure - liters and kilograms are never summed. */
  quantity_by_unit: Record<string, number>
  batches: number
}

export interface ExpiryTimeline {
  buckets: ExpiryBucket[]
}

export type CoverageStatus = 'out' | 'below_min' | 'below_reorder' | 'ok'

export interface StockCoverageItem {
  item_id: string
  sku: string
  name: string
  color: string
  unit: string
  quantity: number
  reorder_point: number
  min_stock: number
  avg_daily_usage: number
  /** 0 when out of stock; null when in stock with no usage in the window. */
  days_of_supply: number | null
  status: CoverageStatus
}

export interface StockCoverage {
  window_days: number
  /** Most urgent first; items with no usage last. */
  items: StockCoverageItem[]
}

export interface AttentionLot {
  batch_id: string
  batch_number: string
  item_id: string
  sku: string
  name: string
  unit: string
  quantity: number
  value: number
  currency: 'ILS' | 'USD' | 'EUR' | 'TRY'
  expiration_date: string
  days_until_expiration: number
  location_code: string | null
}

export interface AttentionBelowMin {
  item_id: string
  sku: string
  name: string
  unit: string
  quantity: number
  min_stock: number
  reorder_point: number
}

export interface AttentionDeadStock {
  item_id: string
  sku: string
  name: string
  unit: string
  quantity: number
  value: number
  currency: 'ILS' | 'USD' | 'EUR' | 'TRY'
  last_movement_date: string
  days_inactive: number
}

export interface AttentionItems {
  expired_on_shelf: AttentionLot[]
  expiring_soon: AttentionLot[]
  below_min: AttentionBelowMin[]
  dead_stock: AttentionDeadStock[]
}

export interface MovementTrend {
  period_days: number
  start_date: string
  end_date: string
  series: MovementTrendPoint[]
}

export interface SystemSettings {
  /** Price of 1 USD in ILS. */
  usd_to_ils: number
  /** Price of 1 EUR in ILS. */
  eur_to_ils: number
  /** Price of 1 Turkish Lira in ILS. */
  try_to_ils: number
  /** Minimum days of shelf life required to receive a batch (hard block below this). */
  min_shelf_life_days: number
  /** ISO-8601 timestamp of the last Frankfurter refresh. */
  updated_at: string
}

export interface CreateDeliveryNoteData {
  customer_id: string
  items: { batch_id: string; quantity: number }[]
  is_consignment?: boolean
  notes?: string
}

export interface CustomerMachine {
  id: string
  customer_id: string
  machine_type: string
  installation_date?: string | null
  notes?: string | null
  created_at: string
  updated_at: string
}

export interface CustomerMachineInput {
  machine_type: string
  installation_date?: string | null
  notes?: string | null
}

export interface Customer {
  id: string
  name: string
  email?: string
  phone_primary?: string
  phone_secondary?: string
  address?: string
  contact_person?: string
  is_active: boolean
  is_vmi_customer: boolean
  notes?: string
  machines: CustomerMachine[]
  created_at: string
  updated_at: string
}

export interface InventoryRow {
  item_id: string
  sku: string
  name: string
  description?: string
  batch_number: string
  quantity_available: number
  unit_of_measure: string
  cost_price: number | null // null when the viewer is a customer
  currency: string
  supplier: string
  expiration_date: string
  receipt_dates: string[]
  status: string
}

export interface InventoryTotalCost {
  totals: Record<string, number>
  product_count: number
  total_quantity: number
}

export interface CreateCustomerData {
  name: string
  email?: string
  phone_primary?: string
  phone_secondary?: string
  address?: string
  contact_person?: string
  is_vmi_customer?: boolean
  notes?: string
  machines?: CustomerMachineInput[]
}

export type ManagedUserRole = 'admin' | 'manager' | 'warehouse_worker' | 'viewer' | 'customer'

export interface ManagedUser {
  id: string
  username: string
  email: string
  full_name: string
  role: ManagedUserRole
  is_active: boolean
  customer_id?: string
  location_ids: string[]
  created_at: string
  updated_at: string
}

export interface CreateUserData {
  username: string
  email: string
  full_name: string
  password: string
  role: ManagedUserRole
  customer_id?: string
}

export interface UpdateUserData {
  username?: string
  email?: string
  full_name?: string
  role?: ManagedUserRole
  is_active?: boolean
  password?: string
  customer_id?: string
}

export interface Location {
  id: string
  warehouse: string
  shelf: string
  position: string
  location_code: string
  description?: string
  is_active: boolean
  batches_count: number
  active_batches_count: number
}

export default api

