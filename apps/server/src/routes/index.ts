import { Express } from 'express';
import authRoutes from './auth';
import projectRoutes from './projects';
import projectContentRoutes from './projectContent';
import folderRoutes from './folders';
import documentRoutes from './documents';
import versionedDocRoutes from './versionedDocs';
import requirementRoutes from './requirements';
import issueRoutes from './issues';
import gitRoutes from './git';
import feedbackRoutes from './feedback';
import { inboxProjectRouter, notificationRouter, subscriptionRouter } from './inbox';
import { agentsRouter, mcpSessionsRouter, teamAgentsRouter } from './agents';
import taskListRoutes from './taskLists';
import shareRoutes from './shares';
import workRolesRoutes from './workRoles';

export function setupRoutes(app: Express) {
  app.use('/api/auth', authRoutes);
  app.use('/api/projects', projectRoutes);
  app.use('/api/projects', projectContentRoutes);
  app.use('/api/projects', folderRoutes);
  app.use('/api/projects', inboxProjectRouter);
  app.use('/api/subscriptions', subscriptionRouter);
  app.use('/api/notifications', notificationRouter);
  app.use('/api/documents', documentRoutes);
  app.use('/api/docs', versionedDocRoutes);
  app.use('/api/requirements', requirementRoutes);
  app.use('/api/issues', issueRoutes);
  app.use('/api/git', gitRoutes);
  app.use('/api/feedback', feedbackRoutes);
  app.use('/api/agents', agentsRouter);
  app.use('/api/mcp/sessions', mcpSessionsRouter);
  app.use('/api/teams', teamAgentsRouter);
  app.use('/api/teams', workRolesRoutes);
  app.use('/api/task-lists', taskListRoutes);
  app.use('/api/shares', shareRoutes);
}
