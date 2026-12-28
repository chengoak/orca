import { getRepoExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { appStoreActions } from '@/store/actions'
import { useAppStore } from '@/store/index'
import { isFresh } from '@/store/github/cache/cache-policy'
import type { CheckDetailsReadOptions } from '../refresh/use-checks-list-state'
import { useCallback, useEffect, useRef, useState } from 'react'
import { checksPanelAsyncResultKey } from '../refresh/checks-panel-async-result-key'
import { loadGitLabJobLogDetails } from '@/runtime/repository-gitlab/gitlab-job-trace-client'
import { checksPanelLoadErrorMessage } from './checks-panel-forge-owner'
import { forgeOwnerHostIdForWorkspace } from '@/runtime/source-control/forge/forge-credential-target'
import type { PRCheckDetail } from '../../../../../../shared/github/checks/check-types'
import type { PRInfo } from '../../../../../../shared/github/pull-requests/pull-request-types'
import type { ChecksPanelGroups } from '../panel/panel-groups'

function readCachedCommentsEntry(cacheKey: string) {
  return useAppStore.getState().commentsCache[cacheKey]
}

function readCachedComments(cacheKey: string) {
  return useAppStore.getState().commentsCache[cacheKey]?.data
}

export function useChecksPanelReviewData({
  workspace,
  panel,
  commentsRead,
  readTracking,
  review,
  eligibility,
  activeRead
}: Pick<
  ChecksPanelGroups,
  'workspace' | 'panel' | 'commentsRead' | 'readTracking' | 'review' | 'eligibility' | 'activeRead'
>) {
  const { branch, repo, activeWorktree } = workspace
  const { isPanelVisible } = panel
  const { commentsLoaded, setComments, setCommentsError, setCommentsLoading } = commentsRead
  const { gitLabProjectRefRef } = readTracking
  const { fetchPRCheckDetails, readPRComments: fetchPRComments } = appStoreActions
  const { activeGitLabReview, pr, prCacheKey, prNumber } = review
  const { commentsCacheKey } = eligibility
  const { isCurrentAsyncResult } = activeRead
  // GitHub comments reset only when the read below would read something else; each such change
  // reruns that read, so a reset never outlives it. GitLab comments belong to the checks timer.
  // No head SHA: a push keeps the same comments, and resetting them drops open replies and edits.
  const commentsReadIdentity = activeGitLabReview
    ? 'gitlab'
    : JSON.stringify([
        repo ? getRepoExecutionHostId(repo) : null,
        checksPanelAsyncResultKey(prCacheKey, branch, prNumber, pr?.prRepo)
      ])
  const commentsLoadedRef = useRef(commentsLoaded)
  const commentsCacheKeyRef = useRef(commentsCacheKey)
  const commentsReadIdentityRef = useRef(commentsReadIdentity)
  const commentsLoadingGenerationRef = useRef(0)
  useEffect(() => {
    commentsLoadedRef.current = commentsLoaded
    commentsCacheKeyRef.current = commentsCacheKey
    commentsReadIdentityRef.current = commentsReadIdentity
  })
  useEffect(() => {
    commentsLoadingGenerationRef.current += 1
  }, [commentsReadIdentity])
  const fetchComments = useCallback(
    async ({
      force = false,
      prNumberOverride,
      prRepoOverride,
      userRefresh = false
    }: {
      force?: boolean
      prNumberOverride?: number | null
      prRepoOverride?: PRInfo['prRepo'] | null
      /** A follow-up to a write: it must not be answered by a read begun before the write. */
      userRefresh?: boolean
    } = {}) => {
      const targetPRNumber = prNumberOverride ?? prNumber
      const targetPRRepo = prRepoOverride ?? pr?.prRepo
      if (!repo || !targetPRNumber) {
        return
      }
      const readIdentityAtStart = commentsReadIdentityRef.current
      const cached =
        prNumberOverride == null && prRepoOverride == null && commentsCacheKeyRef.current
          ? readCachedCommentsEntry(commentsCacheKeyRef.current)
          : undefined
      const willHitFreshCache = !force && !userRefresh && isFresh(cached)
      const startedLoading = !commentsLoadedRef.current || !willHitFreshCache
      let loadingGeneration: number | null = null
      if (startedLoading) {
        loadingGeneration = commentsLoadingGenerationRef.current + 1
        commentsLoadingGenerationRef.current = loadingGeneration
        setCommentsLoading(true)
      }
      try {
        const requestKey = checksPanelAsyncResultKey(
          prCacheKey,
          branch,
          targetPRNumber,
          targetPRRepo,
          pr?.headSha
        )
        const result = await fetchPRComments(repo.path, targetPRNumber, {
          force,
          repoId: repo.id,
          repoOwnerExecutionHostId: getRepoExecutionHostId(repo),
          prRepo: targetPRRepo,
          ...(userRefresh ? { userRefresh: true, wakeWslDistro: true } : {})
        })
        if (!isCurrentAsyncResult(requestKey)) {
          return
        }
        setComments(result)
      } catch (err) {
        if (
          !isCurrentAsyncResult(
            checksPanelAsyncResultKey(prCacheKey, branch, targetPRNumber, targetPRRepo, pr?.headSha)
          )
        ) {
          return
        }
        console.warn('Failed to fetch PR comments:', err)
        setComments(null)
        setCommentsError(checksPanelLoadErrorMessage(err, getRepoExecutionHostId(repo)))
      } finally {
        if (
          loadingGeneration !== null &&
          commentsLoadingGenerationRef.current === loadingGeneration &&
          commentsReadIdentityRef.current === readIdentityAtStart
        ) {
          setCommentsLoading(false)
        }
      }
    },
    [
      repo,
      prNumber,
      pr?.headSha,
      pr?.prRepo,
      prCacheKey,
      fetchPRComments,
      branch,
      isCurrentAsyncResult,
      setCommentsLoading,
      setComments,
      setCommentsError
    ]
  )

  const handleLoadCheckDetails = useCallback(
    (check: PRCheckDetail, options?: CheckDetailsReadOptions) => {
      if (!repo) {
        return Promise.resolve(null)
      }
      if (check.gitlabJobId) {
        return loadGitLabJobLogDetails({
          repoPath: repo.path,
          repoId: repo.id,
          repoOwnerExecutionHostId: forgeOwnerHostIdForWorkspace(repo, activeWorktree),
          check,
          projectRef: gitLabProjectRefRef.current
        })
      }
      return fetchPRCheckDetails(
        repo.path,
        {
          checkRunId: check.checkRunId,
          workflowRunId: check.workflowRunId,
          checkName: check.name,
          url: check.url,
          prRepo: pr?.prRepo ?? null
        },
        {
          repoId: repo.id,
          repoOwnerExecutionHostId: getRepoExecutionHostId(repo),
          ...(options?.wakeWslDistro ? { wakeWslDistro: true } : {})
        }
      )
    },
    [fetchPRCheckDetails, pr?.prRepo, repo, activeWorktree, gitLabProjectRefRef]
  )

  const [readCommentsIdentity, setReadCommentsIdentity] = useState<string | null>(null)
  if (readCommentsIdentity !== commentsReadIdentity) {
    const initialMount = readCommentsIdentity === null
    setReadCommentsIdentity(commentsReadIdentity)
    if (!activeGitLabReview) {
      const seededComments = commentsCacheKey ? readCachedComments(commentsCacheKey) : undefined
      if (!initialMount || seededComments !== undefined) {
        setComments(seededComments)
      }
      if (!initialMount) {
        setCommentsLoading(false)
      }
    }
  }

  // Read the ref at call time because async MR fetches can fill it after render.
  const getGitLabProjectRef = useCallback(() => gitLabProjectRefRef.current, [gitLabProjectRefRef])

  useEffect(() => {
    if (activeGitLabReview) {
      return
    }
    if (!repo || !prNumber) {
      setComments(undefined)
      return
    }
    if (!isPanelVisible) {
      commentsLoadingGenerationRef.current += 1
      setCommentsLoading(false)
      return
    }
    let cancelled = false
    const requestKey = checksPanelAsyncResultKey(
      prCacheKey,
      branch,
      prNumber,
      pr?.prRepo,
      pr?.headSha
    )
    const cached = commentsCacheKeyRef.current
      ? readCachedCommentsEntry(commentsCacheKeyRef.current)
      : undefined
    const startedLoading = !commentsLoadedRef.current || !isFresh(cached)
    let loadingGeneration: number | null = null
    if (startedLoading) {
      loadingGeneration = commentsLoadingGenerationRef.current + 1
      commentsLoadingGenerationRef.current = loadingGeneration
      setCommentsLoading(true)
    }
    void fetchPRComments(repo.path, prNumber, {
      repoId: repo.id,
      repoOwnerExecutionHostId: getRepoExecutionHostId(repo),
      prRepo: pr?.prRepo
    }).then(
      (result) => {
        if (!cancelled && isCurrentAsyncResult(requestKey)) {
          setComments(result)
          if (
            loadingGeneration !== null &&
            commentsLoadingGenerationRef.current === loadingGeneration
          ) {
            setCommentsLoading(false)
          }
        }
      },
      (err: unknown) => {
        if (!cancelled && isCurrentAsyncResult(requestKey)) {
          setComments(null)
          setCommentsError(checksPanelLoadErrorMessage(err, getRepoExecutionHostId(repo)))
          if (
            loadingGeneration !== null &&
            commentsLoadingGenerationRef.current === loadingGeneration
          ) {
            setCommentsLoading(false)
          }
        }
      }
    )
    return () => {
      cancelled = true
      if (
        loadingGeneration !== null &&
        commentsLoadingGenerationRef.current === loadingGeneration
      ) {
        setCommentsLoading(false)
      }
    }
  }, [
    activeGitLabReview,
    repo,
    prNumber,
    pr?.headSha,
    pr?.prRepo,
    prCacheKey,
    branch,
    isPanelVisible,
    fetchPRComments,
    isCurrentAsyncResult,
    setComments,
    setCommentsError,
    setCommentsLoading
  ])

  useEffect(() => {
    if (activeGitLabReview || !repo || !prNumber || !isPanelVisible) {
      return undefined
    }
    return window.api.gh.onWorkItemMutated((payload) => {
      const sameRepo =
        payload.repoId != null ? payload.repoId === repo.id : payload.repoPath === repo.path
      if (!sameRepo || payload.type !== 'pr' || payload.number !== prNumber) {
        return
      }
      void fetchComments({ force: true, userRefresh: true })
    })
  }, [activeGitLabReview, fetchComments, isPanelVisible, prNumber, repo])
  return { fetchComments, handleLoadCheckDetails, getGitLabProjectRef }
}

export type ChecksPanelReviewDataState = ReturnType<typeof useChecksPanelReviewData>
