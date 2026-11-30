import { useState, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  PackageMinus,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Camera,
  ThumbsUp,
  ThumbsDown,
} from 'lucide-react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { QuantityInput } from '@/components/ui/quantity-input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
import { Header } from '@/components/layout/Header'
import { BarcodeScanner, type ScanResult } from '@/components/BarcodeScanner'
import { PostPickDialog } from '@/components/PostPickDialog'
import { formatDate, daysUntilExpiration, getExpirationStatus, cn } from '@/lib/utils'
import { pickingApi, receivingApi, type Item } from '@/lib/api'
import { fetchAllItems } from '@/lib/fetchAllItems'
import { fetchAllCustomers } from '@/lib/fetchAllCustomers'
import { getApiErrorMessage } from '@/lib/apiError'
import { addPendingOperation, isOnline } from '@/lib/offline'
import { useAuthStore } from '@/store/auth'

// Validation messages are i18n key paths, resolved at render time.
const adminPickSchema = z.object({
  item_id: z.string().min(1, 'picking.itemRequired'),
  quantity: z.number().int('picking.quantityInteger').min(1, 'picking.quantityPositive'),
  customer_id: z.string().min(1, 'picking.customerRequired'),
  reference_number: z.string().optional(),
  notes: z.string().optional(),
})
type AdminPickFormData = z.infer<typeof adminPickSchema>

const customerPickSchema = z.object({
  item_id: z.string().min(1, 'picking.itemRequired'),
  quantity: z.number().int('picking.quantityInteger').min(1, 'picking.quantityPositive'),
  notes: z.string().optional(),
})
type CustomerPickFormData = z.infer<typeof customerPickSchema>

interface SuggestedBatch {
  batch_id: string
  batch_number: string
  suggested_quantity: number
  quantity_available: number
  expiration_date: string
  days_until_expiration: number
  warning_level: string
  location_code?: string
}

interface CustomerInfo {
  id: string
  name: string
}

// ===== ADMIN PICKING VIEW =====
type Strategy = 'fefo' | 'fifo' | 'lifo'

function AdminPickingView() {
  const { t } = useTranslation()
  const [items, setItems] = useState<Item[]>([])
  const [customers, setCustomers] = useState<CustomerInfo[]>([])
  const [suggestions, setSuggestions] = useState<SuggestedBatch[]>([])
  const [fifoSuggestions, setFifoSuggestions] = useState<SuggestedBatch[]>([])
  const [lifoSuggestions, setLifoSuggestions] = useState<SuggestedBatch[]>([])
  const [totalAvailable, setTotalAvailable] = useState<number>(0)
  const [canFulfill, setCanFulfill] = useState(true)
  const [activeStrategy, setActiveStrategy] = useState<Strategy>('fefo')
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [showScanner, setShowScanner] = useState(false)
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null)
  const [postPickRef, setPostPickRef] = useState<string | null>(null)
  // The quantity the current suggestions were computed for - dispatch is
  // blocked until they match what is typed, so a quick submit can't use
  // allocations for an earlier quantity.
  const [suggestedFor, setSuggestedFor] = useState<{ itemId: string; quantity: number } | null>(null)

  const {
    register,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors },
  } = useForm<AdminPickFormData>({
    resolver: zodResolver(adminPickSchema),
  })

  const selectedItemId = watch('item_id')
  const requestedQuantity = watch('quantity')

  // ----- Validation flow -----
  // Item is "in stock" only if it has more than its configured min_stock floor.
  // A requested quantity is valid only if the pick leaves at least min_stock
  // remaining (i.e. it doesn't dip into the safety stock).
  const selectedItem = items.find(i => i.id === selectedItemId)
  const itemAvailable = selectedItem?.total_quantity_available ?? 0
  const itemMinStock = selectedItem?.min_stock ?? 0
  const itemInStock = !!selectedItem && itemAvailable > itemMinStock
  const pickableQuantity = Math.max(0, itemAvailable - itemMinStock)
  const hasQuantity = typeof requestedQuantity === 'number' && requestedQuantity > 0
  const quantityInStock = itemInStock && hasQuantity && requestedQuantity <= pickableQuantity
  const canSelectCustomer = itemInStock && quantityInStock

  useEffect(() => {
    fetchItems()
    fetchCustomers()
  }, [])

  useEffect(() => {
    if (selectedItemId && itemInStock) {
      fetchSuggestions()
    } else {
      setSuggestions([])
      setFifoSuggestions([])
      setLifoSuggestions([])
      setTotalAvailable(0)
      setCanFulfill(true)
    }
  }, [selectedItemId, requestedQuantity, itemInStock])

  // Reset batch selection only when the picked item changes. The click
  // handler in BatchSuggestionsList auto-fills the quantity field, so
  // clearing on requestedQuantity change would wipe the pick the
  // operator just made.
  useEffect(() => {
    setSelectedBatchId(null)
  }, [selectedItemId, itemInStock])

  async function fetchItems() {
    try {
      // Surface every item so the operator can see what exists; out-of-stock
      // ones are rendered as disabled options below to make the reason visible.
      setItems(await fetchAllItems())
    } catch (error) {
      console.error('Failed to fetch items:', error)
      toast.error(t('picking.fetchItemsError'))
    }
  }

  async function fetchCustomers() {
    try {
      setCustomers(await fetchAllCustomers())
    } catch (error) {
      console.error('Failed to fetch customers:', error)
      toast.error(t('picking.fetchCustomersError'))
    }
  }

  // Sequence guard: fetchSuggestions fires on every keystroke of
  // requestedQuantity with no request cancellation, so a slower response
  // for an earlier-typed quantity could otherwise arrive after and
  // overwrite state set by a faster response to a later-typed quantity.
  // Only the response matching the most recently issued request is
  // applied.
  const suggestionsRequestIdRef = useRef(0)

  async function fetchSuggestions() {
    if (!selectedItemId) return
    const requestId = ++suggestionsRequestIdRef.current
    setLoading(true)
    try {
      const qty = requestedQuantity || 0
      const response = await pickingApi.suggestBatches(selectedItemId, qty)
      if (requestId !== suggestionsRequestIdRef.current) return
      setSuggestions(response.suggestions || [])
      setFifoSuggestions(response.fifo_suggestions || [])
      setLifoSuggestions(response.lifo_suggestions || [])
      setTotalAvailable(response.total_available ?? 0)
      setCanFulfill(response.can_fulfill ?? true)
      setSuggestedFor({ itemId: selectedItemId, quantity: qty })
    } catch (error) {
      if (requestId !== suggestionsRequestIdRef.current) return
      console.error('Failed to fetch suggestions:', error)
      setSuggestions([])
      setFifoSuggestions([])
      setLifoSuggestions([])
    } finally {
      if (requestId === suggestionsRequestIdRef.current) {
        setLoading(false)
      }
    }
  }

  const handleBarcodeScanned = async ({ code }: ScanResult): Promise<boolean> => {
    try {
      const result = await receivingApi.validateBarcode(code)
      if (result.valid && result.item) {
        setValue('item_id', result.item.id)
        toast.success(t('picking.itemFound', { name: result.item.name, sku: result.item.sku }))
        if (navigator.vibrate) navigator.vibrate([100, 50, 100])
        return true
      }
      return false
    } catch {
      return false
    }
  }

  const handleDispatch = async (data: AdminPickFormData) => {
    if (activeSuggestions.length === 0) {
      toast.error(t('picking.noBatchesAvailable'))
      return
    }

    // If the user manually picked a single batch from the list, use only
    // that one. Otherwise fall back to the strategy's auto-allocation.
    let picks: { batch_id: string; quantity: number }[]
    if (selectedBatchId) {
      const chosen = activeSuggestions.find(s => s.batch_id === selectedBatchId)
      if (!chosen) {
        toast.error(t('picking.batchUnavailable'))
        return
      }
      // Reject rather than silently clamp — a warehouse operator expects
      // the quantity they typed to go through or fail visibly.
      if (data.quantity > chosen.quantity_available) {
        toast.error(
          t('picking.quantityExceedsBatch', { requested: data.quantity, available: chosen.quantity_available })
        )
        return
      }
      picks = [{ batch_id: chosen.batch_id, quantity: data.quantity }]
    } else {
      picks = activeSuggestions
        .filter(s => s.suggested_quantity > 0)
        .map(s => ({
          batch_id: s.batch_id,
          quantity: s.suggested_quantity,
        }))
    }

    if (picks.length === 0) {
      toast.error(t('picking.noBatchesAvailable'))
      return
    }

    setSubmitting(true)
    try {
      const payload = {
        items: picks,
        customer_id: data.customer_id,
        reference_number: data.reference_number,
        notes: data.notes,
      }

      if (!isOnline()) {
        // Relative to api's baseURL (which already includes /api/v1) - see
        // pickingApi.dispatch in lib/api.ts. Prefixing /api/v1 here would
        // double it and 404 every replay attempt.
        await addPendingOperation('pick', '/picking/dispatch', 'POST', payload)
        toast.info(t('picking.offlineQueued'))
        reset()
        setSuggestions([])
        setSelectedBatchId(null)
        return
      }

      const response = await pickingApi.dispatch(payload)
      toast.success(t('picking.success'))
      reset()
      setSuggestions([])
      setSelectedBatchId(null)
      setPostPickRef(response.reference_number)
      // Stock changed - refresh the counts the availability checks use.
      fetchItems()
    } catch (error: any) {
      toast.error(getApiErrorMessage(error, t('picking.dispatchError')))
    } finally {
      setSubmitting(false)
    }
  }

  const activeSuggestions =
    activeStrategy === 'fifo' ? fifoSuggestions :
    activeStrategy === 'lifo' ? lifoSuggestions :
    suggestions

  const suggestionsCurrent =
    !!suggestedFor &&
    suggestedFor.itemId === selectedItemId &&
    suggestedFor.quantity === (requestedQuantity || 0)

  const dispatchDisabled =
    !canFulfill || loading || !suggestionsCurrent || submitting || activeSuggestions.length === 0 || !canSelectCustomer

  return (
    <>
      {showScanner && (
        <BarcodeScanner
          onScan={handleBarcodeScanned}
          onClose={() => setShowScanner(false)}
        />
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pb-20 md:pb-0">
        <Card>
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <PackageMinus className="w-5 h-5" />
              {t('picking.adminTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form id="admin-pick-form" onSubmit={handleSubmit(handleDispatch)} className="space-y-4">
              <Button
                type="button"
                variant="outline"
                className="w-full h-16 flex items-center justify-center gap-3 border-dashed"
                onClick={() => setShowScanner(true)}
              >
                <Camera className="w-6 h-6 text-primary" />
                <span>{t('picking.scanItem')}</span>
              </Button>

              <div className="space-y-2">
                <Label htmlFor="item_id">{t('picking.selectItem')} *</Label>
                <select
                  id="item_id"
                  {...register('item_id')}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  <option value="">{t('picking.selectItemPlaceholder')}</option>
                  {items.map((item) => {
                    const isOOS = (item.total_quantity_available ?? 0) <= (item.min_stock ?? 0)
                    return (
                      <option key={item.id} value={item.id} disabled={isOOS}>
                        {item.sku} - {item.name}
                        {isOOS ? ` — ${t('picking.outOfStock')}` : ''}
                      </option>
                    )
                  })}
                </select>
                {errors.item_id && (
                  <p className="text-sm text-destructive">{t(errors.item_id.message ?? '')}</p>
                )}
                {selectedItem && !itemInStock && (
                  <div className="p-3 rounded-lg border border-destructive/30 bg-destructive/10 text-sm text-destructive">
                    {t('picking.itemNotInStock')}
                  </div>
                )}
                {selectedItem && itemInStock && (
                  <div className="p-3 rounded-lg bg-muted text-sm space-y-1">
                    <p><strong>{t('items.supplier')}:</strong> {selectedItem.supplier}</p>
                    <p><strong>{t('picking.unitShort')}:</strong> {selectedItem.unit_of_measure}</p>
                    <p><strong>{t('picking.availableForPick')}:</strong> {pickableQuantity}</p>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="quantity">{t('picking.quantity')} *</Label>
                <QuantityInput
                  id="quantity"
                  {...register('quantity', { valueAsNumber: true })}
                  step={1}
                  min={1}
                  unit={t('common.liter')}
                  inputMode="numeric"
                  disabled={!itemInStock}
                  placeholder="0"
                />
                {errors.quantity && (
                  <p className="text-sm text-destructive">{t(errors.quantity.message ?? '')}</p>
                )}
                {itemInStock && hasQuantity && !quantityInStock && (
                  <p className="text-sm text-destructive">
                    {t('picking.quantityNotInStock')}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="customer_id">{t('picking.customer')} *</Label>
                <select
                  id="customer_id"
                  disabled={!canSelectCustomer}
                  {...register('customer_id')}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="">{t('picking.selectCustomerPlaceholder')}</option>
                  {customers.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.name}
                    </option>
                  ))}
                </select>
                {errors.customer_id && (
                  <p className="text-sm text-destructive">{t(errors.customer_id.message ?? '')}</p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="reference_number">{t('picking.reference')}</Label>
                <Input
                  id="reference_number"
                  {...register('reference_number')}
                  placeholder={t('picking.referencePlaceholder')}
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="notes">{t('common.notes')}</Label>
                <Textarea
                  id="notes"
                  {...register('notes')}
                  placeholder={t('common.notesPlaceholder')}
                  rows={2}
                />
              </div>

              {/* Desktop only here - the mobile equivalent is the sticky
                  bar below, reachable without scrolling past the
                  suggestions panel that follows this form. */}
              <Button
                type="submit"
                className="hidden md:inline-flex w-full touch-manipulation"
                disabled={dispatchDisabled}
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 me-2 animate-spin" />
                    {t('picking.picking')}
                  </>
                ) : (
                  <>
                    <PackageMinus className="w-4 h-4 me-2" />
                    {t('picking.pick')}
                  </>
                )}
              </Button>
            </form>
          </CardContent>
        </Card>

        {/* Strategy Suggestions */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-lg">{t('picking.suggestedBatches')}</CardTitle>
            <div className="flex gap-1 mt-2">
              {(['fefo', 'fifo', 'lifo'] as const).map((s) => (
                <Button
                  key={s}
                  type="button"
                  variant={activeStrategy === s ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setActiveStrategy(s)}
                >
                  {s.toUpperCase()}
                </Button>
              ))}
            </div>
          </CardHeader>
          <CardContent>
            <BatchSuggestionsList
              loading={loading}
              suggestions={activeSuggestions}
              requestedQuantity={requestedQuantity || 0}
              totalAvailable={totalAvailable}
              canFulfill={canFulfill}
              strategyLabel={activeStrategy.toUpperCase()}
              hasItem={!!selectedItemId}
              selectedBatchId={selectedBatchId}
              onSelectBatch={(id) => {
                const isToggleOff = selectedBatchId === id
                setSelectedBatchId(isToggleOff ? null : id)
                // Auto-fill the quantity field when the operator clicks a
                // batch without having entered one yet. "Grab this batch,
                // whatever's in it" is a common warehouse flow, and leaving
                // the pick button dead after a click was confusing.
                if (!isToggleOff && !hasQuantity) {
                  const batch = activeSuggestions.find(s => s.batch_id === id)
                  if (batch) {
                    const fill = Math.min(
                      Math.floor(batch.quantity_available),
                      pickableQuantity,
                    )
                    if (fill > 0) {
                      setValue('quantity', fill, { shouldValidate: true })
                    }
                  }
                }
              }}
            />
          </CardContent>
        </Card>
      </div>

      {/* Mobile sticky action bar: reachable without scrolling past the
          suggestions panel, sitting just above the bottom tab bar (which
          AppLayout reserves pb-20 of space for on <main>). Submits the
          form above via the form= attribute rather than nesting. */}
      <div className="md:hidden fixed inset-x-0 bottom-20 z-30 px-4 py-3 bg-background/95 backdrop-blur-sm border-t safe-area-bottom">
        <Button
          type="submit"
          form="admin-pick-form"
          className="w-full touch-manipulation"
          disabled={dispatchDisabled}
        >
          {submitting ? (
            <>
              <Loader2 className="w-4 h-4 me-2 animate-spin" />
              {t('picking.picking')}
            </>
          ) : (
            <>
              <PackageMinus className="w-4 h-4 me-2" />
              {t('picking.pick')}
            </>
          )}
        </Button>
      </div>

      <PostPickDialog
        open={postPickRef !== null}
        onOpenChange={(open) => {
          if (!open) setPostPickRef(null)
        }}
        referenceNumber={postPickRef}
      />
    </>
  )
}

// ===== CUSTOMER CONSUMPTION VIEW =====
function CustomerPickingView() {
  const { t } = useTranslation()
  const [items, setItems] = useState<Item[]>([])
  const [suggestions, setSuggestions] = useState<SuggestedBatch[]>([])
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [showScanner, setShowScanner] = useState(false)
  // Index into suggestions: which batch we're recommending
  const [recommendationIndex, setRecommendationIndex] = useState(0)
  const [showAllBatches, setShowAllBatches] = useState(false)

  const {
    register,
    reset,
    watch,
    setValue,
    formState: { errors },
  } = useForm<CustomerPickFormData>({
    resolver: zodResolver(customerPickSchema),
  })

  const selectedItemId = watch('item_id')
  const requestedQuantity = watch('quantity')

  useEffect(() => {
    fetchItems()
  }, [])

  useEffect(() => {
    if (selectedItemId) {
      fetchSuggestions()
      setRecommendationIndex(0)
      setShowAllBatches(false)
    } else {
      setSuggestions([])
    }
  }, [selectedItemId, requestedQuantity])

  async function fetchItems() {
    try {
      setItems(await fetchAllItems())
    } catch (error) {
      console.error('Failed to fetch items:', error)
      toast.error(t('picking.fetchItemsError'))
    }
  }

  // Sequence guard - see the matching comment in AdminPickingView's
  // fetchSuggestions above.
  const suggestionsRequestIdRef = useRef(0)

  async function fetchSuggestions() {
    if (!selectedItemId) return
    const requestId = ++suggestionsRequestIdRef.current
    setLoading(true)
    try {
      const qty = requestedQuantity || 0
      const response = await pickingApi.suggestBatches(selectedItemId, qty)
      if (requestId !== suggestionsRequestIdRef.current) return
      setSuggestions(response.suggestions || [])
    } catch (error: any) {
      if (requestId !== suggestionsRequestIdRef.current) return
      console.error('Failed to fetch suggestions:', error)
      setSuggestions([])
    } finally {
      if (requestId === suggestionsRequestIdRef.current) {
        setLoading(false)
      }
    }
  }

  const handleBarcodeScanned = async ({ code }: ScanResult): Promise<boolean> => {
    try {
      const result = await receivingApi.validateBarcode(code)
      if (result.valid && result.item) {
        setValue('item_id', result.item.id)
        toast.success(t('picking.itemFound', { name: result.item.name, sku: result.item.sku }))
        if (navigator.vibrate) navigator.vibrate([100, 50, 100])
        return true
      }
      return false
    } catch {
      return false
    }
  }

  const handleConfirmBatch = async (batch: SuggestedBatch, notes?: string) => {
    setSubmitting(true)
    try {
      await pickingApi.consume({
        batch_id: batch.batch_id,
        quantity: batch.suggested_quantity,
        notes,
      })
      toast.success(t('picking.consumptionRecorded', { batch: batch.batch_number }))
      fetchItems()
      // The requested amount may span several batches. Keep the item and
      // ask for what is still outstanding instead of silently dropping it.
      const remaining = (requestedQuantity || 0) - batch.suggested_quantity
      if (remaining > 0) {
        toast.info(t('picking.consumptionRemaining', { remaining }))
        setValue('quantity', remaining)
        setRecommendationIndex(0)
        setShowAllBatches(false)
      } else {
        reset()
        setSuggestions([])
        setRecommendationIndex(0)
        setShowAllBatches(false)
      }
    } catch (error: any) {
      toast.error(getApiErrorMessage(error, t('picking.consumptionError')))
    } finally {
      setSubmitting(false)
    }
  }

  const handleReject = () => {
    if (recommendationIndex < suggestions.length - 1) {
      setRecommendationIndex(prev => prev + 1)
    } else {
      setShowAllBatches(true)
    }
  }

  const selectedItem = items.find(i => i.id === selectedItemId)
  const recommended = suggestions[recommendationIndex]
  const notes = watch('notes')

  return (
    <>
      {showScanner && (
        <BarcodeScanner
          onScan={handleBarcodeScanned}
          onClose={() => setShowScanner(false)}
        />
      )}

      <div className="max-w-xl mx-auto space-y-6">
        {/* Item & Quantity selection */}
        <Card>
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <PackageMinus className="w-5 h-5" />
              {t('picking.customerTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Button
              type="button"
              variant="outline"
              className="w-full h-16 flex items-center justify-center gap-3 border-dashed"
              onClick={() => setShowScanner(true)}
            >
              <Camera className="w-6 h-6 text-primary" />
              <span>{t('picking.scanItem')}</span>
            </Button>

            <div className="space-y-2">
              <Label htmlFor="c_item_id">{t('picking.selectItem')} *</Label>
              <select
                id="c_item_id"
                {...register('item_id')}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                <option value="">{t('picking.selectItemPlaceholder')}</option>
                {items.map((item) => {
                  // A customer's count is only their own delivered stock, so the
                  // warehouse's min_stock floor doesn't apply here.
                  const isOOS = (item.total_quantity_available ?? 0) <= 0
                  return (
                    <option key={item.id} value={item.id} disabled={isOOS}>
                      {item.sku} - {item.name}
                      {isOOS ? ` — ${t('picking.outOfStock')}` : ''}
                    </option>
                  )
                })}
              </select>
              {errors.item_id && (
                <p className="text-sm text-destructive">{t(errors.item_id.message ?? '')}</p>
              )}
              {selectedItem && (
                <div className="p-3 rounded-lg bg-muted text-sm space-y-1">
                  <p><strong>{t('items.supplier')}:</strong> {selectedItem.supplier}</p>
                  <p><strong>{t('picking.unitShort')}:</strong> {selectedItem.unit_of_measure}</p>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="c_quantity">{t('picking.quantity')} *</Label>
              <QuantityInput
                id="c_quantity"
                {...register('quantity', { valueAsNumber: true })}
                step={1}
                min={1}
                unit={t('common.liter')}
                inputMode="numeric"
                placeholder="0"
              />
              {errors.quantity && (
                <p className="text-sm text-destructive">{t(errors.quantity.message ?? '')}</p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="c_notes">{t('common.notes')}</Label>
              <Textarea
                id="c_notes"
                {...register('notes')}
                placeholder={t('common.notesPlaceholder')}
                rows={2}
              />
            </div>
          </CardContent>
        </Card>

        {/* FEFO Recommendation */}
        {loading ? (
          <Card>
            <CardContent className="p-8 text-center text-muted-foreground">
              <Loader2 className="w-8 h-8 animate-spin mx-auto mb-2" />
              <p>{t('picking.searching')}</p>
            </CardContent>
          </Card>
        ) : suggestions.length > 0 && !showAllBatches ? (
          <Card className="border-primary/30">
            <CardHeader className="pb-3">
              <CardTitle className="text-lg">
                {t('picking.systemRecommendation')}
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                {t('picking.systemRecommendationHelp')}
              </p>
            </CardHeader>
            <CardContent className="space-y-4">
              {recommended && (
                <RecommendedBatchCard
                  batch={recommended}
                  onConfirm={() => handleConfirmBatch(recommended, notes)}
                  onReject={handleReject}
                  submitting={submitting}
                  isLast={recommendationIndex >= suggestions.length - 1}
                />
              )}
              {suggestions.length > 1 && (
                <p className="text-xs text-muted-foreground text-center">
                  {t('picking.recommendationOf', { current: recommendationIndex + 1, total: suggestions.length })}
                </p>
              )}
            </CardContent>
          </Card>
        ) : showAllBatches && suggestions.length > 0 ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">{t('picking.allAvailableBatches')}</CardTitle>
              <p className="text-sm text-muted-foreground">
                {t('picking.chooseBatchHelp')}
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              {suggestions.map((batch) => {
                const days = daysUntilExpiration(batch.expiration_date)
                const status = getExpirationStatus(days)
                return (
                  <div
                    key={batch.batch_id}
                    className="p-4 rounded-lg border bg-card hover:border-primary/50 transition-colors"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span className="font-mono text-sm font-medium">
                        {batch.batch_number}
                      </span>
                      <Badge variant={status}>{t('picking.daysCount', { count: days })}</Badge>
                    </div>
                    <div className="flex justify-between text-sm mb-3">
                      <span className="text-muted-foreground">
                        {t('picking.expirationLabel')}: {formatDate(batch.expiration_date)}
                      </span>
                      <span className="font-medium">
                        {t('picking.quantityLabel')}: {batch.suggested_quantity}
                      </span>
                    </div>
                    <Button
                      size="sm"
                      className="w-full"
                      disabled={submitting}
                      onClick={() => handleConfirmBatch(batch, notes)}
                    >
                      {submitting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        t('picking.chooseThisBatch')
                      )}
                    </Button>
                  </div>
                )
              })}
            </CardContent>
          </Card>
        ) : null}
      </div>
    </>
  )
}

// ===== FEFO Recommendation Card (for customer view) =====
function RecommendedBatchCard({
  batch,
  onConfirm,
  onReject,
  submitting,
  isLast,
}: {
  batch: SuggestedBatch
  onConfirm: () => void
  onReject: () => void
  submitting: boolean
  isLast: boolean
}) {
  const { t } = useTranslation()
  const days = daysUntilExpiration(batch.expiration_date)
  const status = getExpirationStatus(days)

  return (
    <div className="p-5 rounded-xl border-2 border-primary/20 bg-primary/5 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <p className="font-mono text-lg font-semibold">{batch.batch_number}</p>
          {batch.location_code && (
            <p className="text-sm text-muted-foreground">{t('picking.locationLabel')}: {batch.location_code}</p>
          )}
        </div>
        <Badge variant={status} className="text-base px-3 py-1">
          {t('picking.daysCount', { count: days })}
        </Badge>
      </div>

      <div className="grid grid-cols-2 gap-3 text-sm">
        <div className="p-2 rounded-lg bg-background">
          <p className="text-muted-foreground">{t('picking.expirationLabel')}</p>
          <p className="font-medium">{formatDate(batch.expiration_date)}</p>
        </div>
        <div className="p-2 rounded-lg bg-background">
          <p className="text-muted-foreground">{t('picking.consumeQuantityLabel')}</p>
          <p className="font-medium">{batch.suggested_quantity}</p>
        </div>
      </div>

      <div className="flex gap-3">
        <Button
          className="flex-1 h-14 text-base"
          disabled={submitting}
          onClick={onConfirm}
        >
          {submitting ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : (
            <>
              <ThumbsUp className="w-5 h-5 me-2" />
              {t('picking.confirm')}
            </>
          )}
        </Button>
        <Button
          variant="outline"
          className="flex-1 h-14 text-base"
          disabled={submitting}
          onClick={onReject}
        >
          <ThumbsDown className="w-5 h-5 me-2" />
          {isLast ? t('picking.showAll') : t('picking.next')}
        </Button>
      </div>
    </div>
  )
}

// ===== Shared batch suggestions list (for admin view) =====
function BatchSuggestionsList({
  loading,
  suggestions,
  requestedQuantity,
  totalAvailable,
  canFulfill,
  strategyLabel,
  hasItem,
  selectedBatchId,
  onSelectBatch,
}: {
  loading: boolean
  suggestions: SuggestedBatch[]
  requestedQuantity: number
  totalAvailable: number
  canFulfill: boolean
  strategyLabel: string
  hasItem: boolean
  selectedBatchId: string | null
  onSelectBatch: (batchId: string) => void
}) {
  const { t } = useTranslation()

  if (loading) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        <Loader2 className="w-8 h-8 animate-spin mx-auto mb-2" />
        <p>{t('picking.searching')}</p>
      </div>
    )
  }

  if (!hasItem) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        <PackageMinus className="w-12 h-12 mx-auto mb-2 opacity-50" />
        <p>{t('picking.selectItemPrompt')}</p>
      </div>
    )
  }

  if (suggestions.length === 0) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        <PackageMinus className="w-12 h-12 mx-auto mb-2 opacity-50" />
        <p>{t('picking.noBatchesForItem')}</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* Fulfillment status */}
      {requestedQuantity > 0 && (
        canFulfill ? (
          <div className="p-4 rounded-lg bg-status-safe/10 border border-status-safe/30">
            <div className="flex items-center gap-2 text-status-safe mb-1">
              <CheckCircle2 className="w-5 h-5" />
              <span className="font-medium">{t('picking.canFulfill')}</span>
            </div>
            <p className="text-sm">
              {t('picking.availableRequested', { available: totalAvailable, requested: requestedQuantity })}
            </p>
          </div>
        ) : (
          <div className="p-4 rounded-lg bg-status-critical/10 border border-status-critical/30">
            <div className="flex items-center gap-2 text-status-critical mb-1">
              <AlertCircle className="w-5 h-5" />
              <span className="font-medium">{t('picking.insufficientStock')}</span>
            </div>
            <p className="text-sm text-status-critical">
              {t('picking.availableRequested', { available: totalAvailable, requested: requestedQuantity })}
            </p>
          </div>
        )
      )}

      <div className="space-y-2">
        <p className="text-sm font-medium">{t('picking.recommendedOrderClickable', { strategy: strategyLabel })}</p>
        {suggestions.map((batch, index) => {
          const days = daysUntilExpiration(batch.expiration_date)
          const status = getExpirationStatus(days)
          const isSelected = selectedBatchId === batch.batch_id
          return (
            <button
              key={batch.batch_id}
              type="button"
              onClick={() => onSelectBatch(batch.batch_id)}
              className={cn(
                'w-full text-start p-3 rounded-lg border bg-card transition-colors',
                'hover:border-primary/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                isSelected && 'border-primary bg-primary/5 ring-2 ring-primary/40',
              )}
              aria-pressed={isSelected}
            >
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <Badge variant="secondary">#{index + 1}</Badge>
                  <span className="font-mono text-sm font-medium">
                    {batch.batch_number}
                  </span>
                  {isSelected && (
                    <Badge variant="safe">{t('picking.selected')}</Badge>
                  )}
                </div>
                <Badge variant={status}>{t('picking.daysCount', { count: days })}</Badge>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">
                  {t('picking.expirationLabel')}: {formatDate(batch.expiration_date)}
                </span>
                <span className="text-muted-foreground">
                  {t('picking.availableLabel')}: {batch.quantity_available}
                </span>
                {batch.suggested_quantity > 0 && (
                  <span className="font-medium">
                    {t('picking.pickLabel')}: {batch.suggested_quantity}
                  </span>
                )}
              </div>
            </button>
          )
        })}
        {selectedBatchId && (
          <p className="text-xs text-muted-foreground">
            {t('picking.singleBatchHint')}
          </p>
        )}
      </div>
    </div>
  )
}

// ===== MAIN PAGE =====
export function PickingPage() {
  const { t } = useTranslation()
  const { user } = useAuthStore()
  const isCustomer = user?.role === 'customer'

  // Until the user loads we can't tell which view applies; mounting the
  // staff view for a customer would fire staff-only requests.
  if (!user) return null

  return (
    <div className="space-y-6">
      <Header title={isCustomer ? t('picking.customerHeader') : t('picking.title')} />
      {isCustomer ? <CustomerPickingView /> : <AdminPickingView />}
    </div>
  )
}
