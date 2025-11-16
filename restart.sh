#!/bin/bash

echo "🔄 Cleaning up old sniper process..."
pm2 delete sniper

echo "🔍 Checking port 3000 for conflicts..."
PID=$(lsof -ti:3000)
if [ -n "$PID" ]; then
  echo "⚠️ Port 3000 is in use by PID $PID. Killing it..."
  kill -9 $PID
else
  echo "✅ Port 3000 is free."
fi

echo "🚀 Starting sniper bot fresh..."
pm2 start webhook.mjs --name sniper

echo "💾 Saving PM2 state..."
pm2 save

echo "✅ Sniper bot restarted cleanly!"
pm2 list

