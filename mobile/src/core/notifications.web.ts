import type * as Native from 'expo-notifications';

const listeners = new Set<(response: Native.NotificationResponse) => void>();
const notices = new Set<Notification>();
export async function cancelAllScheduledNotificationsAsync() {}
export async function dismissAllNotificationsAsync() { notices.forEach(notice => notice.close()); notices.clear(); }
const permission = () => {
  const state = typeof Notification === 'undefined' ? 'denied' : Notification.permission;
  return { status: state === 'default' ? 'undetermined' : state, granted: state === 'granted', canAskAgain: state === 'default', expires: 'never' } as Native.NotificationPermissionsStatus;
};
export function setNotificationHandler(_handler: Native.NotificationHandler | null) {}
export async function getPermissionsAsync() { return permission(); }
export async function requestPermissionsAsync() { if (typeof Notification !== 'undefined') await Notification.requestPermission(); return permission(); }
export async function scheduleNotificationAsync(request: Native.NotificationRequestInput) {
  const identifier = request.identifier ?? String(Date.now());
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    const notice = new Notification(request.content.title ?? 'Codex Remote', { body: request.content.body ?? '', tag: identifier });
    notices.add(notice); notice.onclose=()=>notices.delete(notice);
    notice.onclick = () => {
      const response = { actionIdentifier: 'expo.modules.notifications.actions.DEFAULT', notification: { request: { identifier, content: request.content, trigger: null }, date: Date.now() } } as Native.NotificationResponse;
      listeners.forEach(listener => listener(response)); notice.close();
    };
  }
  return identifier;
}
export function addNotificationResponseReceivedListener(listener: (response: Native.NotificationResponse) => void) { listeners.add(listener); return { remove: () => listeners.delete(listener) }; }
