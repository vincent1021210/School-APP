import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ContactBookApiError,
  ensureTodayReady,
  fetchDailySummary,
  isSameCalendarDay,
  loadCachedSummary,
  loadLastSyncAt,
  localTodayKey,
  markEnsuredToday,
  normalizeDateKey,
  shiftDateKey,
  shouldForceEnsureToday,
  syncFromLegacyBoard,
} from '../api/contactBook'
import type { DailySummary, FetchStatus } from '../types'

const POLL_MS = 15 * 60 * 1000
const EMPTY_POLL_MS = 2.5 * 60 * 1000

function applySyncMessage(
  source?: string,
  message?: string | null,
  noticeCount?: number,
): string | null {
  const hasToday = (noticeCount ?? 0) > 0
  if (source === 'unreachable' && hasToday) return null
  if (
    source === 'empty' ||
    source === 'legacy_sheet_error' ||
    source === 'rolled_forward'
  ) {
    return message ?? null
  }
  if (source === 'unreachable') return message ?? null
  return null
}

/**
 * 先顯示本機快取（瞬間出畫面），背景再拉新資料（stale-while-revalidate）
 * enabled=false 時不自動拉取（未登入閘道用）
 * 左右鍵可切換瀏覽不同日期的聯絡簿。
 */
export function useDailySummary(enabled = true) {
  const [viewDate, setViewDate] = useState(() => localTodayKey())
  const [summary, setSummary] = useState<DailySummary | null>(() =>
    enabled ? loadCachedSummary() : null,
  )
  const [status, setStatus] = useState<FetchStatus>(() =>
    enabled && loadCachedSummary() ? 'ok' : 'idle',
  )
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(() =>
    enabled ? loadLastSyncAt() : null,
  )
  const [refreshing, setRefreshing] = useState(false)
  const [syncingLegacy, setSyncingLegacy] = useState(false)
  const [changingDay, setChangingDay] = useState(false)
  const calendarDayRef = useRef(localTodayKey())
  const viewDateRef = useRef(viewDate)
  viewDateRef.current = viewDate

  const applySummary = useCallback((data: DailySummary, opts?: { allowEmpty?: boolean }) => {
    setSummary((prev) => {
      if (
        !opts?.allowEmpty &&
        data.notices.length === 0 &&
        prev &&
        prev.notices.length > 0 &&
        normalizeDateKey(prev.dateLabel) === normalizeDateKey(data.dateLabel)
      ) {
        return prev
      }
      return data
    })
    setLastSyncAt(data.updatedAt ?? new Date().toISOString())
    setStatus('ok')
  }, [])

  const loadDate = useCallback(
    async (dateKey: string, opts?: { silent?: boolean; allowEmpty?: boolean }) => {
      const key = normalizeDateKey(dateKey) || localTodayKey()
      const silent = Boolean(opts?.silent) && Boolean(summary)
      if (!silent) setStatus('loading')
      else setRefreshing(true)
      setErrorMessage(null)
      try {
        const data = await fetchDailySummary(key)
        applySummary(data, { allowEmpty: opts?.allowEmpty ?? true })
        setViewDate(normalizeDateKey(data.dateLabel) || key)
      } catch (err) {
        if (silent && summary) {
          setErrorMessage(err instanceof Error ? err.message : '背景更新失敗')
          setStatus('ok')
          return
        }
        if (err instanceof ContactBookApiError && err.code === 'needs_api') {
          setStatus('needs_api')
          setErrorMessage(err.message)
          return
        }
        setStatus('error')
        setErrorMessage(err instanceof Error ? err.message : '同步失敗')
      } finally {
        setRefreshing(false)
      }
    },
    [applySummary, summary],
  )

  const refresh = useCallback(
    async (opts?: { silent?: boolean }) => {
      await loadDate(viewDateRef.current, {
        silent: opts?.silent,
        allowEmpty: !isSameCalendarDay(viewDateRef.current),
      })
    },
    [loadDate],
  )

  const ensureToday = useCallback(
    async (force: boolean) => {
      const result = await ensureTodayReady(force)
      if (result.summary) {
        // 只有正在看「今天」時才套用 ensure 結果，避免蓋掉左右切到的歷史日
        if (isSameCalendarDay(viewDateRef.current)) {
          applySummary(result.summary, { allowEmpty: true })
          setViewDate(localTodayKey())
        }
        markEnsuredToday()
        calendarDayRef.current = localTodayKey()
      }
      const msg = applySyncMessage(
        result.source,
        result.message,
        result.noticeCount ?? result.summary?.notices.length,
      )
      if (msg && isSameCalendarDay(viewDateRef.current)) setErrorMessage(msg)
      else if (result.summary && isSameCalendarDay(viewDateRef.current)) {
        setErrorMessage(null)
      }
      return result
    },
    [applySummary],
  )

  const syncLegacy = useCallback(async () => {
    setSyncingLegacy(true)
    setErrorMessage(null)
    try {
      const result = await ensureToday(true)
      if (!result.summary) {
        const data = await fetchDailySummary(localTodayKey())
        applySummary(data, { allowEmpty: true })
        setViewDate(localTodayKey())
        markEnsuredToday()
      } else {
        setViewDate(localTodayKey())
      }
    } catch (err) {
      try {
        const fallback = await syncFromLegacyBoard()
        if (fallback.summary) {
          applySummary(fallback.summary, { allowEmpty: true })
          setViewDate(localTodayKey())
          markEnsuredToday()
          return
        }
      } catch {
        /* fall through */
      }
      setStatus('error')
      setErrorMessage(err instanceof Error ? err.message : '準備今日資料失敗')
    } finally {
      setSyncingLegacy(false)
    }
  }, [applySummary, ensureToday])

  /** 左：減一天；右：加一天 */
  const shiftDay = useCallback(
    async (delta: -1 | 1) => {
      setChangingDay(true)
      setErrorMessage(null)
      try {
        const next = shiftDateKey(viewDateRef.current, delta)
        await loadDate(next, { allowEmpty: true })
      } finally {
        setChangingDay(false)
      }
    },
    [loadDate],
  )

  const goToday = useCallback(async () => {
    setChangingDay(true)
    setErrorMessage(null)
    try {
      await loadDate(localTodayKey(), { allowEmpty: true })
    } finally {
      setChangingDay(false)
    }
  }, [loadDate])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    ;(async () => {
      const force = shouldForceEnsureToday()
      try {
        await ensureToday(force)
      } catch {
        /* 後續 refresh 會再試 */
      }
      if (!cancelled) await loadDate(localTodayKey(), { silent: true, allowEmpty: true })
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled])

  const noticeCount = summary?.notices.length ?? 0
  const viewingToday = isSameCalendarDay(viewDate)

  useEffect(() => {
    if (!enabled) return

    const tick = () => {
      const today = localTodayKey()
      const empty = (loadCachedSummary()?.notices.length ?? 0) === 0
      // 跨日或今天空白：只在瀏覽「今天」時自動同步
      if (viewDateRef.current === calendarDayRef.current || isSameCalendarDay(viewDateRef.current)) {
        if (today !== calendarDayRef.current || shouldForceEnsureToday() || empty) {
          calendarDayRef.current = today
          void ensureToday(true).then(() => loadDate(today, { silent: true, allowEmpty: true }))
          return
        }
        void loadDate(viewDateRef.current, { silent: true, allowEmpty: true })
      }
    }

    const interval = viewingToday && noticeCount === 0 ? EMPTY_POLL_MS : POLL_MS
    const timer = window.setInterval(tick, interval)
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick()
    }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [enabled, ensureToday, loadDate, noticeCount, viewingToday])

  return {
    summary,
    status,
    errorMessage,
    lastSyncAt,
    refreshing,
    syncingLegacy,
    changingDay,
    viewDate,
    viewingToday,
    refresh: () => refresh({ silent: false }),
    syncLegacy,
    shiftDay,
    goToday,
    noticeCount,
    subjectCount: summary?.subjects.length ?? 0,
  }
}
