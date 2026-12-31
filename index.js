const mineflayer = require('mineflayer');

// ================= CONFIGURATION =================
const CONFIG = {
  host: 'blazex1506.mcsh.gg',
  port: 25565,
  username: 'AFKBot',
  password: 'BotPass123',
  version: false, // false = auto-detect exact server version (1.8 through 1.21+)
  auth: 'offline', // 'offline' for cracked servers, 'microsoft' for premium
  baseReconnectDelay: 5000,
  maxReconnectDelay: 60000,
  antiAfkIntervalMs: 12000,
  lobbyCommand: '', // Optional: e.g. '/server survival' after login
};
// =================================================

let reconnectAttempts = 0;

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Rejection:', reason);
});

function createBot() {
  console.log(`[Bot] Connecting to ${CONFIG.host}:${CONFIG.port} as ${CONFIG.username}...`);

  const bot = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.username,
    version: CONFIG.version,
    auth: CONFIG.auth,
    hideErrors: false,
    checkTimeoutInterval: 45000,
  });

  let antiAfkTimer = null;
  let reconnecting = false;
  let hasAuthenticated = false;

  const cleanup = () => {
    if (antiAfkTimer) {
      clearInterval(antiAfkTimer);
      antiAfkTimer = null;
    }
  };

  const scheduleReconnect = (reason) => {
    if (reconnecting) return;
    reconnecting = true;
    cleanup();
    try {
      bot.quit();
    } catch (_) {}

    const delay = Math.min(
      CONFIG.baseReconnectDelay * Math.pow(1.5, reconnectAttempts),
      CONFIG.maxReconnectDelay
    );
    reconnectAttempts++;
    console.log(`[Bot] ${reason}. Reconnecting in ${(delay / 1000).toFixed(1)}s (Attempt #${reconnectAttempts})...`);
    setTimeout(createBot, delay);
  };

  const startAntiAfk = () => {
    if (antiAfkTimer) clearInterval(antiAfkTimer);
    let toggle = false;

    antiAfkTimer = setInterval(() => {
      if (!bot.entity) return;
      toggle = !toggle;

      // Realistic head turn + arm swing + brief jump/sneak so anti-cheat & AFK plugins stay happy
      const yaw = bot.entity.yaw + (toggle ? 0.4 : -0.4);
      const pitch = toggle ? 0.15 : -0.15;
      bot.look(yaw, pitch, false).catch(() => {});
      bot.swingArm('right');

      bot.setControlState('jump', true);
      setTimeout(() => {
        if (bot.entity) bot.setControlState('jump', false);
      }, 250);
    }, CONFIG.antiAfkIntervalMs);
  };

  bot.once('login', () => {
    console.log(`[Login] Logged in! Detected server version: ${bot.version}`);
  });

  bot.once('spawn', () => {
    console.log(`[Play] Bot spawned in world at ${bot.entity.position.floored()}`);
    reconnectAttempts = 0;
    startAntiAfk();

    if (!hasAuthenticated) {
      hasAuthenticated = true;
      setTimeout(() => {
        if (!bot.entity) return;
        bot.chat(`/register ${CONFIG.password} ${CONFIG.password}`);
        setTimeout(() => {
          if (!bot.entity) return;
          bot.chat(`/login ${CONFIG.password}`);
          if (CONFIG.lobbyCommand) {
            setTimeout(() => {
              if (bot.entity) bot.chat(CONFIG.lobbyCommand);
            }, 3000);
          }
        }, 2000);
      }, 2500);
    }
  });

  // Respond automatically if AuthMe/nLogin prompts in chat
  bot.on('messagestr', (message) => {
    const lower = message.toLowerCase();
    if (lower.includes('/register')) {
      bot.chat(`/register ${CONFIG.password} ${CONFIG.password}`);
    } else if (lower.includes('/login')) {
      bot.chat(`/login ${CONFIG.password}`);
    }
  });

  bot.on('death', () => {
    console.log('[Play] Bot died! Respawning...');
    setTimeout(() => {
      try {
        bot.respawn();
      } catch (_) {}
    }, 1000);
  });

  bot.on('kicked', (reason, loggedIn) => {
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    console.log(`[Kicked] (loggedIn=${loggedIn}): ${text}`);
    scheduleReconnect('Kicked by server');
  });

  bot.on('error', (err) => {
    console.log(`[Error] ${err.message}`);
    scheduleReconnect(`Socket error: ${err.message}`);
  });

  bot.on('end', (reason) => {
    scheduleReconnect(`Disconnected (${reason || 'socket closed'})`);
  });
}

createBot();
