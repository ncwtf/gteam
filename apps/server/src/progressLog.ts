// 「AI 进度回填」日志文档的身份只由服务端登记表 project_progress_logs 决定，
// 不看文档自己的 metadata（用户可以随便写）。
import { query } from './db';

export const PROGRESS_LOG_PROTECTED_MESSAGE = '「AI 进度回填」是系统维护的回填日志，不能删除、移动或改到其他分区';

export async function isProgressLogDocument(documentId: string): Promise<boolean> {
  const result = await query('SELECT 1 FROM project_progress_logs WHERE document_id = $1', [documentId]);
  return result.rows.length > 0;
}
