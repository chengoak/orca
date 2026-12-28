// @vitest-environment happy-dom

/**
 * Perf contract guarding pull request sidebar details revisit caching and scale:
 * returning to a cached PR keeps total details reads at 1 across 10 and 100
 * leave/return cycles with 0 skeletons, coalesces overlapping mounts, revalidates
 * when PR updatedAt/headSha moves, fences Retry/body-save/Refresh, retries
 * failures once on revisit without looping, and caps the module cache at 50.
 */

import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { workItemDetailsCache } from '@/components/github-item-dialog/load-item-details/work-item-details-cache'
import { hostedReviewPropertiesCache } from '@/runtime/source-control/reviews/hosted-review-properties-client'
import { ConfirmationDialogContext } from '@/lib/confirmation/confirmation-dialog-context'
import { useAppStore } from '@/store/index'
import { getGitHubPRCacheKey } from '#shared/github/cache/github-cache-key'
import type { PRInfo } from '#shared/github/pull-requests/pull-request-types'
import type { GitHubWorkItemDetails } from '#shared/github/work-items/work-item-types'
import type { Repo } from '#shared/repository/repo-types'
import type { Worktree } from '#shared/worktree/types'
import { useChecksPanelGroups } from '../ChecksPanel'
import type { ChecksPanelGroups } from '../panel/panel-groups'
import { derivePullRequestSidebarDetailsState } from './pull-request-sidebar-detail-state'
import { usePullRequestSidebarDetails } from './use-pull-request-sidebar-details'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const REPO: Repo = {
  id: 'repo-details-revisit-1',
  path: '/workspace/acme/app',
  displayName: 'app',
  badgeColor: '#000',
  addedAt: 0,
  executionHostId: 'local'
}
const PR_REPO = { host: 'github.com', owner: 'acme', repo: 'app' }
const ALWAYS_CONFIRM = async () => true

function makeWorktree(id: string, branch: string, head = 'head-1'): Worktree {
  return {
    id,
    repoId: REPO.id,
    path: `${REPO.path}/${id}`,
    head,
    branch: `refs/heads/${branch}`,
    isBare: false,
    isMainWorktree: false,
    displayName: id,
    comment: '',
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    hostId: 'local',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null
  }
}

function makePR(number: number, overrides: Partial<PRInfo> = {}): PRInfo {
  return {
    number,
    title: `PR #${number}`,
    state: 'open',
    url: `https://github.com/acme/app/pull/${number}`,
    checksStatus: 'success',
    updatedAt: '2026-12-16T10:00:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    headSha: `sha-${number}-v1`,
    prRepo: PR_REPO,
    ...overrides
  }
}

function makeDetails(pr: PRInfo, body = 'PR description body'): GitHubWorkItemDetails {
  return {
    body,
    comments: [],
    timelineItems: [],
    headSha: pr.headSha,
    item: {
      id: `acme/app#${pr.number}`,
      type: 'pr',
      number: pr.number,
      title: pr.title,
      state: pr.state === 'draft' ? 'open' : pr.state,
      url: pr.url,
      author: 'alex',
      updatedAt: pr.updatedAt ?? '2026-12-16T10:00:00Z',
      createdAt: '2026-12-16T09:00:00Z',
      headSha: pr.headSha,
      changedFiles: 3,
      additions: 40,
      deletions: 12,
      labels: ['bug']
    }
  }
}

function setupDetailsHarness(options?: {
  detailsDelay?: (args: {
    number: number
    wakeWslDistro?: boolean
  }) => Promise<GitHubWorkItemDetails | null>
}) {
  const counts = { workItemDetails: 0 }
  const wakeFlags: (boolean | undefined)[] = []
  const statusPayload = {
    entries: [],
    branch: 'feature-42',
    head: 'head-1',
    upstreamStatus: { hasUpstream: true, ahead: 0, behind: 0 }
  }
  const ghApi = {
    prForBranch: vi.fn(async () => makePR(42)),
    enqueuePRRefresh: vi.fn(async () => ({ kind: 'queued' as const })),
    prChecks: vi.fn(async () => []),
    prComments: vi.fn(async () => []),
    workItemDetails: vi.fn(async (args: { number: number; wakeWslDistro?: boolean }) => {
      counts.workItemDetails += 1
      wakeFlags.push(args.wakeWslDistro)
      return options?.detailsDelay ? options.detailsDelay(args) : makeDetails(makePR(args.number))
    }),
    onWorkItemMutated: vi.fn(() => () => {})
  }
  const gitApi = {
    status: vi.fn(async () => statusPayload),
    getUpstreamStatus: vi.fn(async () => statusPayload.upstreamStatus)
  }
  const hostedReviewApi = {
    getCreationEligibility: vi.fn(async () => ({
      provider: 'github' as const,
      review: { number: 42, url: 'https://github.com/acme/app/pull/42' },
      canCreate: false,
      blockedReason: 'existing_review' as const,
      nextAction: 'open_existing_review' as const,
      reviewLookupOutcome: 'found' as const
    })),
    forBranch: vi.fn(async () => null)
  }
  vi.stubGlobal('api', {
    ...window.api,
    gh: { ...window.api?.gh, ...ghApi },
    git: { ...window.api?.git, ...gitApi },
    hostedReview: { ...window.api?.hostedReview, ...hostedReviewApi },
    runtime: {
      call: vi.fn(async ({ method }: { method: string }) => {
        if (method === 'git.status') {
          return { id: '1', ok: true, result: statusPayload }
        }
        if (method === 'git.upstreamStatus') {
          return { id: '2', ok: true, result: statusPayload.upstreamStatus }
        }
        return { id: '3', ok: true, result: null }
      })
    }
  })
  return { counts, wakeFlags }
}

function seedStore(
  worktrees: Worktree[],
  prs: { branch: string; pr: PRInfo | null; fetchedAt: number }[]
): void {
  const prCache: Record<string, { data: PRInfo | null; fetchedAt: number }> = {}
  for (const { branch, pr, fetchedAt } of prs) {
    const key = getGitHubPRCacheKey(
      REPO.path,
      REPO.id,
      branch,
      null,
      null,
      REPO.executionHostId,
      true
    )
    prCache[key] = { data: pr, fetchedAt }
  }
  useAppStore.setState({
    repos: [REPO],
    worktreesByRepo: { [REPO.id]: worktrees },
    prCache,
    checksCache: {},
    commentsCache: {},
    hostedReviewCache: {},
    prRefreshStates: {}
  })
}

type Observation = {
  detailsSkeletons: number
  latestGroups: ChecksPanelGroups | null
  latestDetails: ReturnType<typeof usePullRequestSidebarDetails> | null
}

function makeObservation(): Observation {
  return { detailsSkeletons: 0, latestGroups: null, latestDetails: null }
}

function DetailsProbe({
  worktree,
  visible,
  observation
}: {
  worktree: Worktree
  visible: boolean
  observation: Observation
}): null {
  const groups = useChecksPanelGroups({
    isPanelVisible: visible,
    activeWorktree: worktree,
    activeWorktreeId: worktree.id
  })
  const { workspace, panel, checksRead, commentsRead, review, eligibility } = groups
  const githubPr = review.activeReview?.provider === 'github' ? review.pr : null
  const detailsHook = usePullRequestSidebarDetails(
    workspace.repo,
    githubPr,
    panel.isPanelVisible,
    eligibility.prFetchedAt
  )
  observation.latestGroups = groups
  observation.latestDetails = detailsHook
  const derived = derivePullRequestSidebarDetailsState({
    isGitHub: Boolean(githubPr && workspace.repo),
    details: detailsHook.details,
    detailsLoading: detailsHook.loading,
    detailsError: detailsHook.error,
    reviewDecision: review.activeReview?.reviewDecision,
    checks: checksRead.checks,
    gitLabPipelineCheck: checksRead.gitLabPipelineCheck,
    checksLoaded: checksRead.checksLoaded,
    checksLoading: checksRead.checksLoading,
    coldChecks: false,
    checksError: checksRead.checksError,
    commentsCount: commentsRead.comments.length,
    commentsLoaded: commentsRead.commentsLoaded,
    commentsLoading: commentsRead.commentsLoading,
    coldComments: false,
    commentsError: commentsRead.commentsError
  })
  const showingDetailsSkeleton =
    Boolean(githubPr) && (derived.description.status === 'loading' || detailsHook.loading)
  useLayoutEffect(() => {
    if (showingDetailsSkeleton) {
      observation.detailsSkeletons += 1
    }
  }, [showingDetailsSkeleton, observation])
  return null
}

let container: HTMLDivElement
let root: Root
const initialStoreState = useAppStore.getState()

function renderProbe(worktree: Worktree | null, observation: Observation, visible = true): void {
  act(() => {
    root.render(
      <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
        {worktree ? (
          <DetailsProbe worktree={worktree} visible={visible} observation={observation} />
        ) : null}
      </ConfirmationDialogContext.Provider>
    )
  })
}

beforeAll(async () => {
  await import('@/store/github/github-async-actions')
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-16T12:00:00Z'))
  workItemDetailsCache.clear()
  hostedReviewPropertiesCache.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  useAppStore.setState(initialStoreState, true)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  workItemDetailsCache.clear()
  hostedReviewPropertiesCache.clear()
  useAppStore.setState(initialStoreState, true)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('pull request sidebar details revisit caching and scale contract', () => {
  it.each([10, 100])(
    'keeps total details reads at 1 and commits 0 skeletons across %d leave/return cycles inside 15s',
    async (cycles) => {
      const addWin = vi.spyOn(window, 'addEventListener')
      const removeWin = vi.spyOn(window, 'removeEventListener')
      const addDoc = vi.spyOn(document, 'addEventListener')
      const removeDoc = vi.spyOn(document, 'removeEventListener')

      const { counts, wakeFlags } = setupDetailsHarness()
      const wtA = makeWorktree('wt-a', 'feature-42', 'head-a')
      const wtOther = makeWorktree('wt-other', 'clean-branch', 'head-other')
      const now = Date.now()
      seedStore(
        [wtA, wtOther],
        [
          { branch: 'feature-42', pr: makePR(42), fetchedAt: now },
          { branch: 'clean-branch', pr: null, fetchedAt: now }
        ]
      )
      const obs = makeObservation()

      renderProbe(wtA, obs)
      await act(async () => vi.advanceTimersByTimeAsync(10))
      expect(counts.workItemDetails).toBe(1)
      expect(wakeFlags).toEqual([undefined])
      obs.detailsSkeletons = 0

      for (let i = 0; i < cycles; i += 1) {
        if (i % 2 === 0) {
          renderProbe(null, obs)
          await act(async () => vi.advanceTimersByTimeAsync(50))
          renderProbe(wtA, obs)
          await act(async () => vi.advanceTimersByTimeAsync(50))
        } else {
          renderProbe(wtOther, obs)
          await act(async () => vi.advanceTimersByTimeAsync(50))
          renderProbe(wtA, obs)
          await act(async () => vi.advanceTimersByTimeAsync(50))
        }
      }

      expect(counts.workItemDetails).toBe(1)
      expect(obs.detailsSkeletons).toBe(0)

      renderProbe(null, obs)
      expect(vi.getTimerCount()).toBe(0)
      expect(removeWin.mock.calls.length).toBeGreaterThanOrEqual(addWin.mock.calls.length)
      expect(removeDoc.mock.calls.length).toBeGreaterThanOrEqual(addDoc.mock.calls.length)
      addWin.mockRestore()
      removeWin.mockRestore()
      addDoc.mockRestore()
      removeDoc.mockRestore()
    }
  )

  it('dedupes overlapping cold mounts to one details read', async () => {
    const detailsDeferred = Promise.withResolvers<GitHubWorkItemDetails | null>()
    const { counts } = setupDetailsHarness({ detailsDelay: () => detailsDeferred.promise })
    const wt = makeWorktree('wt-overlap', 'feature-42')
    const pr = makePR(42)
    seedStore([wt], [{ branch: 'feature-42', pr, fetchedAt: Date.now() }])

    const obs = makeObservation()
    act(() => {
      root.render(
        <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
          {Array.from({ length: 10 }, (_, idx) => (
            <DetailsProbe key={idx} worktree={wt} visible observation={obs} />
          ))}
        </ConfirmationDialogContext.Provider>
      )
    })
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(counts.workItemDetails).toBe(1)

    await act(async () => {
      detailsDeferred.resolve(makeDetails(pr))
      await Promise.resolve()
    })
    expect(counts.workItemDetails).toBe(1)
  })

  it('keeps details cached past 15s when unchanged and re-reads once without skeletons when updatedAt moves', async () => {
    const { counts } = setupDetailsHarness()
    const wt = makeWorktree('wt-stale', 'feature-42')
    const prV1 = makePR(42, { updatedAt: '2026-12-16T10:00:00Z' })
    seedStore([wt], [{ branch: 'feature-42', pr: prV1, fetchedAt: Date.now() }])
    const obs = makeObservation()

    renderProbe(wt, obs)
    await act(async () => vi.advanceTimersByTimeAsync(10))
    renderProbe(null, obs)
    const baseline = counts.workItemDetails
    obs.detailsSkeletons = 0

    // Past 15s with unchanged PR card: details stays cached (TTL is 5 minutes).
    await act(async () => vi.advanceTimersByTimeAsync(16_000))
    renderProbe(wt, obs)
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(counts.workItemDetails - baseline).toBe(0)
    expect(obs.detailsSkeletons).toBe(0)

    // PR card updatedAt moves past details.fetchedAt -> re-reads once without skeletons.
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    const key = getGitHubPRCacheKey(
      REPO.path,
      REPO.id,
      'feature-42',
      null,
      null,
      REPO.executionHostId,
      true
    )
    act(() => {
      useAppStore.setState((s) => ({
        prCache: {
          ...s.prCache,
          [key]: {
            data: makePR(42, { updatedAt: '2026-12-16T10:05:00Z' }),
            fetchedAt: Date.now()
          }
        }
      }))
    })
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(counts.workItemDetails - baseline).toBe(1)
    expect(obs.detailsSkeletons).toBe(0)
  })

  it('supports inline Retry, body save with in-flight retirement, and manual Refresh forcing details', async () => {
    let failDetails = true
    let inFlightSaveRead: PromiseWithResolvers<GitHubWorkItemDetails | null> | null = null
    const { counts, wakeFlags } = setupDetailsHarness({
      detailsDelay: async ({ number }) => {
        if (failDetails) {
          throw new Error('temporary details outage')
        }
        if (inFlightSaveRead) {
          const pending = inFlightSaveRead
          inFlightSaveRead = null
          return pending.promise
        }
        return makeDetails(makePR(number), 'fresh body from server')
      }
    })
    const wt = makeWorktree('wt-actions', 'feature-42')
    seedStore([wt], [{ branch: 'feature-42', pr: makePR(42), fetchedAt: Date.now() }])
    const obs = makeObservation()

    renderProbe(wt, obs)
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(obs.latestDetails?.error).toContain('temporary details outage')
    expect(obs.latestDetails?.loading).toBe(false)

    // Retry while still failing surfaces the error and wakes WSL if stopped.
    act(() => obs.latestDetails?.reloadDetails())
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(obs.latestDetails?.error).toContain('temporary details outage')
    expect(obs.latestDetails?.loading).toBe(false)
    expect(wakeFlags.at(-1)).toBe(true)

    // Retry succeeds -> loads details.
    failDetails = false
    act(() => obs.latestDetails?.reloadDetails())
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(obs.latestDetails?.details?.body).toBe('fresh body from server')
    expect(obs.latestDetails?.error).toBeNull()

    // Save body while a read is in flight -> retires old read and owes one replacement read.
    inFlightSaveRead = Promise.withResolvers<GitHubWorkItemDetails | null>()
    const staleInFlight = inFlightSaveRead
    await act(async () => {
      obs.latestDetails?.reloadDetails()
      await Promise.resolve()
    })
    const beforeSave = counts.workItemDetails
    act(() => obs.latestDetails?.setBody('edited body saved locally'))
    expect(obs.latestDetails?.details?.body).toBe('edited body saved locally')
    await act(async () => {
      staleInFlight.resolve(makeDetails(makePR(42), 'stale body from before save'))
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(counts.workItemDetails).toBe(beforeSave + 1)
    expect(obs.latestDetails?.details?.body).toBe('fresh body from server')

    // Manual Refresh forces a fresh details read with wakeWslDistro.
    const refreshBaseline = counts.workItemDetails
    await act(async () => {
      await obs.latestGroups!.manualRefresh.handleRefresh()
    })
    expect(counts.workItemDetails - refreshBaseline).toBe(1)
    expect(wakeFlags.at(-1)).toBe(true)
  })

  it('retries failed details reads once on revisit without looping, deduping overlapping mounts', async () => {
    let failDetails = true
    let detailsDeferred: PromiseWithResolvers<GitHubWorkItemDetails | null> | null = null
    const { counts } = setupDetailsHarness({
      detailsDelay: ({ number }) => {
        if (detailsDeferred) {
          return detailsDeferred.promise
        }
        if (failDetails) {
          return Promise.reject(new Error('transient details failure'))
        }
        return Promise.resolve(makeDetails(makePR(number), 'recovered details'))
      }
    })
    const wt = makeWorktree('wt-fail', 'feature-42')
    seedStore([wt], [{ branch: 'feature-42', pr: makePR(42), fetchedAt: Date.now() }])
    const obs = makeObservation()

    renderProbe(wt, obs)
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(counts.workItemDetails).toBe(1)
    expect(obs.latestDetails?.error).toContain('transient details failure')

    // Mounted PR card refreshes must not trigger retry loops.
    const prKey = getGitHubPRCacheKey(
      REPO.path,
      REPO.id,
      'feature-42',
      null,
      null,
      REPO.executionHostId,
      true
    )
    for (let i = 1; i <= 3; i += 1) {
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      act(() => {
        useAppStore.setState((s) => ({
          prCache: { ...s.prCache, [prKey]: { data: makePR(42), fetchedAt: Date.now() } }
        }))
      })
      await act(async () => vi.advanceTimersByTimeAsync(10))
    }
    expect(counts.workItemDetails).toBe(1)

    // Revisit with two overlapping mounts dedupes to +1 read.
    renderProbe(null, obs)
    await act(async () => vi.advanceTimersByTimeAsync(50))
    detailsDeferred = Promise.withResolvers<GitHubWorkItemDetails | null>()
    act(() => {
      root.render(
        <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
          <DetailsProbe worktree={wt} visible observation={obs} />
          <DetailsProbe worktree={wt} visible observation={obs} />
        </ConfirmationDialogContext.Provider>
      )
    })
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(counts.workItemDetails).toBe(2)

    await act(async () => {
      detailsDeferred!.reject(new Error('still failing'))
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(counts.workItemDetails).toBe(2)
    expect(obs.latestDetails?.error).toContain('still failing')

    // Next revisit recovers once, then caches normally.
    detailsDeferred = null
    failDetails = false
    renderProbe(null, obs)
    await act(async () => vi.advanceTimersByTimeAsync(50))
    renderProbe(wt, obs)
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(counts.workItemDetails).toBe(3)
    expect(obs.latestDetails?.details?.body).toBe('recovered details')

    renderProbe(null, obs)
    await act(async () => vi.advanceTimersByTimeAsync(50))
    renderProbe(wt, obs)
    await act(async () => vi.advanceTimersByTimeAsync(10))
    expect(counts.workItemDetails).toBe(3)
  })

  it('caps the details module cache at 50 entries after visiting 60 PRs', async () => {
    setupDetailsHarness()
    const obs = makeObservation()
    const worktrees = Array.from({ length: 60 }, (_, idx) =>
      makeWorktree(`wt-${idx + 1}`, `branch-${idx + 1}`)
    )
    const now = Date.now()
    seedStore(
      worktrees,
      worktrees.map((_wt, idx) => ({
        branch: `branch-${idx + 1}`,
        pr: makePR(idx + 1),
        fetchedAt: now
      }))
    )
    for (const wt of worktrees) {
      renderProbe(wt, obs)
      await act(async () => vi.advanceTimersByTimeAsync(5))
    }
    expect(workItemDetailsCache.size).toBe(50)
  })
})
