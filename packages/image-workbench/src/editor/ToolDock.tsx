import { useTranslation } from 'react-i18next'

export type Tool = 'pan' | 'select' | 'markup' | 'erase' | 'restyle' | 'resize'
export type Mode = 'polygon' | 'box' | 'stroke'
export function ToolDock({
  tool,
  choose,
  mode,
  change,
  radius,
  setRadius,
  undo,
  canUndo,
  hasVisionModel,
  analyzing,
  detectedCount,
  onAnalyze,
  onCancelAnalyze,
  onClearElements
}: {
  tool: Tool
  choose: (v: Tool) => void
  mode: Mode
  change: (m: Mode) => void
  radius: number
  setRadius: (n: number) => void
  undo: () => void
  canUndo: boolean
  hasVisionModel: boolean
  analyzing: boolean
  detectedCount: number
  onAnalyze: (forceRefresh?: boolean) => void
  onCancelAnalyze: () => void
  onClearElements: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div role="toolbar" aria-label={t('tools')} className="tool-dock">
        {(
          [
            [
              'pan',
              'V',
              'M6 12V6a1.5 1.5 0 013 0v5-8a1.5 1.5 0 013 0v8-7a1.5 1.5 0 013 0v7-4a1.5 1.5 0 013 0v8a7 7 0 01-12 5l-4-6a1.6 1.6 0 012-2l3 3'
            ],
            [
              'select',
              'S',
              'M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8L12 3z M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z'
            ],
            ['markup', 'B', 'M14 4l4-2 3 3-2 4-8 8-4-4z M10 17q0 5-8 4c3-1 0-7 5-7'],
            ['erase', 'E', 'M3 14L14 3q1-1 2 0l5 5q1 1 0 2L11 20H8l-5-5z M8 9l8 8M11 20h10'],
            [
              'restyle',
              'R',
              'M12 3a9 9 0 000 18h1.5a2.5 2.5 0 000-5H12a2 2 0 010-4h4.5A4.5 4.5 0 0012 3z M7.5 10.5h.01 M10.5 7.5h.01 M15.5 7.5h.01'
            ],
            [
              'resize',
              'C',
              'M4 9V5a1 1 0 011-1h4 M15 4h4a1 1 0 011 1v4 M20 15v4a1 1 0 01-1 1h-4 M9 20H5a1 1 0 01-1-1v-4 M8 8h8v8H8z'
            ]
          ] as const
        ).map(([id, key, path]) => (
          <button
            type="button"
            key={id}
            aria-pressed={tool === id}
            aria-keyshortcuts={key}
            title={t(id) + ' (' + key + ')'}
            onClick={() => choose(id)}>
            <svg
              aria-hidden="true"
              width="21"
              height="21"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round">
              <path d={path} />
            </svg>
            {t(id)}
          </button>
        ))}
      </div>
      {tool === 'select' && (
        <div className="canvas-subbar">
          {analyzing ? (
            <>
              <span className="muted">{t('analyzingElements')}</span>
              <button type="button" onClick={onCancelAnalyze}>
                {t('cancelAnalyze')}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="primary"
                disabled={!hasVisionModel}
                onClick={() => onAnalyze(detectedCount > 0)}>
                {detectedCount > 0 ? t('reanalyzeElements') : t('analyzeElements')}
              </button>
              {detectedCount > 0 && (
                <>
                  <span className="muted">{t('elementsCount', { count: detectedCount })}</span>
                  <button type="button" onClick={onClearElements}>
                    ✕ {t('clearElements')}
                  </button>
                </>
              )}
            </>
          )}
          <button type="button" disabled={!canUndo} onClick={undo}>
            ↶ {t('undo')}
          </button>
        </div>
      )}
      {(tool === 'markup' || tool === 'erase') && (
        <div className="canvas-subbar">
          {(['polygon', 'box', 'stroke'] as const).map((m) => (
            <button type="button" key={m} aria-pressed={mode === m} onClick={() => change(m)}>
              {t(m)}
            </button>
          ))}
          {mode === 'stroke' && (
            <label title={t('radius')}>
              <input
                aria-label={t('radius')}
                type="range"
                min="1"
                max="120"
                value={radius}
                onChange={(e) => setRadius(Number(e.target.value))}
              />
              {radius / 10}%
            </label>
          )}
          <button type="button" disabled={!canUndo} onClick={undo}>
            ↶ {t('undo')}
          </button>
        </div>
      )}
    </>
  )
}
