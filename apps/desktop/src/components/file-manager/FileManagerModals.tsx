import type { Project, ProjectFolder, Requirement, TeamConnection } from '@gteam/shared';
import type { ProjectSyncRequest } from '../../lib/localSyncRuntime';
import { engineRootForProject, type LocalSyncState } from '../../lib/localSyncState';
import RoleOnboardingModal from '../RoleOnboardingModal';
import ShareLinkDialog from '../ShareLinkDialog';
import ProjectReposDialog from '../ProjectReposDialog';
import ContextMenu, { type ContextMenuItem } from '../ContextMenu';
import MigrateProjectModal from '../MigrateProjectModal';
import CreateProjectModal from '../CreateProjectModal';
import SyncConflictDialog from '../SyncConflictDialog';
import type { ContextMenuState, Location } from './types';

interface FileManagerModalsProps {
  connection: TeamConnection;
  projects: Project[];
  allFolders: ProjectFolder[];
  projectRequirements: Record<string, Requirement[]>;
  syncState: LocalSyncState;
  teamNameForSync: string;
  currentLocation: Location | null;
  roleOnboardingOpen: boolean;
  onCloseRoleOnboarding: () => void;
  shareDialog: { targetType: 'document' | 'folder'; targetId: string; name: string } | null;
  onCloseShareDialog: () => void;
  reposDialog: { projectId: string; projectName: string } | null;
  onCloseReposDialog: () => void;
  contextMenu: ContextMenuState | null;
  onCloseContextMenu: () => void;
  contextMenuItems: ContextMenuItem[];
  migrateProjectTarget: { id: string; name: string } | null;
  onCloseMigrateProject: () => void;
  onProjectMigrated: (projectId: string) => void;
  showCreateProject: boolean;
  onCloseCreateProject: () => void;
  onProjectCreated: (project: Project) => Promise<void>;
}

export default function FileManagerModals({
  connection,
  projects,
  allFolders,
  projectRequirements,
  syncState,
  teamNameForSync,
  roleOnboardingOpen,
  onCloseRoleOnboarding,
  shareDialog,
  onCloseShareDialog,
  reposDialog,
  onCloseReposDialog,
  contextMenu,
  onCloseContextMenu,
  contextMenuItems,
  migrateProjectTarget,
  onCloseMigrateProject,
  onProjectMigrated,
  showCreateProject,
  onCloseCreateProject,
  onProjectCreated
}: FileManagerModalsProps) {
  return (
    <>
      {roleOnboardingOpen && (
        <RoleOnboardingModal
          connection={connection}
          open={roleOnboardingOpen}
          onClose={onCloseRoleOnboarding}
          isAdmin={Boolean((connection as any).isAdmin)}
        />
      )}
      {shareDialog && (
        <ShareLinkDialog
          connection={connection}
          targetType={shareDialog.targetType}
          targetId={shareDialog.targetId}
          name={shareDialog.name}
          onClose={onCloseShareDialog}
        />
      )}
      {reposDialog && (
        <ProjectReposDialog
          connection={connection}
          projectId={reposDialog.projectId}
          projectName={reposDialog.projectName}
          onClose={onCloseReposDialog}
        />
      )}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={onCloseContextMenu}
          items={contextMenuItems}
        />
      )}
      {migrateProjectTarget && (
        <MigrateProjectModal
          connection={connection}
          project={migrateProjectTarget}
          onClose={onCloseMigrateProject}
          onMigrated={() => onProjectMigrated(migrateProjectTarget.id)}
        />
      )}
      {showCreateProject && (
        <CreateProjectModal
          connection={connection}
          onClose={onCloseCreateProject}
          onCreated={onProjectCreated}
        />
      )}
      <SyncConflictDialog
        projectNames={Object.fromEntries(projects.map((project) => [project.id, project.name]))}
        getRequest={(projectId): ProjectSyncRequest | null => {
          const project = projects.find((item) => item.id === projectId);
          if (!project) return null;
          const root = engineRootForProject(syncState, {
            projectId,
            projectName: project.name,
            teamName: teamNameForSync,
            teamId: connection.teamId
          });
          if (!root) return null;
          return {
            connection,
            projectId,
            projectName: project.name,
            root,
            folders: allFolders.filter((folder) => folder.projectId === projectId),
            requirements: projectRequirements[projectId] || []
          };
        }}
      />
    </>
  );
}
