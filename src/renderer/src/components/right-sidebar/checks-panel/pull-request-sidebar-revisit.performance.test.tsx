// @vitest-environment happy-dom

/**
 * Perf contract guarding pull request sidebar revisit reads and skeleton churn:
 * returning to a cached PR inside the 15s grace window must issue 0 extra PR card,
 * checks, or comments IPC reads and render 0 skeletons across N and 10N cycles.
 */

import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { workItemDetailsCache } from '@/components/github-item-dialog/load-item-details/work-item-details-cache'
import { useChecksPanelGroups } from './ChecksPanel'
import type { ChecksPanelGroups } from './panel/panel-groups'
import { derivePullRequestSidebarDetailsState } from './review-data/pull-request-sidebar-detail-state'
import {
  getSidebarWorkItemDetailsCacheKey,
  usePullRequestSidebarDetails
} from './review-data/use-pull-request-sidebar-details'
import { ConfirmationDialogContext } from '@/lib/confirmation/confirmation-dialog-context'
import { useAppStore } from '@/store/index'
import { prChecksCacheSuffix, prCommentsCacheSuffix } from '@/store/github/cache/cache-identity'
import { inflightCommentsRequests } from '@/store/github/requests/request-coordination'
import { getGitHubPRCacheKey, getGitHubRepoCacheKey } from '#shared/github/cache/github-cache-key'
import type { PRCheckDetail } from '#shared/github/checks/check-types'
import type { PRComment } from '#shared/github/comments/comment-types'
import type { PRInfo } from '#shared/github/pull-requests/pull-request-types'
import type { GitHubWorkItemDetails } from '#shared/github/work-items/work-item-types'
import type { Repo } from '#shared/repository/repo-types'
import type { Worktree } from '#shared/worktree/types'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const REPO: Repo = {
  id: 'repo-revisit-1',
  path: '/workspace/acme/app',
  displayName: 'app',
  badgeColor: '#000',
  addedAt: 0,
  executionHostId: 'local'
}
const PR_REPO = { host: 'github.com', owner: 'acme', repo: 'app' }
const ALWAYS_CONFIRM = async () => true

const makeWorktree = (
  id: string,
  branch: string,
  head = 'head-1',
  overrides: Partial<Worktree> = {}
): Worktree => ({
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
  linkedLinearIssue: null,
  ...overrides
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

const makeCheck = (name: string, runId = 1): PRCheckDetail => ({
  name,
  status: 'completed',
  conclusion: 'success',
  url: `https://github.com/acme/app/runs/${runId}`
})

const makeComment = (id: number, author: string, body: string): PRComment => ({
  id,
  author,
  authorAvatarUrl: '',
  body,
  createdAt: '2026-12-16T09:00:00Z',
  url: `https://github.com/acme/app/pull/42#issuecomment-${id}`,
  viewerDidAuthor: true
})

const CHECK_SAMPLE = [makeCheck('unit-tests', 1)]
const COMMENT_SAMPLE = [
  makeComment(101, 'alex', 'Initial comment body'),
  makeComment(102, 'sam', 'Second comment body')
]

const makeDetails = (pr: PRInfo, body = 'PR description body'): GitHubWorkItemDetails => ({
  body,
  comments: [],
  timelineItems: [],
  headSha: pr.headSha,
  item: {
    id: `${pr.prRepo?.owner ?? 'acme'}/${pr.prRepo?.repo ?? 'app'}#${pr.number}`,
    type: 'pr',
    number: pr.number,
    title: pr.title,
    state: pr.state === 'draft' ? 'open' : pr.state,
    url: pr.url,
    author: 'alex',
    updatedAt: pr.updatedAt ?? '2026-12-16T10:00:00Z',
    createdAt: '2026-12-16T09:00:00Z',
    headSha: pr.headSha,
    prRepo: pr.prRepo,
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
}

const prKeyFor = (branch: string) =>
  getGitHubPRCacheKey(REPO.path, REPO.id, branch, null, null, REPO.executionHostId, true)
const repoKeyFor = (suffix: string) =>
  getGitHubRepoCacheKey(REPO.path, REPO.id, suffix, null, null, REPO.executionHostId, true)

const STATUS_PAYLOAD = {
  entries: [],
  branch: 'feature-42',
  head: 'head-1',
  upstreamStatus: { hasUpstream: true, ahead: 0, behind: 0 }
}
const ELIGIBILITY_PAYLOAD = {
  provider: 'github' as const,
  review: { number: 42, url: 'https://github.com/acme/app/pull/42' },
  canCreate: false,
  blockedReason: 'existing_review' as const,
  nextAction: 'open_existing_review' as const,
  reviewLookupOutcome: 'found' as const
}

function setupIpcHarness(options?: {
  checks?: PRCheckDetail[]
  comments?: PRComment[]
  defaultDetails?: boolean
}) {
  const counts: IpcCounts = {
    prForBranch: 0,
    enqueuePRRefresh: 0,
    prChecks: 0,
    prComments: 0,
    workItemDetails: 0
  }
  const wakeFlags: (boolean | undefined)[] = []
  let heldChecks: PromiseWithResolvers<PRCheckDetail[]> | null = null
  let heldComments: PromiseWithResolvers<PRComment[]> | null = null
  let heldDetails: PromiseWithResolvers<GitHubWorkItemDetails | null> | null = null
  const ghApi = {
    prForBranch: vi.fn(async () => ((counts.prForBranch += 1), makePR(42))),
    enqueuePRRefresh: vi.fn(
      async () => ((counts.enqueuePRRefresh += 1), { kind: 'queued' as const })
    ),
    prChecks: vi.fn(async () => {
      counts.prChecks += 1
      return heldChecks ? heldChecks.promise : (options?.checks ?? CHECK_SAMPLE)
    }),
    prComments: vi.fn(async () => {
      counts.prComments += 1
      return heldComments ? heldComments.promise : (options?.comments ?? COMMENT_SAMPLE)
    }),
    workItemDetails: vi.fn(async (args: { number: number; wakeWslDistro?: boolean }) => {
      counts.workItemDetails += 1
      wakeFlags.push(args.wakeWslDistro)
      return heldDetails
        ? heldDetails.promise
        : options?.defaultDetails
          ? makeDetails(makePR(args.number))
          : null
    }),
    onWorkItemMutated: vi.fn(() => () => {}),
    updateIssueCommentBySlug: vi.fn(async () => ({ ok: true as const })),
    deleteIssueCommentBySlug: vi.fn(async () => ({ ok: true as const }))
  }
  vi.stubGlobal('api', {
    ...window.api,
    gh: { ...window.api?.gh, ...ghApi },
    git: {
      ...window.api?.git,
      status: vi.fn(async () => STATUS_PAYLOAD),
      getUpstreamStatus: vi.fn(async () => STATUS_PAYLOAD.upstreamStatus)
    },
    hostedReview: {
      ...window.api?.hostedReview,
      getCreationEligibility: vi.fn(async () => ELIGIBILITY_PAYLOAD),
      forBranch: vi.fn(async () => null)
    },
    runtime: {
      call: vi.fn(async ({ method }: { method: string }) => ({
        id: '1',
        ok: true,
        result:
          method === 'git.status'
            ? STATUS_PAYLOAD
            : method === 'git.upstreamStatus'
              ? STATUS_PAYLOAD.upstreamStatus
              : null
      }))
    }
  })
  return {
    counts,
    wakeFlags,
    ghApi,
    holdChecks: () => (heldChecks = Promise.withResolvers<PRCheckDetail[]>()),
    releaseChecks: () => (heldChecks = null),
    holdComments: () => (heldComments = Promise.withResolvers<PRComment[]>()),
    releaseComments: () => (heldComments = null),
    holdDetails: () => (heldDetails = Promise.withResolvers<GitHubWorkItemDetails | null>()),
    releaseDetails: () => (heldDetails = null)
  }
}

const seedStoreForPRs = (worktrees: Worktree[], prs: [string, PRInfo][]): void =>
  useAppStore.setState({
    repos: [REPO],
    worktreesByRepo: { [REPO.id]: worktrees },
    prCache: Object.fromEntries(
      prs.map(([b, pr]) => [prKeyFor(b), { data: pr, fetchedAt: Date.now() }])
    ),
    checksCache: {},
    commentsCache: {},
    hostedReviewCache: {},
    prRefreshStates: {}
  })

function seedSinglePR(id: string, prOverrides?: Partial<PRInfo>, wtOverrides?: Partial<Worktree>) {
  const wt = makeWorktree(id, 'feature-42', 'head-1', wtOverrides)
  seedStoreForPRs([wt], [['feature-42', makePR(42, prOverrides)]])
  return wt
}

type Observation = {
  checksSkeletons: number
  commentsSkeletons: number
  latestGroups: ChecksPanelGroups | null
}
const makeObs = (): Observation => ({
  checksSkeletons: 0,
  commentsSkeletons: 0,
  latestGroups: null
})

function PanelProbe({ worktree, obs }: { worktree: Worktree; obs: Observation }): null {
  const groups = useChecksPanelGroups({
    isPanelVisible: true,
    activeWorktree: worktree,
    activeWorktreeId: worktree.id
  })
  obs.latestGroups = groups
  const { workspace, checksRead, commentsRead, review, activeRead } = groups
  const canShow =
    Boolean(workspace.activeWorktree && !review.isFolder && review.activeReview) &&
    Boolean(workspace.repo && (review.prNumber || review.activeGitLabReview)) &&
    Boolean(activeRead.stateRequestKey)
  const coldChecks =
    canShow &&
    !checksRead.checksLoaded &&
    !checksRead.gitLabPipelineCheck &&
    !checksRead.checksError
  const coldComments = canShow && !commentsRead.commentsLoaded && !commentsRead.commentsError
  useLayoutEffect(() => {
    obs.checksSkeletons += Number(coldChecks)
    obs.commentsSkeletons += Number(coldComments)
  }, [coldChecks, coldComments, obs])
  return null
}

let container: HTMLDivElement
let root: Root
const initialStoreState = useAppStore.getState()

const renderProbes = (entries: [string, Worktree | null][], obs: Observation) =>
  act(() => {
    root.render(
      <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
        {entries.map(([key, wt]) => (wt ? <PanelProbe key={key} worktree={wt} obs={obs} /> : null))}
      </ConfirmationDialogContext.Provider>
    )
  })
const renderProbe = (worktree: Worktree | null, obs: Observation) =>
  renderProbes([['single', worktree]], obs)
const tick = (ms = 10) => act(async () => vi.advanceTimersByTimeAsync(ms))
const mountWarm = async (wt: Worktree): Promise<Observation> => {
  const obs = makeObs()
  renderProbe(wt, obs)
  await tick()
  return obs
}
const leaveAndReturn = async (wt: Worktree, obs: Observation, awayMs = 50): Promise<void> => {
  renderProbe(null, obs)
  await tick(awayMs)
  renderProbe(wt, obs)
}
const checkNames = (obs: Observation) => obs.latestGroups?.checksRead.checks.map((c) => c.name)
const commentBodies = (obs: Observation) =>
  obs.latestGroups?.commentsRead.comments.map((c) => c.body)
const commentIds = (obs: Observation) => obs.latestGroups?.commentsRead.comments.map((c) => c.id)
const expectDelta = (c: IpcCounts, b: IpcCounts, expected: [number, number, number, number]) =>
  expect([
    c.prForBranch - b.prForBranch,
    c.enqueuePRRefresh - b.enqueuePRRefresh,
    c.prChecks - b.prChecks,
    c.prComments - b.prComments
  ]).toEqual(expected)
const startAct = <T,>(fn: () => Promise<T>): Promise<T> => {
  let result!: Promise<T>
  act(() => {
    result = fn()
  })
  return result
}
const expectZeroDeltas = (c: IpcCounts, b: IpcCounts) => expectDelta(c, b, [0, 0, 0, 0])

// Load the on-demand GitHub actions chunk up front; fake timers cannot advance a real import.
beforeAll(async () => {
  await import('@/store/github/github-async-actions')
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-16T12:00:00Z'))
  workItemDetailsCache.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  useAppStore.setState(initialStoreState, true)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  workItemDetailsCache.clear()
  useAppStore.setState(initialStoreState, true)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('pull request sidebar revisit panel policy', () => {
  it.each([10, 100])(
    'issues 0 extra PR card, checks, or comments reads and 0 skeletons across %d leave/return cycles inside 15s',
    async (cycles) => {
      const { counts } = setupIpcHarness()
      const wtA = makeWorktree('wt-a', 'feature-42', 'head-a')
      const wtB = makeWorktree('wt-b', 'feature-99', 'head-b')
      seedStoreForPRs(
        [wtA, wtB],
        [
          ['feature-42', makePR(42)],
          ['feature-99', makePR(99)]
        ]
      )
      const obs = await mountWarm(wtA)
      renderProbe(wtB, obs)
      await tick()
      expect([counts.prChecks, counts.prComments]).toEqual([2, 2])
      const baseline = { ...counts }
      obs.checksSkeletons = 0
      obs.commentsSkeletons = 0
      for (let i = 0; i < cycles; i += 1) {
        renderProbe(i % 2 === 0 ? null : wtB, obs)
        await tick(50)
        renderProbe(wtA, obs)
        await tick(50)
      }
      expectZeroDeltas(counts, baseline)
      expect([obs.checksSkeletons, obs.commentsSkeletons]).toEqual([0, 0])
      renderProbe(null, obs)
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('dedupes N overlapping mounts during a cold load to one read per source', async () => {
    const { counts, holdChecks, holdComments } = setupIpcHarness()
    const [checksDeferred, commentsDeferred] = [holdChecks(), holdComments()]
    const wt = seedSinglePR('wt-overlap')
    renderProbes(
      Array.from({ length: 10 }, (_, n): [string, Worktree] => [`overlap-${n}`, wt]),
      makeObs()
    )
    await tick()
    expect([counts.prChecks, counts.prComments]).toEqual([1, 1])
    await act(async () => {
      checksDeferred.resolve(CHECK_SAMPLE)
      commentsDeferred.resolve(COMMENT_SAMPLE)
    })
    expect([counts.prChecks, counts.prComments]).toEqual([1, 1])
  })

  it('skips forced conflict PR reads inside 15s and refreshes once past 15s', async () => {
    const { counts } = setupIpcHarness()
    const wt = seedSinglePR('wt-conflict', { mergeable: 'CONFLICTING' })
    const obs = await mountWarm(wt)
    expect(counts.prForBranch).toBe(0)

    const baselineEnqueues = counts.enqueuePRRefresh
    for (let i = 0; i < 10; i += 1) {
      await leaveAndReturn(wt, obs, 100)
      await tick(100)
    }
    expect([counts.prForBranch, counts.enqueuePRRefresh - baselineEnqueues]).toEqual([0, 0])

    await leaveAndReturn(wt, obs, 16_000)
    await tick()
    expect(counts.prForBranch).toBe(1)
  })

  it('re-reads a cached UNKNOWN mergeability PR card on return once older than 2.5s without re-reading checks or comments', async () => {
    const { counts } = setupIpcHarness()
    const wtUnknown = makeWorktree('wt-unknown', 'feature-unknown')
    const wtResolved = makeWorktree('wt-resolved', 'feature-resolved')
    seedStoreForPRs(
      [wtUnknown, wtResolved],
      [
        ['feature-unknown', makePR(50, { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })],
        ['feature-resolved', makePR(51)]
      ]
    )
    const obs = await mountWarm(wtUnknown)
    renderProbe(wtResolved, obs)
    await tick()
    renderProbe(null, obs)
    const baseline = { ...counts }

    await tick(1_000)
    renderProbe(wtUnknown, obs)
    await tick()
    expectZeroDeltas(counts, baseline)

    await leaveAndReturn(wtUnknown, obs, 2_000)
    await tick()
    expectDelta(counts, baseline, [0, 1, 0, 0])

    renderProbe(wtResolved, obs)
    await tick()
    expectDelta(counts, baseline, [0, 1, 0, 0])
  })

  const expectLoading = (obs: Observation) => [
    obs.latestGroups?.checksRead.checksLoading,
    obs.latestGroups?.commentsRead.commentsLoading
  ]
  it('honors 15s revisit grace for empty checks at 11s, refreshes (+3) past 15s with loading flags on and skeletons off, and clears commentsLoading across head pushes', async () => {
    const { counts, holdChecks, releaseChecks, holdComments } = setupIpcHarness({
      checks: [],
      comments: []
    })
    const wt = seedSinglePR('wt-empty')
    const obs = await mountWarm(wt)
    const baseline = { ...counts }
    obs.checksSkeletons = 0
    obs.commentsSkeletons = 0
    // Inside 15s grace (11s): empty checks must not trigger an extra wake read (steady-state 10s TTL unchanged).
    await leaveAndReturn(wt, obs, 11_000)
    await tick()
    expectZeroDeltas(counts, baseline)
    expect([obs.checksSkeletons, obs.commentsSkeletons]).toEqual([0, 0])
    // Past 15s grace (+5s = 16s): revalidates (+3) with loading indicators active and 0 skeletons.
    const pendingChecks = holdChecks()
    let pendingComments = holdComments()
    await leaveAndReturn(wt, obs, 5_000)
    await tick()
    expect([
      ...expectLoading(obs),
      obs.latestGroups?.aiActions.resolveCommentsWithAIDisabledReason,
      obs.checksSkeletons,
      obs.commentsSkeletons
    ]).toEqual([true, true, 'Comments are still loading.', 0, 0])
    await act(async () => (pendingChecks.resolve([]), pendingComments.resolve([])))
    expect([...expectLoading(obs), obs.checksSkeletons, obs.commentsSkeletons]).toEqual([
      false,
      false,
      0,
      0
    ])
    expectDelta(counts, baseline, [0, 1, 1, 1])
    const prKey = prKeyFor('feature-42')
    const pushHeadSha = (headSha: string) =>
      act(() =>
        useAppStore.setState((s) => ({
          prCache: {
            ...s.prCache,
            [prKey]: { data: makePR(42, { headSha }), fetchedAt: Date.now() }
          }
        }))
      )
    releaseChecks()
    for (const [sha, trigger] of [
      ['sha-42-v2', () => obs.latestGroups!.reviewData.fetchComments({ force: true })],
      ['sha-42-v3', () => obs.latestGroups!.manualRefresh.handleRefresh()]
    ] as const) {
      pendingComments = holdComments()
      const read = startAct(trigger)
      await tick()
      expect(obs.latestGroups?.commentsRead.commentsLoading).toBe(true)
      pushHeadSha(sha)
      await tick()
      await act(async () => {
        pendingComments.resolve([])
        await read
      })
      expect(obs.latestGroups?.commentsRead.commentsLoading).toBe(false)
    }
  })

  it('joins an in-flight manual refresh across remount inside 15s and updates mounted checks and comments without a 3rd IPC', async () => {
    const { counts, holdChecks, holdComments } = setupIpcHarness()
    const wt = seedSinglePR('wt-manual-remount')
    const obs = await mountWarm(wt)
    expect(checkNames(obs)).toEqual(['unit-tests'])
    expect([counts.prChecks, counts.prComments]).toEqual([1, 1])

    const pendingChecks = holdChecks()
    const pendingComments = holdComments()
    const manualRefreshPromise = startAct(() => obs.latestGroups!.manualRefresh.handleRefresh())
    await tick()
    expect([counts.prChecks, counts.prComments]).toEqual([2, 2])
    obs.checksSkeletons = 0
    obs.commentsSkeletons = 0
    await leaveAndReturn(wt, obs)
    await tick()
    expect([
      counts.prChecks,
      counts.prComments,
      obs.checksSkeletons,
      obs.commentsSkeletons
    ]).toEqual([2, 2, 0, 0])
    await act(async () => {
      pendingChecks.resolve([makeCheck('current', 99)])
      pendingComments.resolve([makeComment(201, 'alex', 'Refreshed comment body')])
      await manualRefreshPromise
    })
    await tick()
    expect([counts.prChecks, counts.prComments, ...expectLoading(obs)]).toEqual([
      2,
      2,
      false,
      false
    ])
    expect(checkNames(obs)).toEqual(['current'])
    expect(commentBodies(obs)).toEqual(['Refreshed comment body'])
  })

  it('gates GitHub entry, wake, comment, and conflict reads when returning with a non-GitHub linked review', async () => {
    const { counts } = setupIpcHarness()
    const wtGitHub = seedSinglePR('wt-provider', { mergeable: 'CONFLICTING' })
    const obs = await mountWarm(wtGitHub)
    expect([counts.prChecks, counts.prComments]).toEqual([1, 1])
    const baseline = { ...counts }
    const wtBitbucket = makeWorktree('wt-provider', 'feature-42', 'head-1', {
      linkedBitbucketPR: 77
    })
    act(() => useAppStore.setState({ worktreesByRepo: { [REPO.id]: [wtBitbucket] } }))
    await leaveAndReturn(wtBitbucket, obs, 16_000)
    await tick()
    expectZeroDeltas(counts, baseline)
  })

  it('fences comment edits and deletes against an in-flight comments read so stale data never reverts on return', async () => {
    const { holdComments, releaseComments } = setupIpcHarness()
    const wt = seedSinglePR('wt-race')
    const obs = await mountWarm(wt)

    const runRace = async (mutate: () => Promise<unknown>, check: () => void) => {
      const inflight = holdComments()
      const read = startAct(() =>
        obs.latestGroups!.reviewData.fetchComments({ force: true, userRefresh: true })
      )
      await act(async () => void (await mutate()))
      await act(async () => {
        inflight.resolve(COMMENT_SAMPLE)
        await read
      })
      check()
      releaseComments()
      await leaveAndReturn(wt, obs)
      check()
    }

    await runRace(
      () =>
        obs.latestGroups!.commentActions.handleEditComment(
          COMMENT_SAMPLE[0],
          'Edited while read in flight'
        ),
      () =>
        expect(commentBodies(obs)).toEqual(['Edited while read in flight', 'Second comment body'])
    )
    await runRace(
      () => obs.latestGroups!.commentActions.handleDeleteComment(COMMENT_SAMPLE[1]),
      () => expect(commentIds(obs)).toEqual([101])
    )
    await tick()
  })

  it('settles an in-flight forced comments read cleanly after >200 unrelated PR comment edits', async () => {
    const pendingRead = setupIpcHarness().holdComments()
    seedSinglePR('wt-evict')
    const { patchCachedPRComments, readPRComments } = useAppStore.getState()
    const opts = { repoId: REPO.id, repoOwnerExecutionHostId: 'local', prRepo: PR_REPO }

    const patchRange = (from: number, to: number) => {
      for (let prNum = from; prNum < to; prNum += 1) {
        patchCachedPRComments(REPO.path, prNum, (entries) => entries, opts)
      }
    }
    patchCachedPRComments(REPO.path, 42, (entries) => entries, opts)
    patchRange(1000, 1199)
    const readPromise = readPRComments(REPO.path, 42, { ...opts, force: true })
    patchRange(1199, 1210)
    pendingRead.resolve(COMMENT_SAMPLE)
    expect((await readPromise)?.map((c) => c.id)).toEqual([101, 102])
    expect(inflightCommentsRequests.has(repoKeyFor(prCommentsCacheSuffix(42, PR_REPO)))).toBe(false)
  })

  it('does not serve a legacy checksCache entry whose headSha does not match the current PR head', async () => {
    const { counts } = setupIpcHarness({ checks: [makeCheck('new-head-check', 2)] })
    const wt = seedSinglePR('wt-legacy', { headSha: 'sha-42-v2' })
    const legacyKey = repoKeyFor(prChecksCacheSuffix(42, PR_REPO))
    useAppStore.setState({
      checksCache: {
        [legacyKey]: { data: CHECK_SAMPLE, fetchedAt: Date.now(), headSha: 'sha-42-v1' }
      }
    })
    const obs = makeObs()
    renderProbe(wt, obs)
    expect([
      obs.latestGroups?.checksRead.checks,
      obs.latestGroups?.checksRead.checksLoaded
    ]).toEqual([[], false])
    await tick()
    expect([counts.prChecks, checkNames(obs)]).toEqual([1, ['new-head-check']])
  })

  it.each([10, 100])(
    'persists %d comment edits and a delete into commentsCache with 0 extra comments reads on return',
    async (edits) => {
      const { counts, ghApi } = setupIpcHarness()
      const wt = seedSinglePR('wt-mut')
      const obs = await mountWarm(wt)
      expect(counts.prComments).toBe(1)

      for (let i = 1; i <= edits; i += 1) {
        await act(() =>
          obs.latestGroups!.commentActions.handleEditComment(COMMENT_SAMPLE[0], `Edit ${i}`)
        )
      }
      await leaveAndReturn(wt, obs)
      expect(commentBodies(obs)).toEqual([`Edit ${edits}`, 'Second comment body'])

      await act(() => obs.latestGroups!.commentActions.handleDeleteComment(COMMENT_SAMPLE[1]))
      await leaveAndReturn(wt, obs)
      expect(commentIds(obs)).toEqual([101])
      await tick()
      expect([ghApi.updateIssueCommentBySlug.mock.calls.length, counts.prComments]).toEqual([
        edits,
        1
      ])
    }
  )

  it('settles visible manual Refresh immediately once checks and comments resolve even while workItemDetails stays pending', async () => {
    const { counts, wakeFlags, holdDetails } = setupIpcHarness({ defaultDetails: true })
    const wt = seedSinglePR('wt-refresh-nonblocking')
    const obs = await mountWarm(wt)
    const pendingDetails = holdDetails()
    let refreshSettled = false
    const refreshPromise = startAct(() =>
      obs.latestGroups!.manualRefresh.handleRefresh().then(() => {
        refreshSettled = true
      })
    )
    await tick()
    await refreshPromise
    expect([
      refreshSettled,
      obs.latestGroups?.refreshState.isRefreshing,
      obs.latestGroups?.refreshState.refreshInFlightRef.current,
      counts.workItemDetails,
      wakeFlags.at(-1)
    ]).toEqual([true, false, false, 1, true])
    const detailsKey = getSidebarWorkItemDetailsCacheKey(REPO, makePR(42))
    expect(workItemDetailsCache.get(detailsKey)?.pending).toBeDefined()
    await act(async () => {
      pendingDetails.resolve(makeDetails(makePR(42), 'warmed after refresh'))
      await Promise.resolve()
    })
    expect(workItemDetailsCache.get(detailsKey)?.details?.body).toBe('warmed after refresh')
  })
})

function DetailsProbe({ worktree, obs }: { worktree: Worktree; obs: { sk: number } }): null {
  const groups = useChecksPanelGroups({
    isPanelVisible: true,
    activeWorktree: worktree,
    activeWorktreeId: worktree.id
  })
  const githubPr = groups.review.activeReview?.provider === 'github' ? groups.review.pr : null
  const detailsHook = usePullRequestSidebarDetails(
    groups.workspace.repo,
    githubPr,
    groups.panel.isPanelVisible,
    groups.eligibility.prFetchedAt
  )
  const derived = derivePullRequestSidebarDetailsState({
    isGitHub: Boolean(githubPr && groups.workspace.repo),
    details: detailsHook.details,
    detailsLoading: detailsHook.loading,
    detailsError: detailsHook.error,
    reviewDecision: groups.review.activeReview?.reviewDecision,
    checks: groups.checksRead.checks,
    gitLabPipelineCheck: groups.checksRead.gitLabPipelineCheck,
    checksLoaded: groups.checksRead.checksLoaded,
    checksLoading: groups.checksRead.checksLoading,
    coldChecks: false,
    checksError: groups.checksRead.checksError,
    commentsCount: groups.commentsRead.comments.length,
    commentsLoaded: groups.commentsRead.commentsLoaded,
    commentsLoading: groups.commentsRead.commentsLoading,
    coldComments: false,
    commentsError: groups.commentsRead.commentsError
  })
  const showing =
    Boolean(githubPr) && (derived.description.status === 'loading' || detailsHook.loading)
  useLayoutEffect(() => {
    obs.sk += Number(showing)
  }, [showing, obs])
  return null
}

const renderDetailsProbes = (entries: [string, Worktree | null][], obs: { sk: number }) =>
  act(() => {
    root.render(
      <ConfirmationDialogContext.Provider value={ALWAYS_CONFIRM}>
        {entries.map(([k, wt]) => (wt ? <DetailsProbe key={k} worktree={wt} obs={obs} /> : null))}
      </ConfirmationDialogContext.Provider>
    )
  })
const renderDetails = (wt: Worktree | null, obs: { sk: number }) =>
  renderDetailsProbes([['single', wt]], obs)

describe('pull request sidebar details revisit scale contract', () => {
  it.each([10, 100])(
    'keeps total details reads at 1 and commits 0 skeletons across %d leave/return cycles inside 15s',
    async (cycles) => {
      const addWin = vi.spyOn(window, 'addEventListener')
      const removeWin = vi.spyOn(window, 'removeEventListener')
      const addDoc = vi.spyOn(document, 'addEventListener')
      const removeDoc = vi.spyOn(document, 'removeEventListener')
      const { counts, wakeFlags } = setupIpcHarness({ defaultDetails: true })
      const wtA = makeWorktree('wt-a', 'feature-42', 'head-a')
      const wtOther = makeWorktree('wt-other', 'clean-branch', 'head-other')
      seedStoreForPRs([wtA, wtOther], [['feature-42', makePR(42)]])
      const obs = { sk: 0 }
      renderDetails(wtA, obs)
      await tick()
      expect([counts.workItemDetails, wakeFlags]).toEqual([1, [undefined]])
      obs.sk = 0
      for (let i = 0; i < cycles; i += 1) {
        renderDetails(i % 2 === 0 ? null : wtOther, obs)
        await tick(50)
        renderDetails(wtA, obs)
        await tick(50)
      }
      expect([counts.workItemDetails, obs.sk]).toEqual([1, 0])
      renderDetails(null, obs)
      expect(vi.getTimerCount()).toBe(0)
      expect(removeWin.mock.calls.length).toBeGreaterThanOrEqual(addWin.mock.calls.length)
      expect(removeDoc.mock.calls.length).toBeGreaterThanOrEqual(addDoc.mock.calls.length)
      addWin.mockRestore()
      removeWin.mockRestore()
      addDoc.mockRestore()
      removeDoc.mockRestore()
    }
  )

  it('dedupes overlapping cold mounts to 1 read, keeps details cached past 15s, revalidates once on updatedAt, and caps cache at 50', async () => {
    const { counts, holdDetails, releaseDetails } = setupIpcHarness({ defaultDetails: true })
    const deferred = holdDetails()
    const wt = seedSinglePR('wt-details-overlap')
    const obs = { sk: 0 }
    renderDetailsProbes(
      Array.from({ length: 10 }, (_, idx): [string, Worktree] => [`d-${idx}`, wt]),
      obs
    )
    await tick()
    expect(counts.workItemDetails).toBe(1)
    await act(async () => {
      deferred.resolve(makeDetails(makePR(42)))
      await Promise.resolve()
    })
    releaseDetails()
    renderDetails(null, obs)
    obs.sk = 0
    await tick(16_000)
    renderDetails(wt, obs)
    await tick()
    expect([counts.workItemDetails, obs.sk]).toEqual([1, 0])
    await tick(1_000)
    const key = prKeyFor('feature-42')
    act(() =>
      useAppStore.setState((s) => ({
        prCache: {
          ...s.prCache,
          [key]: { data: makePR(42, { updatedAt: '2026-12-16T10:05:00Z' }), fetchedAt: Date.now() }
        }
      }))
    )
    await tick()
    expect([counts.workItemDetails, obs.sk]).toEqual([2, 0])
    const worktrees = Array.from({ length: 60 }, (_, idx) =>
      makeWorktree(`wt-cap-${idx + 1}`, `branch-${idx + 1}`)
    )
    seedStoreForPRs(
      worktrees,
      worktrees.map((_w, idx): [string, PRInfo] => [`branch-${idx + 1}`, makePR(idx + 1)])
    )
    for (const w of worktrees) {
      renderDetails(w, obs)
      await tick(5)
    }
    expect(workItemDetailsCache.size).toBe(50)
  })
})
