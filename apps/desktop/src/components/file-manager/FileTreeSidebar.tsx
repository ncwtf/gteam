import type { MouseEvent } from 'react';
import type { Project, TeamConnection } from '@gteam/shared';
import { isProjectArchived, sortArchivedProjects } from '../../lib/projectArchive';
import { confirmAction } from '../../lib/confirmDialog';
import FileTypeIcon from '../FileTypeIcon';
import type { Location, TreeNode } from './types';

interface FileTreeSidebarProps {
  width: number;
  connection: TeamConnection;
  needsReconnect?: boolean;
  projectsLoaded?: boolean;
  projectsError?: string | null;
  projects: Project[];
  treeNodes: TreeNode[];
  currentLocation: Location | null;
  showArchivedProjects: boolean;
  onToggleArchivedProjects: () => void;
  onShowArchivedProjects: () => void;
  onArchiveProject: (projectId: string, archived: boolean) => Promise<void>;
  onCreateProject: () => void;
  onSelectNode: (node: TreeNode) => void;
  onToggleNode: (node: TreeNode) => void;
  onNodeContextMenu: (e: MouseEvent, node: TreeNode) => void;
  onError: (message: string) => void;
  onStartResize: () => void;
}

export default function FileTreeSidebar({
  width,
  connection,
  needsReconnect,
  projectsLoaded,
  projectsError,
  projects,
  treeNodes,
  currentLocation,
  showArchivedProjects,
  onToggleArchivedProjects,
  onShowArchivedProjects,
  onArchiveProject,
  onCreateProject,
  onSelectNode,
  onToggleNode,
  onNodeContextMenu,
  onError,
  onStartResize
}: FileTreeSidebarProps) {
  const renderTreeNode = (node: TreeNode, depth: number = 0): JSX.Element => {
    const isSelected = currentLocation &&
      ((node.type === 'project' && currentLocation.type === 'project' && currentLocation.projectId === node.projectId) ||
       (node.type === 'global' && currentLocation.type === 'global' && currentLocation.projectId === node.projectId) ||
       (node.type === 'requirement' && currentLocation.type === 'requirement' && currentLocation.requirement?.id === node.requirementData?.id) ||
       (node.type === 'stage' && currentLocation.type === 'stage' && currentLocation.requirement?.id === node.requirementData?.id && currentLocation.stageName === node.stageName) ||
       (node.type === 'folder' && currentLocation.type === 'folder' && currentLocation.folder?.id === node.folderData?.id));

    return (
      <div key={node.id} className="tree-node-container">
        <div
          className={`tree-node ${isSelected ? 'selected' : ''}`}
          style={{ paddingLeft: `${depth * 16 + 8}px` }}
          onClick={() => onSelectNode(node)}
          onContextMenu={(e) => onNodeContextMenu(e, node)}
        >
          <span
            className="tree-disclosure"
            onClick={(e) => {
              e.stopPropagation();
              onToggleNode(node);
            }}
          >
            {node.expanded ? '▾' : '▸'}
          </span>
          <span className="tree-icon"><FileTypeIcon kind="folder" /></span>
          <span className="tree-label">{node.label}</span>
        </div>
        {node.expanded && node.children.map((child) => renderTreeNode(child, depth + 1))}
      </div>
    );
  };

  const selectedProjectId = currentLocation && 'projectId' in currentLocation ? currentLocation.projectId : undefined;
  const selectedProject = selectedProjectId ? projects.find((item) => item.id === selectedProjectId) : undefined;
  const selectedArchived = isProjectArchived(selectedProject);

  const activeNodes = treeNodes.filter((node) => !isProjectArchived(projects.find((item) => item.id === node.projectId)));
  const archivedNodes = sortArchivedProjects(
    treeNodes
      .map((node) => {
        const project = projects.find((item) => item.id === node.projectId);
        return project && isProjectArchived(project) ? { node, archivedAt: project.archivedAt } : null;
      })
      .filter((item): item is { node: TreeNode; archivedAt: Date | string | null } => item != null)
  ).map((item) => item.node);

  return (
    <>
      <div className="file-manager-tree" style={{ width: `${width}px` }}>
        <div
          className="tree-header"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
        >
          <span>项目组</span>
          <span style={{ display: 'flex', gap: '4px' }}>
            <button
              type="button"
              className="btn-secondary tree-archive-btn"
              style={{ fontSize: '12px', padding: '4px 8px' }}
              title={selectedProject
                ? `${selectedArchived ? '取消归档' : '归档'}项目组「${selectedProject.name}」（也可在项目组上右键）`
                : '先在下面选中一个项目组，再点这里归档；也可以在项目组上右键 →「归档」'}
              onClick={() => {
                if (!selectedProject) {
                  onError('先在左侧选中一个项目组，再点「归档」；也可以在项目组上右键 →「归档」。归档后的项目组在列表底部「已归档」里，按归档日期（年月日前缀）排序。');
                  return;
                }
                const verb = selectedArchived ? '取消归档' : '归档';
                void confirmAction({
                  title: `${verb}项目组`,
                  message: `${verb}项目组「${selectedProject.name}」？`,
                  confirmText: verb
                }).then((confirmed) => {
                  if (!confirmed) return;
                  onShowArchivedProjects();
                  void onArchiveProject(selectedProject.id, !selectedArchived);
                });
              }}
            >
              {selectedArchived ? '取消归档' : '归档'}
            </button>
            <button
              onClick={onCreateProject}
              className="btn-secondary"
              style={{ fontSize: '12px', padding: '4px 8px' }}
              title="新建项目组"
            >
              +
            </button>
          </span>
        </div>
        <div className="tree-content">
          {treeNodes.length === 0 && projectsLoaded === false && connection.token ? (
            <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '13px' }}>
              正在加载项目组…
            </div>
          ) : treeNodes.length === 0 && (needsReconnect || projectsError) ? (
            <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '13px' }}>
              {needsReconnect ? '重新登录后显示项目组' : `项目组加载失败：${projectsError}`}
            </div>
          ) : treeNodes.length === 0 ? (
            <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-secondary)' }}>
              <div style={{ fontSize: '13px', marginBottom: '12px' }}>还没有项目组</div>
              <button
                onClick={onCreateProject}
                className="btn"
                style={{ fontSize: '13px', padding: '6px 12px' }}
              >
                新建项目组
              </button>
            </div>
          ) : (
            <>
              {activeNodes.map((node) => renderTreeNode(node))}
              <button
                type="button"
                className="tree-section-label tree-section-toggle"
                aria-expanded={showArchivedProjects}
                onClick={onToggleArchivedProjects}
                title="归档后的项目组按归档日期排序，名称前加年月日"
              >
                {showArchivedProjects ? '▾' : '▸'} 已归档（{archivedNodes.length}）
              </button>
              {showArchivedProjects && (archivedNodes.length > 0
                ? archivedNodes.map((node) => renderTreeNode(node))
                : (
                  <div className="tree-section-hint">
                    暂无。选中项目组后点上方「归档」，或在项目组上右键 →「归档」。
                  </div>
                ))}
            </>
          )}
        </div>
      </div>
      <div
        className="resize-handle"
        onMouseDown={onStartResize}
      />
    </>
  );
}
