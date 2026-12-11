import { formatDisplayDate, isSameCalendarDay, localTodayKey } from '../api/contactBook'
import type { DailySummary, FetchStatus } from '../types'

type Props = {
  summary: DailySummary | null
  status: FetchStatus
  errorMessage: string | null
  viewDate: string
  viewingToday: boolean
  changingDay?: boolean
  refreshing?: boolean
  onGoSync: () => void
  onShiftDay: (delta: -1 | 1) => void
  onGoToday?: () => void
  onRefresh?: () => void
}

export function TodayScreen({
  summary,
  status,
  errorMessage,
  viewDate,
  viewingToday,
  changingDay = false,
  refreshing = false,
  onGoSync,
  onShiftDay,
  onGoToday,
  onRefresh,
}: Props) {
  const notices = summary?.notices ?? []
  const subjects = summary?.subjects ?? []
  const loading = status === 'loading' && !summary
  const busy = changingDay || loading || refreshing
  const title = viewingToday ? '今日放學公佈欄' : '聯絡簿（歷史）'
  const dateText = formatDisplayDate(summary?.dateLabel || viewDate || localTodayKey())

  return (
    <section className="screen today-screen">
      <header className="page-header">
        <p className="eyebrow">班級家庭聯絡簿</p>
        <h1>{title}</h1>
        <div className="day-nav" role="group" aria-label="切換日期">
          <button
            type="button"
            className="btn day-nav-btn"
            onClick={() => onShiftDay(-1)}
            disabled={busy}
            aria-label="前一天"
          >
            ‹
          </button>
          <div className="day-nav-center">
            <p className="date-line">{dateText}</p>
            {!viewingToday && onGoToday && (
              <button
                type="button"
                className="btn ghost day-nav-today"
                onClick={onGoToday}
                disabled={busy}
              >
                回到今天
              </button>
            )}
          </div>
          <button
            type="button"
            className="btn day-nav-btn"
            onClick={() => onShiftDay(1)}
            disabled={busy}
            aria-label="後一天"
          >
            ›
          </button>
        </div>
        <p className="muted change-day-hint">
          左鍵看前一天，右鍵看後一天。昨天若沒出聯絡簿，可往左找回。
        </p>
      </header>

      {loading && (
        <div className="panel muted-panel" role="status">
          正在載入聯絡簿…
        </div>
      )}

      {status === 'needs_api' && (
        <div className="panel warn-panel" role="status">
          <p>尚未啟用 JSON 資料橋。請到「更新」依說明部署 API。</p>
          <div className="row-actions">
            <button type="button" className="btn ghost" onClick={onGoSync}>
              查看更新說明
            </button>
          </div>
        </div>
      )}

      {status === 'error' && (
        <div className="panel error-panel" role="alert">
          <p>{errorMessage ?? '載入失敗'}</p>
          <button type="button" className="btn ghost" onClick={onGoSync}>
            前往更新頁重試
          </button>
        </div>
      )}

      {status !== 'error' && status !== 'needs_api' && errorMessage && (
        <div className="panel warn-panel" role="status">
          <p>{errorMessage}</p>
        </div>
      )}

      <div className="panel">
        <h2>{viewingToday ? '今日聯絡事項' : '當日聯絡事項'}</h2>
        {notices.length === 0 ? (
          <div className="empty-notices">
            <p className="empty-copy">
              {summary
                ? `${isSameCalendarDay(summary.dateLabel) ? '今日' : '這天'}尚無聯絡事項。`
                : '尚無快取資料。請更新或切換日期。'}
            </p>
            <div className="row-actions">
              {onRefresh && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={onRefresh}
                  disabled={busy}
                >
                  {refreshing || status === 'loading' ? '更新中…' : '立即更新'}
                </button>
              )}
              <button type="button" className="btn ghost" onClick={onGoSync}>
                前往更新頁
              </button>
            </div>
          </div>
        ) : (
          <ol className="notice-list">
            {notices.map((item, index) => (
              <li key={`${index}-${item.content.slice(0, 12)}`}>{item.content}</li>
            ))}
          </ol>
        )}
      </div>

      <div className="panel">
        <h2>{viewingToday ? '今日成績登載科目' : '當日成績登載科目'}</h2>
        {subjects.length === 0 ? (
          <p className="empty-copy">各科無登載成績</p>
        ) : (
          <p className="subject-line">{subjects.join('、')}</p>
        )}
      </div>
    </section>
  )
}
