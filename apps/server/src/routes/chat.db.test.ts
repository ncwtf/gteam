/**
 * Runner 任务状态更新：真实 PostgreSQL（只在 DATABASE_URL 的库名以 _test 结尾时运行）。
 */
import { randomUUID } from 'crypto';
import pool, { query, initDatabase } from '../db';
import { handleRunnerTaskStatus } from './chat';

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL || '').pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const describeDb = dbName.endsWith('_test') ? describe : describe.skip;

describeDb('Runner 任务状态更新（真实 PostgreSQL）', () => {
  const suffix = randomUUID().slice(0, 8);
  const ids = {
    user: '',
    team: '',
    project: '',
    seat: '',
    message: '',
    task: ''
  };

  beforeAll(async () => {
    await initDatabase();

    const user = await query(
      'INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id',
      [`chat-runner-${suffix}@test.local`, 'x', 'Runner Owner']
    );
    ids.user = user.rows[0].id;

    const team = await query(
      'INSERT INTO teams (name) VALUES ($1) RETURNING id',
      [`chat-runner-team-${suffix}`]
    );
    ids.team = team.rows[0].id;

    await query(
      'INSERT INTO team_members (team_id, user_id, role, is_admin) VALUES ($1, $2, $3, TRUE)',
      [ids.team, ids.user, 'owner']
    );

    const project = await query(
      'INSERT INTO projects (team_id, name) VALUES ($1, $2) RETURNING id',
      [ids.team, `chat-runner-project-${suffix}`]
    );
    ids.project = project.rows[0].id;

    const seat = await query(
      `INSERT INTO project_agent_seats (project_id, team_id, owner_user_id, display_name)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [ids.project, ids.team, ids.user, 'CodeBot']
    );
    ids.seat = seat.rows[0].id;

    const message = await query(
      `INSERT INTO chat_messages (project_id, team_id, sender_user_id, sender_type, sender_name, content, root_thread_id)
       VALUES ($1, $2, $3, 'user', 'Owner', '@CodeBot 请处理', $4) RETURNING id`,
      [ids.project, ids.team, ids.user, randomUUID()]
    );
    ids.message = message.rows[0].id;

    const task = await query(
      `INSERT INTO agent_runner_tasks (
         idempotency_key, project_id, team_id, seat_id, owner_user_id,
         trigger_message_id, root_thread_id, round, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'dispatched') RETURNING id`,
      [
        `${ids.message}:${ids.seat}`,
        ids.project,
        ids.team,
        ids.seat,
        ids.user,
        ids.message,
        ids.message
      ]
    );
    ids.task = task.rows[0].id;
  });

  afterAll(async () => {
    try {
      if (ids.team) await query('DELETE FROM teams WHERE id = $1', [ids.team]);
      if (ids.user) await query('DELETE FROM users WHERE id = $1', [ids.user]);
    } finally {
      await pool.end();
    }
  });

  it('running 不写 completed_at，failed 写入 error_message 与 completed_at', async () => {
    await handleRunnerTaskStatus(ids.user, { taskId: ids.task, status: 'running' });
    const running = await query(
      'SELECT status, error_message, completed_at FROM agent_runner_tasks WHERE id = $1',
      [ids.task]
    );
    expect(running.rows[0].status).toBe('running');
    expect(running.rows[0].completed_at).toBeNull();

    await handleRunnerTaskStatus(ids.user, {
      taskId: ids.task,
      status: 'failed',
      error: 'repo unbound'
    });
    const failed = await query(
      'SELECT status, error_message, completed_at FROM agent_runner_tasks WHERE id = $1',
      [ids.task]
    );
    expect(failed.rows[0].status).toBe('failed');
    expect(failed.rows[0].error_message).toBe('repo unbound');
    expect(failed.rows[0].completed_at).not.toBeNull();
  });
});
