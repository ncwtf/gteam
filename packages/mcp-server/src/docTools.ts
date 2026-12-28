import type { AxiosInstance } from 'axios';

export type SearchDocsArgs = {
  projectId: string;
  query?: string;
  partition?: string;
};

export type ReadDocArgs = {
  documentId: string;
  version?: number;
  projectId?: string;
};

export type WriteDocArgs = {
  projectId: string;
  title: string;
  content?: string;
  body?: string;
  partition?: string;
  metadata?: unknown;
  summary?: string;
  requirementId?: string;
  stage?: string;
  documentId?: string;
  parentType?: string;
  parentId?: string;
};

export type ListGlobalDocsArgs = {
  projectId: string;
};

export type ListProjectLibraryDocsArgs = {
  projectId: string;
  parentType?: string;
  parentId?: string;
  stage?: string;
};

function isAxiosNotFound(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  return status === 404;
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function axiosErrorMessage(error: unknown, fallback: string): string {
  const data = (error as { response?: { data?: { error?: unknown } } } | undefined)?.response?.data;
  if (data && typeof data.error === 'string' && data.error.trim()) return data.error;
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}

function looksTextualDocument(doc: Record<string, unknown>): boolean {
  const kind = doc.kind == null ? 'text' : String(doc.kind);
  if (kind === 'text') return true;
  const mime = String(doc.mimeType ?? doc.mime_type ?? '').toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript') return true;
  const name = String(doc.fileName ?? doc.file_name ?? doc.title ?? '').toLowerCase();
  return /\.(md|markdown|txt|json|csv|xml|yml|yaml|ts|tsx|js|jsx|py|go|rs|java|c|h|cpp|cs|html|css|scss|sql|sh|toml|ini|log)$/.test(name);
}

function hasNonEmptyContent(doc: Record<string, unknown>): boolean {
  return typeof doc.content === 'string' && doc.content.length > 0;
}

function documentContentUrl(doc: Record<string, unknown>): string {
  const contentUrl = doc.contentUrl ?? doc.content_url;
  return typeof contentUrl === 'string' ? contentUrl : '';
}


/** 拉取图书馆文档正文（文本类）。二进制仍保留 contentUrl，不硬解码。 */
export async function fetchLibraryDocumentContent(api: AxiosInstance, documentId: string): Promise<string> {
  const response = await api.get(`/api/documents/${documentId}/content`, {
    responseType: 'arraybuffer',
    transformResponse: [(data) => data]
  });
  const raw = response.data;
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(new Uint8Array(raw)).toString('utf8');
  if (ArrayBuffer.isView(raw)) return Buffer.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)).toString('utf8');
  return String(raw ?? '');
}

async function findFolderById(api: AxiosInstance, projectId: string, folderId: string) {
  const response = await api.get(`/api/projects/${projectId}/folders`);
  const folders = Array.isArray(response.data?.data) ? response.data.data : [];
  return folders.find((item: { id?: string }) => item?.id === folderId) ?? null;
}

async function listMatchingFolders(api: AxiosInstance, projectId: string, query: string) {
  const response = await api.get(`/api/projects/${projectId}/folders`);
  const folders = Array.isArray(response.data?.data) ? response.data.data : [];
  if (!query) return folders;
  const needle = query.toLowerCase();
  return folders.filter((item: { name?: unknown }) => String(item?.name ?? '').toLowerCase().includes(needle));
}

/** 按调用方 JWT 搜索：版本文档走项目组检索，图书馆文档走分区权限列表（含文件正文）。query 可空，空则列出可见材料。文件夹名匹配结果放在 folders 字段。 */
export async function searchDocs(api: AxiosInstance, args: SearchDocsArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');

  const query = String(args.query ?? '').trim();
  const partition = args.partition == null || String(args.partition).trim() === ''
    ? ''
    : String(args.partition).trim();

  const libraryParams = new URLSearchParams({ projectId: args.projectId });
  if (query) libraryParams.set('q', query);
  if (partition) libraryParams.set('partition', partition);

  if (partition) {
    const [library, folders] = await Promise.all([
      api.get(`/api/documents?${libraryParams}`),
      listMatchingFolders(api, args.projectId, query)
    ]);
    return {
      source: 'library' as const,
      query: query || null,
      documents: library.data?.data ?? [],
      folders
    };
  }

  const versionedUrl = query
    ? `/api/projects/${args.projectId}/docs?${new URLSearchParams({ scope: 'all', q: query })}`
    : `/api/projects/${args.projectId}/docs?scope=all`;

  const [versioned, library, folders] = await Promise.all([
    api.get(versionedUrl),
    api.get(`/api/documents?${libraryParams}`),
    listMatchingFolders(api, args.projectId, query)
  ]);
  return {
    source: 'all' as const,
    query: query || null,
    versioned: versioned.data?.data ?? [],
    library: library.data?.data ?? [],
    folders
  };
}

/** 先读版本文档；404 再读图书馆文档。图书馆空 content 时尽量拉正文；仍无正文则给出明确提示，不静默只回元数据。 */
export async function readDoc(api: AxiosInstance, args: ReadDocArgs) {
  if (!args.documentId) throw new Error('缺少文档 ID');
  const version = args.version == null ? '' : `?version=${encodeURIComponent(String(args.version))}`;
  try {
    const versioned = await api.get(`/api/docs/${args.documentId}${version}`);
    return { source: 'versioned' as const, document: versioned.data?.data };
  } catch (error) {
    if (args.version != null || !isAxiosNotFound(error)) throw error;
    try {
      const library = await api.get(`/api/documents/${args.documentId}`);
      const document = (library.data?.data ?? {}) as Record<string, unknown>;
      if (hasNonEmptyContent(document)) {
        return { source: 'library' as const, document };
      }

      const contentUrl = documentContentUrl(document);
      const textual = looksTextualDocument(document);

      if (!textual && contentUrl) {
        return {
          source: 'library' as const,
          document,
          note: '该图书馆文件不是纯文本；请用 contentUrl 下载原始字节'
        };
      }

      if (!textual && !contentUrl) {
        return {
          source: 'library' as const,
          document,
          warning:
            '该文档没有 content 也没有 contentUrl，无法读取正文。若是二进制文件请确认上传是否成功；文本文档可改试 read_doc 带 projectId，或在桌面端打开。'
        };
      }

      // 文本类：有 contentUrl 或没有都尝试拉 /content，避免静默只回元数据
      try {
        const content = await fetchLibraryDocumentContent(api, args.documentId);
        if (typeof content === 'string' && content.length > 0) {
          return { source: 'library' as const, document: { ...document, content } };
        }
        return {
          source: 'library' as const,
          document,
          warning:
            contentUrl
              ? '已请求 contentUrl，但正文为空。请确认文档是否确有内容，或改用桌面端打开。'
              : '文档没有 content/contentUrl，且 GET /api/documents/:id/content 也返回空正文。请确认文档 ID，或改用桌面端打开。'
        };
      } catch (contentError) {
        return {
          source: 'library' as const,
          document,
          contentError: axiosErrorMessage(contentError, '拉取文档正文失败'),
          hint: contentUrl
            ? '自动拉取正文失败；可重试，或用 contentUrl 手动下载后再 read。'
            : '无 content/contentUrl，尝试 GET /api/documents/:id/content 也失败。请确认文档存在且有正文，或改用桌面端打开。'
        };
      }
    } catch (libraryError) {
      if (!isAxiosNotFound(libraryError)) throw libraryError;
      if (hasText(args.projectId)) {
        const folder = await findFolderById(api, args.projectId, args.documentId);
        if (folder) {
          throw new Error(
            `ID ${args.documentId} 是文件夹「${folder.name ?? ''}」，不能用 read_doc 读取；请改用 list_folders，或对该文件夹下的文档 ID 调用 read_doc`
          );
        }
      }
      throw new Error(
        hasText(args.projectId)
          ? '文档不存在（已确认不是当前项目组下的文件夹）'
          : '文档不存在。若传入的是文件夹 ID，请带上 projectId，或改用 list_folders'
      );
    }
  }
}

/** 全局文档：版本文档 scope=global + 图书馆 parentType=global。 */
export async function listGlobalDocs(api: AxiosInstance, args: ListGlobalDocsArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');
  const [versioned, library] = await Promise.all([
    api.get(`/api/projects/${args.projectId}/docs?scope=global`),
    api.get(`/api/documents?${new URLSearchParams({ projectId: args.projectId, parentType: 'global' })}`)
  ]);
  return {
    versioned: versioned.data?.data ?? [],
    library: library.data?.data ?? []
  };
}

/** 列出项目组可见的图书馆文档，可按父级过滤。 */
export async function listProjectLibraryDocs(api: AxiosInstance, args: ListProjectLibraryDocsArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');
  const params = new URLSearchParams({ projectId: args.projectId });
  if (hasText(args.parentType)) params.set('parentType', args.parentType);
  if (hasText(args.parentId)) params.set('parentId', args.parentId);
  if (hasText(args.stage)) params.set('stage', args.stage);
  const response = await api.get(`/api/documents?${params}`);
  return response.data?.data ?? [];
}

/**
 * 带 partition 时写入图书馆文档（创建或更新，服务端 PermissionChecker 校验）。
 * 不带 partition 时走版本草稿接口。
 */
export async function writeDoc(api: AxiosInstance, args: WriteDocArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');
  if (!args.title || !String(args.title).trim()) throw new Error('缺少标题');
  const content = args.content ?? args.body;
  const partition = args.partition == null || String(args.partition).trim() === ''
    ? ''
    : String(args.partition).trim();

  const parent: Record<string, string> = {};
  if (hasText(args.parentType)) parent.parentType = String(args.parentType);
  if (hasText(args.parentId)) parent.parentId = String(args.parentId);
  if (hasText(args.stage) && partition) parent.stage = String(args.stage);

  if (partition) {
    if (content == null || content === '') throw new Error('缺少文档内容');
    if (args.documentId) {
      const updated = await api.put(`/api/documents/${args.documentId}`, {
        title: args.title,
        content,
        partition,
        metadata: args.metadata,
        ...parent
      });
      return { source: 'library' as const, document: updated.data?.data };
    }
    const created = await api.post('/api/documents', {
      projectId: args.projectId,
      title: args.title,
      content,
      partition,
      metadata: args.metadata,
      ...parent
    });
    return { source: 'library' as const, document: created.data?.data };
  }

  const response = await api.post('/api/docs', {
    projectId: args.projectId,
    title: args.title,
    body: content,
    summary: args.summary,
    requirementId: args.requirementId,
    stage: args.stage,
    documentId: args.documentId
  });
  return { source: 'versioned' as const, document: response.data?.data };
}

export const searchDocsTool = {
  name: 'search_docs',
  description:
    '按当前账号在团队/项目组中的权限搜索或列出文档。默认同时覆盖版本文档和图书馆文档（含全局/项目组可见材料，以及图书馆文件正文/文件名）；指定 partition 时只查图书馆对应分区。同时返回 name 匹配的 folders。query 可省略或为空，此时列出可见材料与文件夹而不做关键词过滤。非成员会被服务端拒绝。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    query: {
      type: 'string',
      description: '搜索关键词（标题/正文/图书馆文件名与文件正文、文件夹名）；省略或空字符串时列出可见文档与文件夹'
    },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '仅搜索图书馆该分区；省略则同时搜索版本文档和全部可见图书馆文档'
    }
  },
  required: ['projectId'] as string[]
};

export const readDocTool = {
  name: 'read_doc',
  description:
    '读取文档。优先读版本文档（可指定 version）；若不存在则读图书馆文档。图书馆空 content 时会尽量拉 /content 正文；仍无正文时返回 warning/hint，不静默只回元数据。若 ID 实际是文件夹，会返回明确错误（建议同时传 projectId）。',
  inputProperties: {
    documentId: { type: 'string', description: '文档 ID' },
    version: { type: 'number', description: '版本号；仅对版本文档有效' },
    projectId: { type: 'string', description: '项目组 ID；用于把文件夹 ID 与文档 ID 区分开' }
  },
  required: ['documentId'] as string[]
};

export const writeDocTool = {
  name: 'write_doc',
  description:
    '按权限创建或更新 Markdown 文本文档（kind=text，正文走 content/body，不设上传 MIME）。提供 partition 时写入图书馆文档（可用 parentType/parentId 指定文件夹或 global/project；更新需 documentId，shared/personal 非所有者会被拒绝）；不提供 partition 时创建或追加版本草稿。若要把本地 .md 文件作为图书馆文件上传并带 MIME，请用 upload_file（.md → text/markdown），不要指望 write_doc 设置 mimeType。；未指定 parentType/parentId/stage 时默认放进项目组根目录下与你工作角色同名的文件夹（不存在会自动创建，角色为空或「其他/管理员」时不套用；传 useRoleFolder=false 或显式 parentType=project 可放回根目录）',
  inputProperties: {
    useRoleFolder: { type: 'boolean', description: '默认 true：未指定位置时放进与自己工作角色同名的目录；false 则放项目组根目录' },
    projectId: { type: 'string', description: '项目组 ID' },
    title: { type: 'string', description: '文档标题' },
    content: { type: 'string', description: 'Markdown 正文（写入 kind=text；不是 upload_file 的 mimeType）' },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '图书馆分区；省略则写版本草稿'
    },
    documentId: { type: 'string', description: '更新已有文档时传入' },
    metadata: { type: 'object', description: '图书馆文档元数据' },
    summary: { type: 'string', description: '版本草稿摘要' },
    requirementId: { type: 'string', description: '版本草稿所属需求' },
    stage: { type: 'string', description: '版本草稿所属阶段；图书馆文档在 parentType=stage 时也表示阶段名' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description: '图书馆文档父级类型。global=全局文档，project=与项目组并列的根，folder=指定文件夹'
    },
    parentId: { type: 'string', description: '父级 ID。父级为文件夹、需求或阶段时需要' }
  },
  required: ['projectId', 'title'] as string[]
};

export const listGlobalDocsTool = {
  name: 'list_global_docs',
  description:
    '列出项目组的全局文档：包含版本文档（scope=global）以及图书馆 parentType=global 的材料（如功能说明/交互说明）。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' }
  },
  required: ['projectId'] as string[]
};
