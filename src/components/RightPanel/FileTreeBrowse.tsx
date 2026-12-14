import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { WorkDirEntry } from '$lib/commands/file';

const PAGE_SIZE = 80;

const rowButton = '.workbench-root-folder, .file-item, .file-tree-more > button';

export function navigateFileTree(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
  const target = event.target;
  const tree = event.currentTarget.querySelector('.workbench-tree-content:not([hidden]), .workbench-folder-tree > .file-tree');
  if (!tree) return;

  if (target instanceof HTMLInputElement && event.key === 'ArrowDown') {
    const first = tree.querySelector<HTMLButtonElement>(rowButton);
    if (first) { event.preventDefault(); first.focus(); }
    return;
  }
  if (!(target instanceof HTMLButtonElement) || !target.matches(rowButton) || !tree.contains(target)) return;
  switch (event.key) {
    case 'ArrowRight': {
      const expanded = target.getAttribute('aria-expanded');
      if (expanded === 'false') {
        target.click();
      } else if (expanded === 'true') {
        const folder = target.closest('.file-tree-node, .workbench-tree-content');
        folder?.querySelector<HTMLButtonElement>(':scope > ul .file-item')?.focus();
      }
      break;
    }
    case 'ArrowLeft': {
      if (target.getAttribute('aria-expanded') === 'true') {
        target.click();
      } else {
        const folder = target.closest('ul')?.parentElement;
        folder?.querySelector<HTMLButtonElement>(':scope > .file-tree-row > .file-item, :scope > .workbench-root-folder')?.focus();
      }
      break;
    }
    case 'ArrowUp':
    case 'ArrowDown':
    case 'Home':
    case 'End': {
      const rows = Array.from(tree.querySelectorAll<HTMLButtonElement>(rowButton));
      const index = rows.indexOf(target);
      const destinations = { Home: 0, End: rows.length - 1, ArrowUp: index - 1, ArrowDown: index + 1 };
      rows[destinations[event.key]]?.focus();
      break;
    }
    default: return;
  }
  event.preventDefault();
}

export function pathForChildLevel(path: string | undefined, parentPath = '') {
  if (!path) return undefined;
  const prefix = parentPath ? `${parentPath}/` : '';
  return path.startsWith(prefix) ? prefix + path.slice(prefix.length).split('/', 1)[0] : undefined;
}

export function FileTreePage({ entries, requiredEntryPath, renderEntry }: {
  entries: WorkDirEntry[];
  requiredEntryPath?: string;
  renderEntry: (entry: WorkDirEntry) => ReactNode;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const moreRow = useRef<HTMLLIElement>(null);
  const focusAfterMore = useRef<Element | null>(null);
  const requiredIndex = requiredEntryPath ? entries.findIndex(({ path }) => path === requiredEntryPath) : -1;
  const shown = entries.slice(0, limit);
  if (requiredIndex >= limit) shown.push(entries[requiredIndex]);

  useLayoutEffect(() => {
    const previousRow = focusAfterMore.current;
    focusAfterMore.current = null;
    previousRow?.nextElementSibling?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [limit]);

  return <>
    {shown.map((entry) => <Fragment key={entry.path}>{renderEntry(entry)}</Fragment>)}
    {shown.length < entries.length && <li className="file-tree-more" ref={moreRow}>
      <button type="button" onClick={(event) => {
        if (event.detail === 0 || entries.length <= limit + PAGE_SIZE) {
          const lastRegularRow = requiredIndex >= limit
            ? moreRow.current?.previousElementSibling?.previousElementSibling
            : moreRow.current?.previousElementSibling;
          focusAfterMore.current = lastRegularRow ?? null;
        }
        setLimit((count) => count + PAGE_SIZE);
      }}>显示更多</button>
    </li>}
  </>;
}

export function matchingLoadedFiles(root: WorkDirEntry[], directories: ReadonlyMap<string, WorkDirEntry[]>, query: string) {
  const normalized = query.trim().toLocaleLowerCase().replace(/\\/g, '/');
  if (!normalized) return [];
  const results = new Map<string, WorkDirEntry>();
  for (const entries of [root, ...directories.values()]) {
    for (const entry of entries) {
      if (!entry.isDirectory && (entry.path.toLocaleLowerCase().includes(normalized)
        || entry.name.toLocaleLowerCase().includes(normalized))) results.set(entry.path, entry);
    }
  }
  return [...results.values()].sort((left, right) => left.path.localeCompare(right.path));
}
