import type { MouseEvent, ReactNode } from 'react';
import { filesFromDataTransfer } from '../../lib/libraryFiles';
import FileTypeIcon from '../FileTypeIcon';
import TransferQueuePanel from './TransferQueuePanel';
import type { FileItem, Location, TransferItem } from './types';
import { getDocumentPath, getFileIconKind, isDeletableFile, isDownloadableFile, libraryParentOf } from './utils';

interface FileListPaneProps {
  currentLocation: Location | null;
  loading: boolean;
  dragOver: boolean;
  onDragOverChange: (over: boolean) => void;
  paneView: 'list' | 'grid';
  onChoosePaneView: (view: 'list' | 'grid') => void;
  filteredFiles: FileItem[];
  selectedFile: FileItem | null;
  selectedIds: string[];
  selectedFiles: FileItem[];
  syncedIds: string[];
  renaming: string | null;
  newName: string;
  onNewNameChange: (value: string) => void;
  onCancelRename: () => void;
  onSaveRename: (file: FileItem) => void;
  onSelectAll: () => void;
  onBatchDelete: (files: FileItem[]) => void;
  onBatchDownload: (files: FileItem[]) => void;
  onDropUpload: (location: Location, data: DataTransfer | null) => void;
  onListBackgroundClick: (event: MouseEvent) => void;
  onFileClick: (file: FileItem, event: MouseEvent) => void;
  onFileDoubleClick: (file: FileItem) => void;
  onContextMenu: (event: MouseEvent, file: FileItem | null) => void;
  renderBackfillBadge: (file: FileItem) => ReactNode;
  transfers: TransferItem[];
  transfersCollapsed: boolean;
  onToggleTransfersCollapsed: (collapsed: boolean) => void;
  onClearCompletedTransfers: () => void;
  onCancelTransfer: (id: string) => void;
  onRetryTransfer: (id: string) => void;
}

export default function FileListPane({
  currentLocation,
  loading,
  dragOver,
  onDragOverChange,
  paneView,
  onChoosePaneView,
  filteredFiles,
  selectedFile,
  selectedIds,
  selectedFiles,
  syncedIds,
  renaming,
  newName,
  onNewNameChange,
  onCancelRename,
  onSaveRename,
  onSelectAll,
  onBatchDelete,
  onBatchDownload,
  onDropUpload,
  onListBackgroundClick,
  onFileClick,
  onFileDoubleClick,
  onContextMenu,
  renderBackfillBadge,
  transfers,
  transfersCollapsed,
  onToggleTransfersCollapsed,
  onClearCompletedTransfers,
  onCancelTransfer,
  onRetryTransfer
}: FileListPaneProps) {
  return (
    <div
      className={`file-manager-list${dragOver ? ' drag-over' : ''}`}
      tabIndex={0}
      onClick={onListBackgroundClick}
      onKeyDown={(event) => {
        if (renaming) return;
        const key = event.key;
        if ((event.metaKey || event.ctrlKey) && (key === 'a' || key === 'A')) {
          event.preventDefault();
          onSelectAll();
          return;
        }
        if (key === 'Delete' || key === 'Backspace') {
          if (selectedFiles.length === 0) return;
          event.preventDefault();
          onBatchDelete(selectedFiles);
        }
      }}
      onDragEnter={(event) => {
        if (!currentLocation || !libraryParentOf(currentLocation)) return;
        if (filesFromDataTransfer(event.dataTransfer).length === 0 && !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        onDragOverChange(true);
      }}
      onDragOver={(event) => {
        if (!currentLocation || !libraryParentOf(currentLocation)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        onDragOverChange(false);
      }}
      onDrop={(event) => {
        if (!currentLocation || !libraryParentOf(currentLocation)) return;
        event.preventDefault();
        onDragOverChange(false);
        onDropUpload(currentLocation, event.dataTransfer);
      }}
    >
      <div className="file-manager-breadcrumb">
        <span className="file-manager-breadcrumb-path">
          {currentLocation ? getDocumentPath(currentLocation) : '选择一个位置'}
        </span>
        {selectedFiles.length > 1 && (
          <div className="batch-actions">
            <span>已选 {selectedFiles.length} 项</span>
            {selectedFiles.some(isDownloadableFile) && (
              <button type="button" onClick={() => onBatchDownload(selectedFiles)}>下载</button>
            )}
            {selectedFiles.some(isDeletableFile) && (
              <button type="button" onClick={() => onBatchDelete(selectedFiles)}>删除</button>
            )}
          </div>
        )}
        <div className="pane-view-toggle" role="group" aria-label="中栏视图">
          <button
            type="button"
            className={paneView === 'list' ? 'active' : ''}
            aria-pressed={paneView === 'list'}
            onClick={() => onChoosePaneView('list')}
          >
            列表
          </button>
          <button
            type="button"
            className={paneView === 'grid' ? 'active' : ''}
            aria-pressed={paneView === 'grid'}
            onClick={() => onChoosePaneView('grid')}
          >
            平铺
          </button>
        </div>
      </div>

      {paneView === 'list' && (
        <div className="file-manager-file-list-header">
          <div className="file-manager-file-col-name">名称</div>
          <div className="file-manager-file-col-kind">种类</div>
          <div className="file-manager-file-col-modified">修改时间</div>
          <div className="file-manager-file-col-author">作者</div>
        </div>
      )}

      <div
        className={paneView === 'grid' ? 'file-manager-file-list-body file-grid-body' : 'file-manager-file-list-body'}
        onContextMenu={(e) => {
          const target = e.target as HTMLElement;
          if (
            target.classList.contains('file-manager-file-list-body') ||
            target.classList.contains('file-grid-body') ||
            target.classList.contains('file-manager-empty')
          ) {
            onContextMenu(e, null);
          }
        }}
      >
        {loading && <div className="loading">加载中...</div>}
        {!loading && filteredFiles.length === 0 && currentLocation?.type !== 'settings' && (
          <div className="file-manager-empty">此位置为空</div>
        )}
        {!loading && filteredFiles.map((file) => {
          const selected = selectedIds.includes(file.id) || selectedFile?.id === file.id;
          const synced = syncedIds.includes(file.id);
          const syncMark = synced ? (
            <span className="file-sync-mark" title="已同步到本地" aria-label="已同步到本地">✓</span>
          ) : null;
          const nameNode = renaming === file.id ? (
            <input
              type="text"
              value={newName}
              onChange={(e) => onNewNameChange(e.target.value)}
              onBlur={() => onSaveRename(file)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSaveRename(file);
                if (e.key === 'Escape') onCancelRename();
              }}
              autoFocus
              className="rename-input"
            />
          ) : paneView === 'grid' ? (
            <span className="file-grid-name">{file.name}</span>
          ) : (
            <span className="file-row-label">{file.name}</span>
          );
          if (paneView === 'grid') {
            return (
              <div
                key={file.id}
                className={`file-grid-card${selected ? ' selected' : ''}`}
                onClick={(event) => onFileClick(file, event)}
                onDoubleClick={() => onFileDoubleClick(file)}
                onContextMenu={(e) => onContextMenu(e, file)}
                onMouseDown={(event) => {
                  if (event.shiftKey || event.ctrlKey || event.metaKey) event.preventDefault();
                }}
              >
                <span className="file-grid-icon"><FileTypeIcon kind={getFileIconKind(file)} /></span>
                {nameNode}
                {renderBackfillBadge(file)}
                {syncMark}
              </div>
            );
          }
          return (
            <div
              key={file.id}
              className={`file-manager-file-row${selected ? ' selected' : ''}`}
              onClick={(event) => onFileClick(file, event)}
              onDoubleClick={() => onFileDoubleClick(file)}
              onContextMenu={(e) => onContextMenu(e, file)}
              onMouseDown={(event) => {
                if (event.shiftKey || event.ctrlKey || event.metaKey) event.preventDefault();
              }}
            >
              <div className="file-manager-file-col-name">
                <span className="file-icon-simple"><FileTypeIcon kind={getFileIconKind(file)} /></span>
                {nameNode}
                {renderBackfillBadge(file)}
                {syncMark}
              </div>
              <div className="file-manager-file-col-kind">{file.kind}</div>
              <div className="file-manager-file-col-modified">{file.modified}</div>
              <div className="file-manager-file-col-author">{file.author}</div>
            </div>
          );
        })}
      </div>

      <TransferQueuePanel
        transfers={transfers}
        collapsed={transfersCollapsed}
        onToggleCollapsed={onToggleTransfersCollapsed}
        onClearCompleted={onClearCompletedTransfers}
        onCancel={onCancelTransfer}
        onRetry={onRetryTransfer}
      />
    </div>
  );
}
