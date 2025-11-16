// scripts/start-autosell.mjs — bootstrap autosell + one-time positions backfill
import 'dotenv/config';

// Optional one-time seeding so autosell/holdings see current tokens
if (String(process.env.AUTOSEED_POSITIONS_ON_BOOT ?? 'true') === 'true') {
  try {
    await import('./backfill-positions.mjs');
  } catch (e) {
    console.warn('[autosell] positions backfill skipped:', e?.message || e);
  }
}

// Start the autosell daemon
await import('../bot/daemons/autoSellDaemon.mjs');
