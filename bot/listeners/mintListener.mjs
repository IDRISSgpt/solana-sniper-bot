//File: bot/listener/mintListener.mjs
// markers: Heartbeat, Initialize, ImmutableOwner
// Single source of truth lives in ../utils/mintListener.mjs
// Listener-only: no dashboard imports, no telegram polling here.

import dotenv from 'dotenv';
dotenv.config();

import { startMintListener as _start } from '../utils/mintListener.mjs';

// Explicit start (the impl is idempotent and guards double-starts)
try {
  _start();
} catch (e) {
  console.error('[mintListener] failed to start:', e?.message || e);
}

export { _start as startMintListener };
export default { startMintListener: _start };
