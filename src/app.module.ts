import { Module, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AuthModule } from './auth/auth.module';
import { DataModule } from './data/data.module';
import { CrudModule } from './crud/crud.module';
import { SeedModule } from './seed/seed.module';
import { DailyPlanScheduler } from './scheduler/daily-plan.scheduler';
import { AuthMiddleware } from './common/auth.middleware';
import { JwtService } from './common/jwt.service';
import { SupabaseService } from './common/supabase.service';
import { HealthController } from './common/health.controller';
import { HealthService } from './common/health.service';
import { RequestLoggingMiddleware } from './common/request-logging.middleware';

@Module({
  imports: [ScheduleModule.forRoot(), AuthModule, DataModule, SeedModule, CrudModule],
  controllers: [HealthController],
  providers: [HealthService, JwtService, SupabaseService, DailyPlanScheduler],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(RequestLoggingMiddleware)
      .forRoutes('*');

    consumer
      .apply(AuthMiddleware)
      .exclude(
        { path: 'auth/signup', method: RequestMethod.POST },
        { path: 'auth/signin', method: RequestMethod.POST },
        { path: 'auth/signout', method: RequestMethod.POST },
        { path: 'auth/refresh', method: RequestMethod.POST },
        { path: 'auth/session', method: RequestMethod.GET },
        { path: 'seed/templates', method: RequestMethod.GET },
        { path: 'seed/template', method: RequestMethod.GET },
        { path: 'health', method: RequestMethod.ALL  },
      )
      .forRoutes('data', 'seed', 'auth/onboarding', ':table');
  }
}