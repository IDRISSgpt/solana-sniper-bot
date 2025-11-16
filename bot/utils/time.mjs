// File: bot/utils/time.mjs
// Purpose: Central async sleep and timeout helpers.

export const sleep = (ms = 1000) => new Promise(resolve => setTimeout(resolve, ms));

export const waitUntil = async (predicate, { interval = 500, timeout = 10000 } = {}) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) return false;
    await sleep(interval);
  }
  return true;
};
