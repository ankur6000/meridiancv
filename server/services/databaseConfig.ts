const placeholderMarkers = /[<>]|cluster-host|example\.mongodb\.net/i;

export const mongoSetupMessage = 'MongoDB Atlas is not connected. In Render, replace DATABASE_URL with the connection string copied from your Atlas cluster.';

export function hasMongoDatabaseUrl(value = process.env.DATABASE_URL) {
  if (!value?.trim() || placeholderMarkers.test(value)) return false;
  try {
    const parsed = new URL(value.trim());
    return (parsed.protocol === 'mongodb:' || parsed.protocol === 'mongodb+srv:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}
