import axios from 'axios';

const payload = {
  mint: 'FAKE_MINT_ADDRESS',
  slot: 123456,
  signature: 'FAKE_SIGNATURE',
};

axios.post('http://localhost:3005', payload)
  .then(() => console.log('[SIMULATION] ✅ Fake mint event sent'))
  .catch(err => console.error('[SIMULATION] ❌ Failed to send:', err.message));

