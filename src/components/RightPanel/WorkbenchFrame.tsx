import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useThemeStore } from '$stores/theme';

const MIN_WIDTH = 280;
const MAX_WIDTH = 760;
const DEFAULT_WIDTH = 420;
const FILES_WIDTH = 600;
// The CSS maximum already reserves 440px for chat. Keep additional
// reading room unless the user explicitly drags the divider.
const CHAT_RESERVE = 144;
const WIDTH_KEY = 'workbenchWidth';
const COMPACT_QUERY = '(max-width: 1050px)';

export function useCompactWorkbench() {
  const [compact, setCompact] = useState(() => window.matchMedia?.(COMPACT_QUERY)?.matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(COMPACT_QUERY);
    if (!query) return;
    const update = () => setCompact(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return compact;
}

function loadWidth() {
  try {
    const saved = localStorage.getItem(WIDTH_KEY);
    if (saved === null) return null;
    const width = Number(saved);
    if (Number.isFinite(width)) return Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));
  } catch { /* The default still works without local storage. */ }
  return null;
}

export function WorkbenchFrame({ children, compact, panel, files }: {
  children: ReactNode; compact: boolean; panel: RefObject<HTMLElement>; files: boolean;
}) {
  const layout = useThemeStore((state) => state.layout);
  const [customWidth, setCustomWidth] = useState(loadWidth);
  const [maximum, setMaximum] = useState(MAX_WIDTH);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ id: number; startX: number; startWidth: number; preferred: number | null; width: number } | null>(null);
  const defaultWidth = files ? Math.max(DEFAULT_WIDTH, Math.min(FILES_WIDTH, maximum - CHAT_RESERVE)) : DEFAULT_WIDTH;
  const width = Math.min(customWidth ?? defaultWidth, maximum);

  useLayoutEffect(() => {
    function measureLimit() {
      if (!panel.current) return;
      const limit = parseFloat(getComputedStyle(panel.current).maxWidth);
      setMaximum(Number.isFinite(limit) ? Math.floor(limit) : MAX_WIDTH);
    }
    measureLimit();
    window.addEventListener('resize', measureLimit);
    return () => window.removeEventListener('resize', measureLimit);
  }, [layout, panel, compact]);

  function saveWidth(next: number | null) {
    setCustomWidth(next);
    try {
      if (next === null) localStorage.removeItem(WIDTH_KEY);
      else localStorage.setItem(WIDTH_KEY, String(next));
    } catch { /* Keep the new size for this open panel. */ }
  }

  function endDrag(pointerId: number) {
    const active = drag.current;
    if (active?.id !== pointerId) return;
    drag.current = null;
    setResizing(false);
    if (active.width === active.startWidth) setCustomWidth(active.preferred);
    else saveWidth(active.width);
  }

  return (
    <aside ref={panel} id="conversation-workbench" className="right-panel" aria-label="工作侧栏"
      style={{
        '--right-panel-width': `${customWidth ?? defaultWidth}px`,
        '--workbench-width-floor': `${MIN_WIDTH}px`,
        '--workbench-width-ceiling': `${MAX_WIDTH}px`,
      } as CSSProperties}>
      {!compact && <div className="workbench-resize-handle" role="separator" tabIndex={0}
        aria-label="调整工作台宽度" aria-orientation="vertical" aria-controls="conversation-workbench"
        aria-valuemin={MIN_WIDTH} aria-valuemax={maximum} aria-valuenow={width} aria-valuetext={`${width} 像素`}
        title="拖动调整宽度，双击恢复默认" data-resizing={resizing || undefined}
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, startX: event.clientX, startWidth: width, preferred: customWidth, width };
          setResizing(true);
        }}
        onPointerMove={(event) => {
          const active = drag.current;
          if (active?.id !== event.pointerId) return;
          const next = Math.round(active.startWidth + active.startX - event.clientX);
          active.width = Math.max(MIN_WIDTH, Math.min(maximum, next));
          setCustomWidth(active.width);
        }}
        onPointerUp={(event) => endDrag(event.pointerId)}
        onPointerCancel={(event) => endDrag(event.pointerId)}
        onLostPointerCapture={(event) => endDrag(event.pointerId)}
        onDoubleClick={() => saveWidth(null)}
        onKeyDown={(event) => {
          const next = event.key === 'ArrowLeft' ? width + 16 : event.key === 'ArrowRight' ? width - 16
            : event.key === 'Home' ? MIN_WIDTH : event.key === 'End' ? maximum : null;
          if (next === null) return;
          event.preventDefault();
          const bounded = Math.max(MIN_WIDTH, Math.min(maximum, next));
          if (bounded !== width) saveWidth(bounded);
        }} />}
      {children}
    </aside>
  );
}
