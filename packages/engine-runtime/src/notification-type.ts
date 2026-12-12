// MultiWA Gateway - Notification types
// packages/engine-runtime/src/notification-type.ts
//
// The kinds of in-app notification (Notification.type), shared by the engine manager and both NotificationsServices.

export enum NotificationType {
  MESSAGE = 'message',
  CONNECTION = 'connection',
  DISCONNECTION = 'disconnection',
  BROADCAST = 'broadcast',
  AUTOMATION = 'automation',
  SYSTEM = 'system',
  SECURITY = 'security',
  CALL = 'call',
  /** A chat was assigned to the user. */
  ASSIGNMENT = 'assignment',
}
