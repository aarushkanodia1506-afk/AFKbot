const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');

// ================= CONFIGURATION =================
const CONFIG = {
  host: 'blazex1506.mcsh.gg',
  port: 25565,
  username: 'AFKBot',
  password: 'BotPass123',
  protocolVersion: 765, // Minecraft 1.20.4 (works via ViaBackwards on newer servers)
  baseReconnectDelay: 5000,
  maxReconnectDelay: 60000,
  socketTimeoutMs: 45000, // Force reconnect if server goes completely silent
  antiAfkIntervalMs: 15000, // Micro-movements + arm swing every 15s
  authDelayMs: 3000,
};
// =================================================

let reconnectAttempts = 0;

// Prevent unhandled errors from ever killing the Node.js process
process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Rejection:', reason);
});

// ---------------- Protocol Helpers ----------------
function writeVarInt(val) {
  const bytes = [];
  do {
    let temp = val & 0b01111111;
    val >>>= 7;
    if (val !== 0) temp |= 0b10000000;
    bytes.push(temp);
  } while (val !== 0);
  return Buffer.from(bytes);
}

function readVarInt(buf, offset = 0) {
  let numRead = 0;
  let result = 0;
  let read;
  do {
    if (offset + numRead >= buf.length) return null;
    read = buf[offset + numRead];
    result |= (read & 0b01111111) << (7 * numRead);
    numRead++;
    if (numRead > 5) throw new Error('VarInt too big');
  } while ((read & 0b10000000) !== 0);
  return { value: result, size: numRead };
}

function writeString(str) {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([writeVarInt(b.length), b]);
}

function makePacket(id, data = Buffer.alloc(0), threshold = -1) {
  const rawPayload = Buffer.concat([writeVarInt(id), data]);
  if (threshold < 0) {
    return Buffer.concat([writeVarInt(rawPayload.length), rawPayload]);
  }
  if (rawPayload.length >= threshold) {
    const compressed = zlib.deflateSync(rawPayload);
    const body = Buffer.concat([writeVarInt(rawPayload.length), compressed]);
    return Buffer.concat([writeVarInt(body.length), body]);
  } else {
    const body = Buffer.concat([writeVarInt(0), rawPayload]);
    return Buffer.concat([writeVarInt(body.length), body]);
  }
}

function offlineUUID(name) {
  const hash = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return hash;
}

// ---------------- Packet Builders (Protocol 765 / 1.20.4) ----------------
function sendCommand(socket, cmd, threshold) {
  if (socket.destroyed) return;
  const cleanCmd = cmd.startsWith('/') ? cmd.slice(1) : cmd;
  // 0x04 = Serverbound Chat Command
  socket.write(makePacket(0x04, writeString(cleanCmd), threshold));
}

function sendClientStatusRespawn(socket, threshold) {
  if (socket.destroyed) return;
  // 0x08 = Serverbound Client Status (Action ID 0 = Perform Respawn)
  socket.write(makePacket(0x08, writeVarInt(0), threshold));
}

function sendPlayerPositionAndRotation(socket, pos, threshold) {
  if (socket.destroyed || !pos.initialized) return;
  // 0x18 = Set Player Position and Rotation: x(double), y(double), z(double), yaw(float), pitch(float), onGround(bool)
  const buf = Buffer.alloc(33);
  buf.writeDoubleBE(pos.x, 0);
  buf.writeDoubleBE(pos.y, 8);
  buf.writeDoubleBE(pos.z, 16);
  buf.writeFloatBE(pos.yaw, 24);
  buf.writeFloatBE(pos.pitch, 28);
  buf.writeUInt8(pos.onGround ? 1 : 0, 32);
  socket.write(makePacket(0x18, buf, threshold));
}

function sendSwingArm(socket, threshold) {
  if (socket.destroyed) return;
  // 0x33 = Swing Arm (Hand 0 = Main hand)
  socket.write(makePacket(0x33, writeVarInt(0), threshold));
}

function sendPlayerCommandSneak(socket, startSneaking, threshold) {
  if (socket.destroyed || !posGlobalEntityId) return;
  // 0x22 = Player Command (Entity ID, Action ID: 0 = Start sneaking, 1 = Stop sneaking, Jump Boost = 0)
  const actionId = startSneaking ? 0 : 1;
  const payload = Buffer.concat([
    writeVarInt(posGlobalEntityId),
    writeVarInt(actionId),
    writeVarInt(0),
  ]);
  socket.write(makePacket(0x22, payload, threshold));
}

let posGlobalEntityId = null;

// ---------------- Main Bot Connection Loop ----------------
function createBot() {
  const socket = net.createConnection({ host: CONFIG.host, port: CONFIG.port });
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 10000);
  socket.setTimeout(CONFIG.socketTimeoutMs);

  let state = 'login';
  let threshold = -1;
  let recvBuf = Buffer.alloc(0);
  let reconnecting = false;
  let antiAfkTimer = null;
  let authTimers = [];

  const pos = {
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
    onGround: true,
    initialized: false,
    stepToggle: false,
  };

  const cleanup = () => {
    if (antiAfkTimer) {
      clearInterval(antiAfkTimer);
      antiAfkTimer = null;
    }
    for (const t of authTimers) clearTimeout(t);
    authTimers = [];
  };

  const scheduleReconnect = (reason = 'Disconnected') => {
    if (reconnecting) return;
    reconnecting = true;
    cleanup();
    socket.destroy();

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
    antiAfkTimer = setInterval(() => {
      if (socket.destroyed || state !== 'play' || !pos.initialized) return;

      // Subtle head rotation + tiny micro-step back and forth so anti-AFK plugins see movement
      pos.stepToggle = !pos.stepToggle;
      pos.yaw = (pos.yaw + (pos.stepToggle ? 12 : -12)) % 360;
      pos.pitch = pos.stepToggle ? 5 : -5;
      pos.x += pos.stepToggle ? 0.02 : -0.02;

      sendPlayerPositionAndRotation(socket, pos, threshold);
      sendSwingArm(socket, threshold);

      // Brief sneak pulse to bypass strict movement/input AFK checks
      sendPlayerCommandSneak(socket, true, threshold);
      setTimeout(() => sendPlayerCommandSneak(socket, false, threshold), 400);
    }, CONFIG.antiAfkIntervalMs);
  };

  socket.on('connect', () => {
    console.log(`[Bot] Connected to ${CONFIG.host}:${CONFIG.port} as ${CONFIG.username}`);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(CONFIG.port, 0);

    // Handshake (0x00) -> Next state: 2 (Login)
    socket.write(
      makePacket(
        0x00,
        Buffer.concat([
          writeVarInt(CONFIG.protocolVersion),
          writeString(CONFIG.host),
          portBuf,
          writeVarInt(2),
        ]),
        -1
      )
    );

    // Login Start (0x00)
    socket.write(
      makePacket(
        0x00,
        Buffer.concat([writeString(CONFIG.username), offlineUUID(CONFIG.username)]),
        -1
      )
    );
  });

  socket.on('data', (chunk) => {
    recvBuf = Buffer.concat([recvBuf, chunk]);

    while (true) {
      const lenRes = readVarInt(recvBuf, 0);
      if (!lenRes || recvBuf.length < lenRes.size + lenRes.value) break;

      const rawPkt = recvBuf.subarray(lenRes.size, lenRes.size + lenRes.value);
      recvBuf = recvBuf.subarray(lenRes.size + lenRes.value);

      let packetData = rawPkt;
      if (threshold >= 0) {
        const dataLenRes = readVarInt(rawPkt, 0);
        if (!dataLenRes) continue;
        const compressedBody = rawPkt.subarray(dataLenRes.size);
        try {
          packetData =
            dataLenRes.value === 0 ? compressedBody : zlib.inflateSync(compressedBody);
        } catch (err) {
          console.error('[Bot] Zlib decompression error:', err.message);
          scheduleReconnect('Packet decompression failure');
          return;
        }
      }

      const idRes = readVarInt(packetData, 0);
      if (!idRes) continue;
      const id = idRes.value;
      const body = packetData.subarray(idRes.size);

      // ---------------- STATE: LOGIN ----------------
      if (state === 'login') {
        if (id === 0x00) {
          // Disconnect (Login)
          console.log('[Login] Kicked:', body.toString('utf8'));
          scheduleReconnect('Kicked during login');
          return;
        } else if (id === 0x01) {
          // Encryption Request -> Server is in online-mode=true
          console.error('[Login] Server requires online-mode authentication (Mojang/Microsoft account). Set online-mode=false in server.properties.');
          scheduleReconnect('Server is in online mode');
          return;
        } else if (id === 0x02) {
          // Login Success -> Send Login Acknowledged (0x03)
          console.log('[Login] Success! Entering configuration state...');
          socket.write(makePacket(0x03, Buffer.alloc(0), threshold));
          state = 'config';

          // Plugin Message: minecraft:brand (0x01)
          socket.write(
            makePacket(
              0x01,
              Buffer.concat([writeString('minecraft:brand'), writeString('vanilla')]),
              threshold
            )
          );

          // Client Information (0x00)
          const clientInfo = Buffer.concat([
            writeString('en_US'),
            Buffer.from([0x04]), // View distance: 4 chunks
            writeVarInt(0), // Chat mode: Enabled
            Buffer.from([0x01]), // Chat colors: true
            Buffer.from([0x7f]), // Displayed skin parts: all
            writeVarInt(1), // Main hand: Right
            Buffer.from([0x00]), // Enable text filtering: false
            Buffer.from([0x01]), // Allow server listings: true
          ]);
          socket.write(makePacket(0x00, clientInfo, threshold));
        } else if (id === 0x03) {
          // Set Compression
          const threshRes = readVarInt(body, 0);
          if (threshRes) threshold = threshRes.value;
        }
      }

      // ---------------- STATE: CONFIGURATION ----------------
      else if (state === 'config') {
        if (id === 0x01) {
          console.log('[Config] Kicked:', body.toString('utf8'));
          scheduleReconnect('Kicked during configuration');
          return;
        } else if (id === 0x03) {
          // Config KeepAlive (0x03 -> 0x03)
          socket.write(makePacket(0x03, body, threshold));
        } else if (id === 0x04) {
          // Config Ping (0x04 -> Pong 0x04)
          socket.write(makePacket(0x04, body, threshold));
        } else if (id === 0x05) {
          // Resource Pack Push -> Accept (3) + Successfully Loaded (0)
          const uuid = body.subarray(0, 16);
          socket.write(makePacket(0x04, Buffer.concat([uuid, writeVarInt(3)]), threshold));
          socket.write(makePacket(0x04, Buffer.concat([uuid, writeVarInt(0)]), threshold));
        } else if (id === 0x02) {
          // Finish Configuration (0x02 -> Acknowledge Finish Configuration 0x02)
          console.log('[Play] Bot joined the server!');
          socket.write(makePacket(0x02, Buffer.alloc(0), threshold));
          state = 'play';
          reconnectAttempts = 0; // Reset backoff on successful join
          startAntiAfk();

          // Auth plugin support (AuthMe / nLogin / etc.)
          const t1 = setTimeout(() => {
            sendCommand(socket, `register ${CONFIG.password} ${CONFIG.password}`, threshold);
            const t2 = setTimeout(() => {
              sendCommand(socket, `login ${CONFIG.password}`, threshold);
            }, 2000);
            authTimers.push(t2);
          }, CONFIG.authDelayMs);
          authTimers.push(t1);
        }
      }

      // ---------------- STATE: PLAY ----------------
      else if (state === 'play') {
        if (id === 0x29 && body.length >= 4) {
          // Login (Play) (0x29 in Protocol 765) -> First 4 bytes are Entity ID
          posGlobalEntityId = body.readInt32BE(0);
        } else if (id === 0x24 && body.length === 8) {
          // Clientbound KeepAlive (0x24) -> Serverbound KeepAlive (0x15)
          socket.write(makePacket(0x15, body, threshold));
        } else if (id === 0x33 && body.length === 4) {
          // Clientbound Ping (0x33) -> Serverbound Pong (0x24)
          socket.write(makePacket(0x24, body, threshold));
        } else if (id === 0x3e && body.length >= 34) {
          // Synchronize Player Position (0x3E)
          const x = body.readDoubleBE(0);
          const y = body.readDoubleBE(8);
          const z = body.readDoubleBE(16);
          const yaw = body.readFloatBE(24);
          const pitch = body.readFloatBE(28);
          const flags = body.readUInt8(32);

          pos.x = flags & 0x01 ? pos.x + x : x;
          pos.y = flags & 0x02 ? pos.y + y : y;
          pos.z = flags & 0x04 ? pos.z + z : z;
          pos.yaw = flags & 0x08 ? pos.yaw + yaw : yaw;
          pos.pitch = flags & 0x10 ? pos.pitch + pitch : pitch;
          pos.initialized = true;

          const tpId = readVarInt(body, 33);
          if (tpId) {
            // Confirm Teleportation (0x00)
            socket.write(makePacket(0x00, writeVarInt(tpId.value), threshold));
            // Immediately echo position back so anti-cheat doesn't flag stationary desync
            sendPlayerPositionAndRotation(socket, pos, threshold);
          }
        } else if (id === 0x5b) {
          // Set Health (0x5B) -> Float health is first 4 bytes; auto-respawn if <= 0
          if (body.length >= 4) {
            const health = body.readFloatBE(0);
            if (health <= 0) {
              console.log('[Play] Bot died! Respawning...');
              setTimeout(() => sendClientStatusRespawn(socket, threshold), 1000);
            }
          }
        } else if (id === 0x3a) {
          // Combat Death (0x3A) -> Backup auto-respawn trigger
          console.log('[Play] Combat death received! Respawning...');
          setTimeout(() => sendClientStatusRespawn(socket, threshold), 1000);
        } else if (id === 0x67) {
          // Start Configuration (0x67) -> BungeeCord/Velocity proxy switching backend servers
          console.log('[Play] Server switching to configuration state (Proxy transfer)...');
          cleanup();
          state = 'config';
          // Acknowledge Configuration (0x0B in Play)
          socket.write(makePacket(0x0b, Buffer.alloc(0), threshold));
        } else if (id === 0x1b) {
          // Play Disconnect (0x1B)
          console.log('[Play] Kicked from server:', body.toString('utf8'));
          scheduleReconnect('Kicked from server');
          return;
        }
      }
    }
  });

  socket.on('timeout', () => {
    scheduleReconnect(`Socket timed out after ${CONFIG.socketTimeoutMs / 1000}s of silence`);
  });

  socket.on('close', () => {
    scheduleReconnect('Connection closed');
  });

  socket.on('error', (err) => {
    scheduleReconnect(`Socket error (${err.message})`);
  });
}

createBot();
