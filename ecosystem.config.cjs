// File: ecosystem.config.cjs
// Final Unified PM2 Ecosystem Config — Fully Synced Jupiter/Ultra/Pro Keys (2025-11)

const path = require("path");
const ROOT = __dirname;

/*─────────────────────────────────────────────────────────────────────────────*
 * Paths & constants
 *─────────────────────────────────────────────────────────────────────────────*/
const meterFileAbs = path.join(ROOT, "data/metrics/req-meter.json");
const DOTENV_PATH = path.join(ROOT, ".env");
const dotenvPreload = ["-r", "dotenv/config"];

/*─────────────────────────────────────────────────────────────────────────────*
 * Node arguments
 *─────────────────────────────────────────────────────────────────────────────*/
const baseNodeArgsSmall = [
  ...dotenvPreload,
  "--enable-source-maps",
  "--dns-result-order=ipv4first",
  "--max-old-space-size=512",
];

const baseNodeArgsLarge = [
  ...dotenvPreload,
  "--enable-source-maps",
  "--dns-result-order=ipv4first",
  "--max-old-space-size=1024",
];

/*─────────────────────────────────────────────────────────────────────────────*
 * Metered hosts for limiter telemetry
 *─────────────────────────────────────────────────────────────────────────────*/
const METER_HOSTS = [
  "chainstream",
  "mainnet.helius-rpc.com",
  "quote-api.jup.ag",
  "lite-api.jup.ag",
  "api.jup.ag",
  "tokens.jup.ag",
  "api.dexscreener.com",
  "api.helius.xyz",
  "sender.helius-rpc.com",
  "mainnet.block-engine.jito.wtf",
].join(",");

/*─────────────────────────────────────────────────────────────────────────────*
 * RPC Hedge Defaults (Helius + QuickNode)
 *─────────────────────────────────────────────────────────────────────────────*/
const DEFAULT_HELIUS_URL =
  process.env.RPC_HELIUS_URL ||
  process.env.HELIUS_URL ||
  "https://mainnet.helius-rpc.com/?api-key=REPLACE_ME";

const DEFAULT_HELIUS_WS =
  process.env.RPC_HELIUS_WS ||
  process.env.HELIUS_WS ||
  "wss://mainnet.helius-rpc.com/?api-key=REPLACE_ME";

const DEFAULT_QUICKNODE_URL =
  process.env.QUICKNODE_RPC_URL ||
  process.env.QUICKNODE_URL ||
  (process.env.QUICKNODE_API_KEYS
    ? `https://solana-mainnet.g.quicknode.com/${process.env.QUICKNODE_API_KEYS}/`
    : "https://solana-mainnet.g.quicknode.com/REPLACE_WITH_KEY/");

const DEFAULT_QUICKNODE_WS =
  process.env.QUICKNODE_WS_URL ||
  process.env.QUICKNODE_WS ||
  (process.env.QUICKNODE_API_KEYS
    ? `wss://solana-mainnet.g.quicknode.com/${process.env.QUICKNODE_API_KEYS}/`
    : "wss://solana-mainnet.g.quicknode.com/REPLACE_WITH_KEY/");

/*─────────────────────────────────────────────────────────────────────────────*
 * Shared adaptive limiter knobs
 *─────────────────────────────────────────────────────────────────────────────*/
const RL_COMMON = {
  RATE_LIMITER_MODE: "adaptive",
  RL_DECAY_FACTOR: "0.75",
  RL_DECAY_FLOOR_PCT: "50",
  RL_RECOVERY_MS: "60000",
  RL_TELEMETRY_MS: "30000",
  DEBUG_429: "1",
  HELIUS_QPM: "180",
  DS_QPM: "30",
  JITO_QPM: "300",
  JUP_PRO_QPM: "480",
  JUP_ULTRA_QPM: "900",
};

/*─────────────────────────────────────────────────────────────────────────────*
 * PM2 APPS
 *─────────────────────────────────────────────────────────────────────────────*/
module.exports = {
  apps: [

    /*─────────────────────────────────────────────────────────────────────────*
     * Telegram Bot
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "telegram",
      cwd: ROOT,
      script: "bot/utils/telegramBot.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "300M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        TELEGRAM_DISABLE: "0",
        TELEGRAM_SEND_ONLY: "false",
        DASHBOARD_ENABLED: "false",
        METER_FILE: meterFileAbs,
        METER_HOST_FILTER: METER_HOSTS,
        ...RL_COMMON,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Sniper (AutoBuy)
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "sniper",
      cwd: ROOT,
      script: "bot/utils/mintListener.mjs",
      interpreter: "node",
      node_args: baseNodeArgsLarge,
      max_memory_restart: "600M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      kill_timeout: 5000,
      restart_delay: 1000,

      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        METER_FILE: meterFileAbs,
        METER_HOST_FILTER: METER_HOSTS,

        TELEGRAM_DISABLE: "true",
        TELEGRAM_SEND_ONLY: "true",

        /* Jupiter — FULLY SYNCED WITH .env */
        JUP_ENABLED: "true",
        JUP_TIER: "PRO_ULTRA_AUTO",

        /* Keys from .env */
        JUP_API_KEY: process.env.JUP_API_KEY,
        JUP_API_KEYS: process.env.JUP_API_KEYS,
        ULTRA_API_KEY: process.env.ULTRA_API_KEY,
        PRO_API_KEY: process.env.PRO_API_KEY,

        ULTRA_ENABLED: "true",

        HEARTBEAT_FILE: path.join(ROOT, "data/heartbeat.txt"),
        HEARTBEAT_JSON: path.join(ROOT, "data/heartbeat.json"),
        DATA_DIR: path.join(ROOT, "data"),

        MINT_LISTENER_ENABLED: "true",
        MINT_LISTENER_AUTOSTART: "true",
        WS_LIQ_PROBE_ENABLED: "true",

        AUTO_BUY_ENABLED: "true",
        AUTO_SELL_ENABLED: "true",
        AUTOSELL_ENABLED: "true",
        AUTOSELL_AUTOSTART: "true",

        LP_MIN_SOL: "0.02",
        POOL_MIN_LP_SOL: "0.02",
        ENTRY_EXITABILITY_GATE: "true",
        MOMENTUM_ENABLED: "true",
        MAX_ACTIVE_BUYS: "1",

        /* RPC lanes */
        JITO_ENABLED: process.env.JITO_ENABLED || "false",
        JITO_ENGINE_URL:
          process.env.JITO_ENGINE_URL ||
          "https://mainnet.block-engine.jito.wtf/api/v1/bundles",
        JITO_FEE_LAMPORTS: process.env.JITO_FEE_LAMPORTS || "100000",
        JITO_BUNDLE_MODE: "true",

        HELIUS_URL:
          process.env.RPC_HELIUS_URL ||
          process.env.HELIUS_URL ||
          DEFAULT_HELIUS_URL,
        HELIUS_WS:
          process.env.RPC_HELIUS_WS ||
          process.env.HELIUS_WS ||
          DEFAULT_HELIUS_WS,

        QUICKNODE_URL:
          process.env.RPC_QUICKNODE_URL ||
          process.env.QUICKNODE_URL ||
          DEFAULT_QUICKNODE_URL,

        QUICKNODE_WS:
          process.env.RPC_QUICKNODE_WS ||
          process.env.QUICKNODE_WS ||
          DEFAULT_QUICKNODE_WS,

        RPC_HEDGE_DELAY_MS:
          process.env.RPC_HEDGE_DELAY_MS || "80",
        RPC_HEDGE_MAX_FANOUT:
          process.env.RPC_HEDGE_MAX_FANOUT || "2",
        RPC_POOL_ENABLED: "true",

        ...RL_COMMON,
        HELIUS_API_KEYS: process.env.HELIUS_API_KEYS,
        QUICKNODE_API_KEYS: process.env.QUICKNODE_API_KEYS,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * WS Liquidity Probe
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "ws-liq-probe",
      cwd: ROOT,
      script: "bot/listeners/wsLiqProbe.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "300M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        TELEGRAM_DISABLE: "1",

        WS_LIQ_PROBE_ENABLED: "true",
        WS_LIQ_VERBOSE: "false",
        WS_LIQ_LOG_NOT_TRADABLE: "true",

        HELIUS_URL:
          process.env.RPC_HELIUS_URL ||
          process.env.HELIUS_URL ||
          DEFAULT_HELIUS_URL,

        HELIUS_WS:
          process.env.RPC_HELIUS_WS ||
          process.env.HELIUS_WS ||
          DEFAULT_HELIUS_WS,

        QUICKNODE_URL:
          process.env.RPC_QUICKNODE_URL ||
          process.env.QUICKNODE_URL ||
          DEFAULT_QUICKNODE_URL,

        QUICKNODE_WS:
          process.env.RPC_QUICKNODE_WS ||
          process.env.QUICKNODE_WS ||
          DEFAULT_QUICKNODE_WS,

        RPC_POOL_ENABLED: "true",

        JUP_API_KEYS: process.env.JUP_API_KEYS,
        JUP_API_KEY: process.env.JUP_API_KEY,
        ULTRA_API_KEY: process.env.ULTRA_API_KEY,
        PRO_API_KEY: process.env.PRO_API_KEY,

        ...RL_COMMON,
        HELIUS_API_KEYS: process.env.HELIUS_API_KEYS,
        QUICKNODE_API_KEYS: process.env.QUICKNODE_API_KEYS,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * AutoSell
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "autosell",
      cwd: ROOT,
      script: "bot/daemons/autoSellDaemon.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "400M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        METER_FILE: meterFileAbs,
        METER_HOST_FILTER: METER_HOSTS,
        TELEGRAM_DISABLE: "true",
        TELEGRAM_SEND_ONLY: "true",

        AUTOSELL_ENABLED: "true",
        AUTOSELL_AUTOSTART: "true",
        AUTO_SELL_ENABLED: "true",
        DRY_RUN: process.env.DRY_RUN || "false",
        FORCE_UNPARK: process.env.FORCE_UNPARK || "0",

        TAKE_PROFIT_PCT: "30",
        STOP_LOSS_PCT: "-30",
        TRAIL_START_PCT: "10",
        TRAIL_GIVEBACK_PCT: "10",
        MIN_HOLD_MS: "120000",
        SELL_SLIPPAGE_BPS: "900",
        AUTOSELL_DEBUG: "true",

        WS_LIQ_PROBE_ENABLED: "true",
        RPC_ENFORCE_HELIUS: process.env.RPC_ENFORCE_HELIUS || "false",

        JITO_ENABLED: process.env.JITO_ENABLED || "false",
        JITO_ENGINE_URL:
          process.env.JITO_ENGINE_URL ||
          "https://mainnet.block-engine.jito.wtf/api/v1/bundles",
        JITO_FEE_LAMPORTS: process.env.JITO_FEE_LAMPORTS || "100000",
        JITO_BUNDLE_MODE: "true",

        HELIUS_URL:
          process.env.RPC_HELIUS_URL ||
          process.env.HELIUS_URL ||
          DEFAULT_HELIUS_URL,

        HELIUS_WS:
          process.env.RPC_HELIUS_WS ||
          process.env.HELIUS_WS ||
          DEFAULT_HELIUS_WS,

        QUICKNODE_URL:
          process.env.RPC_QUICKNODE_URL ||
          process.env.QUICKNODE_URL ||
          DEFAULT_QUICKNODE_URL,

        QUICKNODE_WS:
          process.env.RPC_QUICKNODE_WS ||
          process.env.QUICKNODE_WS ||
          DEFAULT_QUICKNODE_WS,

        RPC_HEDGE_DELAY_MS:
          process.env.RPC_HEDGE_DELAY_MS || "80",
        RPC_HEDGE_MAX_FANOUT:
          process.env.RPC_HEDGE_MAX_FANOUT || "2",
        RPC_POOL_ENABLED: "true",

        /* —— JUP/Ultra/Pro full sync —— */
        JUP_API_KEYS: process.env.JUP_API_KEYS,
        JUP_API_KEY: process.env.JUP_API_KEY,
        ULTRA_API_KEY: process.env.ULTRA_API_KEY,
        PRO_API_KEY: process.env.PRO_API_KEY,

        ...RL_COMMON,
        HELIUS_API_KEYS: process.env.HELIUS_API_KEYS,
        QUICKNODE_API_KEYS: process.env.QUICKNODE_API_KEYS,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Missed Retry
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "missed-retry",
      cwd: ROOT,
      script: "bot/utils/missedRetry.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "200M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        TELEGRAM_DISABLE: "1",
        RETRY_ENABLED: "true",
        ...RL_COMMON,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Dashboard
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "dashboard",
      cwd: ROOT,
      script: "dashboard/server.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "400M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        DASHBOARD_ENABLED: "true",
        WEB_SERVER_ENABLED: "true",
        DASHBOARD_PORT: "3030",
        DASHBOARD_CORS: "true",
        BIND_HOST: "0.0.0.0",
        TELEGRAM_DISABLE: "1",
        ...RL_COMMON,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Heartbeat Watcher
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "hb-watch",
      cwd: ROOT,
      script: "scripts/heartbeat-watch.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "200M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        TARGET_NAME: "sniper",
        HEARTBEAT_FILE: path.join(ROOT, "data/heartbeat.txt"),
        HEARTBEAT_MAX_AGE_MS: "180000",
        HEARTBEAT_POLL_MS: "60000",
        TELEGRAM_DISABLE: "1",
        ...RL_COMMON,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Agent Watcher
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "agent-watcher",
      cwd: ROOT,
      script: "bot/daemons/agentWatcher.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "200M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        GPT_AGENT_LOCAL_ONLY: "1",
        GPT_AGENT_DEBOUNCE_MS: "45000",
        AGENT_PM2_PROCESSES: "sniper,autosell,mint-listener",
        ...RL_COMMON,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Jupiter Key Watch
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "jup-key-watch",
      cwd: ROOT,
      script: "scripts/jup-key-watch.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "200M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        TELEGRAM_DISABLE: "1",

        JUP_WATCH_INTERVAL_MS: process.env.JUP_WATCH_INTERVAL_MS || "300000",
        JUP_WATCH_AMOUNT_SOL: process.env.JUP_WATCH_AMOUNT_SOL || "0.001",

        JUP_API_KEYS: process.env.JUP_API_KEYS,
        JUP_API_KEY: process.env.JUP_API_KEY,
        ULTRA_API_KEY: process.env.ULTRA_API_KEY,
        PRO_API_KEY: process.env.PRO_API_KEY,

        JUP_BASE_URL: process.env.JUP_BASE_URL || "https://api.jup.ag",
        JUP_QUOTE_PATH: process.env.JUP_QUOTE_PATH || "/swap/v1/quote",

        ...RL_COMMON,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Route Observer
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "routeObserver",
      cwd: ROOT,
      script: "bot/diagnostics/routeObserver.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "200M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      watch: false,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        TELEGRAM_DISABLE: "1",

        ROUTE_OBSERVER_ENABLED: "true",
        ROUTE_OBSERVER_INTERVAL_MS: "60000",
        ROUTE_OBSERVER_MINT:
          process.env.ROUTE_OBSERVER_MINT ||
          "So11111111111111111111111111111111111111112",
        ROUTE_OBSERVER_PROBE_LAMPORTS:
          process.env.ROUTE_OBSERVER_PROBE_LAMPORTS || "1000000",

        METER_FILE: meterFileAbs,
        METER_HOST_FILTER: METER_HOSTS,

        JUP_API_KEYS: process.env.JUP_API_KEYS,
        JUP_API_KEY: process.env.JUP_API_KEY,
        ULTRA_API_KEY: process.env.ULTRA_API_KEY,
        PRO_API_KEY: process.env.PRO_API_KEY,

        ...RL_COMMON,
      },
    },

    /*─────────────────────────────────────────────────────────────────────────*
     * Probe Sell Daemon
     *─────────────────────────────────────────────────────────────────────────*/
    {
      name: "probe-sell",
      cwd: ROOT,
      script: "bot/daemons/probeSellDaemon.mjs",
      interpreter: "node",
      node_args: baseNodeArgsSmall,
      max_memory_restart: "200M",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      env: {
        DOTENV_CONFIG_PATH: DOTENV_PATH,
        TELEGRAM_DISABLE: "1",

        PROBE_SELL_ENABLED: "true",
        PROBE_SELL_INTERVAL_MS: "6000",

        JUP_API_KEYS: process.env.JUP_API_KEYS,
        JUP_API_KEY: process.env.JUP_API_KEY,
        ULTRA_API_KEY: process.env.ULTRA_API_KEY,
        PRO_API_KEY: process.env.PRO_API_KEY,

        ...RL_COMMON,
      },
    },
  ],
};
