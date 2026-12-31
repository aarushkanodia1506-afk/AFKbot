const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');

// ================= CONFIGURATION =================
const CONFIG = {
  host: 'blazex1506.mcsh.gg',
  port: 25565,
  username: 'AFKBot',
  password: 'BotPass123',
  // Set to null to auto-detect from server ping, or force e.g. 765 (1.20.4), 767 (1.21.1), 769 (1.21.4)
  forceProtocolVersion: null,
  baseReconnectDelayMs: 5000,
  maxReconnectDelayMs: 60000,
  antiAfkIntervalMs: 12000,
  debugPackets: true, // Logs first 20 Play packets so we see exact disconnect trigger
};
// =================================================

let reconnectAttempts = 0;

process.on('uncaughtException', (err) => {
  console.error('[FATAL-GUARD] Uncaught Exception:', err.stack || err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL-GUARD] Unhandled Rejection:', reason);
});

// ---------------- VarInt & Buffer Helpers ----------------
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

function readString(buf, offset = 0) {
  const lenRes = readVarInt(buf, offset);
  if (!lenRes || buf.length < offset + lenRes.size + lenRes.value) return null;
  const str = buf.subarray(offset + lenRes.size, offset + lenRes.size + lenRes.value).toString('utf8');
  return { value: str, size: lenRes.size + lenRes.value };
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

// ---------------- Auto-Detect Server Protocol via Status Ping ----------------
function queryServerStatus(host, port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port, timeout: 8000 });
    let buf = Buffer.alloc(0);
    let done = false;

    const finish = (res) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(res);
    };

    sock.on('connect', () => {
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      // Handshake (0x00) -> Next state: 1 (Status)
      sock.write(
        makePacket(
          0x00,
          Buffer.concat([writeVarInt(765), writeString(host), portBuf, writeVarInt(1)]),
          -1
        )
      );
      // Status Request (0x00)
      sock.write(makePacket(0x00, Buffer.alloc(0), -1));
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const lenRes = readVarInt(buf, 0);
      if (!lenRes || buf.length < lenRes.size + lenRes.value) return;

      const pkt = buf.subarray(lenRes.size, lenRes.size + lenRes.value);
      const idRes = readVarInt(pkt, 0);
      if (!idRes || idRes.value !== 0x00) return;

      const jsonRes = readString(pkt, idRes.size);
      if (!jsonRes) return;

      try {
        const parsed = JSON.parse(jsonRes.value);
        finish({
          online: true,
          versionName: parsed.version?.name || 'unknown',
          protocol: parsed.version?.protocol || 765,
          playersOnline: parsed.players?.online ?? 0,
        });
      } catch (e) {
        finish({ online: false, reason: 'Invalid status JSON' });
      }
    });

    sock.on('timeout', () => finish({ online: false, reason: 'Status ping timed out' }));
    sock.on('error', (err) => finish({ online: false, reason: err.message }));
  });
}

// ---------------- Protocol Packet Mappings by Version ----------------
function getPacketMap(protocol) {
  // 1.21.4 (769), 1.21.2-1.21.3 (768)
  if (protocol >= 768) {
    return {
      sbChatCommand: 0x05,
      sbClientStatus: 0x0a,
      sbPlayerPosRot: 0x1d,
      sbKeepAlive: 0x1a,
      sbPong: 0x29,
      sbSwingArm: 0x3a,
      cbKeepAlive: 0x27,
      cbPing: 0x37,
      cbDisconnect: 0x1d,
      cbSyncPos: 0x42,
      cbSetHealth: 0x62,
      cbStartConfig: 0x70,
    };
  }
  // 1.21 - 1.21.1 (767)
  if (protocol === 767) {
    return {
      sbChatCommand: 0x04,
      sbClientStatus: 0x09,
      sbPlayerPosRot: 0x1b,
      sbKeepAlive: 0x18,
      sbPong: 0x27,
      sbSwingArm: 0x36,
      cbKeepAlive: 0x26,
      cbPing: 0x35,
      cbDisconnect: 0x1d,
      cbSyncPos: 0x40,
      cbSetHealth: 0x5d,
      cbStartConfig: 0x69,
    };
  }
  // 1.20.5 - 1.20.6 (766)
  if (protocol === 766) {
    return {
      sbChatCommand: 0x04,
      sbClientStatus: 0x09,
      sbPlayerPosRot: 0x1b,
      sbKeepAlive: 0x18,
      sbPong: 0x27,
      sbSwingArm: 0x36,
      cbKeepAlive: 0x26,
      cbPing: 0x35,
      cbDisconnect: 0x1d,
      cbSyncPos: 0x40,
      cbSetHealth: 0x5d,
      cbStartConfig: 0x69,
    };
  }
  // Default: 1.20.3 - 1.20.4 (765)
  return {
    sbChatCommand: 0x04,
    sbClientStatus: 0x08,
    sbPlayerPosRot: 0x18,
    sbKeepAlive: 0x15,
    sbPong: 0x24,
    sbSwingArm: 0x33,
    cbKeepAlive: 0x24,
    cbPing: 0x33,
    cbDisconnect: 0x1b,
    cbSyncPos: 0x3e,
    cbSetHealth: 0x5b,
    cbStartConfig: 0x67,
  };
}

// ---------------- Main Bot Loop ----------------
async function createBot() {
  const status = await queryServerStatus(CONFIG.host, CONFIG.port);
  if (!status.online) {
    console.log(`[Ping] Server offline/hibernating (${status.reason}). Retrying in 15s...`);
    setTimeout(createBot, 15000);
    return;
  }

  const protocol = CONFIG.forceProtocolVersion || status.protocol;
  const pktMap = getPacketMap(protocol);
  console.log(`[Ping] Server online! Version: "${status.versionName}" | Protocol: ${status.protocol} (Using: ${protocol})`);

  const socket = net.createConnection({ host: CONFIG.host, port: CONFIG.port });
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 10000);
  socket.setTimeout(45000);

  let state = 'login';
  let threshold = -1;
  let recvBuf = Buffer.alloc(0);
  let reconnecting = false;
  let antiAfkTimer = null;
  let playPacketCount = 0;

  const pos = { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true, ready: false, toggle: false };

  const scheduleReconnect = (reason) => {
    if (reconnecting) return;
    reconnecting = true;
    if (antiAfkTimer) clearInterval(antiAfkTimer);
    socket.destroy();

    const delay = Math.min(
      CONFIG.baseReconnectDelayMs * Math.pow(1.4, reconnectAttempts),
      CONFIG.maxReconnectDelayMs
    );
    reconnectAttempts++;
    console.log(`[Bot] ${reason}. Reconnecting in ${(delay / 1000).toFixed(1)}s (Attempt #${reconnectAttempts})...`);
    setTimeout(createBot, delay);
  };

  const sendPosRot = () => {
    if (socket.destroyed || !pos.ready) return;
    const buf = Buffer.alloc(33);
    buf.writeDoubleBE(pos.x, 0);
    buf.writeDoubleBE(pos.y, 8);
    buf.writeDoubleBE(pos.z, 16);
    buf.writeFloatBE(pos.yaw, 24);
    buf.writeFloatBE(pos.pitch, 28);
    buf.writeUInt8(pos.onGround ? 1 : 0, 32);
    socket.write(makePacket(pktMap.sbPlayerPosRot, buf, threshold));
  };

  const startAntiAfk = () => {
    if (antiAfkTimer) clearInterval(antiAfkTimer);
    antiAfkTimer = setInterval(() => {
      if (socket.destroyed || state !== 'play' || !pos.ready) return;
      pos.toggle = !pos.toggle;
      pos.yaw = (pos.yaw + (pos.toggle ? 15 : -15)) % 360;
      pos.pitch = pos.toggle ? 6 : -6;
      pos.x += pos.toggle ? 0.02 : -0.02;
      sendPosRot();
      socket.write(makePacket(pktMap.sbSwingArm, writeVarInt(0), threshold));
    }, CONFIG.antiAfkIntervalMs);
  };

  socket.on('connect', () => {
    console.log(`[Bot] Connected! Handshaking with protocol ${protocol}...`);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(CONFIG.port, 0);
    socket.write(
      makePacket(0x00, Buffer.concat([writeVarInt(protocol), writeString(CONFIG.host), portBuf, writeVarInt(2)]), -1)
    );
    socket.write(
      makePacket(0x00, Buffer.concat([writeString(CONFIG.username), offlineUUID(CONFIG.username)]), -1)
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
          packetData = dataLenRes.value === 0 ? compressedBody : zlib.inflateSync(compressedBody);
        } catch (e) {
          scheduleReconnect(`Zlib error: ${e.message}`);
          return;
        }
      }

      const idRes = readVarInt(packetData, 0);
      if (!idRes) continue;
      const id = idRes.value;
      const body = packetData.subarray(idRes.size);

      if (state === 'login') {
        if (id === 0x00) {
          console.log('[Login] Kicked:', body.toString('utf8'));
          scheduleReconnect('Kicked during login');
          return;
        } else if (id === 0x01) {
          console.log('[Login] Server is online-mode=true (requires Microsoft account).');
          scheduleReconnect('Online mode enabled');
          return;
        } else if (id === 0x02) {
          console.log('[Login] Success! Entering configuration...');
          socket.write(makePacket(0x03, Buffer.alloc(0), threshold));
          state = 'config';

          socket.write(makePacket(0x01, Buffer.concat([writeString('minecraft:brand'), writeString('vanilla')]), threshold));
          const clientInfo = Buffer.concat([
            writeString('en_US'),
            Buffer.from([0x04]),
            writeVarInt(0),
            Buffer.from([0x01]),
            Buffer.from([0x7f]),
            writeVarInt(1),
            Buffer.from([0x00]),
            Buffer.from([0x01]),
          ]);
          socket.write(makePacket(0x00, clientInfo, threshold));
        } else if (id === 0x03) {
          const threshRes = readVarInt(body, 0);
          if (threshRes) threshold = threshRes.value;
        }
      } else if (state === 'config') {
        if (id === 0x01) {
          console.log('[Config] Kicked:', body.toString('utf8'));
          scheduleReconnect('Kicked during config');
          return;
        } else if (id === 0x03) {
          socket.write(makePacket(0x03, body, threshold));
        } else if (id === 0x04) {
          socket.write(makePacket(0x04, body, threshold));
        } else if (id === 0x05) {
          const uuid = body.subarray(0, 16);
          socket.write(makePacket(0x04, Buffer.concat([uuid, writeVarInt(3)]), threshold));
          socket.write(makePacket(0x04, Buffer.concat([uuid, writeVarInt(0)]), threshold));
        } else if (id === 0x0e) {
          // Select Known Packs (1.20.5+ / 1.21+) -> Reply 0x07 with 0 known packs
          console.log('[Config] Replying to Select Known Packs (0x0E -> 0x07)...');
          socket.write(makePacket(0x07, writeVarInt(0), threshold));
        } else if (id === 0x02) {
          console.log('[Play] Bot joined the server!');
          socket.write(makePacket(0x02, Buffer.alloc(0), threshold));
          state = 'play';
          startAntiAfk();

          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(makePacket(pktMap.sbChatCommand, writeString(`register ${CONFIG.password} ${CONFIG.password}`), threshold));
              setTimeout(() => {
                if (!socket.destroyed) {
                  socket.write(makePacket(pktMap.sbChatCommand, writeString(`login ${CONFIG.password}`), threshold));
                }
              }, 2000);
            }
          }, 3000);
        } else {
          console.log(`[Config] Unhandled packet 0x${id.toString(16)} (${body.length} bytes)`);
        }
      } else if (state === 'play') {
        playPacketCount++;
        if (CONFIG.debugPackets && playPacketCount <= 20) {
          console.log(`[Play-Debug #${playPacketCount}] Packet 0x${id.toString(16)} (${body.length} bytes)`);
        }

        if (playPacketCount === 30) {
          reconnectAttempts = 0; // Reset backoff once stable in Play
        }

        if (id === pktMap.cbKeepAlive && body.length === 8) {
          socket.write(makePacket(pktMap.sbKeepAlive, body, threshold));
        } else if (id === pktMap.cbPing && body.length === 4) {
          socket.write(makePacket(pktMap.sbPong, body, threshold));
        } else if (id === pktMap.cbSyncPos && body.length >= 34) {
          // Handle 1.21.2+ (tpId first) vs 1.20.4-1.21.1 (coords first)
          if (protocol >= 768) {
            const tpId = readVarInt(body, 0);
            if (tpId) {
              const off = tpId.size;
              if (body.length >= off + 60) {
                pos.x = body.readDoubleBE(off);
                pos.y = body.readDoubleBE(off + 8);
                pos.z = body.readDoubleBE(off + 16);
                pos.yaw = body.readFloatBE(off + 48);
                pos.pitch = body.readFloatBE(off + 52);
                pos.ready = true;
              }
              socket.write(makePacket(0x00, writeVarInt(tpId.value), threshold));
              sendPosRot();
            }
          } else {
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
            pos.ready = true;

            const tpId = readVarInt(body, 33);
            if (tpId) {
              socket.write(makePacket(0x00, writeVarInt(tpId.value), threshold));
              sendPosRot();
            }
          }
        } else if (id === pktMap.cbSetHealth && body.length >= 4) {
          if (body.readFloatBE(0) <= 0) {
            setTimeout(() => {
              if (!socket.destroyed) {
                socket.write(makePacket(pktMap.sbClientStatus, writeVarInt(0), threshold));
              }
            }, 1000);
          }
        } else if (id === pktMap.cbStartConfig) {
          console.log('[Play] Proxy switching server -> re-entering config...');
          state = 'config';
          socket.write(makePacket(0x0c, Buffer.alloc(0), threshold));
        } else if (id === pktMap.cbDisconnect) {
          console.log('[Play] Kicked from server:', body.toString('utf8'));
          scheduleReconnect('Kicked from server');
          return;
        }
      }
    }
  });

  socket.on('timeout', () => scheduleReconnect('Socket timeout'));
  socket.on('close', () => scheduleReconnect('Connection closed'));
  socket.on('error', (err) => scheduleReconnect(`Socket error: ${err.message}`));
}

createBot();
