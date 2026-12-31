const mineflayer = require('mineflayer');
const dns = require('dns');
const net = require('net');

// ============================================================================
//                              BOT CONFIGURATION
// ============================================================================
const CONFIG = {
  host: 'blazex1506.mcsh.gg',
  port: 25565,
  username: 'AFKBot',
  password: 'BotPass123',

  // Set to false to auto-detect server version, or pin e.g. '1.20.4', '1.21.4'
  // Note: If server is running a snapshot/newer protocol (e.g. 775) with ViaBackwards,
  // pin this to '1.20.4' or '1.21.4' so ViaBackwards translates cleanly!
  version: '1.20.4',

  // 'offline' for cracked/online-mode=false servers, 'microsoft' for premium
  auth: 'offline',

  // Reconnection & Watchdog Timers
  baseReconnectDelayMs: 5000,
  maxReconnectDelayMs: 60000,
  connectTimeoutMs: 25000,
  packetWatchdogTimeoutMs: 45000, // Force-reset if server stops sending packets

  // Anti-AFK Behavior
  antiAfkIntervalMs: 12000,
  enableMicroWalk: true, // Steps 1 block forward/back to bypass strict movement AFK
  enableJump: true,
  enableSneakPulse: true,
  enableHeadLook: true,
  enableArmSwing: true,

  // AuthMe / nLogin / OpeNLogin Settings
  autoAuth: true,
  authDelayMs: 2500,
  authRetryIntervalMs: 6000,
  lobbyCommand: '', // Optional: e.g. '/server survival' after login

  // Debug Logging
  logChat: true,
  logRawDisconnect: true,
};

// ============================================================================
//                         GLOBAL CRASH PROTECTION
// ============================================================================
let reconnectAttempts = 0;
let activeBot = null;

process.on('uncaughtException', (err) => {
  console.error(`[FATAL-GUARD] Uncaught Exception: ${err.stack || err.message}`);
});

process.on('unhandledRejection', (reason) => {
  console.error(`[FATAL-GUARD] Unhandled Rejection:`, reason);
});

process.on('SIGINT', () => {
  console.log('[SHUTDOWN] SIGINT received. Closing bot cleanly...');
  if (activeBot) {
    try { activeBot.quit('Shutting down'); } catch (_) {}
  }
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('[SHUTDOWN] SIGTERM received. Closing bot cleanly...');
  if (activeBot) {
    try { activeBot.quit('Container stopping'); } catch (_) {}
  }
  process.exit(0);
});

// ============================================================================
//                        NETWORK & SRV DIAGNOSTICS
// ============================================================================
function checkServerReachability(host, port) {
  return new Promise((resolve) => {
    dns.resolveSrv(`_minecraft._tcp.${host}`, (srvErr, records) => {
      const targetHost = !srvErr && records && records.length > 0 ? records[0].name : host;
      const targetPort = !srvErr && records && records.length > 0 ? records[0].port : port;

      if (!srvErr && records && records.length > 0) {
        console.log(`[NET] Resolved SRV record -> ${targetHost}:${targetPort}`);
      }

      const probe = net.createConnection({ host: targetHost, port: targetPort, timeout: 8000 });
      probe.on('connect', () => {
        probe.destroy();
        resolve({ reachable: true, host: targetHost, port: targetPort });
      });
      probe.on('timeout', () => {
        probe.destroy();
        resolve({ reachable: false, reason: 'TCP probe timed out (server offline or hibernating)' });
      });
      probe.on('error', (err) => {
        probe.destroy();
        resolve({ reachable: false, reason: `TCP probe failed: ${err.code || err.message}` });
      });
    });
  });
}

// ============================================================================
//                           TEXT / JSON PARSER
// ============================================================================
function parseChatComponent(comp) {
  if (!comp) return '';
  if (typeof comp === 'string') return comp;
  if (typeof comp === 'number' || typeof comp === 'boolean') return String(comp);
  if (Array.isArray(comp)) return comp.map(parseChatComponent).join('');

  let text = '';
  if (typeof comp.text === 'string') text += comp.text;
  if (typeof comp.translate === 'string') {
    const args = Array.isArray(comp.with) ? comp.with.map(parseChatComponent).join(', ') : '';
    text += args ? `${comp.translate} (${args})` : comp.translate;
  }
  if (Array.isArray(comp.extra)) {
    text += comp.extra.map(parseChatComponent).join('');
  }
  return text || JSON.stringify(comp);
}

// ============================================================================
//                            MAIN BOT CONTROLLER
// ============================================================================
async function launchBot() {
  console.log('----------------------------------------------------------------');
  console.log(`[INIT] Starting ${CONFIG.username} -> ${CONFIG.host}:${CONFIG.port} (version=${CONFIG.version || 'auto'})`);

  const status = await checkServerReachability(CONFIG.host, CONFIG.port);
  if (!status.reachable) {
    console.warn(`[NET] Server unreachable: ${status.reason}`);
    scheduleReconnect('Server offline or hibernating');
    return;
  }

  let reconnecting = false;
  let antiAfkTimer = null;
  let watchdogTimer = null;
  let authRetryTimer = null;
  let connectGuardTimer = null;
  let lastPacketTime = Date.now();
  let isAuthenticated = false;
  let spawnCount = 0;

  const bot = mineflayer.createBot({
    host: status.host,
    port: status.port,
    username: CONFIG.username,
    version: CONFIG.version,
    auth: CONFIG.auth,
    hideErrors: false,
    checkTimeoutInterval: CONFIG.packetWatchdogTimeoutMs,
    keepAlive: true,
    physicsEnabled: true,
    respawn: true,
  });

  activeBot = bot;

  // ---------------- CLEANUP & RECONNECT ----------------
  const clearAllTimers = () => {
    if (antiAfkTimer) clearInterval(antiAfkTimer);
    if (watchdogTimer) clearInterval(watchdogTimer);
    if (authRetryTimer) clearInterval(authRetryTimer);
    if (connectGuardTimer) clearTimeout(connectGuardTimer);
    antiAfkTimer = null;
    watchdogTimer = null;
    authRetryTimer = null;
    connectGuardTimer = null;
  };

  const scheduleReconnect = (reason) => {
    if (reconnecting) return;
    reconnecting = true;
    clearAllTimers();

    try {
      bot.removeAllListeners();
      bot.quit();
      if (bot._client && bot._client.socket) {
        bot._client.socket.destroy();
      }
    } catch (_) {}

    const jitter = Math.floor(Math.random() * 1500);
    const delay = Math.min(
      CONFIG.baseReconnectDelayMs * Math.pow(1.4, reconnectAttempts) + jitter,
      CONFIG.maxReconnectDelayMs
    );
    reconnectAttempts++;

    console.log(`[RECONNECT] Reason: ${reason}`);
    console.log(`[RECONNECT] Waiting ${(delay / 1000).toFixed(1)}s before Attempt #${reconnectAttempts}...`);
    setTimeout(launchBot, delay);
  };

  // Guard against stuck handshake/login sockets
  connectGuardTimer = setTimeout(() => {
    if (spawnCount === 0) {
      scheduleReconnect(`Handshake/Spawn timed out after ${CONFIG.connectTimeoutMs / 1000}s`);
    }
  }, CONFIG.connectTimeoutMs);

  // ---------------- LOW-LEVEL PACKET HOOKS ----------------
  bot._client.on('packet', (data, meta) => {
    lastPacketTime = Date.now();

    // Auto-accept server resource packs so the server doesn't kick on decline/timeout
    if (meta.name === 'resource_pack_send' || meta.name === 'add_resource_pack') {
      console.log('[PACK] Server requested resource pack -> Accepting & reporting loaded...');
      try {
        if (data.uuid) {
          bot._client.write('resource_pack_receive', { uuid: data.uuid, result: 3 });
          bot._client.write('resource_pack_receive', { uuid: data.uuid, result: 0 });
        } else {
          bot._client.write('resource_pack_receive', { result: 3 });
          bot._client.write('resource_pack_receive', { result: 0 });
        }
      } catch (err) {
        console.warn('[PACK] Resource pack reply warning:', err.message);
      }
    }

    // Log raw disconnect packets before socket closes
    if (meta.name === 'disconnect' && CONFIG.logRawDisconnect) {
      console.log(`[RAW-DISCONNECT] Server sent disconnect packet: ${parseChatComponent(data.reason)}`);
    }
  });

  bot._client.on('error', (err) => {
    console.error(`[CLIENT-ERR] ${err.code || 'ERR'}: ${err.message}`);
    scheduleReconnect(`Client socket error (${err.message})`);
  });

  bot._client.on('end', (reason) => {
    scheduleReconnect(`Underlying TCP stream ended (${reason || 'EOF'})`);
  });

  // ---------------- WATCHDOG LOOP ----------------
  const startWatchdog = () => {
    if (watchdogTimer) clearInterval(watchdogTimer);
    watchdogTimer = setInterval(() => {
      const silentFor = Date.now() - lastPacketTime;
      if (silentFor > CONFIG.packetWatchdogTimeoutMs) {
        scheduleReconnect(`No packets received for ${(silentFor / 1000).toFixed(1)}s (Frozen connection)`);
      }
    }, 5000);
  };

  // ---------------- AUTHENTICATION HANDLER ----------------
  const runAuthSequence = () => {
    if (!CONFIG.autoAuth || !bot.entity) return;
    console.log('[AUTH] Sending /register and /login commands...');
    bot.chat(`/register ${CONFIG.password} ${CONFIG.password}`);
    setTimeout(() => {
      if (bot.entity) bot.chat(`/login ${CONFIG.password}`);
    }, 1500);
  };

  // ---------------- MULTI-ACTION ANTI-AFK ENGINE ----------------
  const startAntiAfkEngine = () => {
    if (antiAfkTimer) clearInterval(antiAfkTimer);
    let step = 0;

    antiAfkTimer = setInterval(() => {
      if (!bot.entity) return;
      step = (step + 1) % 4;

      try {
        // 1. Natural head movement
        if (CONFIG.enableHeadLook) {
          const yawOffset = (step % 2 === 0 ? 1 : -1) * (0.35 + Math.random() * 0.25);
          const pitchOffset = (step < 2 ? 0.15 : -0.15);
          bot.look(bot.entity.yaw + yawOffset, pitchOffset, false).catch(() => {});
        }

        // 2. Main arm swing
        if (CONFIG.enableArmSwing) {
          bot.swingArm('right');
        }

        // 3. Sneak pulse
        if (CONFIG.enableSneakPulse && step === 1) {
          bot.setControlState('sneak', true);
          setTimeout(() => {
            if (bot.entity) bot.setControlState('sneak', false);
          }, 350);
        }

        // 4. Micro-walk forward/backward (stays within 1 block so bot never falls off ledge)
        if (CONFIG.enableMicroWalk) {
          const dir = step === 0 || step === 1 ? 'forward' : 'back';
          bot.setControlState(dir, true);
          setTimeout(() => {
            if (bot.entity) bot.setControlState(dir, false);
          }, 180);
        }

        // 5. Jump pulse
        if (CONFIG.enableJump && step === 2) {
          bot.setControlState('jump', true);
          setTimeout(() => {
            if (bot.entity) bot.setControlState('jump', false);
          }, 250);
        }
      } catch (err) {
        console.warn('[ANTI-AFK] Tick warning:', err.message);
      }
    }, CONFIG.antiAfkIntervalMs);
  };

  // ---------------- MINEFLAYER LIFECYCLE EVENTS ----------------
  bot.once('login', () => {
    console.log(`[LOGIN] Authenticated with server! Protocol version: ${bot.version} (${bot.protocolVersion})`);
    startWatchdog();
  });

  bot.on('spawn', () => {
    spawnCount++;
    if (connectGuardTimer) {
      clearTimeout(connectGuardTimer);
      connectGuardTimer = null;
    }

    const pos = bot.entity ? bot.entity.position.floored() : { x: 0, y: 0, z: 0 };
    console.log(`[SPAWN] Bot spawned in world (Spawn #${spawnCount}) at X:${pos.x} Y:${pos.y} Z:${pos.z}`);

    // Reset exponential backoff once bot survives past spawn
    setTimeout(() => {
      if (bot.entity && !reconnecting) {
        reconnectAttempts = 0;
      }
    }, 10000);

    startAntiAfkEngine();

    if (CONFIG.autoAuth && !isAuthenticated) {
      setTimeout(runAuthSequence, CONFIG.authDelayMs);
    }
  });

  bot.on('messagestr', (message) => {
    const clean = message.trim();
    if (!clean) return;
    if (CONFIG.logChat) console.log(`[CHAT] ${clean}`);

    const lower = clean.toLowerCase();

    // Detect AuthMe / nLogin prompts
    if (lower.includes('/register') || lower.includes('register <password>')) {
      bot.chat(`/register ${CONFIG.password} ${CONFIG.password}`);
    } else if (lower.includes('/login') || lower.includes('login <password>')) {
      bot.chat(`/login ${CONFIG.password}`);
    } else if (
      lower.includes('successfully logged') ||
      lower.includes('successfully registered') ||
      lower.includes('logged in!')
    ) {
      isAuthenticated = true;
      if (CONFIG.lobbyCommand) {
        console.log(`[PROXY] Sending lobby transfer command: ${CONFIG.lobbyCommand}`);
        setTimeout(() => {
          if (bot.entity) bot.chat(CONFIG.lobbyCommand);
        }, 2000);
      }
    }
  });

  bot.on('health', () => {
    if (bot.health !== undefined && bot.health <= 6) {
      console.warn(`[HEALTH] Low health warning: ${bot.health.toFixed(1)} HP, Food: ${bot.food}`);
    }
  });

  bot.on('death', () => {
    console.log('[DEATH] Bot died! Triggering auto-respawn...');
    setTimeout(() => {
      try {
        bot.respawn();
      } catch (err) {
        console.error('[DEATH] Respawn error:', err.message);
      }
    }, 1200);
  });

  bot.on('kicked', (reason, loggedIn) => {
    const parsed = parseChatComponent(reason);
    console.log(`[KICKED] loggedIn=${loggedIn} | Reason: ${parsed}`);
    scheduleReconnect(`Kicked: ${parsed}`);
  });

  bot.on('error', (err) => {
    console.error(`[BOT-ERR] ${err.message}`);
    scheduleReconnect(`Bot error: ${err.message}`);
  });

  bot.on('end', (reason) => {
    scheduleReconnect(`Session ended: ${reason || 'Connection closed by remote host'}`);
  });
}

// Start the bot
launchBot();
