import { Pool, defaults, types } from 'pg';

// 表里的时间列是 TIMESTAMP（不带时区）。统一按 UTC 解释：
// - 会话时区固定 UTC，CURRENT_TIMESTAMP 写进去的是 UTC 墙钟；
// - 代码里用 toISOString() 写入的也是 UTC 墙钟；
// - 读出来按 UTC 解析，而不是按 Node 进程本地时区。
// 以前服务端进程不在 UTC 时区（如直接在宿主机 TZ=Asia/Shanghai 跑 node）时，
// 分享刚生成就「已过期」、修改时间/有效期差 8 小时。容器里 TZ=UTC 的部署行为不变。
export function parseUtcTimestamp(value: string | null): Date | null {
  if (value == null) return null;
  return new Date(`${value.replace(' ', 'T')}Z`);
}
types.setTypeParser(1114, parseUtcTimestamp as any);
// 代码里直接传 Date 作参数（邀请/令牌过期时间等）时，node-pg 默认按进程本地时区转字符串，
// 写进不带时区的列会差 8 小时；改为按 UTC 序列化，与上面的读法一致。
(defaults as any).parseInputDatesAsUTC = true;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://gteam:gteam@localhost:5432/gteam',
  options: '-c timezone=UTC'
});

export function getSqlSlowThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SQL_SLOW_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 200;
}

export function shouldLogSql(durationMs: number, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.DEBUG_SQL === 'true' || env.DEBUG_SQL === '1') return true;
  return durationMs >= getSqlSlowThresholdMs(env);
}

export const query = async (text: string, params?: any[]) => {
  const start = Date.now();
  const res = await pool.query(text, params);
  const duration = Date.now() - start;
  if (shouldLogSql(duration)) {
    const isSlow = duration >= getSqlSlowThresholdMs();
    const label = isSlow ? '慢查询' : '执行查询';
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 240);
    console.log(label, { text: preview, duration, rows: res.rowCount });
  }
  return res;
};

export const getClient = () => pool.connect();

export async function checkDatabaseHealth(timeoutMs = 2000): Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('数据库探活超时')), timeoutMs);
        timer.unref?.();
      })
    ]);
    return { ok: true, latencyMs: Date.now() - start };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : '数据库连接失败'
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}

export const SCHEMA_MIGRATIONS: ReadonlyArray<{ version: string; description: string }> = [
  {
    version: '20261221_001_baseline_schema',
    description: 'Baseline idempotent tables, columns and indexes'
  },
  {
    version: '20261222_002_password_reset_and_admin',
    description: 'Add users.token_valid_after, team_members.is_owner, password_reset_codes and system_settings'
  },
  {
    version: '20261223_003_agent_seats_chat_runner',
    description: 'Add project_agent_seats, chat_messages, chat_attachments and agent_runner_tasks'
  },
  {
    version: '20261223_004_m2_seat_adapter_name',
    description: 'Add project_agent_seats.adapter_name'
  },
  {
    version: '20261224_005_user_profile_avatar',
    description: 'Add users.avatar_storage_key, users.avatar_mime_type and users.avatar_updated_at'
  },
  {
    version: '20261225_006_personal_bot_reactions_topics',
    description: 'Add personal bot seat flags, chat_message_reactions, runner task decision/output fields, and chat_topics'
  },
  {
    version: '20261225_007_admin_delete_member_preserve_history',
    description: 'Relax historical user/seat foreign keys to ON DELETE SET NULL so admin member deletion keeps team history'
  },
  {
    version: '20261225_008_project_folder_owner_and_permissions',
    description: 'Add projects.owner_id and folders.owner_id (creator ownership), plus reserved access_mode columns and resource_permissions table for future fine-grained grants'
  },
  {
    version: '20261228_009_bot_events',
    description: 'Add bot_events table for lightweight pull/long-poll delivery of personal bot mention, reply and task events'
  },
  {
    version: '20261228_010_mcp_remote_and_events',
    description: 'Add Remote MCP OAuth 2.0 tables, MCP Events subscriptions/deliveries, and reply deduplication table'
  },
  {
    version: '20261228_011_document_edits',
    description: 'Track document revisions and deduplicate incremental text edits'
  },
  {
    version: '20261228_012_bot_account_identity_mode',
    description: 'Add personal bot display_identity_mode on users and project_agent_seats'
  },
  {
    version: '20261229_013_bot_avatar',
    description: 'Allow personal bot seats to reference an uploaded project image'
  },
  {
    version: '20261230_014_project_collaboration',
    description: 'Project default bot, immutable task checkpoints and member permissions'
  }
];

export const initDatabase = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Users table
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        name VARCHAR(255) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Organizations table
    await client.query(`
      CREATE TABLE IF NOT EXISTS organizations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL,
        description TEXT,
        owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Teams table
    await client.query(`
      CREATE TABLE IF NOT EXISTS teams (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Team members table
    await client.query(`
      CREATE TABLE IF NOT EXISTS team_members (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        role VARCHAR(50) NOT NULL,
        is_admin BOOLEAN DEFAULT FALSE,
        joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(team_id, user_id)
      );
    `);

    // Projects table
    await client.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        git_repo_url VARCHAR(500),
        linked_project_ids UUID[],
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Documents table
    await client.query(`
      CREATE TABLE IF NOT EXISTS documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
        title VARCHAR(500) NOT NULL,
        content TEXT NOT NULL,
        partition VARCHAR(50) NOT NULL CHECK (partition IN ('personal', 'shared', 'collaborative')),
        owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
        metadata JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Requirements table
    await client.query(`
      CREATE TABLE IF NOT EXISTS requirements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
        title VARCHAR(500) NOT NULL,
        description TEXT NOT NULL,
        git_branch VARCHAR(255) NOT NULL,
        git_repo_url VARCHAR(500),
        assignee_id UUID REFERENCES users(id) ON DELETE SET NULL,
        status VARCHAR(50) DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'blocked')),
        created_by UUID REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Git progress table
    await client.query(`
      CREATE TABLE IF NOT EXISTS git_progress (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        requirement_id UUID REFERENCES requirements(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        branch VARCHAR(255) NOT NULL,
        repo_path VARCHAR(500) NOT NULL,
        commit_hash VARCHAR(100) NOT NULL,
        commit_message TEXT,
        timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Issues table
    await client.query(`
      CREATE TABLE IF NOT EXISTS issues (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
        requirement_id UUID REFERENCES requirements(id) ON DELETE SET NULL,
        title VARCHAR(500) NOT NULL,
        description TEXT NOT NULL,
        priority VARCHAR(50) DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
        status VARCHAR(50) DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
        created_by UUID REFERENCES users(id) ON DELETE CASCADE,
        assigned_to UUID REFERENCES users(id) ON DELETE SET NULL,
        created_by_ai BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Issue replies table
    await client.query(`
      CREATE TABLE IF NOT EXISTS issue_replies (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        issue_id UUID REFERENCES issues(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_by_ai BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Invites table
    await client.query(`
      CREATE TABLE IF NOT EXISTS invites (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
        code VARCHAR(100) UNIQUE NOT NULL,
        created_by UUID REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMP,
        max_uses INTEGER,
        current_uses INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create indexes for better performance
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_documents_project_id ON documents(project_id);
      CREATE INDEX IF NOT EXISTS idx_documents_owner_id ON documents(owner_id);
      CREATE INDEX IF NOT EXISTS idx_documents_partition ON documents(partition);
      CREATE INDEX IF NOT EXISTS idx_requirements_project_id ON requirements(project_id);
      CREATE INDEX IF NOT EXISTS idx_requirements_branch ON requirements(git_branch);
      CREATE INDEX IF NOT EXISTS idx_git_progress_requirement_id ON git_progress(requirement_id);
      CREATE INDEX IF NOT EXISTS idx_issues_project_id ON issues(project_id);
      CREATE INDEX IF NOT EXISTS idx_issues_created_by ON issues(created_by);
      CREATE INDEX IF NOT EXISTS idx_invites_code ON invites(code);
      CREATE INDEX IF NOT EXISTS idx_invites_team_id ON invites(team_id);
    `);

    // 没有需求的提交挂在项目组上，requirement_id 可以为空。
    await client.query(`
      ALTER TABLE git_progress ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE CASCADE;
      ALTER TABLE git_progress ALTER COLUMN requirement_id DROP NOT NULL;
      -- 列要先加再建索引：全新库里 git_progress 一开始没有 project_id（原来顺序反了，空库初始化会失败）
      CREATE INDEX IF NOT EXISTS idx_git_progress_project_id ON git_progress(project_id);
    `);

    // 项目组下的 Git 项目：只登记名称和地址。不复用本机监控列表，也不把源码放进服务器。
    await client.query(`
      CREATE TABLE IF NOT EXISTS project_repos (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        git_url TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_project_repos_project_id ON project_repos(project_id);
    `);

    await client.query(`
      ALTER TABLE requirements ADD COLUMN IF NOT EXISTS stages JSONB NOT NULL DEFAULT '[
        {"name":"产品原型","role":"产品"},
        {"name":"UI设计","role":"UI"},
        {"name":"后端接口","role":"后端"},
        {"name":"前端开发","role":"前端"}
      ]'::jsonb;
      ALTER TABLE requirements ALTER COLUMN git_branch DROP NOT NULL;
      ALTER TABLE requirements ALTER COLUMN description DROP NOT NULL;
    `);

    // 发布版本单独成表。旧 documents.content 的就地修改不是发布状态。
    await client.query(`
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS requirement_id UUID REFERENCES requirements(id) ON DELETE CASCADE;
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS stage VARCHAR(255);
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS author_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS role VARCHAR(50);
      ALTER TABLE documents ALTER COLUMN content DROP NOT NULL;
      ALTER TABLE documents ALTER COLUMN partition DROP NOT NULL;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS document_versions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        status VARCHAR(50) NOT NULL CHECK (status IN ('drafting', 'completed', 'abandoned', 'superseded')),
        summary TEXT,
        body TEXT,
        unverified TEXT,
        needs_confirmation TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (document_id, version)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS document_versions_one_drafting
        ON document_versions (document_id)
        WHERE status = 'drafting';
      CREATE INDEX IF NOT EXISTS idx_document_versions_document_id ON document_versions(document_id);
      CREATE INDEX IF NOT EXISTS idx_documents_requirement_id ON documents(requirement_id);
    `);

    // 阶段待办独立成表，不和问题指派、消息混用。
    await client.query(`
      CREATE TABLE IF NOT EXISTS stage_todos (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        requirement_id UUID NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
        stage VARCHAR(255) NOT NULL,
        role VARCHAR(255) NOT NULL,
        source_version_id UUID NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
        status VARCHAR(20) NOT NULL CHECK (status IN ('open', 'done')),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_stage_todos_requirement_id ON stage_todos(requirement_id);
      CREATE INDEX IF NOT EXISTS idx_stage_todos_role_status ON stage_todos(role, status);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        subscriber_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        target_role VARCHAR(255),
        requirement_id UUID REFERENCES requirements(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CHECK (target_user_id IS NOT NULL OR target_role IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_subscriptions_project_subscriber
        ON subscriptions(project_id, subscriber_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind VARCHAR(20) NOT NULL CHECK (kind IN ('publish', 'note')),
        requirement_id UUID REFERENCES requirements(id) ON DELETE CASCADE,
        document_version_id UUID REFERENCES document_versions(id) ON DELETE SET NULL,
        summary TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_messages_project_id ON messages(project_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        read_at TIMESTAMP,
        UNIQUE (message_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id);
    `);

    // 用户自建文件夹。可挂在项目组、全局文档、需求、阶段或另一文件夹下，并自由嵌套。
    // 不替代项目组 / 全局文档 / 需求 / 阶段。parent_id 在需求和阶段时是需求 ID，在文件夹时是父文件夹 ID。
    await client.query(`
      CREATE TABLE IF NOT EXISTS folders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        parent_type VARCHAR(20) NOT NULL CHECK (parent_type IN ('project', 'global', 'requirement', 'stage', 'folder')),
        parent_id UUID,
        stage VARCHAR(255),
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT folders_parent_shape CHECK (
          (parent_type IN ('project', 'global') AND parent_id IS NULL AND stage IS NULL)
          OR (parent_type = 'requirement' AND parent_id IS NOT NULL AND stage IS NULL)
          OR (parent_type = 'stage' AND parent_id IS NOT NULL AND stage IS NOT NULL AND stage <> '')
          OR (parent_type = 'folder' AND parent_id IS NOT NULL AND stage IS NULL)
        )
      );
      CREATE UNIQUE INDEX IF NOT EXISTS folders_name_per_parent
        ON folders (
          project_id,
          parent_type,
          COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
          COALESCE(stage, ''),
          name
        );
      CREATE INDEX IF NOT EXISTS idx_folders_project_id ON folders(project_id);
      CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(project_id, parent_type, parent_id);
    `);

    // 图书馆文档（author_id 为空）可以挂到用户文件夹或其他现有父级。
    // kind=text 仍把正文放在 content；kind=file 的字节在数据目录，不进这张表。
    // parent_stage 与版本化文档的 stage 分开，避免阶段改名时互相覆盖。
    await client.query(`
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'text';
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS parent_type VARCHAR(20);
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS parent_id UUID;
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS parent_stage VARCHAR(255);
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_name VARCHAR(255);
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS mime_type VARCHAR(255);
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_size BIGINT;
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS storage_path TEXT;
      CREATE INDEX IF NOT EXISTS idx_documents_parent ON documents(project_id, parent_type, parent_id);
      CREATE UNIQUE INDEX IF NOT EXISTS documents_title_per_parent
        ON documents (
          project_id,
          parent_type,
          COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
          COALESCE(parent_stage, ''),
          title
        )
        WHERE author_id IS NULL AND parent_type IS NOT NULL;
    `);

    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_kind_check') THEN
          ALTER TABLE documents ADD CONSTRAINT documents_kind_check CHECK (
            (kind = 'text' AND file_name IS NULL AND mime_type IS NULL AND file_size IS NULL AND storage_path IS NULL)
            OR (kind = 'file' AND file_name IS NOT NULL AND mime_type IS NOT NULL AND file_size IS NOT NULL AND storage_path IS NOT NULL AND file_size >= 0)
          );
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_parent_shape') THEN
          ALTER TABLE documents ADD CONSTRAINT documents_parent_shape CHECK (
            (parent_type IS NULL AND parent_id IS NULL AND parent_stage IS NULL)
            OR (parent_type IN ('project', 'global') AND parent_id IS NULL AND parent_stage IS NULL)
            OR (parent_type = 'requirement' AND parent_id IS NOT NULL AND parent_stage IS NULL)
            OR (parent_type = 'stage' AND parent_id IS NOT NULL AND parent_stage IS NOT NULL AND parent_stage <> '')
            OR (parent_type = 'folder' AND parent_id IS NOT NULL AND parent_stage IS NULL)
          );
        END IF;
      END $$;
    `);

    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'human';
    `);
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_kind_check') THEN
          ALTER TABLE users ADD CONSTRAINT users_kind_check CHECK (kind IN ('human', 'agent'));
        END IF;
      END $$;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        agent_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'idle',
        summary TEXT NOT NULL DEFAULT '',
        detail TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_agent_sessions_team_updated
        ON agent_sessions(team_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent_updated
        ON agent_sessions(agent_id, updated_at DESC);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS revoked_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMP NOT NULL,
        revoked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires_at ON revoked_tokens(expires_at);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS user_task_lists (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        markdown TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS user_task_list_shares (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_user_task_list_shares_expires_at
        ON user_task_list_shares(expires_at);
      CREATE INDEX IF NOT EXISTS idx_user_task_list_shares_user_id
        ON user_task_list_shares(user_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS document_task_list_shares (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_document_task_list_shares_document_id
        ON document_task_list_shares(document_id);
      CREATE INDEX IF NOT EXISTS idx_document_task_list_shares_expires_at
        ON document_task_list_shares(expires_at);
    `);

    await client.query(`
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS idx_projects_team_archived
        ON projects(team_id, archived_at);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS item_shares (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        target_type VARCHAR(20) NOT NULL CHECK (target_type IN ('document', 'folder')),
        target_id UUID NOT NULL,
        permission VARCHAR(10) NOT NULL CHECK (permission IN ('read', 'write')),
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_item_shares_target
        ON item_shares(target_type, target_id);
      CREATE INDEX IF NOT EXISTS idx_item_shares_expires_at
        ON item_shares(expires_at);
    `);

    await client.query(`
      ALTER TABLE document_task_list_shares ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_item_shares_created_by ON item_shares(created_by);
      CREATE INDEX IF NOT EXISTS idx_document_task_list_shares_created_by ON document_task_list_shares(created_by);
    `);

    // 分享列表可管理，但库内不再落明文 token（仅 token_hash）
    await client.query(`
      ALTER TABLE item_shares DROP COLUMN IF EXISTS token;
      ALTER TABLE document_task_list_shares DROP COLUMN IF EXISTS token;
      ALTER TABLE user_task_list_shares DROP COLUMN IF EXISTS token;
    `);

    await client.query(`
      ALTER TABLE item_shares ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE item_shares ADD COLUMN IF NOT EXISTS token_prefix VARCHAR(12);
      ALTER TABLE item_shares ADD COLUMN IF NOT EXISTS last_viewed_at TIMESTAMP;
      ALTER TABLE document_task_list_shares ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE document_task_list_shares ADD COLUMN IF NOT EXISTS last_viewed_at TIMESTAMP;
      ALTER TABLE user_task_list_shares ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE user_task_list_shares ADD COLUMN IF NOT EXISTS last_viewed_at TIMESTAMP;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS team_work_roles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        name VARCHAR(40) NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (team_id, name)
      );
      CREATE INDEX IF NOT EXISTS idx_team_work_roles_team ON team_work_roles(team_id, sort_order);
    `);

    // AI 进度回填：每次 report_progress 一条（client_key 幂等，重试不会重复写）
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_progress (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('document', 'requirement')),
        item_id UUID NOT NULL,
        line INTEGER,
        line_text TEXT,
        author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        agent_name VARCHAR(100),
        status VARCHAR(20) NOT NULL CHECK (status IN ('claimed', 'in_progress', 'done', 'blocked', 'reference')),
        note TEXT NOT NULL DEFAULT '',
        client_key VARCHAR(100) NOT NULL,
        log_document_id UUID REFERENCES documents(id) ON DELETE SET NULL,
        inline_written BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (author_id, client_key)
      );
      CREATE INDEX IF NOT EXISTS idx_item_progress_item ON item_progress(item_type, item_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_item_progress_project ON item_progress(project_id, created_at);
    `);

    // 项目组「AI 进度回填」日志文档：只认服务端在这里登记的那一份。
    // 用户自己建的文档不管带什么 metadata 都不算；文档被登记后数据库不允许直接删（随项目组删除除外）。
    await client.query(`
      CREATE TABLE IF NOT EXISTS project_progress_logs (
        project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        document_id UUID NOT NULL UNIQUE REFERENCES documents(id),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // AI（MCP）读过/领过的条目：回填前显示「待回填」，超时提醒一次
    await client.query(`
      CREATE TABLE IF NOT EXISTS backfill_watches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('document', 'requirement')),
        item_id UUID NOT NULL,
        reader_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        agent_name VARCHAR(100),
        first_read_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_read_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        backfilled_at TIMESTAMP,
        reminded_at TIMESTAMP,
        UNIQUE (item_type, item_id, reader_id)
      );
      CREATE INDEX IF NOT EXISTS idx_backfill_watches_pending ON backfill_watches(project_id) WHERE backfilled_at IS NULL;
    `);

    // 密码重置与管理后台（幂等迁移，兼容已有老库）
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS token_valid_after TIMESTAMP;
      ALTER TABLE team_members ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE;
    `);

    // 老库确定性回填团队 owner：对尚无 is_owner 的团队，取最早加入的管理员作为 owner
    await client.query(`
      WITH teams_without_owner AS (
        SELECT t.id AS team_id
        FROM teams t
        WHERE NOT EXISTS (
          SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.is_owner = TRUE
        )
      ),
      first_admins AS (
        SELECT DISTINCT ON (tm.team_id) tm.id
        FROM team_members tm
        JOIN teams_without_owner two ON two.team_id = tm.team_id
        WHERE tm.is_admin = TRUE
        ORDER BY tm.team_id, tm.joined_at ASC, tm.id ASC
      )
      UPDATE team_members
      SET is_owner = TRUE
      WHERE id IN (SELECT id FROM first_admins);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS password_reset_codes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email VARCHAR(255) NOT NULL,
        code_hash VARCHAR(64) NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMP NOT NULL,
        used_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_password_reset_codes_email_created
        ON password_reset_codes(LOWER(email), created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_password_reset_codes_user_id
        ON password_reset_codes(user_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT NOT NULL,
        is_secret BOOLEAN NOT NULL DEFAULT FALSE,
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 项目 Agent 席位、聊天消息、附件与 Runner 任务（幂等迁移，兼容已有老库）
    await client.query(`
      CREATE TABLE IF NOT EXISTS project_agent_seats (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        display_name VARCHAR(120) NOT NULL,
        role_label VARCHAR(80) NOT NULL DEFAULT '',
        runner_mode VARCHAR(32) NOT NULL DEFAULT 'builtin_readonly',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_seen_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(project_id, owner_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_project_agent_seats_project_id
        ON project_agent_seats(project_id);
      CREATE INDEX IF NOT EXISTS idx_project_agent_seats_team_id
        ON project_agent_seats(team_id);
      CREATE INDEX IF NOT EXISTS idx_project_agent_seats_owner_user_id
        ON project_agent_seats(owner_user_id);
    `);

    await client.query(`
      ALTER TABLE project_agent_seats ADD COLUMN IF NOT EXISTS adapter_name VARCHAR(64);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        sender_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        sender_type VARCHAR(16) NOT NULL DEFAULT 'user',
        sender_agent_seat_id UUID REFERENCES project_agent_seats(id) ON DELETE SET NULL,
        sender_name VARCHAR(120) NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        message_kind VARCHAR(32) NOT NULL DEFAULT 'chat',
        reply_to_message_id UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
        mentions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        root_thread_id UUID,
        round INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_project_created
        ON chat_messages(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_team_id
        ON chat_messages(team_id);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_sender_user_id
        ON chat_messages(sender_user_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS chat_attachments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        uploader_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        filename VARCHAR(255) NOT NULL,
        mime_type VARCHAR(120) NOT NULL,
        media_kind VARCHAR(16) NOT NULL DEFAULT 'image',
        size_bytes BIGINT NOT NULL,
        storage_key VARCHAR(128) NOT NULL UNIQUE,
        sha256 VARCHAR(64) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_chat_attachments_project_created
        ON chat_attachments(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_chat_attachments_team_id
        ON chat_attachments(team_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_runner_tasks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        idempotency_key VARCHAR(180) NOT NULL UNIQUE,
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        seat_id UUID NOT NULL REFERENCES project_agent_seats(id) ON DELETE CASCADE,
        owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        trigger_message_id UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        reply_to_message_id UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
        root_thread_id UUID,
        round INTEGER NOT NULL DEFAULT 1,
        status VARCHAR(24) NOT NULL DEFAULT 'queued',
        error_message TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        completed_at TIMESTAMP WITH TIME ZONE
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runner_tasks_project_created
        ON agent_runner_tasks(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_runner_tasks_owner_status
        ON agent_runner_tasks(owner_user_id, status);
      CREATE INDEX IF NOT EXISTS idx_agent_runner_tasks_team_id
        ON agent_runner_tasks(team_id);
      CREATE INDEX IF NOT EXISTS idx_agent_runner_tasks_seat_id
        ON agent_runner_tasks(seat_id);
    `);

    // 个人头像字段（无损幂等迁移，兼容已有老库）
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_storage_key VARCHAR(255);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_mime_type VARCHAR(120);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_updated_at TIMESTAMP WITH TIME ZONE;
    `);

    // 个人 Bot 席位、静默反应、任务产出/拍板与 #话题（无损幂等迁移）
    await client.query(`
      ALTER TABLE project_agent_seats ADD COLUMN IF NOT EXISTS is_personal_bot BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE project_agent_seats ADD COLUMN IF NOT EXISTS avatar_attachment_id UUID REFERENCES chat_attachments(id) ON DELETE SET NULL;
      ALTER TABLE project_agent_seats ADD COLUMN IF NOT EXISTS handle VARCHAR(120);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_display_identity_mode VARCHAR(16) NOT NULL DEFAULT 'bot';
      ALTER TABLE project_agent_seats ADD COLUMN IF NOT EXISTS display_identity_mode VARCHAR(16) NOT NULL DEFAULT 'bot';
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS topics_json JSONB NOT NULL DEFAULT '[]'::jsonb;

      ALTER TABLE agent_runner_tasks ADD COLUMN IF NOT EXISTS summary TEXT;
      ALTER TABLE agent_runner_tasks ADD COLUMN IF NOT EXISTS result_markdown TEXT;
      ALTER TABLE agent_runner_tasks ADD COLUMN IF NOT EXISTS result_doc_id UUID REFERENCES documents(id) ON DELETE SET NULL;
      ALTER TABLE agent_runner_tasks ADD COLUMN IF NOT EXISTS claimed_by VARCHAR(64);
      ALTER TABLE agent_runner_tasks ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE agent_runner_tasks ADD COLUMN IF NOT EXISTS decision_status VARCHAR(24) NOT NULL DEFAULT 'pending_claim';
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS accent_color VARCHAR(16);

      -- 回填历史个人 Bot 席位缺失的 handle（避免 @<昵称>_bot 无法匹配旧席位）
      UPDATE project_agent_seats s
      SET handle = CASE
            WHEN LOWER(COALESCE(NULLIF(TRIM(s.display_name), ''), u.name, u.email, 'member')) LIKE '%_bot'
              THEN LEFT(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(s.display_name), ''), u.name, u.email, 'member'), '\s+', '', 'g'), 120)
            ELSE LEFT(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(s.display_name), ''), u.name, u.email, 'member'), '\s+', '', 'g'), 116) || '_bot'
          END,
          updated_at = CURRENT_TIMESTAMP
      FROM users u
      WHERE s.owner_user_id = u.id
        AND (s.handle IS NULL OR TRIM(s.handle) = '');

      -- 同步历史已取消/失败任务的 decision_status，避免残留为 pending_claim
      UPDATE agent_runner_tasks
      SET decision_status = 'dismissed',
          updated_at = CURRENT_TIMESTAMP
      WHERE status IN ('canceled', 'cancelled', 'failed', 'timed_out')
        AND COALESCE(decision_status, 'pending_claim') IN ('pending_claim', 'in_progress');

      CREATE TABLE IF NOT EXISTS chat_message_reactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        message_id UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        actor_type VARCHAR(16) NOT NULL DEFAULT 'user',
        actor_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        actor_seat_id UUID REFERENCES project_agent_seats(id) ON DELETE CASCADE,
        actor_name VARCHAR(120) NOT NULL DEFAULT '',
        emoji VARCHAR(32) NOT NULL,
        code VARCHAR(32) NOT NULL DEFAULT 'custom',
        label VARCHAR(64) NOT NULL DEFAULT '',
        task_id UUID REFERENCES agent_runner_tasks(id) ON DELETE SET NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_chat_message_reactions_project_msg
        ON chat_message_reactions(project_id, message_id);
      CREATE INDEX IF NOT EXISTS idx_chat_message_reactions_seat
        ON chat_message_reactions(actor_seat_id);

      CREATE TABLE IF NOT EXISTS chat_topics (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        name VARCHAR(64) NOT NULL,
        normalized_name VARCHAR(64) NOT NULL,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(project_id, normalized_name)
      );
      CREATE INDEX IF NOT EXISTS idx_chat_topics_project_last_used
        ON chat_topics(project_id, last_used_at DESC);

      CREATE TABLE IF NOT EXISTS chat_message_topics (
        message_id UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        topic_id UUID NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        PRIMARY KEY (message_id, topic_id)
      );
      CREATE INDEX IF NOT EXISTS idx_chat_message_topics_project_topic
        ON chat_message_topics(project_id, topic_id);

      CREATE TABLE IF NOT EXISTS outgoing_webhooks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(120) NOT NULL DEFAULT '',
        target_type VARCHAR(24) NOT NULL DEFAULT 'user',
        target_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_bot_handle VARCHAR(128),
        project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        secret_enc TEXT,
        secret_mask VARCHAR(32),
        events TEXT[] NOT NULL DEFAULT ARRAY['chat.mention', 'chat.reply']::TEXT[],
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_delivery_at TIMESTAMP WITH TIME ZONE,
        last_delivery_status INTEGER,
        last_delivery_duration_ms INTEGER,
        last_delivery_error TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE outgoing_webhooks ADD COLUMN IF NOT EXISTS target_type VARCHAR(24) NOT NULL DEFAULT 'user';
      ALTER TABLE outgoing_webhooks ADD COLUMN IF NOT EXISTS target_bot_handle VARCHAR(128);
      ALTER TABLE outgoing_webhooks ADD COLUMN IF NOT EXISTS secret_mask VARCHAR(32);
      CREATE INDEX IF NOT EXISTS idx_outgoing_webhooks_target_enabled
        ON outgoing_webhooks(target_user_id, enabled);
      CREATE INDEX IF NOT EXISTS idx_outgoing_webhooks_target_type_enabled
        ON outgoing_webhooks(target_type, target_user_id, enabled);
      CREATE INDEX IF NOT EXISTS idx_outgoing_webhooks_project
        ON outgoing_webhooks(project_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS bot_events (
        id BIGSERIAL PRIMARY KEY,
        event_uid UUID NOT NULL DEFAULT gen_random_uuid(),
        event_type VARCHAR(40) NOT NULL,
        owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        seat_id UUID REFERENCES project_agent_seats(id) ON DELETE SET NULL,
        bot_handle VARCHAR(128),
        message_id UUID REFERENCES chat_messages(id) ON DELETE CASCADE,
        reply_to_message_id UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
        task_id UUID REFERENCES agent_runner_tasks(id) ON DELETE SET NULL,
        sender_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        sender_name VARCHAR(120) NOT NULL DEFAULT '',
        sender_type VARCHAR(16) NOT NULL DEFAULT 'user',
        content TEXT NOT NULL DEFAULT '',
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_bot_events_owner_id
        ON bot_events(owner_user_id, id);
      CREATE INDEX IF NOT EXISTS idx_bot_events_owner_seat_id
        ON bot_events(owner_user_id, seat_id, id);
      CREATE INDEX IF NOT EXISTS idx_bot_events_created_at
        ON bot_events(created_at);
    `);


    // 管理后台删除成员：历史内容（文档、需求、问题、聊天反应、Bot 任务、发布动态等）
    // 不能随用户或个人 Bot 席位一起被级联删除，统一改为 ON DELETE SET NULL；
    // 原本 NOT NULL 的历史引用列放开为空。成员关系、席位、Webhook、令牌等个人临时数据仍级联清理。
    await client.query(`
      DO $$
      DECLARE
        spec TEXT[];
        specs TEXT[][] := ARRAY[
          ARRAY['organizations', 'owner_id', 'users'],
          ARRAY['documents', 'owner_id', 'users'],
          ARRAY['requirements', 'created_by', 'users'],
          ARRAY['git_progress', 'user_id', 'users'],
          ARRAY['issues', 'created_by', 'users'],
          ARRAY['issue_replies', 'user_id', 'users'],
          ARRAY['invites', 'created_by', 'users'],
          ARRAY['messages', 'author_id', 'users'],
          ARRAY['item_progress', 'author_id', 'users'],
          ARRAY['chat_message_reactions', 'actor_user_id', 'users'],
          ARRAY['agent_runner_tasks', 'owner_user_id', 'users'],
          ARRAY['agent_runner_tasks', 'seat_id', 'project_agent_seats'],
          ARRAY['chat_message_reactions', 'actor_seat_id', 'project_agent_seats']
        ];
        con RECORD;
      BEGIN
        FOREACH spec SLICE 1 IN ARRAY specs LOOP
          IF spec[2] IN ('author_id', 'owner_user_id', 'seat_id') AND spec[1] IN ('messages', 'item_progress', 'agent_runner_tasks') THEN
            EXECUTE format('ALTER TABLE %I ALTER COLUMN %I DROP NOT NULL', spec[1], spec[2]);
          END IF;
          FOR con IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
            WHERE c.contype = 'f'
              AND c.conrelid = spec[1]::regclass
              AND c.confrelid = spec[3]::regclass
              AND array_length(c.conkey, 1) = 1
              AND a.attname = spec[2]
          LOOP
            EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', spec[1], con.conname);
          END LOOP;
          EXECUTE format(
            'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(id) ON DELETE SET NULL',
            spec[1], spec[1] || '_' || spec[2] || '_fkey', spec[2], spec[3]
          );
        END LOOP;
      END $$;
    `);

    // v0.6.6 项目组 / 文件夹归属创建者（幂等，兼容已有老库，不删数据）。
    // - projects.owner_id / folders.owner_id：创建者。用户被删除时置空（ON DELETE SET NULL），项目组和文件夹本身保留。
    // - 回填：文件夹取 created_by；项目组没有 created_by，取该团队最早的所有者，其次最早的管理员，再次最早加入的成员。
    //   只回填 owner_id 为空的行。
    // - 预留后续细粒度授权（本次不做鉴权，只留结构）：
    //   access_mode：'team'（默认，团队成员可见）/ 以后可扩展 'private'、'restricted' 等；
    //   resource_permissions：所有者给某个主体（subject_type='user'|'team'）授予某个资源（resource_type='project'|'folder'）的权限（permission）。
    await client.query(`
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_id UUID;
      ALTER TABLE folders ADD COLUMN IF NOT EXISTS owner_id UUID;
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS access_mode TEXT NOT NULL DEFAULT 'team';
      ALTER TABLE folders ADD COLUMN IF NOT EXISTS access_mode TEXT NOT NULL DEFAULT 'team';

      UPDATE folders
      SET owner_id = created_by
      WHERE owner_id IS NULL AND created_by IS NOT NULL;

      UPDATE projects p
      SET owner_id = COALESCE(
        (
          SELECT tm.user_id FROM team_members tm
          WHERE tm.team_id = p.team_id AND tm.is_owner = TRUE
          ORDER BY tm.joined_at ASC NULLS LAST, tm.id ASC
          LIMIT 1
        ),
        (
          SELECT tm.user_id FROM team_members tm
          WHERE tm.team_id = p.team_id AND tm.is_admin = TRUE
          ORDER BY tm.joined_at ASC NULLS LAST, tm.id ASC
          LIMIT 1
        ),
        (
          SELECT tm.user_id FROM team_members tm
          WHERE tm.team_id = p.team_id
          ORDER BY tm.joined_at ASC NULLS LAST, tm.id ASC
          LIMIT 1
        )
      )
      WHERE p.owner_id IS NULL;

      DO $$
      DECLARE
        spec TEXT[];
        spec_con RECORD;
      BEGIN
        FOREACH spec SLICE 1 IN ARRAY ARRAY[
          ARRAY['projects', 'projects_owner_id_fkey'],
          ARRAY['folders', 'folders_owner_id_fkey']
        ] LOOP
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
            WHERE c.contype = 'f'
              AND c.conrelid = spec[1]::regclass
              AND array_length(c.conkey, 1) = 1
              AND a.attname = 'owner_id'
              AND c.confdeltype = 'n'
          ) THEN
            FOR spec_con IN
              SELECT c.conname
              FROM pg_constraint c
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
              WHERE c.contype = 'f'
                AND c.conrelid = spec[1]::regclass
                AND array_length(c.conkey, 1) = 1
                AND a.attname = 'owner_id'
            LOOP
              EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', spec[1], spec_con.conname);
            END LOOP;
            EXECUTE format(
              'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL',
              spec[1], spec[2]
            );
          END IF;
        END LOOP;
      END $$;

      CREATE INDEX IF NOT EXISTS idx_projects_owner_id ON projects(owner_id);
      CREATE INDEX IF NOT EXISTS idx_folders_owner_id ON folders(owner_id);

      CREATE TABLE IF NOT EXISTS resource_permissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        resource_type VARCHAR(20) NOT NULL CHECK (resource_type IN ('project', 'folder', 'document')),
        resource_id UUID NOT NULL,
        subject_type VARCHAR(20) NOT NULL DEFAULT 'user' CHECK (subject_type IN ('user', 'team')),
        subject_id UUID NOT NULL,
        permission VARCHAR(20) NOT NULL DEFAULT 'write' CHECK (permission IN ('read', 'write', 'manage')),
        granted_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (resource_type, resource_id, subject_type, subject_id, permission)
      );
      CREATE INDEX IF NOT EXISTS idx_resource_permissions_resource
        ON resource_permissions(resource_type, resource_id);
      CREATE INDEX IF NOT EXISTS idx_resource_permissions_subject
        ON resource_permissions(subject_type, subject_id);
    `);

    // Remote Streamable HTTP MCP OAuth 2.0 & MCP Events 持久化表（无损幂等迁移）
    await client.query(`
      CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
        client_id VARCHAR(128) PRIMARY KEY,
        client_secret_hash VARCHAR(128),
        client_name VARCHAR(255) NOT NULL,
        redirect_uris JSONB NOT NULL DEFAULT '[]'::jsonb,
        grant_types JSONB NOT NULL DEFAULT '["authorization_code","refresh_token"]'::jsonb,
        response_types JSONB NOT NULL DEFAULT '["code"]'::jsonb,
        token_endpoint_auth_method VARCHAR(40) NOT NULL DEFAULT 'none',
        scope TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
        code_hash VARCHAR(128) PRIMARY KEY,
        client_id VARCHAR(128) NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
        redirect_uri TEXT NOT NULL,
        resource TEXT,
        scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
        project_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        bot_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        code_challenge VARCHAR(255) NOT NULL,
        code_challenge_method VARCHAR(20) NOT NULL DEFAULT 'S256',
        expires_at TIMESTAMP NOT NULL,
        consumed_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        token_hash VARCHAR(128) NOT NULL UNIQUE,
        refresh_token_hash VARCHAR(128) UNIQUE,
        client_id VARCHAR(128) NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
        resource TEXT,
        scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
        project_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        bot_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        expires_at TIMESTAMP NOT NULL,
        refresh_expires_at TIMESTAMP,
        revoked_at TIMESTAMP,
        last_used_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_user_id ON mcp_oauth_tokens(user_id);

      CREATE TABLE IF NOT EXISTS mcp_event_subscriptions (
        subscription_id VARCHAR(128) PRIMARY KEY,
        principal_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        bot_id UUID NOT NULL REFERENCES project_agent_seats(id) ON DELETE CASCADE,
        channel_id VARCHAR(128),
        event_name VARCHAR(64) NOT NULL,
        filter_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        callback_url TEXT NOT NULL,
        signing_secret_enc TEXT NOT NULL,
        previous_secret_enc TEXT,
        secret_rotated_at TIMESTAMP,
        refresh_before TIMESTAMP,
        expires_at TIMESTAMP,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_status INTEGER,
        last_error TEXT,
        last_delivered_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_event_subs_match
        ON mcp_event_subscriptions(project_id, bot_id, event_name, enabled);
      CREATE INDEX IF NOT EXISTS idx_mcp_event_subs_principal
        ON mcp_event_subscriptions(principal_id);

      CREATE TABLE IF NOT EXISTS mcp_event_deliveries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        event_id VARCHAR(128) NOT NULL,
        subscription_id VARCHAR(128) NOT NULL REFERENCES mcp_event_subscriptions(subscription_id) ON DELETE CASCADE,
        event_name VARCHAR(64) NOT NULL,
        project_id UUID NOT NULL,
        bot_id UUID NOT NULL,
        payload_json JSONB NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'pending',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_http_status INTEGER,
        last_error TEXT,
        delivered_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (subscription_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_event_deliveries_retry
        ON mcp_event_deliveries(status, next_retry_at);

      CREATE TABLE IF NOT EXISTS mcp_event_reply_dedup (
        subscription_id VARCHAR(128) NOT NULL,
        event_id VARCHAR(128) NOT NULL,
        message_id UUID,
        project_id UUID NOT NULL,
        bot_id UUID NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (subscription_id, event_id)
      );
    `);

    // 轻量迁移版本记录表：兼容已有老库，不删表不清数据
    await client.query(`
      ALTER TABLE documents ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
      CREATE OR REPLACE FUNCTION bump_document_revision() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.revision := OLD.revision + 1;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS documents_revision ON documents;
      CREATE TRIGGER documents_revision BEFORE UPDATE ON documents
        FOR EACH ROW EXECUTE FUNCTION bump_document_revision();

      CREATE TABLE IF NOT EXISTS document_edits (
        document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_key VARCHAR(128) NOT NULL,
        fingerprint TEXT NOT NULL,
        revision INTEGER NOT NULL,
        PRIMARY KEY (document_id, user_id, request_key)
      );

      ALTER TABLE project_agent_seats ADD COLUMN IF NOT EXISTS receives_unaddressed BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE UNIQUE INDEX IF NOT EXISTS one_default_bot_per_project
        ON project_agent_seats(project_id) WHERE receives_unaddressed;
      CREATE TABLE IF NOT EXISTS task_checkpoints (
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id UUID NOT NULL,
        revision INTEGER NOT NULL CHECK(revision > 0),
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        agent_name VARCHAR(80) NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','waiting_human','waiting_deploy','waiting_quota','blocked','handoff','done')),
        snapshot JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY(project_id,task_id,revision)
      );
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='resource_permissions'::regclass
           AND conname='resource_permissions_resource_type_check' AND pg_get_constraintdef(oid) NOT LIKE '%document%') THEN
          ALTER TABLE resource_permissions DROP CONSTRAINT resource_permissions_resource_type_check;
          ALTER TABLE resource_permissions ADD CONSTRAINT resource_permissions_resource_type_check
            CHECK(resource_type IN ('project','folder','document'));
        END IF;
      END $$;
      -- Older databases permitted multiple levels per user. Keep the newest grant.
      DELETE FROM resource_permissions old USING resource_permissions newer
        WHERE old.resource_type IN ('folder','document') AND old.subject_type='user'
          AND (old.resource_type,old.resource_id,old.subject_type,old.subject_id) =
              (newer.resource_type,newer.resource_id,newer.subject_type,newer.subject_id)
          AND (old.created_at,old.id) < (newer.created_at,newer.id);
      CREATE UNIQUE INDEX IF NOT EXISTS one_user_permission_per_resource
        ON resource_permissions(resource_type,resource_id,subject_id)
        WHERE subject_type='user' AND resource_type IN ('folder','document');

      CREATE OR REPLACE FUNCTION clear_member_overrides() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_TABLE_NAME = 'team_members' THEN
          UPDATE project_agent_seats SET receives_unaddressed=FALSE
            WHERE team_id=OLD.team_id AND owner_user_id=OLD.user_id AND receives_unaddressed;
          DELETE FROM resource_permissions rp WHERE rp.subject_type='user' AND rp.subject_id=OLD.user_id AND (
            (rp.resource_type='folder' AND EXISTS (SELECT 1 FROM folders f JOIN projects p ON p.id=f.project_id
              WHERE f.id=rp.resource_id AND p.team_id=OLD.team_id)) OR
            (rp.resource_type='document' AND EXISTS (SELECT 1 FROM documents d JOIN projects p ON p.id=d.project_id
              WHERE d.id=rp.resource_id AND p.team_id=OLD.team_id)));
        ELSE
          DELETE FROM resource_permissions WHERE resource_type=TG_ARGV[0] AND resource_id=OLD.id;
        END IF;
        RETURN OLD;
      END $$;
      DROP TRIGGER IF EXISTS clear_member_overrides ON team_members;
      CREATE TRIGGER clear_member_overrides AFTER DELETE ON team_members
        FOR EACH ROW EXECUTE FUNCTION clear_member_overrides();
      DROP TRIGGER IF EXISTS clear_member_overrides ON folders;
      CREATE TRIGGER clear_member_overrides AFTER DELETE ON folders
        FOR EACH ROW EXECUTE FUNCTION clear_member_overrides('folder');
      DROP TRIGGER IF EXISTS clear_member_overrides ON documents;
      CREATE TRIGGER clear_member_overrides AFTER DELETE ON documents
        FOR EACH ROW EXECUTE FUNCTION clear_member_overrides('document');

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(64) PRIMARY KEY,
        description TEXT NOT NULL DEFAULT '',
        applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    for (const migration of SCHEMA_MIGRATIONS) {
      await client.query(
        `INSERT INTO schema_migrations (version, description)
         VALUES ($1, $2)
         ON CONFLICT (version) DO NOTHING`,
        [migration.version, migration.description]
      );
    }

    await client.query('COMMIT');
    console.log('✅ 数据库表创建完成');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

export default pool;
