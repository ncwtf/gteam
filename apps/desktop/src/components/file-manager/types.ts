import type {
  TeamConnection,
  Requirement,
  RequirementStage,
  VersionedDocument,
  Issue,
  AppNotification,
  ProjectFolder
} from '@gteam/shared';
import type { LibraryParent } from '../../lib/libraryFiles';

export interface FileManagerAppProps {
  connection: TeamConnection;
  onAddTeam: () => void;
  needsReconnect?: boolean;
}

export type Location =
  | { type: 'project'; projectId: string; projectName: string }
  | { type: 'global'; projectId: string; projectName: string }
  | { type: 'requirement'; projectId: string; projectName: string; requirement: Requirement }
  | { type: 'stage'; projectId: string; projectName: string; requirement: Requirement; stageName: string }
  | { type: 'folder'; projectId: string; projectName: string; folder: ProjectFolder }
  | { type: 'messages' }
  | { type: 'issues' }
  | { type: 'settings' };

export type ProjectLocation = Exclude<Location, { type: 'messages' | 'issues' | 'settings' }>;

export interface FileItem {
  id: string;
  name: string;
  kind: string;
  modified: string;
  author: string;
  data: VersionedDocument | Issue | AppNotification | Requirement | RequirementStage | any;
  itemType: 'completed' | 'draft' | 'issue' | 'message' | 'folder' | 'library';
  relativePath?: string;
}

export type PendingMarkdownOpen = {
  location: Location;
  fileName: string;
  hash: string | null;
};

export interface ContextMenuState {
  x: number;
  y: number;
  item: FileItem | null;
  location: Location | null;
  treeNode?: TreeNode | null;
}

export interface TreeNode {
  id: string;
  label: string;
  type: 'project' | 'global' | 'requirement' | 'stage' | 'folder';
  expanded: boolean;
  children: TreeNode[];
  projectId: string;
  projectName: string;
  requirementData?: Requirement;
  stageName?: string;
  folderData?: ProjectFolder;
}

export interface TransferItem {
  id: string;
  name: string;
  status: 'queued' | 'active' | 'done' | 'error' | 'cancelled';
  loaded: number;
  total?: number;
  error?: string;
  sessionId?: string;
  resumable?: boolean;
}

export interface UploadJob {
  file: File;
  projectId: string;
  parent: LibraryParent;
  location: Location;
  sessionId?: string;
}
