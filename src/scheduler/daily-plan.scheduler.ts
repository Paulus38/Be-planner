import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SupabaseService } from '../common/supabase.service';

const TIME_ZONE = 'Asia/Ho_Chi_Minh';
const EXCLUDED_CUSTOM_CODES = new Set(['english', 'vietnamese', 'instrument', 'reading', 'homework', 'journal']);
const SUBJECT_DEFAULT_TITLES: Record<string, string> = {
  english: 'English',
  vietnamese: 'Việt văn',
  instrument: 'Đàn',
  reading: 'Đọc sách',
};
const DEFAULT_WEEKLY_PLAN: Record<number, {
  session1: { subject: string; title: string; skill?: string };
  session2: { subject: string; title: string; skill?: string };
}> = {
  0: {
    session1: { subject: 'english', title: 'Ôn nhẹ tiếng Anh / Tổng ôn tuần', skill: 'reading' },
    session2: { subject: 'reading', title: 'Đọc sách' },
  },
  1: {
    session1: { subject: 'homework', title: 'Ôn các môn học trong ngày' },
    session2: { subject: 'english', title: 'English Vocabulary', skill: 'vocabulary' },
  },
  2: {
    session1: { subject: 'vietnamese', title: 'Việt văn' },
    session2: { subject: 'instrument', title: 'Đàn + Nhạc lý' },
  },
  3: {
    session1: { subject: 'english', title: 'English Grammar', skill: 'grammar' },
    session2: { subject: 'english', title: 'English Reading / Translation', skill: 'reading' },
  },
  4: {
    session1: { subject: 'english', title: 'English Listening + Pronunciation', skill: 'listening' },
    session2: { subject: 'english', title: 'English Grammar / Translation', skill: 'grammar' },
  },
  5: {
    session1: { subject: 'homework', title: 'Tổng ôn các môn trong tuần' },
    session2: { subject: 'english', title: 'English Vocabulary + Translation', skill: 'vocabulary' },
  },
  6: {
    session1: { subject: 'vietnamese', title: 'Việt văn / Bài tập' },
    session2: { subject: 'instrument', title: 'Đàn + English Speaking' },
  },
};

interface PlannedSession {
  subject_code: string;
  title: string;
  skill?: string | null;
  duration_min: number;
  priority: number;
}

@Injectable()
export class DailyPlanScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(DailyPlanScheduler.name);

  constructor(private readonly supabase: SupabaseService) {}

  async onApplicationBootstrap() {
    if (!this.supabase.hasServiceRoleKey) {
      this.logger.error('Daily plan scheduler is disabled: SUPABASE_SERVICE_ROLE_KEY is required.');
      return;
    }

    this.logger.log(`Daily plan scheduler enabled (${TIME_ZONE}, 00:00).`);
    await this.generateForToday();
  }

  @Cron('0 0 * * *', { timeZone: TIME_ZONE })
  async generateAtMidnight() {
    await this.generateForToday();
  }

  private async generateForToday() {
    if (!this.supabase.hasServiceRoleKey) return;

    const date = this.getDateInTimeZone(new Date());
    const weekday = this.getWeekdayInTimeZone(new Date());
    const client = this.supabase.serviceClient;

    try {
      const [settingsResult, tasksResult, subjectsResult] = await Promise.all([
        client.from('settings').select('*').order('updated_at', { ascending: false }),
        client.from('tasks').select('*').in('status', ['pending', 'in_progress']),
        client.from('study_subjects').select('*'),
      ]);

      if (settingsResult.error) throw settingsResult.error;
      if (tasksResult.error) throw tasksResult.error;
      if (subjectsResult.error) throw subjectsResult.error;

      const settingsByUser = new Map<string, Record<string, any>>();
      for (const settings of settingsResult.data || []) {
        if (settings.user_id && !settingsByUser.has(settings.user_id)) {
          settingsByUser.set(settings.user_id, settings);
        }
      }

      for (const [userId, settings] of settingsByUser) {
        try {
          await this.generateForUser(
            userId,
            date,
            weekday,
            settings,
            (tasksResult.data || []).filter((task) => task.user_id === userId),
            (subjectsResult.data || []).filter((subject) => subject.user_id === userId),
          );
        } catch (error) {
          this.logger.error(
            `Daily plan failed for user ${userId}: ${this.errorMessage(error)}`,
            error instanceof Error ? error.stack : undefined,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Daily plan job failed: ${this.errorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  private async generateForUser(
    userId: string,
    date: string,
    weekday: number,
    settings: Record<string, any>,
    tasks: Record<string, any>[],
    subjects: Record<string, any>[],
  ) {
    const client = this.supabase.serviceClient;
    if (!(await this.claimRun(userId, date))) return;

    try {
      const { data: existingSessions, error: existingError } = await client
        .from('study_sessions')
        .select('id')
        .eq('user_id', userId)
        .eq('date', date)
        .eq('source', 'auto')
        .limit(1);
      if (existingError) throw existingError;

      if (existingSessions?.length) {
        await this.finishRun(userId, date, 'completed', null);
        return;
      }

      const availableMin =
        this.timeToMinutes(settings.self_study_end) -
        this.timeToMinutes(settings.self_study_start) -
        Number(settings.break_duration_min || 0);
      if (availableMin <= 0) {
        throw new Error('Configured self-study interval is not valid.');
      }

      const planned = this.planSubjects(availableMin, tasks, subjects, weekday, Number(settings.english_target_pct || 50));
      const sessions = this.createSessions(date, settings, planned, userId);
      if (sessions.length === 0) throw new Error('No study sessions were generated.');

      const { error: insertError } = await client.from('study_sessions').insert(sessions);
      if (insertError) throw insertError;

      await this.finishRun(userId, date, 'completed', null);
      this.logger.log(`Created ${sessions.length} study sessions for ${date} (user ${userId}).`);
    } catch (error) {
      try {
        await this.finishRun(userId, date, 'failed', this.errorMessage(error).slice(0, 1000));
      } catch (updateError) {
        this.logger.error(`Could not record failed plan run for user ${userId}: ${this.errorMessage(updateError)}`);
      }
      throw error;
    }
  }

  private async claimRun(userId: string, date: string): Promise<boolean> {
    const client = this.supabase.serviceClient;
    const { error: insertError } = await client.from('daily_plan_runs').insert({
      user_id: userId,
      plan_date: date,
      status: 'processing',
    });
    if (!insertError) return true;
    if (insertError.code !== '23505') throw insertError;

    const { data: run, error: readError } = await client
      .from('daily_plan_runs')
      .select('status, updated_at')
      .eq('user_id', userId)
      .eq('plan_date', date)
      .maybeSingle();
    if (readError) throw readError;
    if (!run || run.status === 'completed') return false;

    const staleBefore = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    if (run.status !== 'failed' && run.updated_at >= staleBefore) return false;

    const { data: claimed, error: claimError } = await client
      .from('daily_plan_runs')
      .update({ status: 'processing', last_error: null, updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('plan_date', date)
      .eq('status', run.status)
      .eq('updated_at', run.updated_at)
      .select('user_id')
      .maybeSingle();
    if (claimError) throw claimError;
    return !!claimed;
  }

  private async finishRun(userId: string, date: string, status: 'completed' | 'failed', lastError: string | null) {
    const { error } = await this.supabase.serviceClient
      .from('daily_plan_runs')
      .update({ status, last_error: lastError, updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('plan_date', date);
    if (error) throw error;
  }

  private planSubjects(
    availableMin: number,
    tasks: Record<string, any>[],
    subjects: Record<string, any>[],
    weekday: number,
    englishTargetPct: number,
  ): PlannedSession[] {
    const result: PlannedSession[] = [];
    let remaining = availableMin;
    const pendingTasks = tasks.filter((task) => task.status === 'pending' || task.status === 'in_progress');
    const homeworkMin = pendingTasks.reduce((sum, task) => sum + Number(task.estimated_min || 0), 0);

    if (homeworkMin > 0 && remaining > 0) {
      const homeworkAllocation = Math.min(homeworkMin, remaining, availableMin * 0.4);
      result.push({
        subject_code: 'homework',
        title: 'Bài tập / Ôn bài',
        duration_min: Math.round(homeworkAllocation),
        priority: 1,
      });
      remaining -= Math.round(homeworkAllocation);
    }

    if (remaining <= 0) return result;

    for (const subject of subjects.filter((item) => item.code && !EXCLUDED_CUSTOM_CODES.has(item.code))) {
      if (remaining <= 0) break;
      const taskMin = pendingTasks
        .filter((task) => task.subject_code === subject.code)
        .reduce((sum, task) => sum + Number(task.estimated_min || 0), 0);
      const dailyGoal = Number(subject.weekly_goal_min) > 0
        ? Math.ceil(Number(subject.weekly_goal_min) / 7)
        : taskMin > 0
          ? Math.ceil(taskMin / 3)
          : 30;
      const duration = Math.min(remaining, Math.max(30, dailyGoal));
      result.push({
        subject_code: subject.code,
        title: subject.name,
        duration_min: duration,
        priority: 3,
      });
      remaining -= duration;
    }

    if (remaining <= 0) return result;

    const defaultPlan = DEFAULT_WEEKLY_PLAN[weekday] || DEFAULT_WEEKLY_PLAN[1];
    const session1Subject = defaultPlan.session1.subject;
    const session2Subject = defaultPlan.session2.subject;
    const allocations: Record<string, number> = {
      english: Math.round(remaining * englishTargetPct / 100),
      vietnamese: Math.round(remaining * (1 - englishTargetPct / 100) / 3),
      instrument: Math.round(remaining * (1 - englishTargetPct / 100) / 3),
      reading: Math.round(remaining * (1 - englishTargetPct / 100) / 3),
    };
    const order = [session1Subject, session2Subject, ...['english', 'vietnamese', 'instrument', 'reading']
      .filter((code) => code !== session1Subject && code !== session2Subject)];

    for (const code of order) {
      if (remaining <= 0 || code === 'homework') continue;
      const duration = Math.min(allocations[code] || 0, remaining);
      if (duration <= 0) continue;

      result.push({
        subject_code: code,
        title: code === 'english'
          ? defaultPlan.session2.title
          : code === session1Subject
            ? defaultPlan.session1.title
            : SUBJECT_DEFAULT_TITLES[code] || 'Tự học',
        skill: code === 'english'
          ? defaultPlan.session2.skill
          : code === session1Subject
            ? defaultPlan.session1.skill
            : null,
        duration_min: duration,
        priority: code === 'english' ? 2 : 3,
      });
      remaining -= duration;
    }

    return result;
  }

  private createSessions(date: string, settings: Record<string, any>, planned: PlannedSession[], userId: string) {
    const sessionDuration = Number(settings.session_duration_min);
    const breakDuration = Number(settings.break_duration_min || 0);
    const endTime = this.timeToMinutes(settings.self_study_end);
    const journalStart = this.timeToMinutes('21:20');
    const sessions: Record<string, any>[] = [];
    let cursor = this.timeToMinutes(settings.self_study_start);

    for (const item of planned) {
      if (cursor >= endTime) break;
      let remaining = item.duration_min;
      while (remaining > 0 && cursor + sessionDuration <= journalStart) {
        const duration = Math.min(sessionDuration, remaining, journalStart - cursor);
        if (duration < 15) break;
        sessions.push(this.newSession(userId, date, cursor, cursor + duration, item.subject_code, item.title, duration, item.priority, item.skill || null));
        remaining -= duration;
        cursor += duration + breakDuration;
      }
    }

    if (cursor < journalStart) {
      sessions.push(this.newSession(userId, date, cursor, journalStart, 'homework', 'Tổng kết / Chuẩn bị ngày mai', journalStart - cursor, 1, null));
    }
    sessions.push(this.newSession(userId, date, 21 * 60 + 20, 21 * 60 + 35, 'journal', 'Nhật ký thiêng liêng', 15, 1, null));
    sessions.push(this.newSession(userId, date, 21 * 60 + 35, 21 * 60 + 45, 'homework', 'Chuẩn bị ngủ', 10, 1, null));
    return sessions;
  }

  private newSession(
    userId: string,
    date: string,
    start: number,
    end: number,
    subjectCode: string,
    title: string,
    duration: number,
    priority: number,
    skill: string | null,
  ) {
    return {
      user_id: userId,
      date,
      start_time: this.minutesToTime(start),
      end_time: this.minutesToTime(end),
      subject_code: subjectCode,
      skill,
      title,
      planned_min: duration,
      actual_min: null,
      status: 'planned',
      priority,
      note: null,
      source: 'auto',
      rescheduled_from: null,
    };
  }

  private timeToMinutes(value: string): number {
    const [hour, minute] = value.split(':').map(Number);
    return hour * 60 + minute;
  }

  private minutesToTime(value: number): string {
    const hour = Math.floor(value / 60) % 24;
    const minute = value % 60;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }

  private getDateInTimeZone(date: Date): string {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const part = (type: string) => parts.find((item) => item.type === type)?.value || '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  }

  private getWeekdayInTimeZone(date: Date): number {
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, weekday: 'short' }).format(date);
    return ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 } as Record<string, number>)[weekday] ?? 1;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
