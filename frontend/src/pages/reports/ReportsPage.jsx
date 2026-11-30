
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { reportsAPI } from '@/api'
import { fmt, fmtDate, fmtNum, fmtQty, statusLabel } from '@/utils/helpers'
import {
  Card, SearchBar, PaginationBar, SortableHeader,
  TableLoadingPanel, PageActionsMenu, buildListPageMenuActions,
  CustomizeColumnsModal, ColumnPrefsTrigger, ColumnPrefsSpacer,
} from '@/components/ui'
import * as Icon from '@/components/ui/Icons'
import ListFilters from '@/pages/sales/ListFilters'
import useColumnPrefs from '@/hooks/useColumnPrefs'
import { useAppStore } from '@/store'
import { unwrapPaged } from '@/utils/pagination'
import { runExportJob } from '@/utils/exportJob'
import { getAmountDecimals } from '@/utils/decimalPrecision'
import { searchReportRows } from './reportSearch'
import { sumCurrencyValues } from './reportTotals'
import { salesRegisterColumnLabel } from './salesRegisterLabels'
import { NOT_SET, NOT_APPLICABLE } from '@/utils/emptyValue'
import { businessDateToday } from '@/utils/businessDate'

const FAVORITES_GROUP_ID = 'favorites'

const formatDate = (value) => (value ? fmtDate(value) : NOT_SET)
const formatCurrency = (value) => (value === null || value === undefined ? NOT_APPLICABLE : fmt(value))
const formatNumber = (value) => (value === null || value === undefined ? NOT_APPLICABLE : fmtNum(value))
const formatQty = (value) => (value === null || value === undefined ? NOT_APPLICABLE : fmtQty(value))
const formatCurrencyBlank = (value) => (value === null || value === undefined ? '' : formatCurrency(value))
const formatPct = (value) => {
  if (value === null || value === undefined || value === '') return NOT_APPLICABLE
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return NOT_APPLICABLE
  return `${fmtNum(num)}%`
}
const formatPaymentMode = (value) => {
  const labels = {
    cash: 'Cash',
    card: 'Card',
    upi: 'UPI',
    cheque: 'Cheque',
    bank_transfer: 'Bank Transfer',
    credit: 'Credit',
  }
  return labels[String(value || '').trim().toLowerCase()] || (value || NOT_SET)
}
const formatTransactionType = (value) => {
  const labels = {
    invoice: 'Invoice',
    credit_note: 'Credit Note',
    bill: 'Bill',
    debit_note: 'Debit Note',
  }
  const key = String(value || '').trim().toLowerCase().replace(/\s+/g, '_')
  return labels[key] || (value || NOT_SET)
}
const formatStatus = (value) => statusLabel(String(value || '').trim().toLowerCase())

/** Formats that can be summed in a report totals footer. */
const SUMMABLE_FORMATS = new Set(['currency', 'currency_blank', 'qty', 'number'])

/** Unit rates / averages — never sum these. */
const NON_SUMMABLE_KEYS = new Set([
  'unit_price',
  'unit_cost',
  'average_cost',
  'tax_rate',
  'days_to_expiry',
  'aged_in_days',
  'reorder_level',
  'sort_order',
  'margin_pct',
])

/**
 * Margin % footer = margin / taxable sales over the footer totals, matching the
 * backend row formula. Give either a `margin` row key or a `cost` row key.
 */
const MARGIN_PCT_TOTAL_SOURCES = {
  'product-sales': { taxable: 'taxable_sales', margin: 'profit' },
  'category-sales': { taxable: 'taxable_sales', margin: 'profit' },
  'customer-sales': { taxable: 'taxable_sales', cost: 'cost_of_sales' },
}

/** Reports that already encode their own totals / structure. */
const NO_FOOTER_TOTALS_REPORTS = new Set(['profit-loss'])

/** Reports with a backend summary_only implementation for the totals footer. */
const SUMMARY_ONLY_FOOTER_REPORTS = new Set([
  'current-stock',
  'low-stock',
  'out-of-stock',
  'expiry-batches',
  'sales-aging',
])

/** When set, footer only sums these keys (taxable is duplicated across CGST/SGST). */
const FOOTER_SUM_KEYS_BY_REPORT = {
  'input-tax-summary': new Set(['taxable_amount', 'tax_amount']),
  'output-tax-summary': new Set(['taxable_amount', 'tax_amount']),
  'tax-summary-detail': new Set(['transaction_amount', 'tax_amount']),
  'grn-receipts': new Set(['quantity', 'unit_cost', 'line_total']),
  'product-sales-detail': new Set(['quantity', 'line_total']),
  'category-sales-detail': new Set(['quantity', 'line_total']),
  'product-purchases-detail': new Set(['quantity', 'line_total']),
}

function isSummableColumn(column, reportId) {
  if (!column?.format || !SUMMABLE_FORMATS.has(column.format)) return false
  const allowed = FOOTER_SUM_KEYS_BY_REPORT[reportId]
  if (NON_SUMMABLE_KEYS.has(column.key) && !allowed?.has(column.key)) return false
  if (allowed && !allowed.has(column.key)) return false
  return true
}

function computeColumnTotals(rows, columns, reportId) {
  if (!rows?.length || !columns?.length) return null
  const totals = {}
  let hasAny = false
  columns.forEach((column) => {
    if (!isSummableColumn(column, reportId)) return
    if (column.format === 'currency' || column.format === 'currency_blank') {
      const sum = sumCurrencyValues(rows, column.key, getAmountDecimals())
      if (sum !== null) {
        totals[column.key] = sum
        hasAny = true
      }
      return
    }
    let sum = 0
    let counted = 0
    rows.forEach((row) => {
      const raw = row?.[column.key]
      if (raw === null || raw === undefined || raw === '') return
      const num = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(num)) return
      sum += num
      counted += 1
    })
    if (counted > 0) {
      totals[column.key] = sum
      hasAny = true
    }
  })
  const marginSource = MARGIN_PCT_TOTAL_SOURCES[reportId]
  if (marginSource && columns.some((column) => column.key === 'margin_pct')) {
    const sumOf = (key) => rows.reduce((sum, row) => sum + (Number(row?.[key]) || 0), 0)
    const taxable = sumOf(marginSource.taxable)
    const margin = marginSource.margin ? sumOf(marginSource.margin) : taxable - sumOf(marginSource.cost)
    totals.margin_pct = taxable === 0 ? 0 : Number(((margin * 100) / taxable).toFixed(2))
    hasAny = true
  }
  return hasAny ? totals : null
}

async function fetchAllReportRows(reportApi, params) {
  const summaryOnly = Boolean(params?.summary_only)
  if (summaryOnly) {
    const response = await reportApi({ ...params, skip: 0, limit: 1 })
    const payload = response?.data ?? response
    const items = Array.isArray(payload?.items) ? payload.items : (Array.isArray(payload) ? payload : [])
    return items.slice(0, 1)
  }
  const pageSize = 500
  const concurrency = 4
  const firstResponse = await reportApi({ ...params, skip: 0, limit: pageSize })
  const firstPage = unwrapPaged(firstResponse?.data ?? firstResponse)
  const pages = [firstPage.items]
  const offsets = []
  for (let skip = pageSize; skip < firstPage.total; skip += pageSize) {
    offsets.push(skip)
  }
  for (let index = 0; index < offsets.length; index += concurrency) {
    const batch = offsets.slice(index, index + concurrency)
    const responses = await Promise.all(batch.map((skip) => reportApi({ ...params, skip, limit: pageSize })))
    responses.forEach((response) => {
      pages.push(unwrapPaged(response?.data ?? response).items)
    })
  }
  return pages.flat()
}

const DRILLDOWN_PARAM_KEYS = [
  'date_from',
  'date_to',
  'branch_id',
  'branch_label',
  'child_counter_id',
  'payment_mode',
  'cashier_id',
  'customer_id',
  'item_id',
  'category_id',
  'vendor_id',
  'tax_name',
  'full_rate',
  'tax_percentage',
  'transaction_type',
  'sort_by',
  'sort_order',
  'skip',
  'drill_from',
  'drill_label',
  'gst_mode',
  'tax_scope',
]

/** Parent filter snapshot carried on child URLs so Back restores parent, not child. */
const PARENT_FILTER_PARAM_KEYS = [
  'parent_date_from',
  'parent_date_to',
  'parent_branch_id',
  'parent_branch_label',
  'parent_child_counter_id',
  'parent_transaction_type',
  'parent_sort_by',
  'parent_sort_order',
  'parent_skip',
  'parent_gst_mode',
]

const REPORT_URL_FILTER_KEYS = [...DRILLDOWN_PARAM_KEYS, ...PARENT_FILTER_PARAM_KEYS]

const GST_MODE_OPTIONS = [
  { id: 'inclusive', label: 'Incl. GST' },
  { id: 'exclusive', label: 'Excl. GST' },
]
const DEFAULT_GST_MODE = 'exclusive'

/** Sales-related columns whose header changes when the GST toggle is Excl. GST. */
const GST_EXCL_SALES_LABEL_KEYS = new Set([
  'gross_sales',
  'discounts',
  'net_sales',
  'gross_returns',
  'credited_amount',
  'net_returns',
  'taxable_amount',
  'discount',
  'net_amount',
  'paid_amount',
  'remaining_amount',
  'sales_value',
  'sales_amount',
  'discount_amount',
  'outstanding_amount',
])
const GST_EXCL_SALES_LABELS = {
  gross_sales: 'Gross Sales (Excl. GST)',
  discounts: 'Discounts (Excl. GST)',
  net_sales: 'Net Sales (Excl. GST)',
  gross_returns: 'Gross Returns (Excl. GST)',
  credited_amount: 'Credited Amount (Excl. GST)',
  net_returns: 'Net Returns (Excl. GST)',
  taxable_amount: 'Taxable Amount (Excl. GST)',
  discount: 'Discount (Excl. GST)',
  net_amount: 'Net Amount (Excl. GST)',
  paid_amount: 'Payment Paid (Excl. GST)',
  remaining_amount: 'Balance Due (Excl. GST)',
  sales_value: 'Sales Value (Excl. GST)',
  sales_amount: 'Sales Amount (Excl. GST)',
  discount_amount: 'Discount Amount (Excl. GST)',
  outstanding_amount: 'Outstanding Amount (Excl. GST)',
}

/** Reports where the GST toggle is hidden. */
const GST_TOGGLE_HIDDEN_REPORTS = new Set([
  'sales-aging',
  'sales-aging-detail',
  'sales-register',
  'daily-sales-detail',
  'daily-sales-returns-detail',
  'payment-sales-detail',
  'branch-sales-detail',
  'cashier-sales-detail',
  'customer-sales-detail',
  'top-customers-detail',
  'credit-collection-register',
  'credit-collection',
  'input-tax-summary',
  'output-tax-summary',
  'petty-cash',
  'stock-movement',
  'low-stock',
  'out-of-stock',
  'stock-transfers',
  'spoilage-damage',
  'current-stock',
  'expiry-batches',
  'complimentary-issues',
  'pool-issues',
])

/** Always send the mode: the backend defaults to inclusive, but the report default is exclusive. */
function gstParamForApi(gstMode) {
  return { gst_mode: gstMode }
}

function readDrilldownFilters(searchParams) {
  const filters = {}
  REPORT_URL_FILTER_KEYS.forEach((key) => {
    const value = searchParams.get(key)
    if (value !== null && value !== '') filters[key] = value
  })
  return filters
}

function parseBranchIds(value) {
  if (!value) return []
  return String(value).split(',').map((part) => part.trim()).filter(Boolean)
}

function serializeBranchIds(ids) {
  return (ids || []).filter(Boolean).join(',')
}

function labelsForBranchIds(ids, branches) {
  if (!ids?.length) return ''
  const byId = new Map((branches || []).map((b) => [b.id, b.name || b.label || b.id]))
  return ids.map((id) => byId.get(id) || id).join(', ')
}

/** All selected (or empty) means no branch filter — same as legacy "All Branches". */
function branchParamForApi(branchIds, branchOptions) {
  if (!branchIds?.length) return ''
  if (branchOptions?.length && branchIds.length >= branchOptions.length) return ''
  return serializeBranchIds(branchIds)
}

const SALES_TXN_TYPE_OPTIONS = [
  { id: 'invoice', label: 'Invoice' },
  { id: 'credit_note', label: 'Credit Note' },
]
const PURCHASE_TXN_TYPE_OPTIONS = [
  { id: 'bill', label: 'Bill' },
  { id: 'debit_note', label: 'Debit Note' },
]
const OUTPUT_TAX_TXN_TYPE_OPTIONS = SALES_TXN_TYPE_OPTIONS
const INPUT_TAX_TXN_TYPE_OPTIONS = PURCHASE_TXN_TYPE_OPTIONS
const TAX_TXN_TYPE_OPTIONS = [
  { id: 'invoice', label: 'Invoice' },
  { id: 'credit_note', label: 'Credit Note' },
  { id: 'bill', label: 'Bill' },
  { id: 'debit_note', label: 'Debit Note' },
]
const TRANSACTION_TYPE_OPTIONS_BY_API = {
  salesRegister: SALES_TXN_TYPE_OPTIONS,
  salesLines: SALES_TXN_TYPE_OPTIONS,
  purchaseRegister: PURCHASE_TXN_TYPE_OPTIONS,
  purchaseLines: PURCHASE_TXN_TYPE_OPTIONS,
  taxSummaryDetail: TAX_TXN_TYPE_OPTIONS,
}
const EMPTY_TXN_TYPE_OPTIONS = []

function parseTxnTypeIds(value, options) {
  const allIds = (options || []).map((option) => option.id)
  if (!value) return allIds
  if (String(value).trim().toLowerCase() === '__none__') return []
  const allowed = new Set(allIds)
  return String(value).split(',').map((part) => part.trim()).filter((id) => allowed.has(id))
}

function txnParamForApi(ids, options) {
  if (!options?.length) return ''
  if (!ids?.length) return '__none__'
  if (ids.length >= options.length) return ''
  return ids.filter(Boolean).join(',')
}

function parentFiltersFromState({ dateFrom, dateTo, branchId, branchLabel, childCounterId, transactionType, gstMode, sortBy, sortOrder, skip }) {
  return {
    parent_date_from: dateFrom || '',
    parent_date_to: dateTo || '',
    ...(branchId ? { parent_branch_id: branchId } : {}),
    ...(branchLabel ? { parent_branch_label: branchLabel } : {}),
    ...(childCounterId ? { parent_child_counter_id: childCounterId } : {}),
    ...(transactionType ? { parent_transaction_type: transactionType } : {}),
    ...(sortBy ? { parent_sort_by: sortBy } : {}),
    ...(sortOrder ? { parent_sort_order: sortOrder } : {}),
    ...(skip > 0 ? { parent_skip: String(skip) } : {}),
    parent_gst_mode: gstMode,
  }
}

function restoreParentFilters(urlFilters, fallbacks = {}) {
  const skipRaw = urlFilters.parent_skip
  const skip = skipRaw !== undefined && skipRaw !== '' ? Number(skipRaw) : 0
  return {
    date_from: urlFilters.parent_date_from || fallbacks.dateFrom || '',
    date_to: urlFilters.parent_date_to || fallbacks.dateTo || '',
    ...(urlFilters.parent_branch_id
      ? {
          branch_id: urlFilters.parent_branch_id,
          ...(urlFilters.parent_branch_label
            ? { branch_label: urlFilters.parent_branch_label }
            : {}),
    ...(urlFilters.parent_child_counter_id ? { child_counter_id: urlFilters.parent_child_counter_id } : {}),
        }
      : {}),
    ...(urlFilters.parent_sort_by ? { sort_by: urlFilters.parent_sort_by } : {}),
    ...(urlFilters.parent_sort_order ? { sort_order: urlFilters.parent_sort_order } : {}),
    ...(urlFilters.parent_transaction_type ? { transaction_type: urlFilters.parent_transaction_type } : {}),
    ...(urlFilters.parent_gst_mode ? { gst_mode: urlFilters.parent_gst_mode } : {}),
    ...(Number.isFinite(skip) && skip > 0 ? { skip: String(skip) } : {}),
  }
}

function drilldownChipLabel(filters) {
  if (filters.drill_label) return filters.drill_label
  if (filters.tax_name) return filters.tax_name
  if (filters.cashier_id) return 'Selected cashier'
  if (filters.customer_id) return 'Selected customer'
  if (filters.vendor_id) return 'Selected vendor'
  if (filters.payment_mode) return filters.payment_mode
  if (filters.category_id) return 'Selected category'
  if (filters.item_id) return 'Selected product'
  if (filters.branch_id) return 'Selected branch'
  if (filters.child_counter_id) return 'Selected child counter'
  return 'Filtered view'
}

function drilldownAppliedParamsLabel(filters) {
  const parts = []
  const from = filters.date_from || ''
  const to = filters.date_to || ''
  // Daily sales / returns chips already show the single day — skip repeating it.
  const dateIsDrillChip = Boolean(
    from
    && from === to
    && (filters.drill_from === 'daily-sales'
      || filters.drill_from === 'daily-sales-returns'
      || filters.drill_from === 'daily-purchase-returns'),
  )
  if (!dateIsDrillChip && (from || to)) {
    const fromLabel = from ? formatDate(from) : '…'
    const toLabel = to ? formatDate(to) : '…'
    parts.push(fromLabel === toLabel ? fromLabel : `${fromLabel} – ${toLabel}`)
  }
  // Branch-sales chip is already the branch — skip repeating it.
  if (filters.drill_from !== 'branch-sales') {
    if (filters.branch_label) parts.push(filters.branch_label)
    else if (filters.branch_id) {
      const count = parseBranchIds(filters.branch_id).length
      parts.push(count > 1 ? `${count} branches` : 'Selected branch')
    }
  }
  return parts.join(' · ')
}

const COLUMN_FORMATTERS = {
  date: formatDate,
  currency: formatCurrency,
  currency_blank: formatCurrencyBlank,
  number: formatNumber,
  qty: formatQty,
  pct: formatPct,
}

const COLUMN_VALUE_FORMATTERS = {
  payment_mode: formatPaymentMode,
  transaction_type: formatTransactionType,
  status: formatStatus,
}

function withCurrencyLabel(label, format) {
  if ((format === 'currency' || format === 'currency_blank') && !/\(MVR\)/i.test(label)) {
    return `${label} (MVR)`
  }
  return label
}

function displayColumnLabel(column) {
  return withCurrencyLabel(column.label, column.format)
}

const DETAIL_PATH_BUILDERS = {
  invoice: (row) => {
    if (row.detail_kind === 'credit_note' && row.document_id) {
      return `/sales/returns/${encodeURIComponent(row.document_id)}/edit`
    }
    return row.invoice_id ? `/sales?tab=invoices&view=${encodeURIComponent(row.invoice_id)}` : null
  },
  bill: (row) => {
    if (row.detail_kind === 'debit_note' && row.document_id) {
      return `/purchases/returns/${encodeURIComponent(row.document_id)}/edit`
    }
    return row.bill_id ? `/purchases?tab=bills&view=${encodeURIComponent(row.bill_id)}` : null
  },
  transfer: (row) => (row.transfer_id ? `/transfers/${encodeURIComponent(row.transfer_id)}/edit` : null),
  tax_txn: (row) => {
    const id = row.document_id
    if (!id) return null
    if (row.detail_kind === 'invoice') return `/sales?tab=invoices&view=${encodeURIComponent(id)}`
    if (row.detail_kind === 'bill') return `/purchases?tab=bills&view=${encodeURIComponent(id)}`
    if (row.detail_kind === 'credit_note') return `/sales/returns/${encodeURIComponent(id)}/edit`
    if (row.detail_kind === 'debit_note') return `/purchases/returns/${encodeURIComponent(id)}/edit`
    return null
  },
}

/** Client-side drilldown handlers keyed by report id (server catalog has no functions). */
const DRILLDOWN_HANDLERS = {
  'daily-sales': (row, ctx) => (row.date ? {
    reportId: 'daily-sales-detail',
    filters: {
      date_from: row.date,
      date_to: row.date,
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: formatDate(row.date),
  } : null),
  'daily-sales-returns': (row, ctx) => (row.date ? {
    reportId: 'daily-sales-returns-detail',
    filters: {
      date_from: row.date,
      date_to: row.date,
      transaction_type: 'credit_note',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: formatDate(row.date),
  } : null),
  'daily-purchase-returns': (row, ctx) => (row.date ? {
    reportId: 'daily-purchase-returns-detail',
    filters: {
      date_from: row.date,
      date_to: row.date,
      transaction_type: 'debit_note',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: formatDate(row.date),
  } : null),
  'product-sales': (row, ctx) => (row.item_id ? {
    reportId: 'product-sales-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      item_id: row.item_id,
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.product_name || row.product_code,
  } : null),
  'current-stock': (row, ctx) => (row.item_id ? {
    reportId: 'current-stock-reservations',
    filters: {
      item_id: row.item_id,
      branch_id: ctx.branchId || row.branch_id || '',
    },
    label: row.product_name || row.product_code,
  } : null),
  'payment-sales': (row, ctx) => ({
    reportId: 'payment-sales-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      payment_mode: row.payment_mode ?? '__none__',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.payment_method || 'Payment',
  }),
  'category-sales': (row, ctx) => ({
    reportId: 'category-sales-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      category_id: row.category_id || '__uncategorized__',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.category || 'Uncategorized',
  }),
  'branch-sales': (row, ctx) => (row.branch_id ? {
    reportId: 'branch-sales-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      branch_id: row.branch_id,
    },
    label: row.branch,
  } : null),
  'cashier-sales': (row, ctx) => (row.cashier_id ? {
    reportId: 'cashier-sales-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      cashier_id: row.cashier_id,
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.cashier,
  } : null),
  'customer-sales': (row, ctx) => ({
    reportId: 'customer-sales-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      customer_id: row.customer_id || '__none__',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.customer || 'Walk-in',
  }),
  'vendor-purchases': (row, ctx) => (row.vendor_id ? {
    reportId: 'vendor-purchases-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      vendor_id: row.vendor_id,
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.vendor,
  } : null),
  'product-purchases': (row, ctx) => (row.item_id ? {
    reportId: 'product-purchases-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      item_id: row.item_id,
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.product,
  } : null),
  'top-customers': (row, ctx) => ({
    reportId: 'top-customers-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      customer_id: row.customer_id || '__none__',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.customer || 'Walk-in',
  }),
  'vendor-outstanding': (row, ctx) => (row.vendor_id ? {
    reportId: 'vendor-outstanding-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      vendor_id: row.vendor_id,
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.vendor,
  } : null),
  'sales-aging': (row, ctx) => ({
    reportId: 'sales-aging-detail',
    filters: {
      // Aging is as-of only; keep from/to equal so child URLs stay consistent.
      date_from: ctx.dateTo,
      date_to: ctx.dateTo,
      customer_id: row.customer_id || '__none__',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.customer || 'Walk-in',
  }),
  'purchase-aging': (row, ctx) => (row.vendor_id ? {
    reportId: 'purchase-aging-detail',
    filters: {
      date_from: ctx.dateTo,
      date_to: ctx.dateTo,
      vendor_id: row.vendor_id,
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.vendor,
  } : null),
  'input-tax-summary': (row, ctx) => (row.tax_name || row.tax_percentage != null ? {
    reportId: 'tax-summary-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      tax_scope: 'input',
      tax_name: row.tax_name || '',
      full_rate: row.full_rate ?? row.tax_percentage ?? '',
      tax_percentage: row.tax_percentage ?? '',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.tax_name || `GST ${row.tax_percentage}%`,
  } : null),
  'output-tax-summary': (row, ctx) => (row.tax_name || row.tax_percentage != null ? {
    reportId: 'tax-summary-detail',
    filters: {
      date_from: ctx.dateFrom,
      date_to: ctx.dateTo,
      tax_scope: 'output',
      tax_name: row.tax_name || '',
      full_rate: row.full_rate ?? row.tax_percentage ?? '',
      tax_percentage: row.tax_percentage ?? '',
      ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    },
    label: row.tax_name || `GST ${row.tax_percentage}%`,
  } : null),
}

function hydrateReport(report, category) {
  const columns = (report.columns || []).map((col) => ({
    ...col,
    formatter: col.format ? COLUMN_FORMATTERS[col.format] : undefined,
  }))
  const detailBuilder = report.detailType ? DETAIL_PATH_BUILDERS[report.detailType] : null
  const getDrilldown = DRILLDOWN_HANDLERS[report.id]
  return {
    ...report,
    categoryId: category.id,
    categoryLabel: category.label,
    columns,
    getDetailPath: typeof detailBuilder === 'function' ? detailBuilder : undefined,
    getDrilldown: typeof getDrilldown === 'function' ? getDrilldown : undefined,
  }
}

function hydrateCatalog(payload) {
  const categories = Array.isArray(payload?.categories) ? payload.categories : []
  const hydrated = categories.map((category) => ({
    ...category,
    reports: (category.reports || []).map((report) => hydrateReport(report, category)),
  }))
  const reportMap = {}
  hydrated.forEach((category) => {
    category.reports.forEach((report) => {
      reportMap[report.id] = report
    })
  })
  const favorites = Array.isArray(payload?.favorites)
    ? payload.favorites.filter((id) => reportMap[id])
    : []
  return { categories: hydrated, reportMap, favorites }
}

const LEGACY_FAVORITES_PREFIX = 'cosmo.reportFavorites.v1.'

function readLegacyFavoriteIds(user) {
  const keys = [
    `${LEGACY_FAVORITES_PREFIX}${user?.id || ''}`,
    `${LEGACY_FAVORITES_PREFIX}${user?.email || ''}`,
    `${LEGACY_FAVORITES_PREFIX}anon`,
  ].filter((key, index, all) => key && all.indexOf(key) === index)
  const merged = []
  const seen = new Set()
  keys.forEach((key) => {
    try {
      const raw = localStorage.getItem(key)
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return
      parsed.forEach((id) => {
        if (typeof id !== 'string' || !id || seen.has(id)) return
        seen.add(id)
        merged.push(id)
      })
    } catch {
      /* ignore */
    }
  })
  return merged
}

function clearLegacyFavoriteIds(user) {
  [
    `${LEGACY_FAVORITES_PREFIX}${user?.id || ''}`,
    `${LEGACY_FAVORITES_PREFIX}${user?.email || ''}`,
    `${LEGACY_FAVORITES_PREFIX}anon`,
  ].forEach((key) => {
    try { localStorage.removeItem(key) } catch { /* ignore */ }
  })
}

function buildReportPath(reportId, reportMap, extra = {}) {
  const params = new URLSearchParams()
  params.set('report', reportId)
  const categoryId = extra.report_group || reportMap[reportId]?.categoryId || ''
  if (categoryId) params.set('report_group', categoryId)
  Object.entries(extra).forEach(([key, value]) => {
    if (key === 'report_group') return
    if (value === null || value === undefined || value === '') return
    params.set(key, String(value))
  })
  return `/reports?${params.toString()}`
}

export default function ReportsPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const reportId = searchParams.get('report') || ''
  const reportGroup = searchParams.get('report_group') || ''

  const user = useAppStore((s) => s.user)
  const [categories, setCategories] = useState([])
  const [reportMap, setReportMap] = useState({})
  const [favoriteIds, setFavoriteIds] = useState([])
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [catalogError, setCatalogError] = useState(false)
  const [favoritesSaving, setFavoritesSaving] = useState(false)

  const applyCatalog = useCallback((payload) => {
    const next = hydrateCatalog(payload)
    setCategories(next.categories)
    setReportMap(next.reportMap)
    setFavoriteIds(next.favorites)
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setCatalogLoading(true)
      setCatalogError(false)
      try {
        let payload = await reportsAPI.catalog()
        if (cancelled) return

        // One-time migrate browser-local favorites into the server store.
        const serverFavorites = Array.isArray(payload?.favorites) ? payload.favorites : []
        if (serverFavorites.length === 0) {
          const legacy = readLegacyFavoriteIds(user).filter((id) =>
            (payload?.categories || []).some((cat) =>
              (cat.reports || []).some((report) => report.id === id),
            ),
          )
          if (legacy.length > 0) {
            try {
              payload = await reportsAPI.putCatalog({ favorites: legacy })
              clearLegacyFavoriteIds(user)
            } catch (migrateErr) {
              console.error(migrateErr)
            }
          }
        } else {
          clearLegacyFavoriteIds(user)
        }

        if (cancelled) return
        applyCatalog(payload)
      } catch (err) {
        console.error(err)
        if (!cancelled) {
          setCatalogError(true)
          setCategories([])
          setReportMap({})
          setFavoriteIds([])
          toast.error('Could not load reports catalog')
        }
      } finally {
        if (!cancelled) setCatalogLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [applyCatalog, user])

  const isFavorite = useCallback(
    (id) => favoriteIds.includes(id),
    [favoriteIds],
  )

  const toggleFavorite = useCallback(async (id) => {
    if (!reportMap[id] || favoritesSaving) return
    const previous = favoriteIds
    const next = previous.includes(id)
      ? previous.filter((x) => x !== id)
      : [...previous, id]
    setFavoriteIds(next)
    setFavoritesSaving(true)
    try {
      const payload = await reportsAPI.putCatalog({ favorites: next })
      applyCatalog(payload)
    } catch (err) {
      console.error(err)
      setFavoriteIds(previous)
      toast.error('Could not update favorites')
    } finally {
      setFavoritesSaving(false)
    }
  }, [reportMap, favoritesSaving, favoriteIds, applyCatalog])

  const selectedReport = reportId ? (reportMap[reportId] || null) : null
  const listPath = reportGroup
    ? `/reports?report_group=${encodeURIComponent(reportGroup)}`
    : '/reports'

  if (catalogLoading) {
    return (
      <div className="page-container">
        <TableLoadingPanel label="Loading reports…" />
      </div>
    )
  }

  if (catalogError) {
    return (
      <div className="page-container">
        <Card>
          <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)' }}>
            Could not load the reports catalog. Refresh the page to try again.
          </div>
        </Card>
      </div>
    )
  }

  if (reportId && !selectedReport) {
    return <NavigateToReportsList />
  }

  if (!selectedReport) {
    return (
      <ReportsListPage
        reportGroup={reportGroup}
        categories={categories}
        reportMap={reportMap}
        favoriteIds={favoriteIds}
        isFavorite={isFavorite}
        onToggleFavorite={toggleFavorite}
        onSelectGroup={(id) => navigate(`/reports?report_group=${encodeURIComponent(id)}`)}
        onOpen={(id) => {
          const params = new URLSearchParams()
          params.set('report', id)
          if (reportGroup) params.set('report_group', reportGroup)
          else params.set('report_group', reportMap[id]?.categoryId || '')
          navigate(`/reports?${params.toString()}`)
        }}
      />
    )
  }

  return <ReportDetailPage key={selectedReport.id} report={selectedReport} reportMap={reportMap} onBack={() => navigate(listPath)} />
}

function NavigateToReportsList() {
  const navigate = useNavigate()
  useEffect(() => {
    toast.error('Unknown report.')
    navigate('/reports', { replace: true })
  }, [navigate])
  return null
}

function FolderIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  )
}

function ReportsListPage({
  reportGroup,
  categories,
  reportMap,
  favoriteIds,
  isFavorite,
  onToggleFavorite,
  onSelectGroup,
  onOpen,
}) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()

  const favoriteReports = useMemo(
    () => favoriteIds.map((id) => reportMap[id]).filter((r) => r && !r.listHidden),
    [favoriteIds, reportMap],
  )

  const firstCategoryId = categories[0]?.id || ''

  const sidebarCategories = useMemo(() => ([
    { id: FAVORITES_GROUP_ID, label: 'Favorites', reports: favoriteReports, isFavorites: true },
    ...categories.map((category) => ({ ...category, isFavorites: false })),
  ]), [favoriteReports, categories])

  const knownGroupIds = useMemo(
    () => new Set(sidebarCategories.map((c) => c.id)),
    [sidebarCategories],
  )

  const defaultGroupId = favoriteReports.length > 0
    ? FAVORITES_GROUP_ID
    : firstCategoryId

  // Land on Favorites when available; otherwise the first report category.
  useEffect(() => {
    if (!defaultGroupId) return
    if (reportGroup && knownGroupIds.has(reportGroup)) return
    navigate(`/reports?report_group=${encodeURIComponent(defaultGroupId)}`, { replace: true })
  }, [reportGroup, knownGroupIds, defaultGroupId, navigate])

  const activeGroupId = knownGroupIds.has(reportGroup) ? reportGroup : defaultGroupId
  const activeCategory = sidebarCategories.find((c) => c.id === activeGroupId) || sidebarCategories[0]

  const visibleReports = (activeCategory?.reports || []).filter((report) => (
    !report.listHidden
    && (
      !needle
      || report.label.toLowerCase().includes(needle)
      || (activeCategory.label || '').toLowerCase().includes(needle)
      || (report.categoryLabel || '').toLowerCase().includes(needle)
    )
  ))

  return (
    <div className="page-container">
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 18, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700, color: 'var(--text-primary)', flex: '0 0 auto' }}>Reports Center</h1>
        <div style={{ flex: 1, minWidth: 240, maxWidth: 420, margin: '0 auto' }}>
          <SearchBar value={query} onChange={setQuery} placeholder="Search reports" style={{ width: '100%' }} />
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '240px minmax(0, 1fr)', gap: 16, alignItems: 'start' }}>
        <aside style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          borderRadius: 10,
          overflow: 'hidden',
        }}>
          <div style={{
            padding: '12px 14px 8px',
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: 0.6,
            color: 'var(--text-muted)',
          }}>
            REPORT CATEGORY
          </div>
          {sidebarCategories.map((category) => {
            const active = category.id === activeGroupId
            return (
              <button
                key={category.id}
                type="button"
                onClick={() => onSelectGroup(category.id)}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '10px 14px',
                  border: 'none',
                  background: active ? 'var(--blue-bg)' : 'transparent',
                  color: active ? 'var(--blue)' : 'var(--text-secondary)',
                  fontWeight: active ? 600 : 500,
                  fontSize: 13.5,
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span style={{ display: 'inline-flex', opacity: 0.85 }}>
                  {category.isFavorites
                    ? <Icon.Star size={16} filled={favoriteReports.length > 0} />
                    : <FolderIcon />}
                </span>
                <span style={{ flex: 1 }}>{category.label}</span>
                {category.isFavorites && favoriteReports.length > 0 && (
                  <span style={{
                    minWidth: 18,
                    height: 18,
                    padding: '0 5px',
                    borderRadius: 9,
                    background: active ? 'rgba(255,255,255,0.55)' : 'var(--bg-subtle, rgba(0,0,0,0.05))',
                    color: active ? 'var(--blue)' : 'var(--text-muted)',
                    fontSize: 11,
                    fontWeight: 700,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}>
                    {favoriteReports.length}
                  </span>
                )}
              </button>
            )
          })}
        </aside>

        <section style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          borderRadius: 10,
          overflow: 'hidden',
          minHeight: 360,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '16px 18px 12px' }}>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>{activeCategory?.label || 'Reports'}</h2>
            <span style={{
              minWidth: 22,
              height: 22,
              padding: '0 7px',
              borderRadius: 11,
              background: 'var(--blue-bg)',
              color: 'var(--blue)',
              fontSize: 12,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}>
              {visibleReports.length}
            </span>
          </div>
          <table className="data-table" style={{ minWidth: 0 }}>
            <thead>
              <tr>
                <th>REPORT NAME</th>
                <th className="report-list-fav-th" aria-label="Favorite" />
              </tr>
            </thead>
            <tbody>
              {visibleReports.length === 0 ? (
                <tr>
                  <td colSpan={2} style={{ textAlign: 'center', padding: 28, color: 'var(--text-muted)' }}>
                    {activeCategory?.isFavorites && !needle
                      ? 'No favorite reports yet. Hover a report and click the star to add it here.'
                      : 'No reports match that search.'}
                  </td>
                </tr>
              ) : visibleReports.map((report) => {
                const favorited = isFavorite(report.id)
                return (
                  <tr
                    key={report.id}
                    className="report-list-row"
                    style={{ cursor: 'pointer' }}
                    onClick={() => onOpen(report.id)}
                  >
                    <td>
                      <span style={{ color: 'var(--blue)', fontWeight: 500 }}>{report.label}</span>
                      {report.id === 'credit-collection' && (
                        <span style={{ marginLeft: 5, color: 'var(--text-muted)', fontSize: 12, fontWeight: 400 }}>
                          (Invoice-based)
                        </span>
                      )}
                      {activeCategory?.isFavorites && report.categoryLabel && (
                        <span style={{ marginLeft: 8, color: 'var(--text-muted)', fontSize: 12, fontWeight: 500 }}>
                          {report.categoryLabel}
                        </span>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', width: 44 }}>
                      <button
                        type="button"
                        className={`report-fav-btn${favorited ? ' is-favorite' : ''}`}
                        aria-label={favorited ? `Remove ${report.label} from favorites` : `Add ${report.label} to favorites`}
                        aria-pressed={favorited}
                        title={favorited ? 'Remove from favorites' : 'Add to favorites'}
                        onClick={(e) => {
                          e.stopPropagation()
                          onToggleFavorite(report.id)
                        }}
                      >
                        <Icon.Star size={16} filled={favorited} />
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      </div>
    </div>
  )
}

function ReportDetailPage({ report, reportMap, onBack }) {
  const navigate = useNavigate()
  const columnPrefs = useColumnPrefs(`reports.${report.id}`)
  const storeBranches = useAppStore((s) => s.branches)
  const [searchParams] = useSearchParams()
  const urlFilterKey = searchParams.toString()
  const urlFilters = useMemo(() => readDrilldownFilters(searchParams), [searchParams])
  const today = useMemo(() => businessDateToday(), [])
  const isAsOfDate = Boolean(report.asOfDate)
  const reportDateMode = report.dateFilter || (isAsOfDate ? 'asOf' : 'range')
  const hasDateFilter = reportDateMode !== 'none'
  const defaultFrom = useMemo(() => (hasDateFilter ? today : ''), [hasDateFilter, today])
  const initialAsOf = hasDateFilter ? (searchParams.get('date_to') || today) : ''
  const initialFrom = !hasDateFilter
    ? ''
    : (isAsOfDate ? initialAsOf : (searchParams.get('date_from') || today))

  const branchOptions = useMemo(
    () => (storeBranches || []).map((b) => ({ id: b.id, label: b.name || b.code || b.id })),
    [storeBranches],
  )
  const allBranchIds = useMemo(() => branchOptions.map((b) => b.id), [branchOptions])
  const supportsChildCounterFilter = [
    'salesRegister',
    'salesLines',
    'dailySales',
    'dailySalesReturns',
    'productSales',
    'paymentSales',
    'categorySales',
    'branchSales',
    'cashierSales',
    'customerSales',
    'outstandingReceivables',
    'creditCollection',
    'creditCollectionRegister',
    'salesAging',
    'salesAgingDetail',
    'topCustomers',
  ].includes(report.api)

  const txnTypeOptions = useMemo(() => {
    if (report.api === 'taxSummaryDetail') {
      if (urlFilters.tax_scope === 'input') return INPUT_TAX_TXN_TYPE_OPTIONS
      if (urlFilters.tax_scope === 'output') return OUTPUT_TAX_TXN_TYPE_OPTIONS
    }
    return TRANSACTION_TYPE_OPTIONS_BY_API[report.api] || EMPTY_TXN_TYPE_OPTIONS
  }, [report.api, urlFilters.tax_scope])
  const reportColumns = useMemo(() => {
    if (report.api !== 'taxSummaryDetail') return report.columns
    const partyColumn = urlFilters.tax_scope === 'input'
      ? 'vendor'
      : urlFilters.tax_scope === 'output'
        ? 'customer'
        : null
    return partyColumn
      ? report.columns.filter((column) => !['customer', 'vendor'].includes(column.key) || column.key === partyColumn)
      : report.columns
  }, [report.api, report.columns, urlFilters.tax_scope])
  const gstToggleVisible = !GST_TOGGLE_HIDDEN_REPORTS.has(report.id)
  const [appliedFilters, setAppliedFilters] = useState(() => ({
    dateFrom: initialFrom,
    dateTo: initialAsOf,
    branchIds: parseBranchIds(searchParams.get('branch_id')),
    transactionTypes: parseTxnTypeIds(searchParams.get('transaction_type'), txnTypeOptions),
    childCounterId: searchParams.get('child_counter_id') || '',
    gstMode: searchParams.get('gst_mode') === 'inclusive' ? 'inclusive' : DEFAULT_GST_MODE,
  }))
  const gstMode = gstToggleVisible ? appliedFilters.gstMode : 'inclusive'
  const historicalReservations =
    report.id === 'current-stock'
    && Boolean(appliedFilters.dateTo || appliedFilters.dateFrom)
    && (appliedFilters.dateTo || appliedFilters.dateFrom) < today
  const childCounterOptions = useMemo(() => {
    const selectedBranchIds = new Set(appliedFilters.branchIds)
    return (storeBranches || [])
      .filter((branch) => !selectedBranchIds.size || selectedBranchIds.has(branch.id))
      .flatMap((branch) => (branch.child_counters || []).map((counter) => ({
        id: counter.id,
        label: `${counter.name} (${branch.name})`,
      })))
  }, [storeBranches, appliedFilters.branchIds])
  const [sortBy, setSortBy] = useState(
    () => searchParams.get('sort_by') || report.defaultSort || report.columns[0]?.key,
  )
  const [sortOrder, setSortOrder] = useState(
    () => searchParams.get('sort_order') || report.defaultSortOrder || 'desc',
  )
  const [skip, setSkip] = useState(() => {
    const raw = Number(searchParams.get('skip') || 0)
    return Number.isFinite(raw) && raw > 0 ? raw : 0
  })
  const [limit, setLimit] = useState(() => (report.id === 'current-stock' ? 500 : 200))
  const [rows, setRows] = useState([])
  const [total, setTotal] = useState(0)
  const [footerRows, setFooterRows] = useState(null)
  const [loading, setLoading] = useState(false)
  const [runKey, setRunKey] = useState(Date.now())
  const [searchQuery, setSearchQuery] = useState('')
  const [appliedSearchQuery, setAppliedSearchQuery] = useState('')
  const [searchRows, setSearchRows] = useState(null)

  useEffect(() => {
    const timer = setTimeout(() => setAppliedSearchQuery(searchQuery.trim()), 250)
    return () => clearTimeout(timer)
  }, [searchQuery])

  const columnByKey = useMemo(() => {
    const map = new Map()
    reportColumns.forEach((col) => map.set(col.key, col))
    return map
  }, [reportColumns])

  /** Prefs drive order/hidden; report catalog is source of truth for which columns exist. */
  const visibleColumns = useMemo(() => {
    if (!columnPrefs.ready) return reportColumns
    const hidden = new Set(columnPrefs.prefs?.hidden || [])
    const reportKeys = reportColumns.map((col) => col.key)
    const reportKeySet = new Set(reportKeys)
    let order = (columnPrefs.prefs?.order || []).filter((id) => reportKeySet.has(id))
    // Insert newly added report columns at their catalog position (not only at the end).
    reportKeys.forEach((key, index) => {
      if (order.includes(key)) return
      let insertAt = order.length
      for (let i = index - 1; i >= 0; i -= 1) {
        const prevIdx = order.indexOf(reportKeys[i])
        if (prevIdx !== -1) {
          insertAt = prevIdx + 1
          break
        }
      }
      if (insertAt === order.length) {
        for (let i = index + 1; i < reportKeys.length; i += 1) {
          const nextIdx = order.indexOf(reportKeys[i])
          if (nextIdx !== -1) {
            insertAt = nextIdx
            break
          }
        }
      }
      order.splice(insertAt, 0, key)
    })
    if (!order.length) order = reportKeys
    return order
      .filter((id) => !hidden.has(id))
      .map((id) => columnByKey.get(id))
      .filter(Boolean)
  }, [columnPrefs.ready, columnPrefs.prefs, columnByKey, reportColumns])

  const headerColumns = useMemo(() => visibleColumns.map((col) => {
    if (report.id === 'sales-register') {
      const inclusiveLabel = salesRegisterColumnLabel(col)
      if (inclusiveLabel) return { ...col, label: inclusiveLabel }
    }
    if (gstMode !== 'exclusive' || !GST_EXCL_SALES_LABEL_KEYS.has(col.key)) return col
    return { ...col, label: GST_EXCL_SALES_LABELS[col.key] || col.label }
  }), [gstMode, report.id, visibleColumns])

  const tableColSpan = visibleColumns.length + (columnPrefs.ready ? 1 : 0)

  const columnTotals = useMemo(() => {
    const rowsForTotals = appliedSearchQuery ? searchRows : footerRows
    if (NO_FOOTER_TOTALS_REPORTS.has(report.id) || loading || rowsForTotals === null || rowsForTotals.length === 0) return null
    return computeColumnTotals(rowsForTotals, visibleColumns, report.id)
  }, [report.id, loading, appliedSearchQuery, searchRows, footerRows, visibleColumns])

  const totalsLabel = 'Total'
  const totalsLabelColumnKey = useMemo(() => {
    if (!columnTotals) return null
    const firstNonSummable = visibleColumns.find((col) => !Object.prototype.hasOwnProperty.call(columnTotals, col.key))
    return firstNonSummable?.key || visibleColumns[0]?.key || null
  }, [columnTotals, visibleColumns])

  const drillFilters = useMemo(() => {
    const {
      date_from: _df,
      date_to: _dt,
      branch_id: _bid,
      branch_label: _bl,
      drill_from: _from,
      drill_label: _label,
      parent_date_from: _pdf,
      parent_date_to: _pdt,
      parent_branch_id: _pbid,
      parent_branch_label: _pbl,
      parent_child_counter_id: _pcounter,
      parent_sort_by: _psb,
      parent_sort_order: _pso,
      parent_skip: _psk,
      parent_transaction_type: _ptt,
      gst_mode: _gst,
      parent_gst_mode: _pgst,
      transaction_type: _tt,
      sort_by: _sb,
      sort_order: _so,
      skip: _sk,
      ...rest
    } = urlFilters
    return rest
  }, [urlFilters])

  const isDrilldown = Boolean(urlFilters.drill_from || Object.keys(drillFilters).length > 0)
  const parentReport = urlFilters.drill_from ? reportMap[urlFilters.drill_from] : null
  const appliedDrillParams = isDrilldown ? drilldownAppliedParamsLabel(urlFilters) : ''

  const appliedBranchIdParam = branchParamForApi(appliedFilters.branchIds, branchOptions)
  const appliedBranchLabel = useMemo(
    () => labelsForBranchIds(appliedFilters.branchIds, storeBranches) || urlFilters.branch_label || '',
    [appliedFilters.branchIds, storeBranches, urlFilters.branch_label],
  )

  const reportFilterParams = useMemo(() => {
    const appliedBranchId = appliedBranchIdParam || urlFilters.branch_id || ''
    const appliedTxnParam = txnParamForApi(appliedFilters.transactionTypes, txnTypeOptions)
    const params = {
      branch_id: appliedBranchId || null,
      ...drillFilters,
      ...gstParamForApi(gstMode),
      ...(appliedTxnParam ? { transaction_type: appliedTxnParam } : {}),
      ...(supportsChildCounterFilter && appliedFilters.childCounterId
        ? { child_counter_id: appliedFilters.childCounterId }
        : {}),
    }
    if (!hasDateFilter) return params
    return {
      ...params,
      date_from: isAsOfDate ? appliedFilters.dateTo : appliedFilters.dateFrom,
      date_to: appliedFilters.dateTo,
    }
  }, [
    appliedBranchIdParam,
    appliedFilters.dateFrom,
    appliedFilters.dateTo,
    appliedFilters.transactionTypes,
    appliedFilters.childCounterId,
    drillFilters,
    gstMode,
    hasDateFilter,
    isAsOfDate,
    supportsChildCounterFilter,
    txnTypeOptions,
    urlFilters.branch_id,
  ])

  // Default: all branches selected when URL has no branch filter.
  useEffect(() => {
    if (!allBranchIds.length) return
    const urlBranchIds = parseBranchIds(urlFilters.branch_id)
    if (urlBranchIds.length) return
    setAppliedFilters((prev) => (
      prev.branchIds.length ? prev : { ...prev, branchIds: allBranchIds }
    ))
  }, [allBranchIds, urlFilters.branch_id])

  useEffect(() => {
    // Child URLs carry drill row filters in date_from/date_to/branch_*.
    // Parent URLs (including Back from child) carry only that report's own filters —
    // never inherit child-only drill dims like item_id / payment_mode.
    const nextTo = hasDateFilter ? (urlFilters.date_to || today) : ''
    const nextFrom = !hasDateFilter ? '' : (isAsOfDate ? nextTo : (urlFilters.date_from || defaultFrom))
    const urlBranchIds = parseBranchIds(urlFilters.branch_id)
    const nextBranches = urlBranchIds.length
      ? urlBranchIds
      : (allBranchIds.length ? allBranchIds : [])
    const nextTxn = parseTxnTypeIds(urlFilters.transaction_type, txnTypeOptions)
    const nextCounterId = urlFilters.child_counter_id || ''
    setAppliedFilters({
      dateFrom: nextFrom,
      dateTo: nextTo,
      branchIds: nextBranches,
      transactionTypes: nextTxn,
      childCounterId: nextCounterId,
      gstMode: urlFilters.gst_mode === 'inclusive' ? 'inclusive' : DEFAULT_GST_MODE,
    })
    setSortBy(urlFilters.sort_by || report.defaultSort || report.columns[0]?.key)
    setSortOrder(
      urlFilters.sort_order === 'asc' || urlFilters.sort_order === 'desc'
        ? urlFilters.sort_order
        : report.defaultSortOrder || 'desc',
    )
    const nextSkip = Number(urlFilters.skip || 0)
    setSkip(Number.isFinite(nextSkip) && nextSkip > 0 ? nextSkip : 0)
    setLimit(report.id === 'current-stock' ? 500 : 200)
    setRows([])
    setTotal(0)
    setRunKey(Date.now())
    // allBranchIds intentionally omitted: late branch hydration is handled below
    // so we don't wipe in-progress draft filter edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sync from URL/report only
  }, [report.id, report.defaultSort, report.defaultSortOrder, report.asOfDate, report.dateFilter, urlFilterKey, defaultFrom, hasDateFilter, today])

  useEffect(() => {
    let cancelled = false
    const fetchData = async () => {
      if (appliedSearchQuery) return
      setLoading(true)
      try {
        const params = {
          ...reportFilterParams,
          sort_by: sortBy,
          sort_order: sortOrder,
          skip,
          limit: report.id === 'profit-loss' ? Math.max(limit, 100) : limit,
        }
        const response = await reportsAPI[report.api](params)
        const payload = response?.data ?? response
        const data = payload.items ?? payload
        if (cancelled) return
        setRows(Array.isArray(data) ? data : [])
        setTotal(typeof payload.total === 'number' ? payload.total : Array.isArray(data) ? data.length : 0)
      } catch (error) {
        console.error(error)
        if (!cancelled) {
          setRows([])
          setTotal(0)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    fetchData()
    return () => { cancelled = true }
  }, [
    appliedSearchQuery,
    report,
    reportFilterParams,
    sortBy,
    sortOrder,
    skip,
    limit,
    runKey,
  ])

  useEffect(() => {
    if (appliedSearchQuery || NO_FOOTER_TOTALS_REPORTS.has(report.id)) {
      setFooterRows(null)
      return undefined
    }
    let cancelled = false
    setFooterRows(null)
    const fetchFooterRows = async () => {
      try {
        const footerParams = { ...reportFilterParams }
        if (SUMMARY_ONLY_FOOTER_REPORTS.has(report.id)) {
          footerParams.summary_only = true
        }
        const allRows = await fetchAllReportRows(reportsAPI[report.api], footerParams)
        if (!cancelled) setFooterRows(allRows)
      } catch (error) {
        console.error(error)
        if (!cancelled) setFooterRows(null)
      }
    }
    fetchFooterRows()
    return () => { cancelled = true }
  }, [appliedSearchQuery, report, reportFilterParams, runKey])

  useEffect(() => {
    if (!appliedSearchQuery) {
      setSearchRows(null)
      return undefined
    }
    let cancelled = false
    setLoading(true)
    setRows([])
    setTotal(0)
    setSearchRows(null)
    const fetchSearchRows = async () => {
      try {
        const params = {
          ...reportFilterParams,
          sort_by: sortBy,
          sort_order: sortOrder,
        }
        const allRows = await fetchAllReportRows(reportsAPI[report.api], params)
        if (!cancelled) setSearchRows(searchReportRows(allRows, appliedSearchQuery))
      } catch (error) {
        console.error(error)
        if (!cancelled) setSearchRows([])
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    fetchSearchRows()
    return () => { cancelled = true }
  }, [
    appliedSearchQuery,
    report,
    reportFilterParams,
    sortBy,
    sortOrder,
    runKey,
  ])

  useEffect(() => {
    if (!appliedSearchQuery || searchRows === null) return
    setRows(searchRows.slice(skip, skip + limit))
    setTotal(searchRows.length)
  }, [appliedSearchQuery, searchRows, skip, limit])

  const handleFiltersApply = (next) => {
    setSkip(0)
    const nextTo = hasDateFilter ? next.dateTo : ''
    const nextFrom = !hasDateFilter ? '' : (isAsOfDate ? nextTo : next.dateFrom)
    setAppliedFilters({
      dateFrom: nextFrom,
      dateTo: nextTo,
      branchIds: [...next.branchIds],
      transactionTypes: [...next.transactionTypes],
      childCounterId: next.childCounterId,
      gstMode: next.gstMode,
    })
  }

  const handleFiltersClear = () => {
    setSkip(0)
    if (isDrilldown) {
      setAppliedFilters((prev) => ({
        ...prev,
        transactionTypes: parseTxnTypeIds(null, txnTypeOptions),
        gstMode: DEFAULT_GST_MODE,
      }))
      return
    }
    setAppliedFilters({
      dateFrom: hasDateFilter ? (isAsOfDate ? today : today) : '',
      dateTo: hasDateFilter ? today : '',
      branchIds: allBranchIds,
      transactionTypes: parseTxnTypeIds(null, txnTypeOptions),
      childCounterId: '',
      gstMode: DEFAULT_GST_MODE,
    })
  }

  const handleRemoveChip = (key) => {
    setSkip(0)
    setAppliedFilters((prev) => {
      if (key === 'date' || key === 'asOf') {
        if (!hasDateFilter) return prev
        return { ...prev, dateFrom: isAsOfDate ? today : today, dateTo: today }
      }
      if (key === 'branch') return { ...prev, branchIds: allBranchIds }
      if (key === 'childCounter') return { ...prev, childCounterId: '' }
      if (key === 'transactionType') return { ...prev, transactionTypes: parseTxnTypeIds(null, txnTypeOptions) }
      if (key === 'gst') return { ...prev, gstMode: DEFAULT_GST_MODE }
      return prev
    })
  }

  const reportFilterFields = useMemo(() => {
    const fields = []
    if (!isDrilldown) {
      if (hasDateFilter) fields.push(isAsOfDate ? 'asOf' : 'date')
      fields.push('branch')
      if (supportsChildCounterFilter) fields.push('childCounter')
    }
    if (txnTypeOptions.length) fields.push('transactionType')
    if (gstToggleVisible) fields.push('gst')
    return fields
  }, [isDrilldown, hasDateFilter, isAsOfDate, supportsChildCounterFilter, txnTypeOptions, gstToggleVisible])

  const defaultDateRange = useMemo(
    () => (hasDateFilter ? { from: today, to: today } : null),
    [hasDateFilter, today],
  )

  const handleSort = (key) => {
    const nextOrder = sortBy === key && sortOrder === 'asc' ? 'desc' : 'asc'
    setSortBy(key)
    setSortOrder(nextOrder)
    setSkip(0)
  }

  const [exporting, setExporting] = useState(false)

  const exportExcel = async () => {
    if (exporting) return
    const expectedRows = appliedSearchQuery ? (searchRows?.length ?? 0) : total
    if (expectedRows <= 0) {
      toast.error('No data available to export.')
      return
    }
    const safeName = String(report.label || 'Report').replace(/[\\/:*?"<>|]+/g, '').trim() || 'Report'
    const appliedBranchId = appliedBranchIdParam || urlFilters.branch_id || ''
    const appliedTxnParam = txnParamForApi(appliedFilters.transactionTypes, txnTypeOptions)
    const params = {
      branch_id: appliedBranchId || null,
      sort_by: sortBy,
      sort_order: sortOrder,
      ...drillFilters,
      ...gstParamForApi(gstMode),
      ...(report.api === 'inputTaxSummary' ? { tax_scope: 'input' } : {}),
      ...(report.api === 'outputTaxSummary' ? { tax_scope: 'output' } : {}),
      ...(appliedTxnParam ? { transaction_type: appliedTxnParam } : {}),
      ...(supportsChildCounterFilter && appliedFilters.childCounterId
        ? { child_counter_id: appliedFilters.childCounterId }
        : {}),
    }
    if (hasDateFilter) {
      params.date_from = isAsOfDate ? appliedFilters.dateTo : appliedFilters.dateFrom
      params.date_to = appliedFilters.dateTo
    }
    const fromLabel = hasDateFilter ? formatDate(appliedFilters.dateFrom) : ''
    const toLabel = hasDateFilter ? formatDate(appliedFilters.dateTo) : ''
    const dateRangeLabel = !hasDateFilter
      ? 'Current snapshot'
      : (isAsOfDate ? toLabel : (fromLabel === toLabel ? fromLabel : `${fromLabel} – ${toLabel}`))
    const stampFrom = hasDateFilter ? (isAsOfDate ? (appliedFilters.dateTo || 'as_of') : (appliedFilters.dateFrom || 'start')) : 'snapshot'
    const stampTo = hasDateFilter ? (appliedFilters.dateTo || 'end') : 'snapshot'
    const filename = !hasDateFilter
      ? `${safeName.replace(/\s+/g, '_')}_snapshot.xlsx`
      : (isAsOfDate
        ? `${safeName.replace(/\s+/g, '_')}_as_of_${stampTo}.xlsx`
        : `${safeName.replace(/\s+/g, '_')}_${stampFrom}_to_${stampTo}.xlsx`)
    const body = {
      report_api: report.api,
      params,
      search: appliedSearchQuery || null,
      columns: headerColumns.map((col) => ({
        key: col.key,
        label: col.label || '',
        format: col.format || null,
        summable: isSummableColumn(col, report.id),
        ...(['currency', 'currency_blank'].includes(col.format)
          ? { decimal_places: report.api === 'currentStock' ? null : getAmountDecimals() }
          : {}),
      })),
      title: report.label || 'Report',
      subtitle: !hasDateFilter ? 'Current snapshot' : (isAsOfDate ? `As of: ${dateRangeLabel}` : `Date range: ${dateRangeLabel}`),
      filename,
    }

    setExporting(true)
    try {
      await runExportJob({
        createJob: () => reportsAPI.createExport(body),
        getJob: reportsAPI.getExport,
        downloadJob: reportsAPI.downloadExport,
        filename,
        preparingLabel: 'Preparing Excel export…',
        readyMessage: 'Excel export ready',
      })
    } finally {
      setExporting(false)
    }
  }

  const openDrilldown = (row) => {
    if (typeof report.getDrilldown !== 'function') return
    const drill = report.getDrilldown(row, {
      dateFrom: appliedFilters.dateFrom,
      dateTo: appliedFilters.dateTo,
      branchId: appliedBranchIdParam,
    })
    if (!drill?.reportId) return
    const filters = { ...(drill.filters || {}) }
    const appliedTxnParam = txnParamForApi(appliedFilters.transactionTypes, txnTypeOptions)
    if (appliedTxnParam && !filters.transaction_type) {
      filters.transaction_type = appliedTxnParam
    }
    if (appliedFilters.childCounterId && !filters.child_counter_id) {
      filters.child_counter_id = appliedFilters.childCounterId
    }
    // Always carry the selected Branch filter into the drill-down register.
    // Row-level branch (branch-wise sales) wins when already present.
    if (appliedBranchIdParam && !filters.branch_id) {
      filters.branch_id = appliedBranchIdParam
    }
    if (filters.branch_id) {
      const filterBranchIds = parseBranchIds(filters.branch_id)
      filters.branch_label = labelsForBranchIds(filterBranchIds, storeBranches)
        || (report.id === 'branch-sales' ? (drill.label || '') : '')
        || appliedBranchLabel
        || filters.branch_label
        || ''
      if (!filters.branch_label) delete filters.branch_label
    }
    navigate(buildReportPath(drill.reportId, reportMap, {
      ...filters,
      drill_from: report.id,
      drill_label: drill.label || '',
      ...gstParamForApi(gstMode),
      // Keep parent date/branch/sort snapshot separate from child drill filters.
      ...parentFiltersFromState({
        dateFrom: appliedFilters.dateFrom,
        dateTo: appliedFilters.dateTo,
        branchId: appliedBranchIdParam,
        branchLabel: appliedBranchLabel,
        childCounterId: appliedFilters.childCounterId,
        transactionType: appliedTxnParam,
        gstMode,
        sortBy,
        sortOrder,
        skip,
      }),
    }))
  }

  const clearDrilldown = () => {
    if (parentReport) {
      // Restore the parent report with its own saved filters — do not reuse
      // the child's narrowed date_from/date_to (e.g. a single daily-sales day).
      navigate(buildReportPath(parentReport.id, reportMap, restoreParentFilters(urlFilters, {
        dateFrom: defaultFrom,
        dateTo: today,
      })))
      return
    }
    navigate(buildReportPath(report.id, reportMap, {
      date_from: appliedFilters.dateFrom,
      date_to: appliedFilters.dateTo,
      ...(appliedBranchIdParam
        ? {
            branch_id: appliedBranchIdParam,
            ...(appliedBranchLabel ? { branch_label: appliedBranchLabel } : {}),
          }
        : {}),
      ...(appliedFilters.childCounterId ? { child_counter_id: appliedFilters.childCounterId } : {}),
      ...gstParamForApi(gstMode),
      ...(txnParamForApi(appliedFilters.transactionTypes, txnTypeOptions)
        ? { transaction_type: txnParamForApi(appliedFilters.transactionTypes, txnTypeOptions) }
        : {}),
      ...(sortBy ? { sort_by: sortBy } : {}),
      ...(sortOrder ? { sort_order: sortOrder } : {}),
      ...(skip > 0 ? { skip: String(skip) } : {}),
    }))
  }

  return (
    <div className="page-container page-container--list">
      <div className="section-hdr">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to reports"
          title="Back to reports"
          style={{
            flexShrink: 0,
            width: 36,
            height: 36,
            padding: 0,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 8,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-raised)',
            color: 'var(--text-secondary)',
            cursor: 'pointer',
          }}
        >
          <Icon.ChevronLeft size={20} />
        </button>
        <div style={{
          minWidth: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flex: 1,
          flexWrap: 'wrap',
        }}>
          <h2 style={{ margin: 0, minWidth: 0, flex: '0 1 auto' }}>
            {report.label}
            {report.id === 'credit-collection' && (
              <span style={{ marginLeft: 6, color: 'var(--text-muted)', fontSize: 13, fontWeight: 400 }}>
                (Invoice-based)
              </span>
            )}
          </h2>
          {report.categoryLabel && (
            <span style={{
              flexShrink: 0,
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--blue)',
              background: 'var(--blue-bg)',
              padding: '4px 10px',
              borderRadius: 8,
              whiteSpace: 'nowrap',
            }}>
              {report.categoryLabel}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginLeft: 'auto' }}>
          <PageActionsMenu actions={buildListPageMenuActions({
            onExport: exportExcel,
            onRefresh: () => {
              setSkip(0)
              setRunKey(Date.now())
              toast.success('Report refreshed')
            },
          })} />
        </div>
      </div>

      {isDrilldown && (
        <div className="filter-toolbar-stack">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            fontSize: 13,
            color: 'var(--text-secondary)',
          }}>
            {parentReport && (
              <>
                <button
                  type="button"
                  onClick={clearDrilldown}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--blue)',
                    fontWeight: 600,
                    cursor: 'pointer',
                    padding: 0,
                  }}
                >
                  {parentReport.label}
                </button>
                <span aria-hidden>›</span>
              </>
            )}
            <span style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              padding: '4px 10px',
              borderRadius: 8,
              background: 'var(--blue-bg)',
              color: 'var(--blue)',
              fontWeight: 600,
            }}>
              {drilldownChipLabel(urlFilters)}
              <button
                type="button"
                onClick={clearDrilldown}
                aria-label="Clear drilldown filter"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  fontSize: 14,
                  lineHeight: 1,
                  padding: 0,
                }}
              >
                ×
              </button>
            </span>
            {appliedDrillParams ? (
              <span style={{ color: 'var(--text-muted)' }}>{appliedDrillParams}</span>
            ) : null}
          </div>
          </div>
        </div>
      )}

      <ListFilters
        search={searchQuery}
        onSearchChange={(value) => {
          setSearchQuery(value)
          setSkip(0)
        }}
        searchPlaceholder="Search invoices, orders, customers, or items…"
        filters={appliedFilters}
        onApply={handleFiltersApply}
        onClear={handleFiltersClear}
        onRemoveChip={handleRemoveChip}
        fields={reportFilterFields}
        defaultDateRange={defaultDateRange}
        branchOptions={branchOptions}
        childCounterOptions={childCounterOptions}
        transactionTypeOptions={txnTypeOptions}
        gstOptions={GST_MODE_OPTIONS}
        defaultGstMode={DEFAULT_GST_MODE}
      />
      {historicalReservations && (
        <div role="note" style={{ margin: '0 0 12px', color: 'var(--text-muted)', fontSize: 13 }}>
          Reserved and Available quantities reflect current reservations, not reservations as of the selected date.
        </div>
      )}

      <div className="list-page-panel">
        <Card bodyPadding={false}>
          <div className="list-page-scroll">
            <table className="data-table" style={{ minWidth: 920 }}>
              <thead>
                <tr>
                  {columnPrefs.ready && (
                    <ColumnPrefsTrigger onClick={columnPrefs.openCustomize} />
                  )}
                  {headerColumns.map((column) => (
                    column.sortable === false ? (
                      <th key={column.key} className={column.align === 'right' ? 'text-right' : ''}>{displayColumnLabel(column)}</th>
                    ) : (
                      <SortableHeader
                        key={column.key}
                        label={displayColumnLabel(column)}
                        sortKey={column.key}
                        sortBy={sortBy}
                        sortOrder={sortOrder}
                        onSort={handleSort}
                        align={column.align || 'left'}
                      />
                    )
                  ))}
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={tableColSpan} style={{ padding: 0 }}>
                      <TableLoadingPanel label="Loading report data…" />
                    </td>
                  </tr>
                ) : rows.length === 0 ? (
                  <tr>
                    <td colSpan={tableColSpan} style={{ textAlign: 'center', padding: 28 }}>No records match the selected filters.</td>
                  </tr>
                ) : (
                  rows.map((row, index) => {
                    const isPnL = report.id === 'profit-loss'
                    const emphasis = isPnL && (row.row_type === 'header' || row.row_type === 'section_total' || row.row_type === 'result')
                    const detailPath = typeof report.getDetailPath === 'function' ? report.getDetailPath(row) : null
                    const canDrill = typeof report.getDrilldown === 'function'
                      ? Boolean(report.getDrilldown(row, {
                        dateFrom: appliedFilters.dateFrom,
                        dateTo: appliedFilters.dateTo,
                        branchId: appliedBranchIdParam,
                      }))
                      : false
                    const clickable = Boolean(detailPath || canDrill) && !(report.id === 'current-stock')
                    const rowStyle = isPnL
                      ? {
                          fontWeight: emphasis ? 700 : 400,
                          background: row.row_type === 'result' ? 'var(--bg-subtle, rgba(0,0,0,0.03))' : undefined,
                        }
                      : clickable
                        ? { cursor: 'pointer' }
                        : undefined
                    return (
                      <tr
                        key={index}
                        style={rowStyle}
                        title={canDrill && !(report.id === 'current-stock') ? 'Click to view detail register' : undefined}
                        onClick={() => {
                          if (report.id === 'current-stock') return
                          if (detailPath) navigate(detailPath)
                          else if (canDrill) openDrilldown(row)
                        }}
                      >
                        {columnPrefs.ready && <ColumnPrefsSpacer />}
                        {visibleColumns.map((column) => {
                          const value = row[column.key]
                          const rendered = COLUMN_VALUE_FORMATTERS[column.key]
                            ? COLUMN_VALUE_FORMATTERS[column.key](value, row)
                            : column.formatter ? column.formatter(value, row) : value
                          const alignClass =
                            column.align === 'right' ? 'text-right' : column.align === 'center' ? 'text-center' : ''
                          const isNameCol = ['invoice_number', 'bill_number', 'transfer_number', 'entry_number', 'grn_number', 'purchase_order_number', 'tax_name', 'date', 'product_code', 'product_name', 'product', 'category', 'branch', 'cashier', 'payment_method', 'vendor', 'customer'].includes(column.key)
                          const isGrnReceiptDrillCell = report.id === 'grn-receipts'
                            && ((column.key === 'grn_number' && row.grn_id)
                              || (column.key === 'purchase_order_number' && row.purchase_order_id))
                          const isReservedDrillCell = report.id === 'current-stock'
                            && column.key === 'reserved_stock'
                            && row.item_id
                            && Number(row.reserved_stock ?? 0) > 0
                          const numeric = typeof value === 'number' ? value : Number(value)
                          const isNegativeAmount = (
                            column.format === 'currency'
                            || column.format === 'currency_blank'
                            || column.format === 'qty'
                            || column.format === 'number'
                          ) && Number.isFinite(numeric) && numeric < 0
                          return (
                            <td
                              key={column.key}
                              className={alignClass}
                              style={{
                                ...(isPnL && column.key === 'account' && row.row_type === 'detail' ? { paddingLeft: 28 } : {}),
                                ...(isReservedDrillCell ? { color: 'var(--blue)', fontWeight: 600, cursor: 'pointer' } : {}),
                                ...(isGrnReceiptDrillCell ? { color: 'var(--blue)', fontWeight: 500, cursor: 'pointer' } : {}),
                                ...(clickable && isNameCol && !isReservedDrillCell ? { color: 'var(--blue)', fontWeight: 500 } : {}),
                                ...(isNegativeAmount ? { color: 'var(--red)' } : {}),
                              }}
                              title={isReservedDrillCell ? 'Click to view reserved sales orders' : undefined}
                              onClick={() => {
                                if (isReservedDrillCell) {
                                  if (report.id === 'current-stock') openDrilldown(row)
                                  return
                                }
                                if (report.id === 'grn-receipts') {
                                  if (column.key === 'grn_number' && row.grn_id) {
                                    navigate(`/purchases?tab=grns&view=${encodeURIComponent(row.grn_id)}`)
                                  } else if (column.key === 'purchase_order_number' && row.purchase_order_id) {
                                    navigate(`/purchases?tab=orders&view=${encodeURIComponent(row.purchase_order_id)}`)
                                  }
                                }
                              }}
                            >
                              {rendered !== null && rendered !== undefined && rendered !== ''
                                ? rendered
                                : (isPnL ? '' : NOT_APPLICABLE)}
                            </td>
                          )
                        })}
                      </tr>
                    )
                  })
                )}
              </tbody>
              {columnTotals && (
                <tfoot>
                  <tr
                    style={{
                      background: 'var(--bg-subtle, rgba(0,0,0,0.04))',
                      borderTop: '1px solid var(--border-default)',
                      fontWeight: 700,
                    }}
                  >
                    {columnPrefs.ready && <ColumnPrefsSpacer />}
                    {visibleColumns.map((column) => {
                      const alignClass =
                        column.align === 'right' ? 'text-right' : column.align === 'center' ? 'text-center' : ''
                      if (Object.prototype.hasOwnProperty.call(columnTotals, column.key)) {
                        const value = columnTotals[column.key]
                        const rendered = column.formatter ? column.formatter(value) : value
                        const isNegativeTotal = Number.isFinite(Number(value)) && Number(value) < 0
                        return (
                          <td
                            key={column.key}
                            className={alignClass}
                            style={isNegativeTotal ? { color: 'var(--red)' } : undefined}
                          >
                            {rendered}
                          </td>
                        )
                      }
                      return (
                        <td key={column.key} className={alignClass} style={{ color: 'var(--text-secondary)' }}>
                          {column.key === totalsLabelColumnKey ? totalsLabel : ''}
                        </td>
                      )
                    })}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            padding: '10px 14px',
            borderTop: '1px solid var(--border-subtle)',
            flexShrink: 0,
          }}>
            <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
              Showing {rows.length} of {total} record{total === 1 ? '' : 's'}.
              {typeof report.getDrilldown === 'function' && !isDrilldown
                ? ' Click a row to open its detail report.'
                : ''}
            </div>
            <PaginationBar
              total={total}
              skip={skip}
              limit={limit}
              onSkipChange={setSkip}
              onLimitChange={setLimit}
              disabled={loading}
            />
          </div>
        </Card>
      </div>

      <CustomizeColumnsModal
        open={columnPrefs.customizeOpen}
        onClose={columnPrefs.closeCustomize}
        defs={columnPrefs.defs}
        value={columnPrefs.prefs}
        onSave={columnPrefs.savePrefs}
      />
    </div>
  )
}
