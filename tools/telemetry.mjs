// tools/telemetry.mjs — minimal console-based telemetry hooks
function ts(){ return new Date().toISOString(); }

export function logAiDecision({ mint, safety, scoring, bandit, action }) {
  const line = { t: ts(), type: 'ai_decision', mint, safety, scoring, bandit, action };
  try { console.log(JSON.stringify(line)); } catch {}
}

export function logOutcome({ mint, pnl, roi, reason }) {
  const line = { t: ts(), type: 'trade_outcome', mint, pnl, roi, reason };
  try { console.log(JSON.stringify(line)); } catch {}
}

export default { logAiDecision, logOutcome };
