import type { AxiosInstance } from 'axios';

export type SearchDocsArgs = {
  projectId: string;
  query: string;
  partition?: string;
};

export type ReadDocArgs = {
  documentId: string;
  version?: number;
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
};

function isAxiosNotFound(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  return status === 404;
}

/** 按调用方 JWT 搜索：版本文档走项目组检索，图书馆文档走分区权限列表。 */
export async function searchDocs(api: AxiosInstance, args: SearchDocsArgs) {
  const query = String(args.query ?? '').trim();
  if (!args.projectId) throw new Error('缺少项目组 ID');
  if (!query) throw new Error('缺少搜索关键词');

  const partition = args.partition == null || String(args.partition).trim() === ''
    ? ''
    : String(args.partition).trim();

  const libraryParams = new URLSearchParams({ projectId: args.projectId, q: query });
  if (partition) libraryParams.set('partition', partition);

  if (partition) {
    const library = await api.get(`/api/documents?${libraryParams}`);
    return {
      source: 'library' as const,
      documents: library.data?.data ?? []
    };
  }

  const [versioned, library] = await Promise.all([
    api.get(`/api/projects/${args.projectId}/docs?${new URLSearchParams({ scope: 'all', q: query })}`),
    api.get(`/api/documents?${libraryParams}`)
  ]);
  return {
    source: 'all' as const,
    versioned: versioned.data?.data ?? [],
    library: library.data?.data ?? []
  };
}

/** 先读版本文档；404 再读图书馆文档（由服务端按分区权限校验）。 */
export async function readDoc(api: AxiosInstance, args: ReadDocArgs) {
  if (!args.documentId) throw new Error('缺少文档 ID');
  const version = args.version == null ? '' : `?version=${encodeURIComponent(String(args.version))}`;
  try {
    const versioned = await api.get(`/api/docs/${args.documentId}${version}`);
    return { source: 'versioned' as const, document: versioned.data?.data };
  } catch (error) {
    if (args.version != null || !isAxiosNotFound(error)) throw error;
    const library = await api.get(`/api/documents/${args.documentId}`);
    return { source: 'library' as const, document: library.data?.data };
  }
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

  if (partition) {
    if (content == null || content === '') throw new Error('缺少文档内容');
    if (args.documentId) {
      const updated = await api.put(`/api/documents/${args.documentId}`, {
        title: args.title,
        content,
        partition,
        metadata: args.metadata
      });
      return { source: 'library' as const, document: updated.data?.data };
    }
    const created = await api.post('/api/documents', {
      projectId: args.projectId,
      title: args.title,
      content,
      partition,
      metadata: args.metadata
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
    '按当前账号在团队/项目组中的权限搜索文档。默认同时搜版本文档和图书馆文档；指定 partition 时只搜图书馆对应分区。非成员会被服务端拒绝。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    query: { type: 'string', description: '搜索关键词' },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '仅搜索图书馆该分区；省略则同时搜索版本文档和全部可见图书馆文档'
    }
  },
  required: ['projectId', 'query'] as string[]
};

export const readDocTool = {
  name: 'read_doc',
  description:
    '读取文档。优先读版本文档（可指定 version）；若不存在则读图书馆文档。权限由服务端按成员身份和分区校验。',
  inputProperties: {
    documentId: { type: 'string', description: '文档 ID' },
    version: { type: 'number', description: '版本号；仅对版本文档有效' }
  },
  required: ['documentId'] as string[]
};

export const writeDocTool = {
  name: 'write_doc',
  description:
    '按权限创建或更新文档。提供 partition 时写入图书馆文档（更新需 documentId，shared/personal 非所有者会被拒绝）；不提供 partition 时创建或追加版本草稿。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    title: { type: 'string', description: '文档标题' },
    content: { type: 'string', description: '文档正文（Markdown）' },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '图书馆分区；省略则写版本草稿'
    },
    documentId: { type: 'string', description: '更新已有文档时传入' },
    metadata: { type: 'object', description: '图书馆文档元数据' },
    summary: { type: 'string', description: '版本草稿摘要' },
    requirementId: { type: 'string', description: '版本草稿所属需求' },
    stage: { type: 'string', description: '版本草稿所属阶段' }
  },
  required: ['projectId', 'title'] as string[]
};
