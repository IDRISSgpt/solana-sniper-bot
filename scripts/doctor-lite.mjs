console.log('doctor-lite boot');
try {
  const { default: os } = await import('os');
  console.log('host:', os.hostname());
  console.log('node:', process.version);
  console.log('cwd:', process.cwd());
  console.log('done.');
} catch (e) {
  console.error('doctor-lite error:', e && (e.stack || e.message || e));
}
