import { useState, useEffect } from 'react'
import toast from 'react-hot-toast'
import { humanizeLabel, roleColors } from '@/utils/helpers'
import { usersAPI, branchesAPI, rolesAPI, permissionsAPI, settingsAPI, stockPoolsAPI } from '@/api'
import { useAppStore } from '@/store'
import { useCan } from '@/auth/permissions'
import { SectionHeader, Card, Tabs, Chip, Modal, FormGroup, FormRow, Tag, AlertBar, Avatar, PaginationBar, SortableHeader, SegmentedToggle, MultiSelect, TruncatedChipList, TablePanel, TableLoadingPanel, AutocompleteDropdown, RowActionsMenu } from '@/components/ui'
import { FINANCIAL_YEAR_OPTIONS, DECIMAL_PRECISION_OPTIONS } from '@/utils/dropdownOptions'
import { unwrapPaged, DEFAULT_PAGE_SIZE, fetchAllList } from '@/utils/pagination'
import RoleEditor from './RoleEditor'
import { TaxConfigTab, NumberingTab, InvoiceTemplateTab } from './SettingsTabs'
import { NOT_SET } from '@/utils/emptyValue'

const EMPTY_ORG_FORM = {
  id: '',
  name: '',
  gstin: '',
  pan: '',
  address: '',
  phone: '',
  email: '',
  website: '',
  state_code: '33',
  financial_year: 'Apr-Mar',
  allow_price_editing: false,
  lock_sales_order_invoice_items: false,
  lock_purchase_order_bill_items: false,
  amount_decimal_precision: 2,
  quantity_decimal_precision: 2,
}

const TABS = [
  { id: 'general',  label: '🏢 General' },
  { id: 'orgPreferences', label: '⚙️ Organization Preferences' },
  { id: 'branches', label: '🏪 Branches' },
  { id: 'users',    label: '👥 Users & Roles' },
  { id: 'tax',      label: '🧾 Tax Config' },
  { id: 'numbering',label: '🔢 Document Numbering' },
  // { id: 'invoice',  label: '🖨 Invoice Template' },
]


export default function SettingsPage() {
  const can = useCan()
  const currentUser = useAppStore((s) => s.user)
  const isSuperAdmin = (
    currentUser?.role === 'super_admin'
    || currentUser?.role_id === 'role-super-admin'
  )
  const [tab, setTab]         = useState('general')
  // Bumped on every main-tab switch so active-tab fetchers always refetch.
  const [tabVisit, setTabVisit] = useState(0)
  // Sub-toggle inside the "Users & Roles" parent tab — picks between the
  // Users table view and the Roles cards view. Both render full-width
  // (replaces the previous 65/35 split). State is per-mount, so toggling
  // away always returns to a fresh page-1 view (deliberate — preserve was
  // explicitly out of scope, see WORKSHEET 2026-05-18).
  const [usersTab, setUsersTab] = useState('users')
  const [showUser, setShowUser] = useState(false)
  const [users, setUsers]     = useState([])
  const [userTotal, setUserTotal] = useState(0)
  const [userSkip, setUserSkip] = useState(0)
  const [userLimit, setUserLimit] = useState(DEFAULT_PAGE_SIZE)
  const [userSortBy, setUserSortBy] = useState('name')
  const [userSortOrder, setUserSortOrder] = useState('asc')
  const [userListVersion, setUserListVersion] = useState(0)
  const [userHasMorePage, setUserHasMorePage] = useState(false)
  const [roleRows, setRoleRows] = useState([])
  const [roleTotal, setRoleTotal] = useState(0)
  const [roleSkip, setRoleSkip] = useState(0)
  const [roleLimit, setRoleLimit] = useState(DEFAULT_PAGE_SIZE)
  const [roleListVersion, setRoleListVersion] = useState(0)
  const [roleHasMorePage, setRoleHasMorePage] = useState(false)
  const [branches, setBranches] = useState([])
  const [brTotal, setBrTotal] = useState(0)
  const [brSkip, setBrSkip] = useState(0)
  const [brLimit, setBrLimit] = useState(DEFAULT_PAGE_SIZE)
  const [brListVersion, setBrListVersion] = useState(0)
  const [brHasMorePage, setBrHasMorePage] = useState(false)
  // Branches tab state — fetched when that tab is active. User modals use
  // storeBranches (hydrated at app boot) for branch pickers.
  const [branchSortBy, setBranchSortBy] = useState('name')
  const [branchSortOrder, setBranchSortOrder] = useState('asc')
  const [showBranch, setShowBranch] = useState(false)
  const [stockPools, setStockPools] = useState([])
  const [stockPoolsLoading, setStockPoolsLoading] = useState(false)
  const [stockPoolVersion, setStockPoolVersion] = useState(0)
  const [newStockPoolName, setNewStockPoolName] = useState('')
  const [newStockPoolAllowsSales, setNewStockPoolAllowsSales] = useState(false)
  const [stockPoolBranchChoices, setStockPoolBranchChoices] = useState({})
  // Auto-generated temp password — admin can override. Re-rolled by the
  // useEffect below whenever the Add User modal opens, so two consecutive
  // creates don't share a password if the admin happens to forget to copy.
  // `branch_ids` is the multi-branch list — admin must pick ≥1 branch.
  // The legacy "all_branches" implicit-all mode was removed from the UI on
  // 2026-05-18 sixth session (see WORKSHEET); the backend still accepts
  // all_branches=True for older clients but nothing in this UI sends it.
  // Add an explicit `all_branches` flag so super_admin selection can toggle
  // the branches UI and submit the explicit value to the server.
  const [userForm, setUserForm] = useState({ name:'', email:'', username:'', username_custom:false, has_email:true, role_id:'', branch_ids:[], all_branches:false, active:true, password:'' })
  // After a successful create, holds the temp password to display in a
  // confirmation modal (with copy). Cleared on close. null while the modal
  // isn't open.
  const [createdUser, setCreatedUser] = useState(null)
  const [credentialsAcknowledged, setCredentialsAcknowledged] = useState(false)
  const [branchForm, setBranchForm] = useState({ name:'', code:'', phone:'', email:'', address:'', street1:'', street2:'', street3:'', city:'', stateProvince:'', country:'', postalCode:'', hasChildCounters:false, childCounters:[], allowOverselling:false, allowTransferOverselling:false, monthlySalesTarget:0 })
  const [loading, setLoading] = useState(true)

  const handleTabChange = (newTab) => {
    if (newTab === tab) return
    setLoading(true)
    setTab(newTab)
    setTabVisit((v) => v + 1)
  }

  const handleUsersTabChange = (newSubTab) => {
    if (newSubTab === usersTab) return
    setLoading(true)
    setUsersTab(newSubTab)
  }
  const puf = (k,v) => setUserForm(f=>({...f,[k]:v}))
  const previewUsername = (name) => {
    const tokens = (name || '').normalize('NFKD').replace(/[^a-zA-Z0-9\s]/g, '').toLowerCase().trim().split(/\s+/).filter(Boolean)
    if (!tokens.length) return ''
    return tokens.length === 1 ? tokens[0].slice(0, 7) : `${tokens[0].slice(0, 5)}${tokens[tokens.length - 1].slice(0, 2)}`
  }
  const setUserName = (value) => setUserForm((f) => ({
    ...f,
    name: value,
    username: f.has_email || f.username_custom ? f.username : previewUsername(value),
  }))
  const pbf = (k,v) => setBranchForm(f=>({...f,[k]:v}))
  const [showEditBranch, setShowEditBranch] = useState(false)
  const [editBranchForm, setEditBranchForm] = useState({})
  const [showEditUser, setShowEditUser] = useState(false)
  const [editingUser, setEditingUser] = useState(null)
  const [editUserForm, setEditUserForm] = useState({ name:'', email:'', role_id:'', branch_ids:[], all_branches:false })
  const [passwordResetConfirmation, setPasswordResetConfirmation] = useState(null)
  const [resetPasswordUser, setResetPasswordUser] = useState(null)
  const [resetPasswordAcknowledged, setResetPasswordAcknowledged] = useState(false)
  const peuf = (k,v) => setEditUserForm(f=>({...f,[k]:v}))

  // RBAC: roles + permission catalog (Phase 1 of Users & Roles)
  const setDecimalPrecisionPrefs = useAppStore((s) => s.setDecimalPrecisionPrefs)
  const setOrganisationProfile = useAppStore((s) => s.setOrganisationProfile)
  const storeBranches = useAppStore((s) => s.branches)
  const setStoreBranches = useAppStore((s) => s.setBranches)
  const roles = useAppStore((s) => s.roles)
  const permCatalog = useAppStore((s) => s.permCatalog)
  const setRoles = useAppStore((s) => s.setRoles)
  const setPermCatalog = useAppStore((s) => s.setPermCatalog)
  const [editingRole, setEditingRole] = useState(null)   // role row or null for new
  const [showRoleEditor, setShowRoleEditor] = useState(false)
  const roleById = (id) => roles.find((r) => r.id === id)
  const roleForUser = (u) => roleById(u.role_id) || roles.find((r) => r.key === u.role)

  const loadAllBranches = async () => {
    try {
      const storeBranches = useAppStore.getState().branches
      setBranches(storeBranches)
      setStoreBranches(storeBranches)
      return storeBranches || []
    } catch (err) {
      console.error(err)
      toast.error('Failed to load branches')
      return []
    }
  }

  const stockPoolError = (error, fallback) => {
    const detail = error?.response?.data?.detail
    toast.error(typeof detail === 'string' ? detail : detail?.message || fallback)
  }

  useEffect(() => {
    if (tab !== 'branches' || (!can('stock_pools.view') && !can('stock_pools.manage'))) return undefined
    let cancelled = false
    setStockPoolsLoading(true)
    stockPoolsAPI.list()
      .then((rows) => { if (!cancelled) setStockPools(Array.isArray(rows) ? rows : []) })
      .catch((error) => {
        console.error('Failed to load stock pools:', error)
        if (!cancelled) {
          setStockPools([])
          stockPoolError(error, 'Failed to load stock pools')
        }
      })
      .finally(() => { if (!cancelled) setStockPoolsLoading(false) })
    return () => { cancelled = true }
  }, [tab, tabVisit, stockPoolVersion, can])

  const createStockPool = async () => {
    const name = newStockPoolName.trim()
    if (!name) {
      toast.error('Enter a stock pool name')
      return
    }
    try {
      await stockPoolsAPI.create({
        name,
        active: false,
        allow_cross_branch_sales: newStockPoolAllowsSales,
      })
      setNewStockPoolName('')
      setNewStockPoolAllowsSales(false)
      setStockPoolVersion((version) => version + 1)
      toast.success('Stock pool created')
    } catch (error) {
      console.error('Failed to create stock pool:', error)
      stockPoolError(error, 'Failed to create stock pool')
    }
  }

  const updateStockPool = async (pool, changes) => {
    try {
      const updated = await stockPoolsAPI.update(pool.id, changes)
      setStockPools((current) => current.map((row) => row.id === pool.id ? updated : row))
      toast.success('Stock pool updated')
    } catch (error) {
      console.error('Failed to update stock pool:', error)
      stockPoolError(error, 'Failed to update stock pool')
    }
  }

  const addStockPoolBranch = async (pool) => {
    const branchId = stockPoolBranchChoices[pool.id]
    if (!branchId) return
    try {
      const updated = await stockPoolsAPI.addBranch(pool.id, branchId)
      setStockPools((current) => current.map((row) => row.id === pool.id ? updated : row))
      setStockPoolBranchChoices((current) => ({ ...current, [pool.id]: '' }))
      toast.success('Branch added to stock pool')
    } catch (error) {
      console.error('Failed to add branch to stock pool:', error)
      stockPoolError(error, 'Failed to add branch to stock pool')
    }
  }

  const removeStockPoolBranch = async (pool, branch) => {
    try {
      await stockPoolsAPI.removeBranch(pool.id, branch.id)
      setStockPoolVersion((version) => version + 1)
      toast.success(`${branch.name} removed from stock pool`)
    } catch (error) {
      console.error('Failed to remove branch from stock pool:', error)
      stockPoolError(error, 'Failed to remove branch from stock pool')
    }
  }

  const reloadRoles = async () => {
    try { setRoles(await fetchAllList(rolesAPI.list)) } catch (e) { console.error(e) }
  }

  const syncPageLimit = (setLimit, perPage, limit) => {
    const effective = perPage ?? limit
    if (effective) setLimit((prev) => (prev === effective ? prev : effective))
  }


  const openNewRole = () => { setEditingRole(null); setShowRoleEditor(true) }
  const openEditRole = (role) => { setEditingRole(role); setShowRoleEditor(true) }
  const deleteRole = async (role) => {
    if (role.is_system) { toast.error('System roles cannot be deleted'); return }
    if (role.user_count > 0) { toast.error(`Reassign the ${role.user_count} user(s) using this role first`); return }
    if (!window.confirm(`Delete role "${role.label}"? This cannot be undone.`)) return
    try { await rolesAPI.delete(role.id); toast.success('Role deleted'); setRoleListVersion((v) => v + 1); await reloadRoles() }
    catch (e) { console.error(e) }
  }

  // Branches tab — server-paged list when active.
  useEffect(() => {
    if (tab !== 'branches') return
    let cancelled = false
    ;(async () => {
      try {
        setLoading(true)
        const raw = await branchesAPI.list({
          skip: brSkip,
          limit: brLimit,
          sort_by: branchSortBy,
          sort_order: branchSortOrder,
        })
        const { items, total, limit, perPage, hasMorePage } = unwrapPaged(raw)
        if (!cancelled) {
          setBranches(items || [])
          setBrTotal(total)
          setBrHasMorePage(hasMorePage)
          syncPageLimit(setBrLimit, perPage, limit)
        }
      } catch (err) {
        console.error(err)
        if (!cancelled) {
          toast.error('Failed to load branches')
          setBranches([])
          setBrTotal(0)
          setBrHasMorePage(false)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [tab, tabVisit, brSkip, brLimit, brListVersion, branchSortBy, branchSortOrder])

  // Users sub-tab — fetch list when active (mirrors roles sub-tab below).
  useEffect(() => {
    if (tab !== 'users' || usersTab !== 'users') return
    let cancelled = false
    ;(async () => {
      try {
        setLoading(true)
        const raw = await usersAPI.list({
          skip: userSkip,
          limit: userLimit,
          sort_by: userSortBy,
          sort_order: userSortOrder,
        })
        const { items, total, limit, perPage, hasMorePage } = unwrapPaged(raw)
        if (!cancelled) {
          setUsers(items || [])
          setUserTotal(total)
          setUserHasMorePage(hasMorePage)
          syncPageLimit(setUserLimit, perPage, limit)
        }
      } catch (err) {
        console.error(err)
        if (!cancelled) {
          toast.error('Failed to load users')
          setUsers([])
          setUserTotal(0)
          setUserHasMorePage(false)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [tab, tabVisit, usersTab, userSkip, userLimit, userListVersion, userSortBy, userSortOrder])

  // Roles sub-tab — server-paged list; full catalog stays in store for user labels.
  useEffect(() => {
    if (tab !== 'users' || usersTab !== 'roles') return
    let cancelled = false
    ;(async () => {
      try {
        setLoading(true)
        const raw = await rolesAPI.list({ skip: roleSkip, limit: roleLimit })
        const { items, total, limit, perPage, hasMorePage } = unwrapPaged(raw)
        if (!cancelled) {
          setRoleRows(items || [])
          setRoleTotal(total)
          setRoleHasMorePage(hasMorePage)
          syncPageLimit(setRoleLimit, perPage, limit)
        }
      } catch (err) {
        console.error(err)
        if (!cancelled) {
          setRoleRows([])
          setRoleTotal(0)
          setRoleHasMorePage(false)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [tab, tabVisit, usersTab, roleSkip, roleLimit, roleListVersion])

  // Add/Edit User modals need the roles dropdown without visiting the Roles sub-tab.
  useEffect(() => {
    if (!showUser && !showEditUser) return
    if (roles.length > 0) return
    reloadRoles()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showUser, showEditUser, roles.length])

  const onUserSort = (key) => {
    setUserSkip(0)
    if (userSortBy === key) {
      setUserSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'))
      return
    }
    setUserSortBy(key)
    setUserSortOrder('asc')
  }

  const onBranchSort = (key) => {
    setBrSkip(0)
    if (branchSortBy === key) {
      setBranchSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'))
      return
    }
    setBranchSortBy(key)
    setBranchSortOrder('asc')
  }

  const pbfEdit = (k, v) => {
    setEditBranchForm(prev => ({ ...prev, [k]: v }))
  }

  const renderChildCounterFields = ({ enabled, counters, onToggle, onChange, onAdd, onRemove }) => (
    <div style={{marginTop:12}}>
      <label style={{display:'flex',alignItems:'center',gap:8,cursor:'pointer'}}>
        <input type="checkbox" checked={enabled} onChange={onToggle} />
        This branch has child counters, having different Address
      </label>
      {enabled && (
        <div style={{display:'flex',flexDirection:'column',gap:12,marginTop:12}}>
          {counters.map((counter, index) => (
            <div key={index} style={{border:'1px solid var(--border-subtle)',borderRadius:8,padding:12}}>
              <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:8}}>
                <strong style={{fontSize:12}}>Child Counter {index + 1}</strong>
                <button type="button" className="btn btn-secondary btn-xs" onClick={() => onRemove(index)}>Remove</button>
              </div>
              <FormGroup label="Child Counter Name" required>
                <input className="form-input" value={counter.name || ''} onChange={e => onChange(index, 'name', e.target.value)} placeholder="e.g. Shop 01 Male'" />
              </FormGroup>
              <FormRow>
                <FormGroup label="Phone"><input className="form-input" value={counter.phone || ''} onChange={e => onChange(index, 'phone', e.target.value)} placeholder="Counter phone number"/></FormGroup>
                <FormGroup label="Email"><input className="form-input" type="email" value={counter.email || ''} onChange={e => onChange(index, 'email', e.target.value)} placeholder="Counter email"/></FormGroup>
              </FormRow>
              {renderBranchAddressFields(counter, (key, value) => onChange(index, key, value))}
            </div>
          ))}
          <div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onAdd}>+ Add Child Counter</button>
          </div>
        </div>
      )}
    </div>
  )

  const [orgForm, setOrgForm] = useState(EMPTY_ORG_FORM)
  const [orgSaving, setOrgSaving] = useState(false)
  const pof = (k,v) => setOrgForm(f=>({...f,[k]:v}))

  // Load organisation settings when either organisation tab becomes active.
  useEffect(() => {
    if (tab !== 'general' && tab !== 'orgPreferences') return
    const controller = new AbortController()
    ;(async () => {
      try {
        setLoading(true)
        const data = await settingsAPI.getOrganisation({ signal: controller.signal })
        if (data) {
          setOrgForm({
            id: data.id || '',
            name: data.name || '',
            gstin: data.gstin || '',
            pan: data.pan || '',
            address: data.address || '',
            phone: data.phone || '',
            email: data.email || '',
            website: data.website || '',
            state_code: data.state_code || '33',
            financial_year: data.financial_year || 'Apr-Mar',
            allow_price_editing: data.allowPriceEditing === true,
            lock_sales_order_invoice_items: data.lockSalesOrderInvoiceItems === true,
            lock_purchase_order_bill_items: data.lockPurchaseOrderBillItems === true,
            amount_decimal_precision: data.amountDecimalPrecision ?? 2,
            quantity_decimal_precision: data.quantityDecimalPrecision ?? 2,
          })
        }
      } catch (err) {
        if (err?.code === 'ERR_CANCELED') return
        console.error(err)
        toast.error('Failed to load organisation settings')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => controller.abort()
  }, [tab, tabVisit])

  const saveOrg = async () => {
    if (!orgForm.name?.trim()) {
      toast.error('Company name is required')
      return
    }
    setOrgSaving(true)
    try {
      const saved = await settingsAPI.updateOrganisation({
        name: orgForm.name.trim(),
        gstin: orgForm.gstin?.trim() || '',
        pan: orgForm.pan?.trim() || '',
        address: orgForm.address?.trim() || '',
        phone: orgForm.phone?.trim() || '',
        email: orgForm.email?.trim() || '',
        website: orgForm.website?.trim() || '',
        state_code: orgForm.state_code?.trim() || '33',
        financial_year: orgForm.financial_year || 'Apr-Mar',
        allow_price_editing: orgForm.allow_price_editing,
        lock_sales_order_invoice_items: orgForm.lock_sales_order_invoice_items,
        lock_purchase_order_bill_items: orgForm.lock_purchase_order_bill_items,
        amount_decimal_precision: Number(orgForm.amount_decimal_precision),
        quantity_decimal_precision: Number(orgForm.quantity_decimal_precision),
      })
      setOrgForm((prev) => ({
        ...prev,
        id: saved?.id || prev.id,
        name: saved?.name ?? prev.name,
        gstin: saved?.gstin ?? prev.gstin,
        pan: saved?.pan ?? prev.pan,
        address: saved?.address ?? prev.address,
        phone: saved?.phone ?? prev.phone,
        email: saved?.email ?? prev.email,
        website: saved?.website ?? prev.website,
        state_code: saved?.state_code ?? prev.state_code,
        financial_year: saved?.financial_year ?? prev.financial_year,
        allow_price_editing: saved?.allowPriceEditing === true,
        lock_sales_order_invoice_items: saved?.lockSalesOrderInvoiceItems === true,
        lock_purchase_order_bill_items: saved?.lockPurchaseOrderBillItems === true,
        amount_decimal_precision: saved?.amountDecimalPrecision ?? prev.amount_decimal_precision,
        quantity_decimal_precision: saved?.quantityDecimalPrecision ?? prev.quantity_decimal_precision,
      }))
      setOrganisationProfile(saved)
      toast.success('Organisation settings saved')
    } catch (err) {
      console.error(err)
      // Toast already fired by global axios interceptor on non-2xx
    } finally {
      setOrgSaving(false)
    }
  }

  // Cryptographically random URL-safe temp password generator. ~12 chars
  // from 9 random bytes. Matches the server-side default in
  // backend/src/routes/users.py (_generate_temp_password) so the admin sees
  // a similar shape whether they take the pre-fill or let the server gen.
  const generateTempPassword = () => {
    const bytes = new Uint8Array(9)
    window.crypto.getRandomValues(bytes)
    // base64url: + → -, / → _, strip padding
    return btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }

  // Whenever the Add User modal opens, roll a fresh password into the form.
  // The admin sees it pre-filled (transparency) and can clear or edit it.
  useEffect(() => {
    if (showUser) {
      setUserForm((f) => ({ ...f, password: generateTempPassword() }))
    }
  }, [showUser])

  // Loose RFC-5322-inspired check — anything with a local part, an @, a
  // domain, and a TLD. Intentionally permissive (e.g. accepts `.local` TLDs
  // and most "weird but valid" addresses) so we don't reject things the
  // user typed correctly. The backend uses Pydantic EmailStr (stricter,
  // does deliverability checks) as the authoritative gate; this client-side
  // check just saves a round trip for the obvious typos.
  const isValidEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((s || '').trim())

  const saveUser = async () => {
    if (!userForm.name.trim()) { toast.error('Name is required'); return }
    if (userForm.has_email && !userForm.email) { toast.error('Email is required'); return }
    if (userForm.has_email && !isValidEmail(userForm.email)) { toast.error('Enter a valid email (e.g. name@example.com)'); return }
    if (!userForm.role_id) { toast.error('Select a role'); return }
    // Mirror backend _assign_branches: caller must pick at least one branch OR set all_branches.
    if (!userForm.all_branches && (!userForm.branch_ids || userForm.branch_ids.length === 0)) {
      toast.error('Pick at least one branch')
      return
    }
    // Backend would also accept an empty/missing password and auto-generate,
    // but for the post-create confirmation modal we always want a value to
    // display — so guard here too.
    if (userForm.has_email && (!userForm.password || userForm.password.length < 8)) {
      toast.error('Temporary password must be at least 8 characters')
      return
    }

    try {
      const payload = {
        name: userForm.name.trim(),
        // Normalise the same way auth.py reads the login email
        // (`data.email.lower()`) so a user created here matches their own
        // /auth/login lookup. Avoids "I created Foo@X.com, login fails"
        // class of bugs.
        ...(userForm.has_email ? { email: userForm.email.trim().toLowerCase() } : {}),
        ...(!userForm.has_email && userForm.username ? { username: userForm.username.trim().toLowerCase() } : {}),
        role_id: userForm.role_id,
        branch_ids: userForm.branch_ids,
        all_branches: !!userForm.all_branches,
        ...(userForm.has_email ? { password: userForm.password } : {}),
      }
      const result = await usersAPI.create(payload)
      setUserSkip(0)
      setUserListVersion((v) => v + 1)
      setShowUser(false)
      setCredentialsAcknowledged(false)
      setCreatedUser({
        name: userForm.name,
        email: userForm.email,
        username: result.username,
        password: result.temporary_password,
      })
      setUserForm({ name:'', email:'', username:'', username_custom:false, has_email:true, role_id:'', branch_ids:[], all_branches:false, active:true, password:'' })
    } catch (err) {
      console.error(err)
      // toast already fired by global axios interceptor on non-2xx
    }
  }

  const copyTempPassword = async () => {
    if (!createdUser?.password) return
    try {
      await navigator.clipboard.writeText(createdUser.password)
      toast.success('Temporary password copied')
    } catch {
      toast.error('Copy failed — select and copy manually')
    }
  }

  const copyCredential = async (value, label) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success(`${label} copied`)
    } catch {
      toast.error('Copy failed — select and copy manually')
    }
  }

  const downloadCredentials = () => {
    if (!createdUser) return
    const text = `Cosmo login credentials\nUsername: ${createdUser.username}\nTemporary password: ${createdUser.password}\n`
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${createdUser.username}-credentials.txt`
    link.click()
    URL.revokeObjectURL(url)
  }

  const toggleUser = async (userId) => {
    try {
      await usersAPI.toggle(userId)
      setUserListVersion((v) => v + 1)
      toast.success('User status updated')
    } catch (err) {
      console.error(err)
      toast.error('Failed to update user')
    }
  }

  const resetUserPassword = async (user) => {
    try {
      const result = await usersAPI.resetPassword(user.id)
      setResetPasswordAcknowledged(false)
      setResetPasswordUser({
        name: user.name,
        username: result.username,
        temporaryPassword: result.temporary_password,
      })
      setUserListVersion((v) => v + 1)
    } catch (err) {
      console.error(err)
      toast.error('Failed to reset password')
    }
  }

  const openEditUser = (user) => {
    setEditingUser(user)
    // Source of truth: the multi-branch list. Fallbacks for legacy data:
    //   - Pre-multi-branch records (single user.branch_id, no list) → wrap
    //     the single id in an array.
    //   - Legacy all_branches=True records (e.g. a seeded super-admin from
    //     before the implicit-all UI was removed) → expand to every CURRENT
    //     branch. The first save then writes back an explicit list and the
    //     all_branches flag flips off, so the user is migrated in place.
    let initialBranchIds = []
    if (Array.isArray(user.branch_ids) && user.branch_ids.length > 0) {
      initialBranchIds = [...user.branch_ids]
    } else if (user.all_branches) {
      initialBranchIds = storeBranches.map((b) => b.id)
    } else if (user.branch_id) {
      initialBranchIds = [user.branch_id]
    }
    setEditUserForm({
      name: user.name,
      email: user.email,
      role_id: user.role_id || roleForUser(user)?.id || '',
      branch_ids: initialBranchIds,
      all_branches: !!user.all_branches,
    })
    setShowEditUser(true)
  }

  const saveEditUser = async () => {
    if (!editUserForm.name || !editUserForm.name.trim()) { toast.error('Name is required'); return }
    if (editUserForm.email && !isValidEmail(editUserForm.email)) { toast.error('Enter a valid email (e.g. name@example.com)'); return }
    if (!editUserForm.role_id) { toast.error('Select a role'); return }
    if (!editUserForm.all_branches && (!editUserForm.branch_ids || editUserForm.branch_ids.length === 0)) {
      toast.error('Pick at least one branch')
      return
    }

    try {
      const payload = {
        name: editUserForm.name.trim(),
        role_id: editUserForm.role_id,
        branch_ids: editUserForm.branch_ids,
        all_branches: !!editUserForm.all_branches,
      }
      await usersAPI.update(editingUser.id, payload)
      setUserListVersion((v) => v + 1)
      toast.success('User updated successfully')
      setShowEditUser(false)
      setEditingUser(null)
    } catch (err) {
      console.error(err)
      // toast already fired by global axios interceptor on non-2xx
    }
  }

  const buildAddressString = (form) => {
    const parts = []
    if (form.street1?.trim()) parts.push(form.street1.trim())
    if (form.street2?.trim()) parts.push(form.street2.trim())
    if (form.street3?.trim()) parts.push(form.street3.trim())
    if (form.city?.trim()) parts.push(form.city.trim())
    if (form.stateProvince?.trim()) parts.push(form.stateProvince.trim())
    if (form.country?.trim()) parts.push(form.country.trim())
    if (form.postalCode?.trim()) parts.push(form.postalCode.trim())
    return parts.join(', ')
  }

  const renderBranchAddressFields = (form, onChange, keys = {}) => {
    const field = (key) => keys[key] || key
    return (
      <>
        <FormGroup label="Street 1" required>
          <input className="form-input" value={form[field('street1')] || ''} onChange={e => onChange(field('street1'), e.target.value)} placeholder="Street address line 1" />
        </FormGroup>
        <FormRow>
          <FormGroup label="Street 2"><input className="form-input" value={form[field('street2')] || ''} onChange={e => onChange(field('street2'), e.target.value)} placeholder="Street address line 2" /></FormGroup>
          <FormGroup label="Street 3"><input className="form-input" value={form[field('street3')] || ''} onChange={e => onChange(field('street3'), e.target.value)} placeholder="Street address line 3" /></FormGroup>
        </FormRow>
        <FormRow>
          <FormGroup label="City" required><input className="form-input" value={form[field('city')] || ''} onChange={e => onChange(field('city'), e.target.value)} placeholder="City" /></FormGroup>
          <FormGroup label="State / Province"><input className="form-input" value={form[field('state_province')] || ''} onChange={e => onChange(field('state_province'), e.target.value)} placeholder="State or province" /></FormGroup>
        </FormRow>
        <FormRow>
          <FormGroup label="Country" required><input className="form-input" value={form[field('country')] || ''} onChange={e => onChange(field('country'), e.target.value)} placeholder="Country" /></FormGroup>
          <FormGroup label="Postal Code / Zipcode"><input className="form-input" value={form[field('postal_code')] || ''} onChange={e => onChange(field('postal_code'), e.target.value)} placeholder="Postal code or zipcode" /></FormGroup>
        </FormRow>
      </>
    )
  }

  const saveBranch = async () => {
    if (branchForm.hasChildCounters && (!branchForm.childCounters.length || branchForm.childCounters.some(counter => (
      !counter.name.trim() || !counter.street1.trim() || !counter.city.trim() || !counter.country.trim()
    )))) {
      toast.error('Enter a name, Street 1, city, and country for each child counter')
      return
    }
    try {
      const childCounters = branchForm.hasChildCounters ? branchForm.childCounters.map(counter => ({
        ...counter,
        name: counter.name.trim(),
        address: buildAddressString({
          street1: counter.street1,
          street2: counter.street2,
          street3: counter.street3,
          city: counter.city,
          stateProvince: counter.state_province,
          country: counter.country,
          postalCode: counter.postal_code,
        }),
      })) : []
      await branchesAPI.create({
        name: branchForm.name,
        code: branchForm.code,
        phone: branchForm.phone,
        email: branchForm.email,
        address: buildAddressString(branchForm),
        street1: branchForm.street1,
        street2: branchForm.street2,
        street3: branchForm.street3,
        city: branchForm.city,
        state_province: branchForm.stateProvince,
        country: branchForm.country,
        postal_code: branchForm.postalCode,
        has_child_counters: branchForm.hasChildCounters,
        child_counters: childCounters,
        allow_overselling: Boolean(branchForm.allowOverselling),
        allow_transfer_overselling: Boolean(branchForm.allowTransferOverselling),
        monthly_sales_target: Number(branchForm.monthlySalesTarget) || 0,
        gstin: '',
        active: true,
      })
      toast.success('Branch added')
      // Full application refresh — branch changes affect branch selectors,
      // user branch assignments, dashboards, etc. across the app.
      setTimeout(() => window.location.reload(), 500)
    } catch (err) {
      console.error(err)
      // Toast already fired by global axios interceptor.
    }
  }

  const updateBranch = async () => {
    const childCounters = editBranchForm.child_counters || []
    if (editBranchForm.has_child_counters && (!childCounters.length || childCounters.some(counter => (
      !counter.name?.trim() || !counter.street1?.trim() || !counter.city?.trim() || !counter.country?.trim()
    )))) {
      toast.error('Enter a name, Street 1, city, and country for each child counter')
      return
    }
    try {
      const addressForm = {
        street1: editBranchForm.street1,
        street2: editBranchForm.street2,
        street3: editBranchForm.street3,
        city: editBranchForm.city,
        stateProvince: editBranchForm.state_province,
        country: editBranchForm.country,
        postalCode: editBranchForm.postal_code,
      }
      await branchesAPI.update(editBranchForm.id, {
        name: editBranchForm.name,
        code: editBranchForm.code,
        phone: editBranchForm.phone,
        email: editBranchForm.email,
        address: buildAddressString(addressForm),
        street1: editBranchForm.street1,
        street2: editBranchForm.street2,
        street3: editBranchForm.street3,
        city: editBranchForm.city,
        state_province: editBranchForm.state_province,
        country: editBranchForm.country,
        postal_code: editBranchForm.postal_code,
        has_child_counters: Boolean(editBranchForm.has_child_counters),
        allow_overselling: Boolean(editBranchForm.allow_overselling),
        allow_transfer_overselling: Boolean(editBranchForm.allow_transfer_overselling),
        monthly_sales_target: Number(editBranchForm.monthly_sales_target) || 0,
        child_counters: editBranchForm.has_child_counters
          ? childCounters.map(counter => ({
            ...counter,
            name: counter.name.trim(),
            address: buildAddressString({
              street1: counter.street1,
              street2: counter.street2,
              street3: counter.street3,
              city: counter.city,
              stateProvince: counter.state_province,
              country: counter.country,
              postalCode: counter.postal_code,
            }),
          }))
          : [],
        gstin: editBranchForm.gstin || '',
        active: editBranchForm.active ?? true,
      })
      toast.success('Branch updated')
      // Full application refresh — branch changes affect branch selectors,
      // user branch assignments, dashboards, etc. across the app.
      setTimeout(() => window.location.reload(), 500)
    } catch (err) {
      console.error(err)
      // Toast already fired by global axios interceptor.
    }
  }

  return (
    <div className="page-container">
      <SectionHeader title="Settings & Administration" subtitle="Manage organisation, branches, users, and system configuration" />

      <Tabs tabs={TABS} active={tab} onChange={handleTabChange} />

      {/* ── GENERAL ───────────────────────────────────────────────── */}
      {tab === 'general' && (loading ? (
        <TableLoadingPanel label="Loading organisation profile…" />
      ) : (
        <div style={{alignItems:'start'}}>
          <Card title="Organisation Profile">
            <FormRow><FormGroup label="Company Name" required><input className="form-input" value={orgForm.name} onChange={e=>pof('name',e.target.value)} disabled={!can('settings.edit')} /></FormGroup>
            <FormGroup label="GST Reg No"><input className="form-input" value={orgForm.gstin} onChange={e=>pof('gstin',e.target.value)} disabled={!can('settings.edit')} /></FormGroup></FormRow>
            <FormRow><FormGroup label="Business Reg No"><input className="form-input" value={orgForm.pan} onChange={e=>pof('pan',e.target.value)} disabled={!can('settings.edit')} /></FormGroup>
            <FormGroup label="Atoll/Region Code"><input className="form-input" value={orgForm.state_code} onChange={e=>pof('state_code',e.target.value)} disabled={!can('settings.edit')} /></FormGroup></FormRow>
            <FormGroup label="Registered Address"><textarea className="form-input" value={orgForm.address} onChange={e=>pof('address',e.target.value)} style={{height:72}} disabled={!can('settings.edit')} /></FormGroup>
            <FormRow><FormGroup label="Phone"><input className="form-input" value={orgForm.phone} onChange={e=>pof('phone',e.target.value)} disabled={!can('settings.edit')} /></FormGroup>
            <FormGroup label="Email"><input className="form-input" type="email" value={orgForm.email} onChange={e=>pof('email',e.target.value)} disabled={!can('settings.edit')} /></FormGroup></FormRow>
            <FormGroup label="Website"><input className="form-input" value={orgForm.website} onChange={e=>pof('website',e.target.value)} disabled={!can('settings.edit')} /></FormGroup>
            {can('settings.edit') && (
              <div style={{marginTop:6}}>
                <button className="btn btn-primary btn-sm" onClick={saveOrg} disabled={orgSaving || loading}>
                  {orgSaving ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            )}
          </Card>
          {false && (
          <div style={{display:'flex',flexDirection:'column',gap:16}}>
            <Card title="Branding">
              <div style={{border:'2px dashed var(--border-default)',borderRadius:12,padding:28,textAlign:'center',cursor:'pointer',color:'var(--text-muted)'}} onClick={()=>toast('File picker…')}>
                <div style={{fontSize:28,marginBottom:8}}>🖼</div>
                <div style={{fontSize:13}}>Upload company logo</div>
                <div style={{fontSize:11.5,marginTop:4}}>PNG, JPG · Max 2MB · Used on invoices</div>
              </div>
            </Card>
            <Card title="System Preferences">
              {[
                {label:'Currency', value:'MVR (Maldivian Rufiyaa)'},
                {label:'Date Format', value:'DD/MM/YYYY'},
                {label:'Decimal Places', value:'2'},
                {label:'Time Zone', value:'Indian/Maldives (MVT)'},
                {label:'Language', value:'English'},
              ].map(r=>(
                <div key={r.label} style={{display:'flex',justifyContent:'space-between',padding:'9px 0',borderBottom:'1px solid var(--border-subtle)',fontSize:13}}>
                  <span style={{color:'var(--text-muted)'}}>{r.label}</span>
                  <span style={{fontWeight:500,color:'var(--text-primary)'}}>{r.value}</span>
                </div>
              ))}
            </Card>
          </div>
          )}
        </div>
      ))}

      {/* ── ORGANIZATION PREFERENCES ──────────────────────────────── */}
      {tab === 'orgPreferences' && (loading ? (
        <TableLoadingPanel label="Loading organisation preferences…" />
      ) : (
        <div style={{alignItems:'start'}}>
          <Card title="Organization Preferences">
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit, minmax(min(100%, 280px), 1fr))',gap:'0 12px'}}>
              <FormGroup label="Financial Year"><AutocompleteDropdown value={orgForm.financial_year} onChange={(v) => pof('financial_year', v)} options={FINANCIAL_YEAR_OPTIONS} isSearchFieldRequired={false} disabled={!can('settings.edit')} /></FormGroup>
              <FormGroup label="Amount decimal precision">
                <AutocompleteDropdown
                  value={String(orgForm.amount_decimal_precision ?? 2)}
                  onChange={(v) => pof('amount_decimal_precision', Number(v))}
                  options={DECIMAL_PRECISION_OPTIONS}
                  isSearchFieldRequired={false}
                  disabled={!can('settings.edit')}
                />
                <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                  Decimal places for prices, totals, and payments — display and entry. Default is 2.
                </div>
              </FormGroup>
              <FormGroup label="Quantity decimal precision">
                <AutocompleteDropdown
                  value={String(orgForm.quantity_decimal_precision ?? 2)}
                  onChange={(v) => pof('quantity_decimal_precision', Number(v))}
                  options={DECIMAL_PRECISION_OPTIONS}
                  isSearchFieldRequired={false}
                  disabled={!can('settings.edit')}
                />
                <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                  Decimal places for quantities and stock — display and entry. Default is 2.
                </div>
              </FormGroup>
            </div>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit, minmax(min(100%, 280px), 1fr))',gap:'0 12px'}}>
              <FormGroup label="POS pricing">
                <label style={{display:'flex',alignItems:'center',gap:8,cursor: can('settings.edit') ? 'pointer' : 'default'}}>
                  <input
                    type="checkbox"
                    checked={orgForm.allow_price_editing}
                    onChange={e => pof('allow_price_editing', e.target.checked)}
                    disabled={!can('settings.edit')}
                  />
                  Allow editing item rates in POS
                </label>
                <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                  When on, POS operators can change the rate before completing a sale.
                </div>
              </FormGroup>
              <FormGroup label="Sales orders">
                <label style={{display:'flex',alignItems:'center',gap:8,cursor: can('settings.edit') ? 'pointer' : 'default'}}>
                  <input
                    type="checkbox"
                    checked={orgForm.lock_sales_order_invoice_items}
                    onChange={e => pof('lock_sales_order_invoice_items', e.target.checked)}
                    disabled={!can('settings.edit')}
                  />
                  Lock items when converting a sales order to an invoice
                </label>
                <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                  When on, customer, items, quantities, rates, and discounts copied from the sales order cannot be changed. Lot splits can still be adjusted.
                </div>
              </FormGroup>
              <FormGroup label="Purchase orders">
                <label style={{display:'flex',alignItems:'center',gap:8,cursor: can('settings.edit') ? 'pointer' : 'default'}}>
                  <input
                    type="checkbox"
                    checked={orgForm.lock_purchase_order_bill_items}
                    onChange={e => pof('lock_purchase_order_bill_items', e.target.checked)}
                    disabled={!can('settings.edit')}
                  />
                  Lock items when converting a purchase order to a bill
                </label>
                <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                  When on, vendor, items, quantities, costs, and discounts copied from the purchase order cannot be changed on the bill or goods receipt. Batch details can still be adjusted.
                </div>
              </FormGroup>
            </div>
            {can('settings.edit') && (
              <div style={{marginTop:6}}>
                <button className="btn btn-primary btn-sm" onClick={saveOrg} disabled={orgSaving || loading}>
                  {orgSaving ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            )}
          </Card>
        </div>
      ))}

      {/* ── BRANCHES ──────────────────────────────────────────────── */}
      {tab === 'branches' && (
        <>
          <div style={{display:'flex',justifyContent:'flex-end',marginBottom:14}}>
            {can('settings.edit') && (
              <button className="btn btn-primary btn-sm" onClick={()=>setShowBranch(true)}>+ Add Branch</button>
            )}
          </div>
          <Card bodyPadding={false}>
            <TablePanel
              loading={loading}
              isEmpty={!loading && branches.length === 0}
              emptyIcon="🏪"
              emptyTitle="No branches yet"
              emptyDesc="Add your first branch to get started."
            >
              <table className="data-table">
                <thead>
                  <tr>
                    <SortableHeader label="Branch" sortKey="name" sortBy={branchSortBy} sortOrder={branchSortOrder} onSort={onBranchSort} />
                    <SortableHeader label="Code" sortKey="code" sortBy={branchSortBy} sortOrder={branchSortOrder} onSort={onBranchSort} />

                    <SortableHeader label="Phone" sortKey="phone" sortBy={branchSortBy} sortOrder={branchSortOrder} onSort={onBranchSort} />
                    <th>Address</th>
                    <SortableHeader label="Status" sortKey="active" sortBy={branchSortBy} sortOrder={branchSortOrder} onSort={onBranchSort} />
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {branches.map(b=>(
                    <tr key={b.id}>
                      <td><div style={{fontWeight:500,color:'var(--text-primary)',fontSize:13}}>{b.name}</div></td>
                      <td><span className="mono" style={{fontSize:12,color:'var(--accent)'}}>{b.code}</span></td>
                      <td style={{fontSize:12,color:'var(--text-muted)'}}>{b.phone}</td>
                      <td style={{fontSize:12,color:'var(--text-muted)',maxWidth:180,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{b.address}</td>
                      <td><Chip status={b.active?'active':'inactive'}/></td>
                      <td>
                        <div style={{display:'flex',gap:2}}>
                          {can('settings.edit') && (
                            <button className="btn btn-secondary btn-xs" onClick={() => {
                                setEditBranchForm({
                                  ...b,
                                  child_counters: (b.child_counters || []).map(counter => ({
                                    ...counter,
                                    street1: counter.street1 || counter.address || '',
                                    street2: counter.street2 || '',
                                    street3: counter.street3 || '',
                                    city: counter.city || '',
                                    state_province: counter.state_province || '',
                                    country: counter.country || '',
                                    postal_code: counter.postal_code || '',
                                  })),
                                })
                                setShowEditBranch(true)
                                }}>Edit</button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <PaginationBar
                total={brTotal}
                skip={brSkip}
                limit={brLimit}
                hasMorePage={brHasMorePage}
                onSkipChange={setBrSkip}
                onLimitChange={setBrLimit}
                disabled={loading}
              />
            </TablePanel>
          </Card>
          {(can('stock_pools.view') || can('stock_pools.manage')) && (
            <section style={{ marginTop: 22 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
                <div style={{ opacity: 0.55 }}>
                  <h3 style={{ margin: 0, fontSize: 15 }}>Stock pools</h3>
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--text-muted)' }}>
                    Group active branches so POS can optionally fulfill a sale from pooled inventory. The invoice and tax branch remain unchanged.
                  </div>
                </div>
              </div>
              {can('stock_pools.manage') && (
                <Card style={{ marginBottom: 12 }}>
                  <fieldset disabled style={{ border: 0, margin: 0, padding: 0, minWidth: 0, opacity: 0.45 }}>
                    <div style={{ display: 'flex', alignItems: 'end', gap: 10, flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 220px' }}>
                        <FormGroup label="New pool name">
                          <input
                            className="form-input"
                            value={newStockPoolName}
                            onChange={(event) => setNewStockPoolName(event.target.value)}
                            placeholder="e.g. North region stores"
                            maxLength={120}
                          />
                        </FormGroup>
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, paddingBottom: 8, color: 'var(--text-secondary)' }}>
                        <input
                          type="checkbox"
                          checked={newStockPoolAllowsSales}
                          onChange={(event) => setNewStockPoolAllowsSales(event.target.checked)}
                        />
                        Allow POS cross-branch sales
                      </label>
                      <button className="btn btn-primary btn-sm" onClick={createStockPool}>Create pool</button>
                    </div>
                  </fieldset>
                  <div role="note" style={{ marginTop: 12, padding: '9px 11px', borderRadius: 7, background: 'var(--bg-raised)', color: 'var(--text-secondary)', fontSize: 12 }}>
                    <strong>Stock Pools is currently locked.</strong> Contact support to request access. Once enabled, you can group branches and let POS fulfill sales from shared stock; the selling branch keeps the invoice, prices, and tax.
                  </div>
                </Card>
              )}
              {stockPoolsLoading ? (
                <div style={{ padding: 18, color: 'var(--text-muted)', fontSize: 13 }}>Loading stock pools…</div>
              ) : stockPools.length === 0 ? (
                <Card>
                  <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>No stock pools configured.</div>
                </Card>
              ) : stockPools.map((pool) => {
                const memberIds = new Set((pool.branches || []).map((branch) => branch.id))
                const assignedElsewhere = new Set(stockPools
                  .filter((candidate) => candidate.id !== pool.id)
                  .flatMap((candidate) => (candidate.branches || []).map((branch) => branch.id)))
                const candidates = (storeBranches || []).filter((branch) =>
                  branch.active && !memberIds.has(branch.id) && !assignedElsewhere.has(branch.id))
                return (
                  <Card key={pool.id} style={{ marginBottom: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 240px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <strong style={{ fontSize: 14 }}>{pool.name}</strong>
                          <Chip status={pool.active ? 'active' : 'inactive'} />
                        </div>
                        <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {pool.branches?.length || 0} member branch{pool.branches?.length === 1 ? '' : 'es'}
                        </div>
                      </div>
                      {can('stock_pools.manage') && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 11.5 }}>
                            <input
                              type="checkbox"
                              checked={Boolean(pool.allow_cross_branch_sales)}
                              onChange={(event) => updateStockPool(pool, { allow_cross_branch_sales: event.target.checked })}
                            />
                            Allow cross-branch POS sales
                          </label>
                          <button
                            className="btn btn-secondary btn-xs"
                            onClick={() => updateStockPool(pool, { active: !pool.active })}
                          >{pool.active ? 'Deactivate' : 'Activate'}</button>
                        </div>
                      )}
                    </div>
                    {pool.gstin_mismatch && (
                      <div style={{ marginTop: 12, padding: '8px 10px', borderRadius: 6, background: 'rgba(245, 158, 11, 0.12)', color: 'var(--amber)', fontSize: 11.5 }}>
                        Member branches have different GSTIN values. Cross-branch stock does not change the selling branch tax registration.
                      </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                      {(pool.branches || []).map((branch) => (
                        <span key={branch.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 8px', border: '1px solid var(--border-subtle)', borderRadius: 16, fontSize: 11.5 }}>
                          {branch.name}
                          {!branch.active && <span style={{ color: 'var(--amber)' }}>(inactive)</span>}
                          {can('stock_pools.manage') && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              title={`Remove ${branch.name} from pool`}
                              onClick={() => removeStockPoolBranch(pool, branch)}
                            >×</button>
                          )}
                        </span>
                      ))}
                    </div>
                    {can('stock_pools.manage') && (
                      <div style={{ display: 'flex', gap: 8, maxWidth: 460, marginTop: 14 }}>
                        <select
                          className="form-input"
                          value={stockPoolBranchChoices[pool.id] || ''}
                          onChange={(event) => setStockPoolBranchChoices((current) => ({ ...current, [pool.id]: event.target.value }))}
                        >
                          <option value="">Choose active branch…</option>
                          {candidates.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                        </select>
                        <button
                          className="btn btn-secondary btn-sm"
                          disabled={!stockPoolBranchChoices[pool.id]}
                          onClick={() => addStockPoolBranch(pool)}
                        >Add branch</button>
                      </div>
                    )}
                  </Card>
                )
              })}
            </section>
          )}
          <Modal open={showBranch} onClose={()=>setShowBranch(false)} title="Add Branch" icon="🏪" size="xl"
            footer={<><button className="btn btn-secondary" onClick={()=>setShowBranch(false)}>Cancel</button><button className="btn btn-primary" onClick={saveBranch}>Save Branch</button></>}>
            <div className="branch-modal-layout">
              <section className="branch-modal-details">
                <h4 className="branch-modal-section-title">Branch Details</h4>
                <FormRow>
                  <FormGroup label="Branch Name" required><input className="form-input" value={branchForm.name} onChange={e=>pbf('name',e.target.value)} placeholder="Branch name"/></FormGroup>
                  <FormGroup label="Phone"><input className="form-input" value={branchForm.phone} onChange={e=>pbf('phone',e.target.value)} placeholder="Phone number"/></FormGroup>
                </FormRow>
                <FormGroup label="Email"><input className="form-input" type="email" value={branchForm.email} onChange={e=>pbf('email',e.target.value)} placeholder="Branch email"/></FormGroup>
                {!branchForm.hasChildCounters && renderBranchAddressFields(branchForm, pbf, {
                  street1: 'street1',
                  street2: 'street2',
                  street3: 'street3',
                  city: 'city',
                  state_province: 'stateProvince',
                  country: 'country',
                  postal_code: 'postalCode',
                })}
                {renderChildCounterFields({
                  enabled: branchForm.hasChildCounters,
                  counters: branchForm.childCounters,
                  onToggle: e => setBranchForm(form => ({
                    ...form,
                    hasChildCounters: e.target.checked,
                    childCounters: e.target.checked && !form.childCounters.length ? [{ name:'', phone:'', email:'', street1:'', street2:'', street3:'', city:'', state_province:'', country:'', postal_code:'' }] : form.childCounters,
                  })),
                  onChange: (index, key, value) => setBranchForm(form => ({
                    ...form,
                    childCounters: form.childCounters.map((counter, i) => i === index ? { ...counter, [key]: value } : counter),
                  })),
                  onAdd: () => setBranchForm(form => ({ ...form, childCounters: [...form.childCounters, { name:'', phone:'', email:'', street1:'', street2:'', street3:'', city:'', state_province:'', country:'', postal_code:'' }] })),
                  onRemove: index => setBranchForm(form => ({ ...form, childCounters: form.childCounters.filter((_, i) => i !== index) })),
                })}
              </section>
              <aside className="branch-modal-settings">
                <h4 className="branch-modal-section-title">Branch Settings</h4>
                <FormGroup label="Monthly Sales Target (MVR)">
                  <input
                    className="form-input"
                    type="number"
                    min="0"
                    step="0.01"
                    value={branchForm.monthlySalesTarget}
                    onChange={e => pbf('monthlySalesTarget', e.target.value)}
                    placeholder="0.00"
                  />
                  <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                    Monthly target used to compare branch sales against achievement.
                  </div>
                </FormGroup>
                <FormGroup label="Inventory">
                  <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor:'pointer'}}>
                    <input
                      type="checkbox"
                      checked={Boolean(branchForm.allowOverselling)}
                      onChange={e => pbf('allowOverselling', e.target.checked)}
                    />
                    Allow overselling at this branch (sell below zero stock)
                  </label>
                  <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                    When off, POS, invoices, and sales orders at this branch block sales that exceed available stock.
                  </div>
                  <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor:'pointer',marginTop:12}}>
                    <input
                      type="checkbox"
                      checked={Boolean(branchForm.allowTransferOverselling)}
                      onChange={e => pbf('allowTransferOverselling', e.target.checked)}
                    />
                    Allow transfers beyond available stock at this branch
                  </label>
                  <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                    When enabled, transfers from this branch can be dispatched even when the requested quantity exceeds available stock.
                  </div>
                </FormGroup>
              </aside>
            </div>
          </Modal>
          <Modal open={showEditBranch} onClose={() => setShowEditBranch(false)} title="Edit Branch" size="xl"
              footer={<><button className="btn btn-secondary" onClick={() => setShowEditBranch(false)}>Cancel</button><button className="btn btn-primary" onClick={updateBranch}>Update Branch</button></>}>
              <div className="branch-modal-layout">
                <section className="branch-modal-details">
                  <h4 className="branch-modal-section-title">Branch Details</h4>
                  <FormRow>
                    <FormGroup label="Branch Name" required><input className="form-input" value={editBranchForm.name || ""} onChange={e => pbfEdit('name', e.target.value)} placeholder="Branch name"/></FormGroup>
                    <FormGroup label="Phone"><input className="form-input" value={editBranchForm.phone || ""} onChange={e => pbfEdit('phone', e.target.value)} placeholder="Phone number"/></FormGroup>
                  </FormRow>
                  <FormGroup label="Email"><input className="form-input" type="email" value={editBranchForm.email || ""} onChange={e => pbfEdit('email', e.target.value)} placeholder="Branch email"/></FormGroup>
                  {!editBranchForm.has_child_counters && renderBranchAddressFields(editBranchForm, pbfEdit)}
                  {renderChildCounterFields({
                    enabled: Boolean(editBranchForm.has_child_counters),
                    counters: editBranchForm.child_counters || [],
                    onToggle: e => setEditBranchForm(form => ({
                      ...form,
                      has_child_counters: e.target.checked,
                      child_counters: e.target.checked && !(form.child_counters || []).length
                        ? [{ name:'', phone:'', email:'', street1:'', street2:'', street3:'', city:'', state_province:'', country:'', postal_code:'' }]
                        : (form.child_counters || []),
                    })),
                    onChange: (index, key, value) => setEditBranchForm(form => ({
                      ...form,
                      child_counters: (form.child_counters || []).map((counter, i) => i === index ? { ...counter, [key]: value } : counter),
                    })),
                    onAdd: () => setEditBranchForm(form => ({ ...form, child_counters: [...(form.child_counters || []), { name:'', phone:'', email:'', street1:'', street2:'', street3:'', city:'', state_province:'', country:'', postal_code:'' }] })),
                    onRemove: index => setEditBranchForm(form => ({ ...form, child_counters: (form.child_counters || []).filter((_, i) => i !== index) })),
                  })}
                </section>
                <aside className="branch-modal-settings">
                  <h4 className="branch-modal-section-title">Branch Settings</h4>
                  <FormGroup label="Monthly Sales Target (MVR)">
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.01"
                      value={editBranchForm.monthly_sales_target ?? 0}
                      onChange={e => pbfEdit('monthly_sales_target', e.target.value)}
                      placeholder="0.00"
                      disabled={!can('settings.edit')}
                    />
                    <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                      Monthly target used to compare branch sales against achievement.
                    </div>
                  </FormGroup>
                  <FormGroup label="Inventory">
                    <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor: can('settings.edit') ? 'pointer' : 'default'}}>
                      <input
                        type="checkbox"
                        checked={Boolean(editBranchForm.allow_overselling)}
                        onChange={e => pbfEdit('allow_overselling', e.target.checked)}
                        disabled={!can('settings.edit')}
                      />
                      Allow overselling at this branch (sell below zero stock)
                    </label>
                    <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                      When off, POS, invoices, and sales orders at this branch block sales that exceed available stock.
                    </div>
                    <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor: can('settings.edit') ? 'pointer' : 'default',marginTop:12}}>
                      <input
                        type="checkbox"
                        checked={Boolean(editBranchForm.allow_transfer_overselling)}
                        onChange={e => pbfEdit('allow_transfer_overselling', e.target.checked)}
                        disabled={!can('settings.edit')}
                      />
                      Allow transfers beyond available stock at this branch
                    </label>
                    <div style={{fontSize:12,color:'var(--text-muted)',marginTop:4}}>
                      When enabled, transfers from this branch can be dispatched even when the requested quantity exceeds available stock.
                    </div>
                  </FormGroup>
                </aside>
              </div>
          </Modal>
        </>
      )}

      {/* ── USERS & ROLES ─────────────────────────────────────────── */}
      {tab === 'users' && (
        <>
          {/* Toggle lives in the Card header (replacing the redundant "Users" /
              "Roles & Permissions" title). One Card stays mounted across
              toggle flips — only its body swaps — so keyboard focus on the
              toggle is preserved. Both sub-tabs render a flush data-table
              (no card-body padding) so RowActionsMenu sits in the last column.

              NB: Card's title slot renders React elements as-is (no <h4>
              wrapping) — see components/ui/Card. */}
          <Card
            title={
              <SegmentedToggle
                value={usersTab}
                onChange={handleUsersTabChange}
                options={[
                  { id: 'users', label: 'Users' },
                  { id: 'roles', label: 'Roles' },
                ]}
                ariaLabel="Users or Roles section"
              />
            }
            titleRight={
              usersTab === 'users'
                ? (can('users.create')
                    ? <button className="btn btn-primary btn-sm" onClick={() => setShowUser(true)}>+ Add User</button>
                    : null)
                : (can('users.manage_roles')
                    ? <button className="btn btn-primary btn-sm" onClick={openNewRole}>+ Add Role</button>
                    : null)
            }
            bodyPadding={false}
          >
            {usersTab === 'users' && (
              <TablePanel
                loading={loading}
                isEmpty={!loading && users.length === 0}
                emptyIcon="👥"
                emptyTitle="No users yet"
                emptyDesc="Create a user to grant access to the system."
              >
              <table className="data-table">
                <thead>
                  <tr>
                    <SortableHeader label="User" sortKey="name" sortBy={userSortBy} sortOrder={userSortOrder} onSort={onUserSort} />
                    <SortableHeader label="Role" sortKey="role" sortBy={userSortBy} sortOrder={userSortOrder} onSort={onUserSort} />
                    <SortableHeader label="Branch" sortKey="branch_id" sortBy={userSortBy} sortOrder={userSortOrder} onSort={onUserSort} />
                    <SortableHeader label="Status" sortKey="status" sortBy={userSortBy} sortOrder={userSortOrder} onSort={onUserSort} />
                    <th style={{ width: 48 }} aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {users.map(u=>{
                    const initials = u.name.split(' ').map(n=>n[0]).join('').slice(0,2).toUpperCase()
                    const r = roleForUser(u)
                    const rLabel = r?.label || humanizeLabel(u.role) || NOT_SET
                    const rColor = roleColors[u.role] || roleColors[r?.key] || 'var(--accent)'
                    // Branches column: "All branches" badge when all_branches=true,
                    // otherwise a flat chip list of branch names. All chips look
                    // equal — there's no meaningful "primary branch" concept
                    // for end users (users.branch_id mirrors branch_ids[0] purely
                    // for backwards compat; nothing downstream branches on it).
                    // Falls back to the legacy single branch_id for any pre-
                    // migration record.
                    const assigned = Array.isArray(u.branch_ids) && u.branch_ids.length > 0
                      ? u.branch_ids
                      : (u.branch_id ? [u.branch_id] : [])
                    const branchNames = assigned.map(bid => storeBranches.find(b=>b.id===bid)?.name || bid)
                    return (
                    <tr key={u.id}>
                      <td>
                        <div style={{display:'flex',alignItems:'center',gap:10}}>
                          <Avatar initials={initials} size={30} color={rColor} />
                          <div>
                            <div style={{fontWeight:500,color:'var(--text-primary)',fontSize:13}}>{u.name}</div>
                            <div style={{fontSize:11,color:'var(--text-muted)'}}>{u.email}</div>
                          </div>
                        </div>
                      </td>
                      <td><span style={{fontSize:11.5,padding:'3px 9px',borderRadius:20,fontWeight:600,background:rColor+'18',color:rColor}}>{rLabel}</span></td>
                      <td style={{fontSize:12}}>
                        {u.all_branches ? (
                          <span style={{ padding:'2px 9px', borderRadius:20, fontSize:11, fontWeight:600,
                                          background:'var(--accent)18', color:'var(--accent)' }}>
                            All branches
                          </span>
                        ) : branchNames.length === 0 ? (
                          <span style={{ color:'var(--text-muted)' }}>{NOT_SET}</span>
                        ) : (
                          <TruncatedChipList
                            items={assigned.map((bid, i) => ({ id: bid, label: branchNames[i] }))}
                            maxVisible={5}
                            popoverTitle="Assigned branches"
                          />
                        )}
                      </td>
                      <td><Chip status={u.status || (u.active ? 'active' : 'inactive')} /></td>
                      <td className="text-right">
                        <RowActionsMenu
                          ariaLabel={`Actions for ${u.name}`}
                          actions={[
                            {
                              label: 'Edit',
                              hidden: !can('users.edit'),
                              onClick: () => openEditUser(u),
                            },
                            {
                              label: 'Reset password',
                              hidden: !isSuperAdmin,
                              onClick: () => setPasswordResetConfirmation(u),
                            },
                            {
                              label: u.active ? 'Mark as Inactive' : 'Mark as Active',
                              hidden: !can('users.edit'),
                              onClick: () => toggleUser(u.id),
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  )})}
                </tbody>
              </table>
              <PaginationBar
                total={userTotal}
                skip={userSkip}
                limit={userLimit}
                hasMorePage={userHasMorePage}
                onSkipChange={setUserSkip}
                onLimitChange={setUserLimit}
                disabled={loading}
              />
              </TablePanel>
            )}

            {usersTab === 'roles' && (
              <TablePanel
                loading={loading}
                isEmpty={!loading && roleRows.length === 0}
                emptyIcon="🔐"
                emptyTitle="No roles yet"
                emptyDesc="Restart backend after seeding, or create a custom role."
              >
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Role</th>
                    <th>Description</th>
                    <th>Users</th>
                    <th>Permissions</th>
                    <th style={{ width: 48 }} aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {roleRows.map((r) => {
                    const rColor = roleColors[r.key] || (r.color && `var(--${r.color})`) || 'var(--accent)'
                    const granted = (r.permissions || []).join(', ') || '(none)'
                    return (
                      <tr key={r.id}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span style={{ fontSize: 11.5, padding: '3px 9px', borderRadius: 20, fontWeight: 600, background: rColor + '18', color: rColor }}>{r.label}</span>
                            {r.is_system && <Tag color="gray">system</Tag>}
                          </div>
                        </td>
                        <td style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{r.description || NOT_SET}</td>
                        <td style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                          {r.user_count} user{r.user_count === 1 ? '' : 's'}
                        </td>
                        <td
                          style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'DM Mono, monospace', maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          title={granted}
                        >
                          {granted}
                        </td>
                        <td className="text-right">
                          <RowActionsMenu
                            ariaLabel={`Actions for ${r.label}`}
                            actions={[
                              {
                                label: 'Edit',
                                hidden: !can('users.manage_roles'),
                                onClick: () => openEditRole(r),
                              },
                              {
                                label: 'Delete',
                                danger: true,
                                hidden: !can('users.manage_roles'),
                                disabled: r.is_system || r.user_count > 0,
                                onClick: () => deleteRole(r),
                              },
                            ]}
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <PaginationBar
                total={roleTotal}
                skip={roleSkip}
                limit={roleLimit}
                hasMorePage={roleHasMorePage}
                onSkipChange={setRoleSkip}
                onLimitChange={setRoleLimit}
                disabled={loading}
              />
              </TablePanel>
            )}
          </Card>

          <RoleEditor
            open={showRoleEditor}
            onClose={()=>setShowRoleEditor(false)}
            role={editingRole}
            catalog={permCatalog}
            onSaved={async () => {
              await reloadRoles()
              setRoleListVersion((v) => v + 1)
            }}
          />

          <Modal open={showUser} onClose={()=>setShowUser(false)} title="Add User" icon="👤" size="md"
            footer={<><button className="btn btn-secondary" onClick={()=>setShowUser(false)}>Cancel</button><button className="btn btn-primary" onClick={saveUser}>Create User</button></>}>
            <FormGroup label="Account type" required>
              <div style={{ display:'flex', gap:16 }}>
                <label><input type="radio" checked={userForm.has_email} onChange={()=>puf('has_email', true)} /> User has email</label>
                <label><input type="radio" checked={!userForm.has_email} onChange={()=>setUserForm(f=>({...f, has_email:false, username:f.username || previewUsername(f.name)}))} /> User has no email</label>
              </div>
            </FormGroup>
            <FormRow><FormGroup label="Full Name" required><input className="form-input" value={userForm.name} onChange={e=>setUserName(e.target.value)}/></FormGroup>
            {userForm.has_email && <FormGroup label="Email" required><input className="form-input" type="email" value={userForm.email} onChange={e=>puf('email',e.target.value)}/></FormGroup>}</FormRow>
            {!userForm.has_email && <FormGroup label="Username" required><input className="form-input" value={userForm.username} onChange={e=>setUserForm(f=>({...f, username:e.target.value, username_custom:true}))}/></FormGroup>}
            <FormGroup label="Role" required>
              <AutocompleteDropdown
                value={userForm.role_id}
                onChange={(v) => {
                  puf('role_id', v)
                  const r = roleById(v)
                  const isSuper = !!(r && r.key === 'super_admin')
                  if (isSuper) {
                    puf('branch_ids', [])
                    puf('all_branches', true)
                  } else {
                    puf('all_branches', false)
                  }
                }}
                options={roles.filter((r) => r.active !== false).map((r) => ({
                  id: r.id,
                  label: `${r.label}${r.is_system ? '' : ' (custom)'}`,
                }))}
                prependOptions={[{ id: '', label: '— Select role —' }]}
                isSearchFieldRequired={false}
                placeholder="— Select role —"
              />
            </FormGroup>
            {!userForm.all_branches && (
              <FormGroup label="Branches" required>
                <MultiSelect
                  options={storeBranches.map(b => ({ id: b.id, label: b.name }))}
                  value={userForm.branch_ids}
                  onChange={(ids) => puf('branch_ids', ids)}
                  placeholder="Choose branches…"
                />
              </FormGroup>
            )}
            <AlertBar type="blue" icon="ℹ">
              {userForm.has_email ? 'A temporary password will be emailed to the new user automatically.' : 'A username and temporary password will be generated and shown once after creation.'}
              {' '}They must change it on first login for security.
            </AlertBar>
          </Modal>

          {/* Post-create confirmation. Displays once with the temp password
              and a copy button — admin should grab it now because it's not
              recoverable later (only the bcrypt hash is stored server-side). */}
          <Modal
            open={!!createdUser}
            onClose={()=>credentialsAcknowledged && setCreatedUser(null)}
            title="User created"
            icon="✅"
            size="sm"
            footer={
              <>
                <button className="btn btn-primary" disabled={!credentialsAcknowledged} onClick={()=>setCreatedUser(null)}>Got it</button>
              </>
            }
          >
            {createdUser && (
              <div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 }}>
                  <strong>{createdUser.name}</strong> was created. Save these credentials now; they will not be shown or retrievable again after this screen closes.
                </div>
                <div style={{ display:'grid', gap:8 }}>
                  <div><strong>Username:</strong> {createdUser.username} <button className="btn btn-secondary" onClick={()=>copyCredential(createdUser.username, 'Username')}>Copy</button></div>
                  <div><strong>Temporary password:</strong> {createdUser.password} <button className="btn btn-secondary" onClick={()=>copyCredential(createdUser.password, 'Temporary password')}>Copy</button></div>
                  <button className="btn btn-secondary" onClick={downloadCredentials}>Download as text</button>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 10 }}>
                  The new user will need to sign in with that temporary password and change it on first login.
                </div>
                <label style={{ display:'flex', gap:8, marginTop:14, fontSize:12 }}>
                  <input type="checkbox" checked={credentialsAcknowledged} onChange={(e)=>setCredentialsAcknowledged(e.target.checked)} />
                  I have securely noted these credentials.
                </label>
              </div>
            )}
          </Modal>
          <Modal
            open={!!passwordResetConfirmation}
            onClose={()=>setPasswordResetConfirmation(null)}
            title="Reset password?"
            icon="⚠️"
            size="sm"
            footer={
              <>
                <button
                  className="btn btn-secondary"
                  onClick={()=>setPasswordResetConfirmation(null)}
                >
                  Cancel
                </button>
                <button
                  className="btn btn-danger"
                  onClick={() => {
                    const user = passwordResetConfirmation
                    setPasswordResetConfirmation(null)
                    resetUserPassword(user)
                  }}
                >
                  Reset password
                </button>
              </>
            }
          >
            {passwordResetConfirmation && (
              <AlertBar type="yellow" icon="⚠">
                This will replace <strong>{passwordResetConfirmation.name}</strong>&apos;s current password.
                They will be forced to change the temporary password on their next login.
              </AlertBar>
            )}
          </Modal>
          <Modal
            open={!!resetPasswordUser}
            onClose={()=>resetPasswordAcknowledged && setResetPasswordUser(null)}
            title="Password reset"
            icon="🔐"
            size="sm"
            footer={
              <button
                className="btn btn-primary"
                disabled={!resetPasswordAcknowledged}
                onClick={()=>setResetPasswordUser(null)}
              >
                Done
              </button>
            }
          >
            {resetPasswordUser && (
              <div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 }}>
                  A temporary password was generated for <strong>{resetPasswordUser.name}</strong>.
                  Securely provide these credentials out of band.
                </div>
                <div style={{ display:'grid', gap:8 }}>
                  <div>
                    <strong>Username:</strong> {resetPasswordUser.username}{' '}
                    <button className="btn btn-secondary" onClick={()=>copyCredential(resetPasswordUser.username, 'Username')}>Copy</button>
                  </div>
                  <div>
                    <strong>Temporary password:</strong> {resetPasswordUser.temporaryPassword}{' '}
                    <button className="btn btn-secondary" onClick={()=>copyCredential(resetPasswordUser.temporaryPassword, 'Temporary password')}>Copy</button>
                  </div>
                </div>
                <label style={{ display:'flex', gap:8, marginTop:14, fontSize:12 }}>
                  <input
                    type="checkbox"
                    checked={resetPasswordAcknowledged}
                    onChange={(e)=>setResetPasswordAcknowledged(e.target.checked)}
                  />
                  I have securely provided these credentials to the user.
                </label>
              </div>
            )}
          </Modal>
          <Modal open={showEditUser} onClose={()=>setShowEditUser(false)} title="Edit User" icon="✏️" size="md"
            footer={<><button className="btn btn-secondary" onClick={()=>setShowEditUser(false)}>Cancel</button><button className="btn btn-primary" onClick={saveEditUser}>Update User</button></>}>
            <FormRow><FormGroup label="Full Name" required><input className="form-input" value={editUserForm.name} onChange={e=>peuf('name',e.target.value)}/></FormGroup>
            <FormGroup label="Email"><input className="form-input" type="email" value={editUserForm.email || ''} placeholder={editUserForm.email ? undefined : 'No email'} disabled={true} title="Email cannot be changed after user creation" style={{cursor:'not-allowed',opacity:0.6}}/></FormGroup></FormRow>
            <FormGroup label="Role" required>
              <AutocompleteDropdown
                value={editUserForm.role_id}
                onChange={(v) => {
                  peuf('role_id', v)
                  const r = roleById(v)
                  const isSuper = !!(r && r.key === 'super_admin')
                  if (isSuper) {
                    peuf('branch_ids', [])
                    peuf('all_branches', true)
                  } else {
                    peuf('all_branches', false)
                  }
                }}
                options={roles.filter((r) => r.active !== false).map((r) => ({
                  id: r.id,
                  label: `${r.label}${r.is_system ? '' : ' (custom)'}`,
                }))}
                prependOptions={[{ id: '', label: '— Select role —' }]}
                isSearchFieldRequired={false}
                placeholder="— Select role —"
              />
            </FormGroup>
            {!editUserForm.all_branches && (
              <FormGroup label="Branches" required>
                <MultiSelect
                  options={storeBranches.map(b => ({ id: b.id, label: b.name }))}
                  value={editUserForm.branch_ids}
                  onChange={(ids) => peuf('branch_ids', ids)}
                  placeholder="Choose branches…"
                />
              </FormGroup>
            )}
          </Modal>
        </>
      )}

      {tab === 'tax'       && <TaxConfigTab refreshKey={tabVisit} />}
      {tab === 'numbering' && <NumberingTab refreshKey={tabVisit} />}
      {tab === 'invoice'   && <InvoiceTemplateTab refreshKey={tabVisit} />}
    </div>
  )
}
