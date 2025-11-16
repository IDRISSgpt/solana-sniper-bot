// bot/utils/jupHeaders.mjs
import dotenv from 'dotenv';
dotenv.config();

export function jupHeaders({ useUltra = false } = {}) {
  const headers = {
    accept: process.env.JUP_ACCEPT || 'application/json',
    'content-type': 'application/json',
    'user-agent': process.env.JUP_USER_AGENT || 'solana-sniper-bot',
  };
  if (useUltra && process.env.ULTRA_API_KEY) {
    headers[process.env.ULTRA_AUTH_HEADER || 'X-API-KEY'] = process.env.ULTRA_API_KEY;
  } else if (process.env.JUP_API_KEY) {
    headers['x-api-key'] = process.env.JUP_API_KEY;
  }
  return headers;
}
