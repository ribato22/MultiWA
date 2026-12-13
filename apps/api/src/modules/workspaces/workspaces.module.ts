// apps/api/src/modules/workspaces/workspaces.module.ts
import { Module } from '@nestjs/common';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';
import { ProfilesModule } from '../profiles/profiles.module';

@Module({
  // A workspace's profiles are deleted as one profile is: their sessions stop and their files go.
  imports: [ProfilesModule],
  controllers: [WorkspacesController],
  providers: [WorkspacesService],
  exports: [WorkspacesService],
})
export class WorkspacesModule {}
