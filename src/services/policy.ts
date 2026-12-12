export const windowMs = 24 * 60 * 60 * 1000;

export function withinWindow(timestamp: unknown, now = Date.now()): timestamp is number {
  return typeof timestamp === "number" && Number.isSafeInteger(timestamp) &&
    timestamp > 0 && timestamp <= now && now - timestamp < windowMs;
}

export function positiveInt(name: string, fallback: number, max: number, min = 1): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export const historyDays = positiveInt("DM_RETENTION_DAYS", 30, 3650);
export const inboxHours = positiveInt("INBOX_RETENTION_HOURS", 48, 8760, 24);
export const requestDays = positiveInt("DELETION_REQUEST_RETENTION_DAYS", 90, 3650);
export const cleanupMinutes = positiveInt("CLEANUP_INTERVAL_MINUTES", 15, 1440);
