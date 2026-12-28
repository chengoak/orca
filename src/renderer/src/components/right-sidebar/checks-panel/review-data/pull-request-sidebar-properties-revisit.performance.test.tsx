// @vitest-environment happy-dom

/**
 * Perf contract guarding hosted review properties revisit caching and scale (#71698).
 * scale=src/renderer/src/components/right-sidebar/checks-panel/review-data/pull-request-sidebar-properties-revisit.performance.test.tsx@10:2,100:2
 *
 * Returning to a cached PR inside the 15s grace window must keep total details + properties
 * reads at 2 (1 cold details + 1 cold properties) across 10 and 100 leave/return cycles,
 * issue 0 extra PR card / checks / comments reads after the cold load, and commit 0 skeletons.
 */

import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { workItemDetailsCache } from '@/components/github-item-dialog/load-item-details/work-item-details-cache'
import { ConfirmationDialogContext } from '@/lib/confirmation/confirmation-dialog-context'
import {
  getHostedReviewPropertiesCacheKey,
  hostedReviewPropertiesCache,
  readHostedReviewProperties
} from '@/runtime/source-control/reviews/hosted-review-properties-client'
import { useAppStore } from '@/store/index'
import { getHostedReviewCacheKey } from '@/store/slices/hosted-review/hosted-review-cache-identity'
import { getGitHubPRCacheKey } from '#shared/github/cache/github-cache-key'
import type { PRCheckDetail } from '#shared/github/checks/check-types'
import type { PRComment } from '#shared/github/comments/comment-types'
import type { PRInfo } from '#shared/github/pull-requests/pull-request-types'
import type { GitHubWorkItemDetails } from '#shared/github/work-items/work-item-types'
import type { Repo } from '#shared/repository/repo-types'
import type { HostedReviewPropertiesResult } from '#shared/rpc-contract/source-control/hosted-review-params'
import type { HostedReviewInfo } from '#shared/source-control/hosted-review/hosted-review-contracts'
import type { Worktree } from '#shared/worktree/types'
import { useChecksPanelGroups } from '../ChecksPanel'
import type { ChecksPanelGroups } from '../panel/panel-groups'
import { derivePullRequestSidebarDetailsState } from './pull-request-sidebar-detail-state'
import { useHostedReviewAccess } from './use-hosted-review-access'
import { usePullRequestSidebarDetails } from './use-pull-request-sidebar-details'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const REPO: Repo = {
  id: 'repo-properties-revisit-1',
  path: '/workspace/acme/app',
  displayName: 'app',
  badgeColor: '#000',
  addedAt: 0,
  executionHostId: 'local'
}
const PR_REPO = { host: 'github.com', owner: 'acme', repo: 'app' }
const ALWAYS_CONFIRM = async () => true
const PROPERTIES_SAMPLE: HostedReviewPropertiesResult = {
  canClose: true,
  canReopen: false,
  canChangeDraft: true,
  canEditLabels: true,
  labels: [{ name: 'bug', color: 'd73a4a' }],
  canRequestReviewers: true,
  allowsMultipleReviewers: true,
  reviewers: [{ kind: 'user', login: 'rev1', avatarUrl: '', id: 11, requested: false, state: null }]
}
const CHECK_SAMPLE: PRCheckDetail[] = [
  {
    name: 'unit-tests',
    status: 'completed',
    conclusion: 'success',
    url: 'https://github.com/acme/app/runs/1'
  }
]
const COMMENT_SAMPLE: PRComment[] = [
  {
    id: 101,
    author: 'alex',
    authorAvatarUrl: '',
    body: 'Initial comment body',
    createdAt: '2026-12-16T09:00:00Z',
    url: 'https://github.com/acme/app/pull/42#issuecomment-101',
    viewerDidAuthor: true
  }
]

const prCacheKey = (branch: string) =>
  getGitHubPRCacheKey(REPO.path, REPO.id, branch, null, null, REPO.executionHostId, true)

const makeWorktree = (id: string, branch: string, head = 'head-1'): Worktree => ({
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
})

const makePR = (number: number, overrides: Partial<PRInfo> = {}): PRInfo => ({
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
})

const makeDetails = (pr: PRInfo, body = 'PR description body'): GitHubWorkItemDetails => ({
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
})

type IpcCounts = {
  prForBranch: number
  enqueuePRRefresh: number
  prChecks: number
  prComments: number
  workItemDetails: number
  hostedReviewProperties: number
}

function setupHarness(options?: {
  detailsDelay?: (args: { number: number }) => Promise<GitHubWorkItemDetails | null>
  propertiesDelay?: () => Promise<HostedReviewPropertiesResult>
  onEnqueuePRRefresh?: (args: { candidate?: { cacheKey?: string } }) => void | Promise<void>
  hostedReviewForBranch?: () => Promise<HostedReviewInfo | null>
}) {
  const counts: IpcCounts = {
    prForBranch: 0,
    enqueuePRRefresh: 0,
    prChecks: 0,
    prComments: 0,
    workItemDetails: 0,
    hostedReviewProperties: 0
  }
  let activeMutated = 0
  const upstream = { hasUpstream: true, ahead: 0, behind: 0 }
  const statusFor = (worktreePath?: string) => {
    const wt = worktreePath
      ? Object.values(useAppStore.getState().worktreesByRepo)
          .flat()
          .find((w) => w.path === worktreePath)
      : undefined
    return {
      entries: [],
      branch: wt?.branch?.replace(/^refs\/heads\//, '') ?? 'feature-42',
      head: wt?.head ?? 'head-1',
      upstreamStatus: upstream
    }
  }
  const ghApi = {
    prForBranch: vi.fn(async () => ((counts.prForBranch += 1), makePR(42))),
    enqueuePRRefresh: vi.fn(async (args?: { candidate?: { cacheKey?: string } }) => {
      counts.enqueuePRRefresh += 1
      await options?.onEnqueuePRRefresh?.(args ?? {})
      return { kind: 'queued' as const }
    }),
    prChecks: vi.fn(async () => ((counts.prChecks += 1), CHECK_SAMPLE)),
    prComments: vi.fn(async () => ((counts.prComments += 1), COMMENT_SAMPLE)),
    workItemDetails: vi.fn(async (args: { number: number }) => {
      counts.workItemDetails += 1
      return options?.detailsDelay ? options.detailsDelay(args) : makeDetails(makePR(args.number))
    }),
    onWorkItemMutated: vi.fn(() => {
      activeMutated += 1
      let active = true
      return () => {
        if (active) {
          active = false
          activeMutated -= 1
        }
      }
    })
  }
  vi.stubGlobal('api', {
    ...window.api,
    gh: { ...window.api?.gh, ...ghApi },
    gl: {
      ...window.api?.gl,
      mrPipeline: vi.fn(async () => null),
      mrDiscussions: vi.fn(async () => [])
    },
    git: {
      ...window.api?.git,
      status: vi.fn(async (args?: { worktreePath?: string }) => statusFor(args?.worktreePath)),
      getUpstreamStatus: vi.fn(async () => upstream)
    },
    hostedReview: {
      ...window.api?.hostedReview,
      getCreationEligibility: vi.fn(async () => ({
        provider: 'github' as const,
        review: { number: 42, url: 'https://github.com/acme/app/pull/42' },
        canCreate: false,
        blockedReason: 'existing_review' as const,
        nextAction: 'open_existing_review' as const,
        reviewLookupOutcome: 'found' as const
      })),
      forBranch: vi.fn(async () =>
        options?.hostedReviewForBranch ? options.hostedReviewForBranch() : null
      )
    },
    runtime: {
      call: vi.fn(async ({ method }: { method: string }) => {
        if (method === 'hostedReview.properties') {
          counts.hostedReviewProperties += 1
          const result = options?.propertiesDelay
            ? await options.propertiesDelay()
            : PROPERTIES_SAMPLE
          return { id: 'prop', ok: true, result }
        }
        if (method === 'git.status') {
          return { id: '1', ok: true, result: statusFor() }
        }
        if (method === 'git.upstreamStatus') {
          return { id: '2', ok: true, result: upstream }
        }
        return { id: '3', ok: true, result: null }
      })
    }
  })
  return { counts, getActiveMutated: () => activeMutated }
}

function seedStore(
  worktrees: Worktree[],
  prs: { branch: string; pr: PRInfo | null; fetchedAt: number }[]
): void {
  const prCache = Object.fromEntries(
    prs.map(({ branch, pr, fetchedAt }) => [prCacheKey(branch), { data: pr, fetchedAt }])
  )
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
  checksSkeletons: number
  commentsSkeletons: number
  detailsSkeletons: number
  accessSkeletons: number
  latestGroups: ChecksPanelGroups | null
  latestAccess: ReturnType<typeof useHostedReviewAccess> | null
}

const makeObservation = (): Observation => ({
  checksSkeletons: 0,
  commentsSkeletons: 0,
  detailsSkeletons: 0,
  accessSkeletons: 0,
  latestGroups: null,
  latestAccess: null
})

function CombinedProbe({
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
  const accessHook = useHostedReviewAccess(
    workspace.repo,
    review.activeReview,
    review.pr?.prRepo,
    panel.isPanelVisible
  )
  observation.latestGroups = groups
  observation.latestAccess = accessHook

  const coldChecks =
    visible && Boolean(review.prNumber) && !checksRead.checksLoaded && !checksRead.checksError
  const coldComments =
    visible &&
    Boolean(review.prNumber) &&
    !commentsRead.commentsLoaded &&
    !commentsRead.commentsError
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
    coldChecks,
    checksError: checksRead.checksError,
    commentsCount: commentsRead.comments.length,
    commentsLoaded: commentsRead.commentsLoaded,
    commentsLoading: commentsRead.commentsLoading,
    coldComments,
    commentsError: commentsRead.commentsError
  })
  const skChecks =
    Boolean(githubPr) &&
    (coldChecks || (!checksRead.checksLoaded && derived.checks.status === 'loading'))
  const skComments =
    Boolean(githubPr) &&
    (coldComments || (!commentsRead.commentsLoaded && derived.activity.status === 'loading'))
  const skDetails =
    Boolean(githubPr) && (derived.description.status === 'loading' || detailsHook.loading)
  const skAccess = Boolean(githubPr) && accessHook.loading

  useLayoutEffect(() => {
    if (skChecks) {
      observation.checksSkeletons += 1
    }
    if (skComments) {
      observation.commentsSkeletons += 1
    }
    if (skDetails) {
      observation.detailsSkeletons += 1
    }
    if (skAccess) {
      observation.accessSkeletons += 1
    }
  }, [skChecks, skComments, skDetails, skAccess, observation])
  return null
}

let container: HTMLDivElement
let root: Root
const initialStoreState = useAppStore.getState()

const renderProbe = (worktree: Worktree | null, observation: Observation, visible = true) => {
  act(() => {
    root.render(
      <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
        {worktree ? (
          <CombinedProbe worktree={worktree} visible={visible} observation={observation} />
        ) : null}
      </ConfirmationDialogContext.Provider>
    )
  })
}

const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms))

const revisit = async (wt: Worktree, obs: Observation, leaveMs = 50, settleMs = 10) => {
  renderProbe(null, obs)
  await advance(leaveMs)
  renderProbe(wt, obs)
  await advance(settleMs)
}

const updatePrCache = (branch: string, pr: PRInfo) => {
  act(() => {
    useAppStore.setState((s) => ({
      prCache: { ...s.prCache, [prCacheKey(branch)]: { data: pr, fetchedAt: Date.now() } }
    }))
  })
}

function trackEventCount(target: Window | Document, eventName: string) {
  let active = 0
  const origAdd = target.addEventListener.bind(target)
  const origRem = target.removeEventListener.bind(target)
  const addSpy = vi.spyOn(target, 'addEventListener').mockImplementation((t, l, o) => {
    if (t === eventName) {
      active += 1
    }
    return origAdd(t, l, o)
  })
  const remSpy = vi.spyOn(target, 'removeEventListener').mockImplementation((t, l, o) => {
    if (t === eventName) {
      active -= 1
    }
    return origRem(t, l, o)
  })
  return {
    get: () => active,
    restore: () => {
      addSpy.mockRestore()
      remSpy.mockRestore()
    }
  }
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

describe('pull request sidebar properties revisit caching and scale contract', () => {
  it.each([10, 100])(
    'keeps total details+properties reads at 2, 0 extra card/checks/comments reads, and 0 skeletons across %d leave/return cycles inside 15s',
    async (cycles) => {
      const winFocus = trackEventCount(window, 'focus')
      const docVis = trackEventCount(document, 'visibilitychange')
      try {
        const { counts } = setupHarness()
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
        await advance(10)
        expect(counts.prChecks).toBe(1)
        expect(counts.prComments).toBe(1)
        expect(counts.workItemDetails).toBe(1)
        expect(counts.hostedReviewProperties).toBe(1)

        const baseline = { ...counts }
        obs.checksSkeletons = obs.commentsSkeletons = obs.detailsSkeletons = obs.accessSkeletons = 0
        for (let i = 0; i < cycles; i += 1) {
          renderProbe(i % 2 === 0 ? null : wtOther, obs)
          await advance(50)
          renderProbe(wtA, obs)
          await advance(50)
        }

        expect(counts.workItemDetails + counts.hostedReviewProperties).toBe(2)
        const cardDelta =
          counts.prForBranch +
          counts.enqueuePRRefresh -
          (baseline.prForBranch + baseline.enqueuePRRefresh)
        const ccDelta =
          counts.prChecks - baseline.prChecks + (counts.prComments - baseline.prComments)
        const sk =
          obs.checksSkeletons + obs.commentsSkeletons + obs.detailsSkeletons + obs.accessSkeletons
        expect([cardDelta, ccDelta, sk]).toEqual([0, 0, 0])

        renderProbe(null, obs)
        expect([vi.getTimerCount(), winFocus.get(), docVis.get()]).toEqual([0, 0, 0])
      } finally {
        winFocus.restore()
        docVis.restore()
      }
    }
  )

  it('dedupes overlapping cold mounts to one details and one properties read', async () => {
    const detailsDeferred = Promise.withResolvers<GitHubWorkItemDetails | null>()
    const propsDeferred = Promise.withResolvers<HostedReviewPropertiesResult>()
    const { counts } = setupHarness({
      detailsDelay: () => detailsDeferred.promise,
      propertiesDelay: () => propsDeferred.promise
    })
    const wt = makeWorktree('wt-overlap', 'feature-42')
    const pr = makePR(42)
    seedStore([wt], [{ branch: 'feature-42', pr, fetchedAt: Date.now() }])

    act(() => {
      root.render(
        <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
          <CombinedProbe worktree={wt} visible observation={makeObservation()} />
          <CombinedProbe worktree={wt} visible observation={makeObservation()} />
        </ConfirmationDialogContext.Provider>
      )
    })
    await advance(10)
    expect([counts.workItemDetails, counts.hostedReviewProperties]).toEqual([1, 1])

    await act(async () => {
      detailsDeferred.resolve(makeDetails(pr))
      propsDeferred.resolve(PROPERTIES_SAMPLE)
      await Promise.resolve()
    })
    expect([counts.workItemDetails, counts.hostedReviewProperties]).toEqual([1, 1])
  })

  it('skips properties on unchanged past-15s return and re-reads details+properties without skeletons when updatedAt moves', async () => {
    const { counts } = setupHarness()
    const wt = makeWorktree('wt-stale', 'feature-42')
    seedStore([wt], [{ branch: 'feature-42', pr: makePR(42), fetchedAt: Date.now() }])
    const obs = makeObservation()

    renderProbe(wt, obs)
    await advance(10)
    const baseline = { ...counts }
    obs.detailsSkeletons = obs.accessSkeletons = 0

    await revisit(wt, obs, 16_000, 10)
    expect([
      counts.workItemDetails - baseline.workItemDetails,
      counts.hostedReviewProperties - baseline.hostedReviewProperties,
      obs.detailsSkeletons + obs.accessSkeletons
    ]).toEqual([0, 0, 0])

    const movedBaseline = { ...counts }
    await advance(1_000)
    updatePrCache('feature-42', makePR(42, { updatedAt: '2026-12-16T12:05:00Z' }))
    await advance(10)
    expect([
      counts.workItemDetails - movedBaseline.workItemDetails,
      counts.hostedReviewProperties - movedBaseline.hostedReviewProperties,
      obs.detailsSkeletons + obs.accessSkeletons
    ]).toEqual([1, 1, 0])
  })

  it('forces fresh properties on manual Refresh for GitHub and GitLab while raw reads stay live uncached', async () => {
    const gitlabReview: HostedReviewInfo = {
      provider: 'gitlab',
      number: 77,
      title: 'MR !77',
      state: 'open',
      url: 'https://gitlab.example.com/acme/app/-/merge_requests/77',
      status: 'success',
      updatedAt: '2026-12-16T10:00:00Z',
      mergeable: 'MERGEABLE',
      headSha: 'gl-sha-1',
      gitlabProject: { host: 'gitlab.example.com', path: 'acme/app' }
    }
    let hostedReviewReply: HostedReviewInfo | null = null
    const { counts } = setupHarness({ hostedReviewForBranch: async () => hostedReviewReply })
    const wt = makeWorktree('wt-refresh', 'feature-42')
    seedStore([wt], [{ branch: 'feature-42', pr: makePR(42), fetchedAt: Date.now() }])
    const obs = makeObservation()

    renderProbe(wt, obs)
    await advance(10)
    const ghBaseline = { ...counts }
    await act(async () => {
      await obs.latestGroups!.manualRefresh.handleRefresh()
    })
    expect([
      counts.workItemDetails - ghBaseline.workItemDetails,
      counts.hostedReviewProperties - ghBaseline.hostedReviewProperties
    ]).toEqual([1, 1])

    // Raw uncached readHostedReviewProperties stays live for GitLab read-modify-write callers inside 30s.
    const gitlabTarget = {
      provider: 'gitlab' as const,
      number: 77,
      projectRef: { host: 'gitlab.example.com', path: 'acme/app' }
    }
    const rawBaseline = counts.hostedReviewProperties
    await readHostedReviewProperties(REPO, gitlabTarget)
    await readHostedReviewProperties(REPO, gitlabTarget)
    expect(counts.hostedReviewProperties - rawBaseline).toBe(2)

    // GitLab manual Refresh also forces a fresh hostedReview.properties read.
    hostedReviewReply = gitlabReview
    const wtGl = makeWorktree('wt-gl', 'feature-gl')
    const hostedKey = getHostedReviewCacheKey(
      REPO.path,
      'feature-gl',
      null,
      REPO.id,
      null,
      REPO.executionHostId,
      true
    )
    useAppStore.setState({
      repos: [REPO],
      worktreesByRepo: { [REPO.id]: [wtGl] },
      prCache: {},
      hostedReviewCache: {
        [hostedKey]: { data: gitlabReview, fetchedAt: Date.now(), providerReadGeneration: 1 }
      }
    })
    renderProbe(wtGl, obs)
    await advance(10)
    const glRefreshBaseline = counts.hostedReviewProperties
    await act(async () => {
      await obs.latestGroups!.manualRefresh.handleRefresh()
    })
    expect(counts.hostedReviewProperties - glRefreshBaseline).toBe(1)
  })

  it('retries failed properties reads once on revisit without looping, deduping overlapping mounts', async () => {
    let failProperties = true
    let deferred: PromiseWithResolvers<HostedReviewPropertiesResult> | null = null
    const { counts } = setupHarness({
      propertiesDelay: () => {
        if (deferred) {
          return deferred.promise
        }
        if (failProperties) {
          return Promise.reject(new Error('transient properties failure'))
        }
        return Promise.resolve(PROPERTIES_SAMPLE)
      }
    })
    const wt = makeWorktree('wt-fail', 'feature-42')
    seedStore([wt], [{ branch: 'feature-42', pr: makePR(42), fetchedAt: Date.now() }])
    const obs = makeObservation()

    renderProbe(wt, obs)
    await advance(1_000)
    expect([counts.hostedReviewProperties, obs.latestAccess?.error]).toEqual([1, true])

    // Staying mounted across PR card refreshes must not loop retries.
    for (let i = 1; i <= 3; i += 1) {
      await advance(5_000)
      updatePrCache('feature-42', makePR(42))
      await advance(10)
    }
    expect(counts.hostedReviewProperties).toBe(1)

    renderProbe(null, obs)
    await advance(50)
    deferred = Promise.withResolvers<HostedReviewPropertiesResult>()
    act(() => {
      root.render(
        <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
          <CombinedProbe worktree={wt} visible observation={obs} />
          <CombinedProbe worktree={wt} visible observation={obs} />
        </ConfirmationDialogContext.Provider>
      )
    })
    await advance(10)
    expect(counts.hostedReviewProperties).toBe(2)

    await act(async () => {
      deferred!.reject(new Error('still failing'))
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect([counts.hostedReviewProperties, obs.latestAccess?.error]).toEqual([2, true])

    deferred = null
    failProperties = false
    await revisit(wt, obs)
    expect([counts.hostedReviewProperties, obs.latestAccess?.error]).toEqual([3, false])

    await revisit(wt, obs)
    expect(counts.hostedReviewProperties).toBe(3)
  })

  it('caps both module caches at 50 entries after visiting 60 PRs and preserves recently hit entries', async () => {
    setupHarness()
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

    for (let idx = 0; idx < 50; idx += 1) {
      renderProbe(worktrees[idx], obs)
      await advance(5)
    }
    renderProbe(worktrees[0], obs)
    await advance(5)
    for (let idx = 50; idx < 60; idx += 1) {
      renderProbe(worktrees[idx], obs)
      await advance(5)
    }

    expect([workItemDetailsCache.size, hostedReviewPropertiesCache.size]).toEqual([50, 50])
    const key1 = getHostedReviewPropertiesCacheKey(REPO, {
      provider: 'github',
      number: 1,
      prRepo: PR_REPO
    })
    const key2 = getHostedReviewPropertiesCacheKey(REPO, {
      provider: 'github',
      number: 2,
      prRepo: PR_REPO
    })
    expect([hostedReviewPropertiesCache.has(key1), hostedReviewPropertiesCache.has(key2)]).toEqual([
      true,
      false
    ])
  })

  it('bounds reads, skeletons, timers, and listeners across 10 workspaces switched round-robin 100 times inside and past 15s', async () => {
    const WORKSPACES = 10
    const SWITCHES = 100
    const STALE_RETURNS = SWITCHES / 2
    const winFocus = trackEventCount(window, 'focus')
    const docVis = trackEventCount(document, 'visibilitychange')
    try {
      const { counts, getActiveMutated } = setupHarness({
        onEnqueuePRRefresh: async (args) => {
          const cacheKey = args.candidate?.cacheKey
          if (!cacheKey) {
            return
          }
          await Promise.resolve()
          useAppStore.setState((s) => {
            const existing = s.prCache[cacheKey]
            return existing
              ? {
                  prCache: {
                    ...s.prCache,
                    [cacheKey]: { data: existing.data, fetchedAt: Date.now() }
                  }
                }
              : s
          })
        }
      })
      const worktrees = Array.from({ length: WORKSPACES }, (_, idx) =>
        makeWorktree(`wt-rr-${idx + 1}`, `feature-rr-${idx + 1}`, `head-rr-${idx + 1}`)
      )
      const now = Date.now()
      seedStore(
        worktrees,
        worktrees.map((_wt, idx) => ({
          branch: `feature-rr-${idx + 1}`,
          pr: makePR(101 + idx),
          fetchedAt: now
        }))
      )
      const obs = makeObservation()
      const readResources = () => ({
        timers: vi.getTimerCount(),
        windowFocus: winFocus.get(),
        docVisibility: docVis.get(),
        mutated: getActiveMutated()
      })

      let baselineResources = { timers: 0, windowFocus: 0, docVisibility: 0, mutated: 0 }
      for (let idx = 0; idx < worktrees.length; idx += 1) {
        renderProbe(worktrees[idx], obs)
        await advance(1_000)
        if (idx === 0) {
          baselineResources = readResources()
        }
      }
      const coldCounts = { ...counts }
      obs.checksSkeletons = obs.commentsSkeletons = obs.detailsSkeletons = obs.accessSkeletons = 0

      const insideGrace = { card: 0, checks: 0, comments: 0 }
      const pastGrace = { card: 0, checks: 0, comments: 0 }
      const peakResources = { ...baselineResources }

      for (let step = 0; step < SWITCHES; step += 1) {
        const before = { ...counts }
        renderProbe(worktrees[step % WORKSPACES], obs)
        await advance(1_000)
        const bucket = (Math.floor(step / WORKSPACES) + 1) % 2 === 1 ? insideGrace : pastGrace
        bucket.card +=
          counts.prForBranch +
          counts.enqueuePRRefresh -
          (before.prForBranch + before.enqueuePRRefresh)
        bucket.checks += counts.prChecks - before.prChecks
        bucket.comments += counts.prComments - before.prComments
        const active = readResources()
        peakResources.timers = Math.max(peakResources.timers, active.timers)
        peakResources.windowFocus = Math.max(peakResources.windowFocus, active.windowFocus)
        peakResources.docVisibility = Math.max(peakResources.docVisibility, active.docVisibility)
        peakResources.mutated = Math.max(peakResources.mutated, active.mutated)
      }

      renderProbe(null, obs)
      const cold = [
        coldCounts.prChecks,
        coldCounts.prComments,
        coldCounts.workItemDetails,
        coldCounts.hostedReviewProperties
      ]
      const sk = [
        obs.checksSkeletons,
        obs.commentsSkeletons,
        obs.detailsSkeletons,
        obs.accessSkeletons
      ]
      expect(cold).toEqual([WORKSPACES, WORKSPACES, WORKSPACES, WORKSPACES])
      expect(sk).toEqual([0, 0, 0, 0])
      expect(insideGrace).toEqual({ card: 0, checks: 0, comments: 0 })
      expect(pastGrace).toEqual({
        card: STALE_RETURNS,
        checks: STALE_RETURNS,
        comments: STALE_RETURNS
      })
      expect(counts.prForBranch + counts.enqueuePRRefresh).toBeLessThanOrEqual(
        WORKSPACES + STALE_RETURNS
      )
      expect(counts.prChecks).toBeLessThanOrEqual(WORKSPACES + STALE_RETURNS)
      expect(counts.prComments).toBeLessThanOrEqual(WORKSPACES + STALE_RETURNS)
      expect([counts.workItemDetails, counts.hostedReviewProperties]).toEqual([
        WORKSPACES,
        WORKSPACES
      ])
      expect([workItemDetailsCache.size, hostedReviewPropertiesCache.size]).toEqual([
        WORKSPACES,
        WORKSPACES
      ])
      expect(peakResources).toEqual(baselineResources)
      expect(readResources()).toEqual({ timers: 0, windowFocus: 0, docVisibility: 0, mutated: 0 })
    } finally {
      winFocus.restore()
      docVis.restore()
    }
  })
})
