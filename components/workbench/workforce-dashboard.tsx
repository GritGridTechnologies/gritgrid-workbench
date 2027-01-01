"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import {
  Activity,
  Check,
  CheckCircle2,
  ChevronRight,
  ClipboardList,
  Command,
  FileBox,
  Gauge,
  Menu,
  Play,
  RefreshCw,
  ShieldCheck,
  ScrollText,
  Users,
  Workflow,
  X,
  XCircle,
  Zap,
} from "lucide-react"
import { useAuth } from "@/lib/auth"
import { AiApiError, aiClient } from "@/lib/ai/client"
import type {
  AgentSummary,
  ArtifactRecord,
  ApprovalRecord,
  CEOTaskResponse,
  EventRecord,
  ProviderRecord,
  RunRecord,
  TaskRecord,
  WorkforceStatus,
} from "@/lib/ai/types"
import { cn } from "@/lib/utils"
import { BusyMutationOnSuccessError, BusyMutationOnSuccessTimeoutError, MutationDispatchSetupError, dispatchBusyMutation, mutationLatchSnapshot, pendingMutationIntent, reconcileAfterRefreshDetailed, reconcileWithEvidenceDetailed, sharedMutationLatch, subscribeMutationLatch, type MutationIntent } from "@/lib/mutation-latch"
import { backendHealthIsOk, canDecideApproval, canMutate, classifyBackendFailure, mergeApprovalLists, workforceStatusIsValid } from "@/lib/workbench-helpers"
import {
  dashboardMetric,
  deriveBackendStatus,
  metricDisplay,
  resourceCopy,
  resourceState,
  routeForView,
  type BackendStatus,
  type WorkbenchView,
} from "@/lib/workbench-ui-state"
import {
  agentAvailability,
  ceoSubmission,
  dependencyState,
  groupWorkflows,
  providerRoutingRows,
  safeArtifactUrl,
  summarizeCeoResult,
  type CeoMode,
} from "@/lib/ceo-centre"

type View = WorkbenchView
const views: { label: View; icon: typeof Gauge }[] = [
  { label: "Dashboard", icon: Gauge },
  { label: "CEO", icon: Command },
  { label: "Agents", icon: Users },
  { label: "Tasks", icon: ClipboardList },
  { label: "Workflows", icon: Workflow },
  { label: "Approvals", icon: ShieldCheck },
  { label: "Artifacts", icon: FileBox },
  { label: "Providers", icon: Zap },
]
const taskStatuses = ["all", "running", "pending", "waiting", "waiting_for_approval", "blocked", "completed", "failed", "cancelled"]

function labelize(value: string) {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase())
}
function formatDate(value?: string | null) {
  if (!value) return "Awaiting timestamp"
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(date)
}
function statusTone(value: string) {
  // Exact-match only: substring matching rendered e.g. "not_completed" as
  // success and left "blocked" neutral. Success is completed/approved/
  // available/online and nothing else (see lib/techie-status.ts).
  const v = value.trim().toLowerCase()
  if (["completed", "approved", "available", "online"].includes(v)) return "statusBadge-success"
  if (["running", "pending", "waiting", "waiting_for_approval", "planned"].includes(v)) return "statusBadge-warning"
  if (["failed", "blocked", "rejected", "cancelled", "unavailable", "offline"].includes(v)) return "statusBadge-danger"
  return ""
}
function StatusBadge({ value }: { value: string }) {
  return <span className={cn("statusBadge", statusTone(value))}><span className="statusBadgeDot" />{labelize(value)}</span>
}
function errorMessage(error: unknown, fallback: string) {
  if (!(error instanceof AiApiError)) return fallback
  if (!error.outcomeUnknown && error.status === 409) return "The backend rejected this state transition."
  if (!error.outcomeUnknown && error.status === 422) return "The backend rejected the request data."
  return classifyBackendFailure(error.status, error.message, error.outcomeUnknown).message
}
function Empty({ title, detail }: { title: string; detail: string }) {
  return <div className="emptyState"><Activity className="size-5" /><strong>{title}</strong><p>{detail}</p></div>
}
export function WorkforceDashboard({ view = "Dashboard" }: { view?: View } = {}) {
  const { user, loading: authLoading, logout, refresh } = useAuth()
  const router = useRouter()
  const loginPath = `/login?next=${encodeURIComponent(routeForView(view).path)}`
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [agents, setAgents] = React.useState<AgentSummary[]>([])
  const [tasks, setTasks] = React.useState<TaskRecord[]>([])
  const [approvals, setApprovals] = React.useState<ApprovalRecord[]>([])
  const [allApprovals, setAllApprovals] = React.useState<ApprovalRecord[]>([])
  const [artifacts, setArtifacts] = React.useState<ArtifactRecord[]>([])
  const [providers, setProviders] = React.useState<ProviderRecord[]>([])
  const [providerRouting, setProviderRouting] = React.useState<Record<string, string | null>>({})
  const [runs, setRuns] = React.useState<RunRecord[]>([])
  const [events, setEvents] = React.useState<EventRecord[]>([])
  const [ceoMode, setCeoMode] = React.useState<CeoMode>("plan")
  const [status, setStatus] = React.useState<WorkforceStatus | null>(null)
  const [taskFilter, setTaskFilter] = React.useState("all")
  const [query, setQuery] = React.useState("")
  const [goal, setGoal] = React.useState("")
  const [ceoResult, setCeoResult] = React.useState<CEOTaskResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [refreshing, setRefreshing] = React.useState(false)
  const [busyId, setBusyId] = React.useState<string | number | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  // Typed per-resource error status (null = loaded, 0 = network) is the
  // single source every view classifies via resourceState/resourceCopy;
  // failures are never reduced to a boolean (issue #8 review P1).
  const [resourceErrorStatuses, setResourceErrorStatuses] = React.useState<Record<string, number | null>>({})
  // True when some (not all) approval lists failed: the loaded lists
  // still render, labelled incomplete, instead of one failed history
  // call discarding pending approvals too (GPT 8277730559 residual).
  const [approvalsPartial, setApprovalsPartial] = React.useState(false)
  const [healthOk, setHealthOk] = React.useState<boolean | null>(null)
  const [profileOpen, setProfileOpen] = React.useState(false)
  const loadInFlight = React.useRef(false)
  // Dispatch latch (gritgrid-workbench #54 residual): synchronous
  // in-flight guard + outcome-unknown hold across CEO/task/approval/
  // resume mutations; cleared only after a successful Refresh
  // reconciliation, never by the background interval.
  // Shared scope with ai-workforce: remounts/sibling instances hold
  // the same latch, so an outcome-unknown hold survives navigation.
  const mutationLatchRef = React.useRef(sharedMutationLatch("workforce-mutations"))
  // Synced immediately on dispatch via dispatchBusyMutation (not only
  // in finally), so cross-controls disable while a mutation is in
  // flight; re-synced on settle and after Refresh reconciliation.
  const [mutationBlocked, setMutationBlocked] = React.useState(
    () => mutationLatchSnapshot(mutationLatchRef.current).blocked,
  )
  const syncMutationBlocked = React.useCallback(() => {
    setMutationBlocked(mutationLatchSnapshot(mutationLatchRef.current).blocked)
  }, [])
  // Cross-surface propagation: subscribe to the shared latch so a
  // dispatch/settle/reconcile on ai-workforce (or a sibling
  // dashboard instance) updates this surface's blocked UI
  // synchronously, without waiting for interaction or refresh.
  // Unsubscribe on unmount; no listener leak.
  React.useEffect(
    () => subscribeMutationLatch(mutationLatchRef.current, (snapshot) => {
      setMutationBlocked(snapshot.blocked)
    }),
    [],
  )
  // Last completely-refreshed persisted records, for operation-
  // specific reconcile evidence lookup after a Refresh.
  const lastTasksRef = React.useRef<TaskRecord[]>([])
  const lastApprovalsRef = React.useRef<ApprovalRecord[]>([])
  const latchOutcomeUnknown = (error: unknown) =>
    !(error instanceof AiApiError) || error.outcomeUnknown

  const loadData = React.useCallback(async (quiet = false) => {
    // Overlapping interval/manual/mutation refreshes raced each other:
    // a slow older load could overwrite newer data and the fan-out
    // multiplied backend load. One load at a time; the next interval
    // tick retries.
    if (loadInFlight.current) return false
    loadInFlight.current = true
    try {
    quiet ? setRefreshing(true) : setLoading(true)
    setError(null)
    const results = await Promise.allSettled([
      aiClient.getHealth(), aiClient.getAgents(), aiClient.getTasks(),
      // Approval history explicitly requests approved/rejected; the
      // pending-default list alone never populates history. Settled
      // individually: one failed list must not discard the others
      // (partial failure), and overlapping ids are deduped with a
      // terminal record winning over a pending copy. Only when every
      // list fails is approvals itself a failed resource.
      Promise.allSettled([
        aiClient.getApprovals("pending"),
        aiClient.getApprovals("approved"),
        aiClient.getApprovals("rejected"),
      ]).then((lists) => {
        const loaded = lists.filter(
          (list): list is PromiseFulfilledResult<ApprovalRecord[]> => list.status === "fulfilled",
        )
        if (loaded.length === 0) {
          const first = lists[0]
          throw first.status === "rejected" ? first.reason : new Error("Approvals could not be loaded")
        }
        return {
          approvals: mergeApprovalLists(loaded.map((list) => list.value)),
          partial: loaded.length < lists.length,
        }
      }),
      aiClient.getArtifacts(), aiClient.getProviders(), aiClient.getWorkforceStatus(), aiClient.getRuns(50), aiClient.getEvents(50),
    ])
    const [healthResult, agentsResult, tasksResult, approvalsResult, artifactsResult, providersResult, statusResult, runsResult, eventsResult] = results
    const errorStatusOf = (result: PromiseSettledResult<unknown>) => result.status === "fulfilled" ? null : result.reason instanceof AiApiError ? result.reason.status : 0
    setResourceErrorStatuses({ agents: errorStatusOf(agentsResult), tasks: errorStatusOf(tasksResult), providers: errorStatusOf(providersResult), approvals: errorStatusOf(approvalsResult), artifacts: errorStatusOf(artifactsResult), runs: errorStatusOf(runsResult), events: errorStatusOf(eventsResult), status: errorStatusOf(statusResult) })
    // A fulfilled health request whose body reports degraded /
    // database not_configured is not healthy (honest status).
    setHealthOk(healthResult.status === "fulfilled" && backendHealthIsOk(healthResult.value))
    if (agentsResult.status === "fulfilled") setAgents(agentsResult.value)
    if (tasksResult.status === "fulfilled") {
      setTasks(tasksResult.value)
      lastTasksRef.current = tasksResult.value
    }
    if (approvalsResult.status === "fulfilled") {
      lastApprovalsRef.current = approvalsResult.value.approvals
      setAllApprovals(approvalsResult.value.approvals)
      setApprovals(approvalsResult.value.approvals.filter((approval) => approval.status === "pending"))
      setApprovalsPartial(approvalsResult.value.partial)
    } else {
      setApprovalsPartial(false)
    }
    if (artifactsResult.status === "fulfilled") setArtifacts(artifactsResult.value)
    if (providersResult.status === "fulfilled") { setProviders(providersResult.value.providers); setProviderRouting(providersResult.value.routing ?? {}) }
    if (runsResult.status === "fulfilled") setRuns(runsResult.value)
    if (eventsResult.status === "fulfilled") setEvents(eventsResult.value)
    if (statusResult.status === "fulfilled" && workforceStatusIsValid(statusResult.value)) {
      setStatus(statusResult.value)
    } else if (statusResult.status === "fulfilled") {
      // Malformed workforce/status body is never shown as online.
      setStatus(null)
      setResourceErrorStatuses((prev) => ({ ...prev, status: 502 }))
    }
    const resourceResults = results.slice(1)
    if (healthResult.status === "fulfilled" && !backendHealthIsOk(healthResult.value)) {
      setError("Backend health is degraded: the health endpoint responded, but its body reports a degraded status or an unconfigured/unavailable database. Protected data may fail until the backend configuration is corrected.")
    } else if (healthResult.status === "rejected") {
      // Classify precisely: auth/config/contract failures are not downtime.
      setError(errorMessage(healthResult.reason, "Backend unavailable. Check the API connection."))
    } else if (resourceResults.every((result) => result.status === "rejected")) {
      const first = resourceResults[0]
      const guestRestricted = resourceResults.every((result) => result.status === "rejected" && result.reason instanceof AiApiError && (result.reason.status === 401 || result.reason.status === 403))
      setError(guestRestricted ? "Workforce data requires sign-in. The backend responded, but protected data is restricted to signed-in users." : first.status === "rejected" ? errorMessage(first.reason, "Backend data could not be loaded.") : "Backend data could not be loaded.")
    } else if (resourceResults.some((result) => result.status === "rejected")
      || (approvalsResult.status === "fulfilled" && approvalsResult.value.partial)) {
      const failures = resourceResults.filter((result) => result.status === "rejected")
      const guestOnly = failures.length > 0 && failures.every((result) => result.status === "rejected" && result.reason instanceof AiApiError && (result.reason.status === 401 || result.reason.status === 403))
      setError(guestOnly
        ? "Some workforce data requires sign-in; the restricted sections are marked sign-in required while the backend health check passed."
        : "Some workforce data could not be loaded; each section below shows its own status while the backend health check passed.")
    }
    setLoading(false)
    setRefreshing(false)
    // Reconciliation-grade success: tasks + approvals (the persisted
    // mutation state) loaded completely, not partially.
    return tasksResult.status === "fulfilled"
      && approvalsResult.status === "fulfilled" && !approvalsResult.value.partial
    } finally {
      loadInFlight.current = false
    }
  }, [])

  function openTask(task: TaskRecord) {
    router.push(`/tasks/${encodeURIComponent(task.task_id)}`)
  }

  React.useEffect(() => {
    void loadData()
    const interval = window.setInterval(() => void loadData(true), 20_000)
    return () => window.clearInterval(interval)
  }, [loadData])

  async function handleActionError(error: unknown, fallback: string) {
    // The mutation already saved; only its success refresh failed
    // or timed out. Never route this through the generic failure
    // copy, which would invite a duplicate resubmit.
    if (error instanceof BusyMutationOnSuccessTimeoutError) {
      setNotice("Your change was saved, but refreshing the latest state is taking longer than expected. Refresh and check the persisted state before repeating this change — do not resubmit it.")
      return
    }
    if (error instanceof BusyMutationOnSuccessError) {
      setNotice("Your change was saved, but refreshing the latest state failed. Refresh and check the persisted state before repeating this change — do not resubmit it.")
      return
    }
    if (error instanceof MutationDispatchSetupError) {
      setNotice("That change was not sent because the interface failed to update. Nothing was submitted; try again.")
      return
    }
    if (error instanceof AiApiError && error.status === 401) {
      await refresh()
      setNotice("Your session has expired. Sign in again to continue.")
      router.push(loginPath)
      return
    }
    setNotice(errorMessage(error, fallback))
  }
  async function mutate(id: string | number, action: () => Promise<unknown>, message: string, decision = false, intent?: MutationIntent) {
    if (!user) { router.push(loginPath); return }
    if (decision && !canDecideApproval(user.role)) { setNotice("Approval decisions are restricted to the owner."); return }
    if (!decision && !canMutate(user.role)) { setNotice("Your role cannot change workforce state."); return }
    try {
      const result = await dispatchBusyMutation({
        latch: mutationLatchRef.current, id,
        ui: { setBusyId, syncMutationBlocked: setMutationBlocked },
        action, isOutcomeUnknown: latchOutcomeUnknown, intent, principalId: user.id,
        onSuccess: async () => { setNotice(message); await loadData(true) },
      })
      if (!result.dispatched) {
        setNotice(result.reason === "outcome-unknown"
          ? "A previous change may already be saved. Refresh and check the persisted state before making another change — do not resubmit blindly."
          : "A change is already being sent. Wait for it to finish before making another.")
        return
      }
    }
    catch (error) { await handleActionError(error, "The backend could not complete that action.") }
  }
  // Refresh reconciliation: when the held operation recorded an
  // identifying intent (approval decision, task execute/cancel),
  // only exact persisted evidence for that operation clears the
  // latch — a generic successful refresh does not. Operations
  // without an identifying intent (CEO create, workflow resume)
  // keep the generic refresh path as an explicit residual.
  async function handleRefresh() {
    const latch = mutationLatchRef.current
    const intent = pendingMutationIntent(latch)
    const result = intent !== null && intent.id !== undefined
      ? await reconcileWithEvidenceDetailed(latch, intent, async () => {
          const refreshed = await loadData(true)
          const record = intent.kind === "approval-decision"
            ? lastApprovalsRef.current.find((approval) => approval.id === intent.id)
            : lastTasksRef.current.find((task) => task.task_id === intent.id)
          return {
            kind: intent.kind,
            id: intent.id,
            status: record?.status,
            observed: record !== undefined,
            refreshed: refreshed === true,
          }
        }, { timeoutMs: 30_000, principalId: user?.id })
      : await reconcileAfterRefreshDetailed(latch, () => loadData(true), { timeoutMs: 30_000, principalId: user?.id })
    syncMutationBlocked()
    if (result.reconciled) return
    if (!result.refreshRan) {
      setNotice("A change is still being sent, so refresh reconciliation was not run. Wait for it to finish, then refresh before making another change.")
    } else if (mutationLatchSnapshot(latch).outcomeUnknown) {
      setNotice(
        result.reason === "principal-mismatch"
          ? "A previous change by a different signed-in user is still unreconciled. That user must sign in and reconcile it before another change — do not resubmit blindly."
          : result.reason === "refresh-timeout"
          ? "Refresh timed out, so the previous change is still unreconciled. Check the persisted state and refresh again before making another change."
          : result.reason === "evidence-mismatch" || result.reason === "evidence-malformed"
            ? "Refresh completed but did not show the exact previous change in the expected state, so it is still unreconciled and controls stay blocked. Check that record's persisted state before making another change — do not resubmit blindly."
            : "Refresh did not fully succeed, so the previous change is still unreconciled. Check the persisted state and refresh again before making another change.",
      )
    }
  }
  async function createTask(event: React.FormEvent) {
    event.preventDefault()
    if (!user) { router.push(loginPath); return }
    if (!canMutate(user.role)) { setNotice("Your role cannot create AI tasks."); return }
    if (busyId === "ceo") return
    const submission = ceoSubmission(ceoMode, goal)
    if (!submission) { setNotice("Enter a goal first (maximum 10,000 characters)."); return }
    try {
      const dispatched = await dispatchBusyMutation({
        latch: mutationLatchRef.current, id: "ceo",
        ui: { setBusyId, syncMutationBlocked: setMutationBlocked },
        action: async () =>
          submission.path === "/agents/ceo/tasks"
            ? await aiClient.createCeoTask(submission.body as { goal: string })
            : await aiClient.runObjective((submission.body as { objective: string }).objective),
        isOutcomeUnknown: latchOutcomeUnknown, principalId: user.id,
        onSuccess: async (result) => {
          setCeoResult(result); setGoal("")
          setNotice(ceoMode === "plan" ? "CEO plan created; tasks are persisted but not executed." : `CEO objective submitted; backend status: ${result.status ?? "not reported"}.`)
          await loadData(true)
        },
      })
      if (!dispatched.dispatched) {
        setNotice(dispatched.reason === "outcome-unknown"
          ? "A previous change may already be saved. Refresh and check the persisted state before submitting another goal — do not resubmit blindly."
          : "A change is already being sent. Wait for it to finish before submitting another goal.")
        return
      }
    }
    catch (error) { await handleActionError(error, "AI task could not be created.") }
  }
  async function resumeWorkflow(workflowId: string) {
    if (!user) { router.push(loginPath); return }
    if (!canMutate(user.role)) { setNotice("Your role cannot resume workflows."); return }
    try {
      const dispatched = await dispatchBusyMutation({
        latch: mutationLatchRef.current, id: `resume:${workflowId}`,
        ui: { setBusyId, syncMutationBlocked: setMutationBlocked },
        action: () => aiClient.resumeWorkflow(workflowId),
        isOutcomeUnknown: latchOutcomeUnknown, principalId: user.id,
        onSuccess: async (value) => { setCeoResult(value); setNotice(`Workflow ${workflowId} resume requested.`); await loadData(true) },
      })
      if (!dispatched.dispatched) {
        setNotice(dispatched.reason === "outcome-unknown"
          ? "A previous change may already be saved. Refresh and check the persisted state before resuming — do not resubmit blindly."
          : "A change is already being sent. Wait for it to finish before resuming.")
        return
      }
    }
    catch (error) { await handleActionError(error, "Workflow could not be resumed.") }
  }
  const filteredTasks = tasks.filter((task) => {
    const text = `${task.task_id} ${task.title} ${task.assigned_agent}`.toLowerCase()
    return (taskFilter === "all" || task.status === taskFilter) && (!query.trim() || text.includes(query.toLowerCase()))
  })
  const title = view === "Dashboard" ? "Workforce overview" : routeForView(view).title
  const failedStatuses = Object.values(resourceErrorStatuses).filter((value): value is number => value !== null)
  const backendStatus = deriveBackendStatus({
    loading,
    healthOk,
    protectedLoaded: Object.values(resourceErrorStatuses).filter((value) => value === null).length,
    protectedFailed: failedStatuses.length,
    guestRestricted: failedStatuses.length > 0 && failedStatuses.every((value) => value === 401 || value === 403),
  })

  const approvalsState = resourceState({ loading, errorStatus: resourceErrorStatuses.approvals ?? null })
  const allFailuresGuest = failedStatuses.length > 0 && failedStatuses.every((value) => value === 401 || value === 403)
  const bannerTitle = allFailuresGuest ? "Sign in to view workforce data." : "Unable to load some workforce data."

  return <main className="workbenchShell">
    <aside className={cn("workbenchSidebar", menuOpen && "workbenchSidebarOpen")}>
      <div className="workbenchBrand"><div className="workbenchLogo">G</div><div><strong>GritGrid</strong><span>WORKBENCH</span></div></div>
      <div className="sidebarKicker">AI WORKFORCE</div>
      <nav className="workforceNav" aria-label="AI Workforce">{views.map(({ label, icon: Icon }) => <Link key={label} href={routeForView(label).path} aria-current={view === label ? "page" : undefined} className={cn("workforceNavItem", view === label && "workforceNavItemActive")} onClick={() => setMenuOpen(false)}><Icon className="size-4" /><span>{routeForView(label).label}</span>{label === "Approvals" && approvalsState === "ready" && approvals.length > 0 && <b>{approvals.length}</b>}</Link>)}</nav>
      <div className="sidebarFoot"><div className="secureLine"><ShieldCheck className="size-3.5" /> Server-side AI gateway</div><div className="userLine"><div className="userAvatar">{user ? user.name.slice(0, 2).toUpperCase() : "--"}</div><div><strong>{user?.name ?? "Guest session"}</strong><small>{user ? `${user.role} access` : "Read-only until sign in"}</small></div></div></div>
    </aside>
    {menuOpen && <button className="workbenchOverlay" aria-label="Close navigation" onClick={() => setMenuOpen(false)} />}
    <section className="workbenchContent"><header className="workbenchTopbar"><button className="mobileMenuButton" aria-label="Open navigation" onClick={() => setMenuOpen(true)}><Menu className="size-5" /></button><div><span className="workbenchEyebrow">AI WORKFORCE / CONTROL</span><h1>{title}</h1></div><div className="topbarActions"><div className={cn("systemStatus", (backendStatus.state === "degraded" || backendStatus.state === "unavailable") && "systemStatusWarn")} role="status" aria-live="polite" title={backendStatus.detail}><span />{backendStatus.label}</div>{authLoading ? <button className="profileButton" disabled aria-label="Checking session">GG</button> : user ? <span className="profileWrap"><button className="profileButton" title="Open account menu" aria-haspopup="menu" aria-expanded={profileOpen} onClick={() => setProfileOpen((open) => !open)}>{user.name.slice(0, 2).toUpperCase()}</button>{profileOpen && <div className="profileMenu" role="menu"><strong>{user.name}</strong><span>{user.email}</span><span className="profileRole">{user.role} access</span><button role="menuitem" onClick={async () => { try { await logout(); setProfileOpen(false); router.replace(loginPath) } catch { setNotice("Unable to sign out. Please try again.") } }}>Sign out</button></div>}</span> : <button className="primaryButton signInButton" onClick={() => router.push(loginPath)}>Sign in</button>}</div></header>
      <div className="workbenchPage"><div className="pageIntro"><div><h2>{title}</h2><p>Observe persisted workforce state and send consequential actions through the backend.</p></div><button className="outlineButton" onClick={() => void handleRefresh()} disabled={refreshing}><RefreshCw className={cn("size-4", refreshing && "spin")} /> Refresh</button></div>
        {notice && <div className="actionNotice" role="status"><CheckCircle2 className="size-4" /><span>{notice}</span><button aria-label="Dismiss message" onClick={() => setNotice(null)}><X className="size-4" /></button></div>}
        {error && <div className="errorBanner" role="alert"><XCircle className="size-4" /><div><strong>{bannerTitle}</strong><span>{error}</span></div></div>}
        {(view === "Dashboard" || view === "CEO") && <Dashboard ceoOnly={view === "CEO"} backendStatus={backendStatus} status={status} statusErrorStatus={resourceErrorStatuses.status ?? null} agents={agents} agentsErrorStatus={resourceErrorStatuses.agents ?? null} tasks={tasks} approvals={approvals} approvalsErrorStatus={resourceErrorStatuses.approvals ?? null} artifacts={artifacts} artifactsErrorStatus={resourceErrorStatuses.artifacts ?? null} providers={providers} providersErrorStatus={resourceErrorStatuses.providers ?? null} loading={loading} onCreate={createTask} goal={goal} setGoal={setGoal} busy={busyId === "ceo" || mutationBlocked} result={ceoResult} mode={ceoMode} setMode={setCeoMode} onResume={(id) => void resumeWorkflow(id)} resumeBusyId={busyId} onNavigate={(nextView) => router.push(routeForView(nextView).path)} canAct={canMutate(user?.role)} signedIn={Boolean(user)} />}
        {(view === "Dashboard" || view === "CEO") && (
          <section className="surfacePanel" aria-label="Techie and live map unavailable">
            <span className="workbenchEyebrow">TECHIE · LIVE WORKFORCE MAP</span>
            <h3>Not available on the deployed backend yet</h3>
            <p>
              The Techie submission and Live Workforce Map panels are gated off:
              the deployed backend contract does not expose the Techie run,
              orchestrator catalog, or workflow-events routes, so this
              dashboard does not submit to or poll endpoints that would only
              return 404. CEO plan/execute, tasks, approvals, artifacts and
              providers above use the live backend contract. These panels
              return only when the backend routes are deployed and verified.
            </p>
          </section>
        )}
        {view === "Agents" && <Agents agents={agents} loading={loading} errorStatus={resourceErrorStatuses.agents ?? null} />}
        {view === "Tasks" && <Tasks tasks={filteredTasks} loading={loading} errorStatus={resourceErrorStatuses.tasks ?? null} filter={taskFilter} setFilter={setTaskFilter} query={query} setQuery={setQuery} canAct={canMutate(user?.role) && !mutationBlocked} onSelect={openTask} onControl={(task, action) => void mutate(task.task_id, action === "execute" ? () => aiClient.executeTask(task.task_id) : () => aiClient.cancelTask(task.task_id), `Task ${action} request sent.`, false, action === "execute" ? { kind: "task-execute", id: task.task_id, expectedStatuses: ["running", "waiting_for_approval", "blocked", "completed", "failed"] } : { kind: "task-cancel", id: task.task_id, expectedStatuses: ["cancelled"] })} busyId={busyId} approvals={allApprovals} />}
        {view === "Workflows" && <Workflows tasks={tasks} runs={runs} events={events} loading={loading} tasksErrorStatus={resourceErrorStatuses.tasks ?? null} runsErrorStatus={resourceErrorStatuses.runs ?? null} eventsErrorStatus={resourceErrorStatuses.events ?? null} canAct={canMutate(user?.role) && !mutationBlocked} busyId={busyId} onResume={(id) => void resumeWorkflow(id)} onSelectTask={openTask} />}
        {view === "Approvals" && <Approvals approvals={approvals} history={allApprovals.filter((a) => a.status !== "pending")} partial={approvalsPartial} loading={loading} errorStatus={resourceErrorStatuses.approvals ?? null} canDecide={canDecideApproval(user?.role) && !mutationBlocked} signedIn={Boolean(user)} onDecision={(approval, decision) => void mutate(approval.id, () => aiClient.decideApproval(approval.id, decision), `Approval ${decision}d.`, true, { kind: "approval-decision", id: approval.id, expectedStatuses: [decision === "approve" ? "approved" : "rejected"] })} busyId={busyId} />}
        {view === "Artifacts" && <Artifacts artifacts={artifacts} loading={loading} errorStatus={resourceErrorStatuses.artifacts ?? null} />}
        {view === "Providers" && <Providers providers={providers} routing={providerRouting} loading={loading} errorStatus={resourceErrorStatuses.providers ?? null} />}
        <footer className="workbenchFooter">GritGrid Technologies · AI Workforce Control Center · <span>Server-side API gateway</span></footer>
      </div>
    </section>
  </main>
}

function Dashboard({ ceoOnly, backendStatus, status, statusErrorStatus, agents, agentsErrorStatus, tasks, approvals, approvalsErrorStatus, artifacts, artifactsErrorStatus, providers, providersErrorStatus, loading, onCreate, goal, setGoal, busy, result, mode, setMode, onResume, resumeBusyId, onNavigate, canAct, signedIn }: { ceoOnly: boolean; backendStatus: BackendStatus; status: WorkforceStatus | null; statusErrorStatus: number | null; agents: AgentSummary[]; agentsErrorStatus: number | null; tasks: TaskRecord[]; approvals: ApprovalRecord[]; approvalsErrorStatus: number | null; artifacts: ArtifactRecord[]; artifactsErrorStatus: number | null; providers: ProviderRecord[]; providersErrorStatus: number | null; loading: boolean; onCreate: (event: React.FormEvent) => void; goal: string; setGoal: (value: string) => void; busy: boolean; result: CEOTaskResponse | null; mode: CeoMode; setMode: (mode: CeoMode) => void; onResume: (workflowId: string) => void; resumeBusyId: string | number | null; onNavigate: (view: View) => void; canAct: boolean; signedIn: boolean }) {
  // B4: dashboard metrics come from canonical GET /workforce/status.
  // Honest counts: a number (including true zero) only when its source
  // loaded; loading shows an ellipsis, unavailable shows an em dash.
  // Same classification as the resource views: a count (true zero
  // included) only when its source loaded; guest/unavailable/failed
  // renders an em dash, loading an ellipsis (metricDisplay/dashboardMetric).
  const value = (metric: number | undefined, fallback?: number, fallbackErrorStatus?: number | null) =>
    dashboardMetric({ loading, metric, statusErrorStatus, fallback, fallbackErrorStatus })
  const staleState = (count: number, errorStatus: number | null) =>
    !loading && count > 0 && errorStatus !== null && errorStatus !== 401 && errorStatus !== 403
      ? "ready" as const
      : resourceState({ loading, errorStatus })
  const agentsState = staleState(agents.length, agentsErrorStatus)
  const providersState = staleState(providers.length, providersErrorStatus)
  const cards = [["Total agents", metricDisplay(agentsState, agents.length), Users], ["Available agents", metricDisplay(agentsState, agents.filter((agent) => agentAvailability(agent) === "available").length), CheckCircle2], ["Running tasks", value(status?.running_tasks), ClipboardList], ["Pending tasks", value(status?.pending_tasks), ClipboardList], ["Pending approvals", value(status?.pending_approvals, approvals.length, approvalsErrorStatus), ShieldCheck], ["Completed tasks", value(status?.completed_tasks), CheckCircle2], ["Failed tasks", value(status?.failed_tasks), XCircle], ["Artifacts", value(status?.artifact_count, artifacts.length, artifactsErrorStatus), FileBox], ["Providers reported", metricDisplay(providersState, providers.length), Zap]] as const
  return <><section className="overviewHero"><div><span className="workbenchEyebrow cyanEyebrow">GRITGRID AI WORKFORCE</span><h3>Human judgment, <em>machine momentum.</em></h3><p>Track the agents, tasks, approvals, and artifacts that the backend is coordinating right now.</p></div><div className="heroSignal"><div className="signalCore"><Activity className="size-6" /></div><span>Backend state</span><small>{backendStatus.label}</small></div></section>{!ceoOnly && <div className="metricGrid">{cards.map(([label, count, Icon]) => <article className="metricCard" key={label}><div className="metricTop"><span>{label}</span><Icon className="size-4" /></div><strong>{count}</strong><small>Reported by backend</small></article>)}</div>}<div className="contentGrid"><section className="surfacePanel commandPanel"><span className="workbenchEyebrow">CEO CONTROL CENTRE</span><h3>Submit a goal to the CEO</h3><p>Describe a goal. The backend decides the plan, agents, dependencies, and approvals.</p><div className="modeToggle" role="group" aria-label="CEO submission mode"><button type="button" className={cn("filterButton", mode === "plan" && "filterButtonActive")} aria-pressed={mode === "plan"} onClick={() => setMode("plan")}>Plan only</button><button type="button" className={cn("filterButton", mode === "execute" && "filterButtonActive")} aria-pressed={mode === "execute"} onClick={() => setMode("execute")}>Plan + execute</button></div><p><small>{mode === "plan" ? "Plan only persists the CEO plan and its tasks; nothing is executed until tasks are run or the workflow is resumed." : "Plan + execute runs eligible tasks immediately; approval-gated tasks still wait for an owner decision."}</small></p><form onSubmit={onCreate}><textarea aria-label="AI task goal" value={goal} maxLength={10000} onChange={(event) => setGoal(event.target.value)} placeholder="Create a campaign proposal for the Hyderabad student market." rows={4} /><button className="primaryButton" disabled={busy || !goal.trim() || !canAct}><Play className="size-4" />{busy ? "Submitting goal" : mode === "plan" ? "Create CEO plan" : "Run CEO objective"}</button>{!canAct && <small>{signedIn ? "Your role cannot submit CEO goals." : "Sign in to submit a CEO goal."}</small>}</form>{result && <CeoResultPanel result={result} canAct={canAct} busyId={resumeBusyId} onResume={onResume} />}</section><section className="surfacePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">CONTROL SURFACES</span><h3>Open a view</h3></div></div><div className="quickActions">{(["Agents", "Tasks", "Workflows", "Approvals", "Artifacts", "Providers"] as View[]).map((item) => <button key={item} onClick={() => onNavigate(item)}><ChevronRight className="size-4" /><span><strong>{item}</strong><small>Inspect current backend data</small></span></button>)}</div></section></div></>
}

function Agents({ agents, loading, errorStatus }: { agents: AgentSummary[]; loading: boolean; errorStatus: number | null }) { const copy = resourceCopy({ loading, errorStatus, count: agents.length, noun: "agents", emptyTitle: "No agents are currently registered.", emptyDetail: "The backend returned an empty agent catalog." }); return <section className="agentGrid">{copy.state === "loading" ? <div className="loadingBox">Loading agent registry...</div> : copy.state !== "ready" ? <Empty title={copy.title} detail={copy.detail} /> : agents.length ? agents.map((agent) => { const availability = agentAvailability(agent); return <article className="agentCard" key={agent.id}><div className="agentCardTop"><span className="agentMark">{(agent.display_name ?? agent.name).slice(0, 2).toUpperCase()}</span><StatusBadge value={availability} /></div><strong>{agent.display_name ?? labelize(agent.name)}</strong><small>{agent.description ?? agent.role ?? "Registered workforce agent"}</small><div className="tagList">{agent.capabilities?.length ? agent.capabilities.map((item, index) => <span key={`${item}-${index}`}>{labelize(item)}</span>) : <span>Capabilities unavailable</span>}</div>{agent.permissions?.length ? <p><small>Permissions: {agent.permissions.map(labelize).join(", ")}</small></p> : null}{agent.required_model_capabilities?.length ? <p><small>Requires model: {agent.required_model_capabilities.map(labelize).join(", ")}</small></p> : null}</article> }) : <Empty title={copy.title} detail={copy.detail} />}</section> }

function Tasks({ tasks, loading, errorStatus, filter, setFilter, query, setQuery, onSelect, onControl, busyId, approvals, canAct }: { tasks: TaskRecord[]; loading: boolean; errorStatus: number | null; filter: string; setFilter: (value: string) => void; query: string; setQuery: (value: string) => void; onSelect: (task: TaskRecord) => void; onControl: (task: TaskRecord, action: "execute" | "cancel") => void; busyId: string | number | null; approvals: ApprovalRecord[]; canAct: boolean }) { const copy = resourceCopy({ loading, errorStatus, count: tasks.length, noun: "tasks", emptyTitle: "No AI tasks yet.", emptyDetail: "Create an AI task from the Dashboard to start a backend workflow." }); const heading = copy.state === "ready" ? (tasks.length ? `${tasks.length} loaded tasks` : query.trim() || filter !== "all" ? "No tasks match the current filter." : "No AI tasks yet.") : copy.heading; return <section className="surfacePanel tablePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">TASK MONITOR</span><h3>{heading}</h3></div></div><div className="filterRow"><input className="taskSearch" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search task, ID, or agent" aria-label="Search tasks" />{taskStatuses.map((value) => <button key={value} className={cn("filterButton", filter === value && "filterButtonActive")} onClick={() => setFilter(value)}>{labelize(value)}</button>)}</div>{copy.state === "loading" ? <div className="loadingBox">Loading tasks...</div> : copy.state !== "ready" ? <Empty title={copy.title} detail={copy.detail} /> : tasks.length ? <div className="dataTableWrap"><table className="dataTable"><thead><tr><th>Task</th><th>Agent</th><th>Status</th><th>Workflow</th><th>Dependencies</th><th>Approval</th><th>Updated</th><th /></tr></thead><tbody>{tasks.map((task) => { const taskApprovals = approvals.filter((approval) => approval.task_id === task.id); const approval = taskApprovals[0]; return <tr key={task.id}><td><button className="tableLink" onClick={() => onSelect(task)}><strong>{task.task_id}</strong><span>{task.title}</span></button></td><td>{labelize(task.assigned_agent)}</td><td><StatusBadge value={task.status || "unknown"} /></td><td>{task.workflow_id ?? "—"}</td><td>{task.depends_on?.length ? <>{task.depends_on.join(", ")} <StatusBadge value={dependencyState(task, tasks)} /></> : "None"}</td><td>{approval ? <StatusBadge value={approval.status} /> : task.status === "waiting_for_approval" ? <StatusBadge value="pending" /> : "Not required"}</td><td>{formatDate(task.completed_at ?? task.started_at ?? task.created_at)}</td><td><div className="tableActions"><button className="iconButton" aria-label={`View task ${task.task_id}`} title="Open task details" onClick={() => onSelect(task)}><ChevronRight className="size-4" /></button>{task.status === "pending" && <button className="iconButton" aria-label={`Execute task ${task.task_id}`} title="Execute task" disabled={busyId === task.task_id || !canAct} onClick={() => onControl(task, "execute")}><Play className="size-4" /></button>}{["pending", "blocked"].includes(task.status) && <button className="iconButton" aria-label={`Cancel task ${task.task_id}`} title="Cancel task" disabled={busyId === task.task_id || !canAct} onClick={() => onControl(task, "cancel")}><X className="size-4" /></button>}</div></td></tr> })}</tbody></table></div> : <Empty title={copy.title} detail={copy.detail} />}</section> }

export function TaskDetail({ task, loading, error, onClose }: { task: TaskRecord; loading?: boolean; error?: string | null; onClose: () => void }) { const approval = task.approvals?.[0]; return <aside className="taskDetail surfacePanel"><button className="closeDetail" onClick={onClose} aria-label="Back to tasks"><X /></button><span className="workbenchEyebrow">TASK DETAIL</span><h3>{task.title}</h3><StatusBadge value={task.status || "unknown"} /><dl className="detailList"><div><dt>Task ID</dt><dd>{task.task_id}</dd></div><div><dt>Agent</dt><dd>{labelize(task.assigned_agent)}</dd></div><div><dt>Priority</dt><dd>{labelize(task.priority)}</dd></div><div><dt>Created</dt><dd>{formatDate(task.created_at)}</dd></div><div><dt>Updated</dt><dd>{formatDate(task.completed_at ?? task.started_at ?? task.created_at)}</dd></div><div><dt>Approval</dt><dd>{approval ? labelize(approval.status) : "Not required"}</dd></div><div><dt>Dependencies</dt><dd>{task.depends_on?.length ? task.depends_on.join(" → ") : "None reported"}</dd></div><div><dt>Artifacts</dt><dd>{task.artifacts?.length ?? 0}</dd></div></dl><section className="detailSection"><h4>Description</h4><p>{task.description || "No description provided."}</p></section><section className="detailSection"><h4>Input</h4>{Object.keys(task.input_data ?? {}).length ? <pre className="jsonBlock">{JSON.stringify(task.input_data, null, 2)}</pre> : <p>No input data provided.</p>}</section>{loading && <div className="loadingBox">Loading full task details...</div>}{error && <div className="detailError">{error}</div>}{task.error && <div className="detailError">{task.error}</div>}{task.artifacts?.length ? <div className="detailArtifacts">{task.artifacts.map((artifact) => <span key={artifact.artifact_id}>{artifact.artifact_type}</span>)}</div> : <section className="detailSection"><h4>Artifacts</h4><p>No artifacts reported.</p></section>}{task.output_data ? <section className="detailSection"><h4>Output</h4><pre className="jsonBlock">{JSON.stringify(task.output_data, null, 2)}</pre></section> : <section className="detailSection"><h4>Output</h4><p>No output reported.</p></section>}</aside> }

function Approvals({ approvals, history, partial, loading, errorStatus, canDecide, signedIn, onDecision, busyId }: { approvals: ApprovalRecord[]; history: ApprovalRecord[]; partial: boolean; loading: boolean; errorStatus: number | null; canDecide: boolean; signedIn: boolean; onDecision: (approval: ApprovalRecord, decision: "approve" | "reject") => void; busyId: string | number | null }) { const copy = resourceCopy({ loading, errorStatus, count: approvals.length, noun: "approvals", emptyTitle: "No approvals require your attention.", emptyDetail: "The backend has no pending approval decisions.", readyBadge: `${approvals.length} pending` }); return <section className="surfacePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">HUMAN GATE</span><h3>Approval center</h3></div><StatusBadge value={copy.badge} /></div>{!canDecide && <p>{signedIn ? "Approval decisions are restricted to the owner." : "Sign in as the owner to decide approvals."}</p>}{partial && <p role="alert">Some approval lists could not be loaded, so this view may be incomplete. Showing the lists that loaded; retry shortly.</p>}{copy.state === "loading" ? <div className="loadingBox">Loading approvals...</div> : copy.state !== "ready" ? <Empty title={copy.title} detail={copy.detail} /> : approvals.length ? <div className="approvalList">{approvals.map((approval) => <article className="approvalItem" key={approval.id}><div className="approvalIcon"><ShieldCheck className="size-5" /></div><div className="approvalBody"><div className="approvalTop"><strong>{labelize(approval.action)}</strong><span>#{approval.id}</span></div><p>{approval.description}</p><small>Task {approval.task_id ?? "not reported"} · Requested by {approval.requested_by || "not reported"} · {formatDate(approval.created_at)}</small></div><div className="approvalActions"><button className="approveButton" disabled={busyId === approval.id || !canDecide} onClick={() => onDecision(approval, "approve")}><Check className="size-4" />Approve</button><button className="rejectButton" disabled={busyId === approval.id || !canDecide} onClick={() => onDecision(approval, "reject")}><X className="size-4" />Reject</button></div></article>)}</div> : <Empty title={copy.title} detail={copy.detail} />}{history.length > 0 && <><div className="panelHeader"><div><span className="workbenchEyebrow">DECISION HISTORY</span><h3>Recent decisions</h3></div></div><div className="approvalList">{history.slice(0, 20).map((approval) => <article className="approvalItem" key={approval.id}><div className="approvalBody"><div className="approvalTop"><strong>{labelize(approval.action)}</strong><span>#{approval.id}</span></div><p>{approval.description}</p><small>Requested by {approval.requested_by || "not reported"}{approval.approved_by ? ` · Decided by ${approval.approved_by}` : ""} · {formatDate(approval.resolved_at ?? approval.created_at)}</small></div><StatusBadge value={approval.status} /></article>)}</div></>}</section> }

function Artifacts({ artifacts, loading, errorStatus }: { artifacts: ArtifactRecord[]; loading: boolean; errorStatus: number | null }) {
  const copy = resourceCopy({ loading, errorStatus, count: artifacts.length, noun: "artifacts", emptyTitle: "No artifacts have been created yet.", emptyDetail: "Artifacts will appear when backend tasks produce them." })
  const [selected, setSelected] = React.useState<ArtifactRecord | null>(null)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  async function openDetail(artifact: ArtifactRecord) {
    setSelected(artifact); setDetailError(null); setDetailLoading(true)
    try { setSelected(await aiClient.getArtifact(artifact.artifact_id)) }
    catch (requestError) { setDetailError(errorMessage(requestError, "Artifact detail could not be loaded; showing the list record.")) }
    finally { setDetailLoading(false) }
  }
  const selectedUrl = selected ? safeArtifactUrl(selected.location) : null
  return <><section className="artifactGrid">{copy.state === "loading" ? <div className="loadingBox">Loading artifacts...</div> : copy.state !== "ready" ? <Empty title={copy.title} detail={copy.detail} /> : artifacts.length ? artifacts.map((artifact) => { const url = safeArtifactUrl(artifact.location); return <article className="surfacePanel artifactCard" key={artifact.artifact_id}><div className="artifactTop"><FileBox className="size-5" /><StatusBadge value={artifact.status ?? "reported"} /></div><strong>{labelize(artifact.artifact_type)}</strong><small>Artifact {artifact.artifact_id} · Task {artifact.task_id ?? "not reported"}</small><p>{artifact.provider ?? "Provider not reported"}</p>{url && /image/i.test(artifact.artifact_type) ? <img src={url} alt={`Artifact ${artifact.artifact_id}`} referrerPolicy="no-referrer" loading="lazy" /> : <code>{artifact.location ?? "Location unavailable"}</code>}<button className="outlineButton" onClick={() => void openDetail(artifact)}>View detail</button></article> }) : <Empty title={copy.title} detail={copy.detail} />}</section>
  {selected && <section className="surfacePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">ARTIFACT DETAIL</span><h3>{labelize(selected.artifact_type)}</h3></div><button className="outlineButton" onClick={() => setSelected(null)}>Close</button></div>
  {detailLoading && <div className="loadingBox">Loading artifact detail...</div>}
  {detailError && <div className="detailError">{detailError}</div>}
  <dl className="detailList"><div><dt>Artifact ID</dt><dd>{selected.artifact_id}</dd></div><div><dt>Status</dt><dd>{selected.status ?? "Not reported"}</dd></div><div><dt>Task</dt><dd>{selected.task_id ?? "Not reported"}</dd></div><div><dt>Provider</dt><dd>{selected.provider ?? "Not reported"}</dd></div><div><dt>Created</dt><dd>{formatDate(selected.created_at)}</dd></div><div><dt>Location</dt><dd>{selectedUrl ? <a href={selectedUrl} target="_blank" rel="noreferrer">{selected.location}</a> : selected.location ?? "Location unavailable"}</dd></div></dl>
  <section className="detailSection"><h4>Metadata</h4>{selected.metadata && Object.keys(selected.metadata).length ? <pre className="jsonBlock">{JSON.stringify(selected.metadata, null, 2)}</pre> : <p>No metadata reported.</p>}</section></section>}</>
}

function Providers({ providers, routing, loading, errorStatus }: { providers: ProviderRecord[]; routing: Record<string, string | null>; loading: boolean; errorStatus: number | null }) { const copy = resourceCopy({ loading, errorStatus, count: providers.length, noun: "providers", emptyTitle: "No provider data returned.", emptyDetail: "The backend returned no provider records." }); return <section className="providerGrid">{copy.state === "loading" ? <div className="loadingBox">Loading providers...</div> : copy.state !== "ready" ? <Empty title={copy.title} detail={copy.detail} /> : providers.length ? providers.map((provider) => <article className="surfacePanel providerCard" key={provider.provider}><div className="artifactTop"><strong>{provider.provider}</strong><StatusBadge value={provider.status ?? "unknown"} /></div><small>Provider status reported by backend</small><div className="tagList">{provider.capabilities?.length ? provider.capabilities.map((item) => <span key={item}>{labelize(item)}</span>) : <span>Capabilities not reported</span>}</div>{provider.error ? <p><small>Reported error: {provider.error}</small></p> : null}</article>) : <Empty title={copy.title} detail={copy.detail} />}{copy.state === "ready" && providerRoutingRows(routing).length > 0 && <section className="surfacePanel tablePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">CAPABILITY ROUTING</span><h3>Provider routing reported by backend</h3></div></div><div className="dataTableWrap"><table className="dataTable"><thead><tr><th>Capability</th><th>Routed provider</th></tr></thead><tbody>{providerRoutingRows(routing).map((row) => <tr key={row.capability}><td>{labelize(row.capability)}</td><td>{row.provider ?? "Not routed"}</td></tr>)}</tbody></table></div></section>}</section> }

function CeoResultPanel({ result, canAct, busyId, onResume }: { result: CEOTaskResponse; canAct: boolean; busyId: string | number | null; onResume: (workflowId: string) => void }) {
  const summary = summarizeCeoResult(result)
  return <section className="detailSection" aria-label="CEO workflow result">
    <div className="panelHeader"><div><span className="workbenchEyebrow">WORKFLOW RESULT</span><h3>{summary.workflowId ?? "Workflow not reported"}</h3></div>{summary.status && <StatusBadge value={summary.status} />}</div>
    {summary.goal && <p><strong>Goal:</strong> {summary.goal}</p>}
    {summary.summary && <p>{summary.summary}</p>}
    {summary.missingInformation.length > 0 && <div className="detailError">Missing information reported by the CEO: {summary.missingInformation.join("; ")}</div>}
    {Object.keys(summary.counts).length > 0 && <div className="tagList">{Object.entries(summary.counts).map(([status, count]) => <span key={status}>{labelize(status)}: {count}</span>)}</div>}
    {summary.tasks.length > 0 ? <div className="dataTableWrap"><table className="dataTable"><thead><tr><th>Task</th><th>Agent</th><th>Status</th><th>Dependencies</th></tr></thead><tbody>{summary.tasks.map((task) => <tr key={task.taskId}><td><strong>{task.taskId}</strong>{task.title ? <span> {task.title}</span> : null}{task.error ? <div className="detailError">{task.error}</div> : null}</td><td>{task.agent ? labelize(task.agent) : "Not reported"}</td><td><StatusBadge value={task.status} /></td><td>{task.dependsOn.length ? task.dependsOn.join(", ") : "None"}</td></tr>)}</tbody></table></div> : <p>No tasks were reported in this result.</p>}
    {summary.failures.length > 0 && <div className="detailError">Failures: {summary.failures.map((f) => `${f.taskId}${f.error ? ` (${f.error})` : ""}`).join("; ")}</div>}
    {summary.workflowId && <button className="outlineButton" disabled={!canAct || busyId === `resume:${summary.workflowId}`} onClick={() => onResume(summary.workflowId as string)}><Play className="size-4" />{busyId === `resume:${summary.workflowId}` ? "Resuming" : "Resume workflow"}</button>}
    {!canAct && summary.workflowId ? <small> Sign in with a manager or owner role to resume this workflow.</small> : null}
  </section>
}

function Workflows({ tasks, runs, events, loading, tasksErrorStatus, runsErrorStatus, eventsErrorStatus, canAct, busyId, onResume, onSelectTask }: { tasks: TaskRecord[]; runs: RunRecord[]; events: EventRecord[]; loading: boolean; tasksErrorStatus: number | null; runsErrorStatus: number | null; eventsErrorStatus: number | null; canAct: boolean; busyId: string | number | null; onResume: (workflowId: string) => void; onSelectTask: (task: TaskRecord) => void }) {
  const groups = groupWorkflows(tasks)
  const workflowsCopy = resourceCopy({ loading, errorStatus: tasksErrorStatus, count: groups.length, noun: "workflows", emptyTitle: "No workflows yet.", emptyDetail: "Submit a goal to the CEO from the Dashboard to create a workflow." })
  const runsCopy = resourceCopy({ loading, errorStatus: runsErrorStatus, count: runs.length, noun: "runs", emptyTitle: "No agent runs reported.", emptyDetail: "Runs will appear when backend tasks execute." })
  const eventsCopy = resourceCopy({ loading, errorStatus: eventsErrorStatus, count: events.length, noun: "events", emptyTitle: "No events reported.", emptyDetail: "Workflow and workforce events will appear here." })
  return <>
    <section className="surfacePanel tablePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">WORKFLOWS</span><h3>{workflowsCopy.state === "ready" && groups.length ? `${groups.length} workflows in loaded tasks` : workflowsCopy.heading}</h3></div></div>
    <p><small>Grouped from the backend task list by workflow ID; the status shown is derived from loaded task statuses, not a separate backend field.</small></p>
    {workflowsCopy.state === "loading" ? <div className="loadingBox">Loading workflows...</div> : workflowsCopy.state !== "ready" ? <Empty title={workflowsCopy.title} detail={workflowsCopy.detail} /> : groups.length ? groups.map((group) => <article key={group.workflowId} className="detailSection"><div className="panelHeader"><div><strong>{group.workflowId}</strong> <StatusBadge value={group.derivedStatus} /></div><button className="outlineButton" disabled={!canAct || busyId === `resume:${group.workflowId}`} onClick={() => onResume(group.workflowId)}><Play className="size-4" />{busyId === `resume:${group.workflowId}` ? "Resuming" : "Resume"}</button></div>
      <div className="tagList">{Object.entries(group.counts).map(([status, count]) => <span key={status}>{labelize(status)}: {count}</span>)}</div>
      <div className="dataTableWrap"><table className="dataTable"><thead><tr><th>Task</th><th>Agent</th><th>Status</th><th>Dependencies</th></tr></thead><tbody>{group.tasks.map((task) => <tr key={task.id}><td><button className="tableLink" onClick={() => onSelectTask(task)}><strong>{task.task_id}</strong><span>{task.title}</span></button>{task.error ? <div className="detailError">{task.error}</div> : null}</td><td>{labelize(task.assigned_agent)}</td><td><StatusBadge value={task.status || "unknown"} /></td><td>{task.depends_on?.length ? <>{task.depends_on.join(", ")} <StatusBadge value={dependencyState(task, tasks)} /></> : "None"}</td></tr>)}</tbody></table></div></article>) : <Empty title={workflowsCopy.title} detail={workflowsCopy.detail} />}</section>
    <div className="contentGrid">
      <section className="surfacePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">AGENT RUNS</span><h3>Recent runs</h3></div><ScrollText className="size-4" /></div>
      {runsCopy.state === "loading" ? <div className="loadingBox">Loading runs...</div> : runsCopy.state !== "ready" ? <Empty title={runsCopy.title} detail={runsCopy.detail} /> : runs.length ? <div className="approvalList">{runs.slice(0, 20).map((run) => <article className="approvalItem" key={run.id}><div className="approvalBody"><div className="approvalTop"><strong>{labelize(run.agent_name)}</strong><span>#{run.id}</span></div><small>{run.model ?? "Model not reported"} · Task {run.task_id ?? "not reported"} · {formatDate(run.completed_at ?? run.started_at)}</small>{run.error ? <div className="detailError">{run.error}</div> : null}</div><StatusBadge value={run.status || "unknown"} /></article>)}</div> : <Empty title={runsCopy.title} detail={runsCopy.detail} />}</section>
      <section className="surfacePanel"><div className="panelHeader"><div><span className="workbenchEyebrow">EVENTS</span><h3>Recent events</h3></div><Activity className="size-4" /></div>
      {eventsCopy.state === "loading" ? <div className="loadingBox">Loading events...</div> : eventsCopy.state !== "ready" ? <Empty title={eventsCopy.title} detail={eventsCopy.detail} /> : events.length ? <div className="approvalList">{events.slice(0, 20).map((event) => <article className="approvalItem" key={event.id}><div className="approvalBody"><div className="approvalTop"><strong>{labelize(event.event_type)}</strong><span>#{event.id}</span></div><small>{event.source_agent ? labelize(event.source_agent) : "Source not reported"}{event.target_agent ? ` → ${labelize(event.target_agent)}` : ""} · {formatDate(event.created_at)}</small></div></article>)}</div> : <Empty title={eventsCopy.title} detail={eventsCopy.detail} />}</section>
    </div>
  </>
}
