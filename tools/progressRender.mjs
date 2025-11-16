export function renderProgress(prog) {
  const phases = prog?.phases ?? [];
  const pad = (s, n=11) => String(s||'').padEnd(n, ' ');
  const status = s => `[${pad(s||'todo')}]`;
  const out = [];
  out.push('copy','');
  for (const ph of phases) {
    out.push(`# ${ph.id} — ${ph.name}`);
    for (const t of (ph.tasks||[])) {
      out.push(`- ${status(t.status)} ${t.id} ${t.title}${t.notes ? '  — ' + t.notes : ''}`);
    }
    out.push('');
  }
  return out.join('\n');
}
