// ============================================================================
// SCHEDULER SERVICE - Automated task scheduling service
// ============================================================================

import cron, { type ScheduledTask } from 'node-cron';
import { cleanupService } from './cleanup.service.js';
import logger from '../utils/logger.js';

/**
 * Service for scheduling automated tasks
 *
 * Currently scheduled tasks:
 * - Daily cleanup of pending registrations and expired credentials at 03:00 Buenos Aires time.
 */
export class SchedulerService {
  private tasks: ScheduledTask[] = [];
  private isStarted: boolean = false;

  /**
   * Start all scheduled tasks
   */
  start(): void {
    if (this.isStarted) {
      logger.warn('Scheduler service is already running');
      return;
    }

    logger.info('Starting scheduler service...');

    const cleanupTask = cron.schedule('0 3 * * *', async () => {
      logger.info('Running scheduled cleanup tasks...');

      try {
        await cleanupService.runAllCleanupTasks();
      } catch {
        logger.error('Scheduled cleanup failed');
      }
    }, {
      noOverlap: true,
      timezone: 'America/Argentina/Buenos_Aires'
    });

    this.tasks.push(cleanupTask);
    this.isStarted = true;

    logger.info({
      taskCount: this.tasks.length,
      timezone: 'America/Argentina/Buenos_Aires',
      schedule: 'Daily at 3:00 AM'
    }, 'Scheduler service started successfully');
  }

  /**
   * Stop all scheduled tasks
   */
  stop(): void {
    if (!this.isStarted) {
      logger.warn('Scheduler service is not running');
      return;
    }

    logger.info('Stopping scheduler service...');

    for (const task of this.tasks) {
      task.stop();
    }

    this.tasks = [];
    this.isStarted = false;

    logger.info('Scheduler service stopped successfully');
  }

  /**
   * Get scheduler status
   */
  getStatus(): {
    isRunning: boolean;
    taskCount: number;
    tasks: Array<{ name: string; schedule: string; isRunning: boolean }>;
  } {
    return {
      isRunning: this.isStarted,
      taskCount: this.tasks.length,
      tasks: [
        {
          name: 'Daily Cleanup',
          schedule: 'Every day at 3:00 AM (America/Argentina/Buenos_Aires)',
          isRunning: this.tasks.length > 0 && this.isStarted
        }
      ]
    };
  }

  /**
   * Manually trigger cleanup (for testing or admin panel)
   */
  async triggerCleanupNow() {
    return cleanupService.runAllCleanupTasks();
  }

  async getCleanupPreview(daysOld = 7) {
    return cleanupService.getCleanupStats(daysOld);
  }
}

export const schedulerService = new SchedulerService();
