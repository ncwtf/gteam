async function ensurePermission(): Promise<boolean> {
  try {
    const {
      isPermissionGranted,
      requestPermission
    } = await import('@tauri-apps/plugin-notification');
    let granted = await isPermissionGranted();
    if (!granted) granted = (await requestPermission()) === 'granted';
    return granted;
  } catch {
    return false;
  }
}

export async function requestTrayNotificationPermission(): Promise<void> {
  await ensurePermission();
}

/** 窗口关到托盘后，消息通知走系统通知（托盘常驻时仍可弹出）。 */
export async function showTrayNotification(title: string, body?: string): Promise<void> {
  try {
    if (!(await ensurePermission())) return;
    const { sendNotification } = await import('@tauri-apps/plugin-notification');
    sendNotification({ title, body: body || title });
  } catch (error) {
    console.warn('通知失败', error);
  }
}
