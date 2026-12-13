// MultiWA Gateway - Global Audit Interceptor
// Automatically logs all mutating API requests (POST, PUT, DELETE) to audit log

import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable, tap, catchError, throwError } from 'rxjs';
import { AuditService, AuditAction } from './audit.service';

// Map controller + method to audit action
export const ACTION_MAP: Record<string, AuditAction | string> = {
  // Auth
  'AuthController.login': AuditAction.LOGIN,
  'AuthController.register': 'auth.register',
  'GdprController.exportData': AuditAction.ACCOUNT_EXPORT,
  
  // Profiles
  'ProfilesController.create': AuditAction.PROFILE_CREATE,
  'ProfilesController.update': AuditAction.PROFILE_UPDATE,
  'ProfilesController.delete': AuditAction.PROFILE_DELETE,
  'ProfilesController.connect': AuditAction.PROFILE_CONNECT,
  'ProfilesController.disconnect': AuditAction.PROFILE_DISCONNECT,
  'ProfileCallsController.updateCallSettings': 'profile.calls_settings',
  'ProfileCallsController.uploadAnnouncement': 'profile.calls_announcement',
  'ProfileCallsController.deleteAnnouncement': 'profile.calls_announcement_delete',
  
  // Messages
  ...Object.fromEntries(
    ['sendText', 'sendImage', 'sendVideo', 'sendAudio', 'sendDocument', 'sendLocation', 'sendContact', 'sendPoll', 'sendReply'].map(
      (route) => [`MessagesController.${route}`, AuditAction.MESSAGE_SEND],
    ),
  ),
  
  // Broadcast
  'BroadcastController.create': AuditAction.BROADCAST_CREATE,
  'BroadcastController.start': AuditAction.BROADCAST_START,
  'BroadcastController.delete': AuditAction.BROADCAST_DELETE,
  
  // Automation
  'AutomationController.create': AuditAction.AUTOMATION_CREATE,
  'AutomationController.update': AuditAction.AUTOMATION_UPDATE,
  'AutomationController.delete': AuditAction.AUTOMATION_DELETE,
  'AutomationController.toggle': AuditAction.AUTOMATION_TOGGLE,
  
  // Contacts
  'ContactsController.create': 'contact.create',
  'ContactsController.update': 'contact.update',
  'ContactsController.delete': AuditAction.CONTACT_DELETE,
  'ContactsController.import': AuditAction.CONTACT_IMPORT,
  'ContactsController.importCsv': AuditAction.CONTACT_IMPORT,
  'ContactsController.exportCsv': AuditAction.CONTACT_EXPORT,
  'ContactsController.syncFromWhatsApp': 'contact.sync',
  
  // API Keys
  'ApiKeysController.create': AuditAction.APIKEY_CREATE,
  'ApiKeysController.delete': AuditAction.APIKEY_REVOKE,
  
  // Webhooks
  'WebhooksController.create': AuditAction.WEBHOOK_CREATE,
  'WebhooksController.update': AuditAction.WEBHOOK_UPDATE,
  'WebhooksController.delete': AuditAction.WEBHOOK_DELETE,
  
  // Templates
  'TemplatesController.create': 'template.create',
  'TemplatesController.update': 'template.update',
  'TemplatesController.delete': 'template.delete',
  'TemplatesController.duplicate': 'template.duplicate',
  
  // Conversations
  'ConversationsController.archive': 'conversation.archive',
  'ConversationsController.clearMessages': 'conversation.clear',
  'ConversationsController.delete': 'conversation.delete',
  'ConversationsController.toggleMute': 'conversation.mute',
  'ConversationsController.togglePin': 'conversation.pin',
  
  // Settings
  'SettingsController.updateStorageConfig': AuditAction.SETTINGS_UPDATE,
  'SettingsController.updateSmtpConfig': AuditAction.SETTINGS_UPDATE,
  
  // Groups
  'GroupsController.create': 'group.create',
  'GroupsController.update': 'group.update',
  'GroupsController.addParticipants': 'group.add_participant',
  'GroupsController.removeParticipants': 'group.remove_participant',
  'GroupsController.leave': 'group.leave',

  // Bulk
  'BulkController.sendBulk': AuditAction.MESSAGE_BULK_SEND,
};

/** The reads that are audited all the same: they hand out data in bulk. */
export const AUDITED_READS = new Set(['ContactsController.exportCsv', 'GdprController.exportData']);

// Controllers/methods to skip (read-only, high-frequency, or internal)
export const SKIP_PATTERNS = [
  /\.findAll$/,
  /\.findOne$/,
  /\.getStats$/,
  /\.status$/,
  /\.me$/,
  /\.query$/,    // audit query itself
  /\.getSummary$/,
  /\.getActions$/,
  /^StatisticsController\./,
  /^UploadsController\./,
  // Audited by CallRecordingsService as a play and retention's deletes are (resourceType call, with the recording's id).
  /^CallsController\.deleteRecording$/,
  // Audited by CustomersService with the ids of the customer, link or note it made or changed, which a request alone
  // does not carry.
  /^CustomersController\./,
  // Audited by the handler, with the channel that delivered the code, and when none did (a 502 the interceptor
  // does not log).
  /^MessagesController\.sendOtp$/,
  // Audited by GdprController before the erasure: a row written after it points at a deleted user and fails the foreign key.
  /^GdprController\.deleteAccount$/,
];

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger('AuditInterceptor');

  constructor(private readonly auditService: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();
    const method = req.method;
    const controllerName = context.getClass().name;
    const handlerName = context.getHandler().name;
    const key = `${controllerName}.${handlerName}`;

    // Only audit mutating requests, and the reads that hand out data in bulk. Fastify answers a HEAD with the GET
    // route's handler: a read too, and one that hands out nothing.
    if ((method === 'GET' && !AUDITED_READS.has(key)) || method === 'HEAD') return next.handle();
    
    // Skip if matches skip pattern
    if (SKIP_PATTERNS.some(p => p.test(key))) return next.handle();
    
    // Determine audit action
    const action = ACTION_MAP[key] || `${controllerName.replace('Controller', '').toLowerCase()}.${handlerName}`;
    
    // Extract resource info
    const params = req.params || {};
    const body = req.body || {};
    const resourceType = controllerName.replace('Controller', '').toLowerCase();
    const resourceId = params.id || body.id || body.profileId || undefined;
    
    // Build metadata (exclude sensitive data)
    const metadata: Record<string, any> = {};
    if (body.name) metadata.name = body.name;
    if (body.to) metadata.to = body.to;
    if (body.type) metadata.type = body.type;
    if (body.profileId) metadata.profileId = body.profileId;
    if (body.triggerType) metadata.triggerType = body.triggerType;
    if (typeof body.answerInDashboard === 'boolean') metadata.answerInDashboard = body.answerInDashboard;
    if (typeof body.recording === 'boolean') metadata.recording = body.recording;
    if (Number.isInteger(body.retentionDays)) metadata.retentionDays = body.retentionDays;
    if (params.id) metadata.targetId = params.id;
    
    // User info
    const userId = req.user?.id;
    const organizationId = req.user?.organizationId;
    const ip = req.ip || req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'];
    const userAgent = req.headers?.['user-agent'];
    
    return next.handle().pipe(
      tap((_response) => {
        // Log successful action (fire-and-forget)
        this.auditService.log({
          action,
          userId,
          organizationId,
          resourceType,
          resourceId,
          metadata: { ...metadata, status: 'success' },
          ip,
          userAgent,
        }).catch(err => {
          this.logger.warn(`Failed to log audit: ${err.message}`);
        });
      }),
      catchError((error) => {
        // Log failed action for auth-related events
        if (action.startsWith('auth.')) {
          this.auditService.log({
            action: action === AuditAction.LOGIN ? AuditAction.LOGIN_FAILED : action,
            userId,
            organizationId,
            resourceType,
            metadata: { ...metadata, status: 'failed', error: error.message },
            ip,
            userAgent,
          }).catch(err => {
            this.logger.warn(`Failed to log audit: ${err.message}`);
          });
        }
        return throwError(() => error);
      }),
    );
  }
}
