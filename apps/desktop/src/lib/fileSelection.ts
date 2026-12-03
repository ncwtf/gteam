export type SelectionMode = 'replace' | 'toggle' | 'range';

export function selectionModeFromEvent(event: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }): SelectionMode {
  if (event.shiftKey) return 'range';
  if (event.metaKey || event.ctrlKey) return 'toggle';
  return 'replace';
}

export function nextSelection(options: {
  ids: string[];
  current: string[];
  anchorId: string | null;
  targetId: string;
  mode: SelectionMode;
}): { selectedIds: string[]; anchorId: string } {
  const { ids, targetId, mode } = options;
  const current = options.current.filter((id) => ids.includes(id));

  if (mode === 'replace') {
    return { selectedIds: [targetId], anchorId: targetId };
  }

  if (mode === 'toggle') {
    const exists = current.includes(targetId);
    const selectedIds = exists ? current.filter((id) => id !== targetId) : [...current, targetId];
    return {
      selectedIds,
      anchorId: selectedIds.includes(targetId) ? targetId : (selectedIds[selectedIds.length - 1] || targetId)
    };
  }

  const anchorId = options.anchorId && ids.includes(options.anchorId) ? options.anchorId : targetId;
  const start = ids.indexOf(anchorId);
  const end = ids.indexOf(targetId);
  if (start < 0 || end < 0) {
    return { selectedIds: [targetId], anchorId: targetId };
  }
  const [from, to] = start <= end ? [start, end] : [end, start];
  return { selectedIds: ids.slice(from, to + 1), anchorId };
}

export function isSelected(selectedIds: string[], id: string): boolean {
  return selectedIds.includes(id);
}
