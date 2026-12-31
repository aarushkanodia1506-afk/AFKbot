const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');

// ================= CONFIGURATION =================
const CONFIG = {
  host: 'blazex1506.mcsh.gg',
  port: 25565,
  username: 'AFKBot',
  password: 'BotPass123',

  // Protocol fallback order: tries 765 (1.20.4), then 767 (1.21.1), then 769 (1.21.4)
  // if the server drops right after join (bypasses buggy ViaBackwards translations!)
  protocolCandidates: [765, 767, 769],

  baseReconnectDelayMs: 5000,
  maxReconnectDelayMs: 60000,
  antiAfkIntervalMs: 12000,
  debugPackets: true,
};
// =================================================

let reconnectAttempts = 0;
let candidateIndex = 0;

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

function writeFloat(val) {
  const b = Buffer.alloc(4);
  b.writeFloatBE(val, 0);
  return b;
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

// ---------------- Protocol Packet Mappings ----------------
function getPacketMap(protocol) {
  // 1.21.4 (769)
  if (protocol >= 769) {
    return {
      name: '1.21.4 (769)',
      cfgClientInfo: 0x00,
      cfgPluginMsg: 0x02,
      cfgAckFinish: 0x03,
      cfgKeepAlive: 0x04,
      cfgPong: 0x05,
      cfgResPack: 0x06,
      cfgKnownPacks: 0x07,
      cbCfgCookie: 0x00,
      cbCfgPluginMsg: 0x01,
      cbCfgDisconnect: 0x02,
      cbCfgFinish: 0x03,
      cbCfgKeepAlive: 0x04,
      cbCfgPing: 0x05,
      cbCfgResPack: 0x09,
      cbCfgKnownPacks: 0x0e,
      sbConfirmTp: 0x00,
      sbChatCommand: 0x05,
      sbChunkBatchRecv: 0x08,
      sbClientStatus: 0x0a,
      sbKeepAlive: 0x1a,
      sbPlayerPosRot: 0x1d,
      sbPong: 0x29,
      sbSwingArm: 0x3a,
      cbChunkBatchFinished: 0x0c,
      cbDisconnect: 0x1d,
      cbKeepAlive: 0x27,
      cbPing: 0x37,
      cbSyncPos: 0x42,
      cbSetHealth: 0x62,
      cbStartConfig: 0x70,
    };
  }
  // 1.21 - 1.21.1 (767)
  if (protocol === 767) {
    return {
      name: '1.21.1 (767)',
      cfgClientInfo: 0x00,
      cfgPluginMsg: 0x02,
      cfgAckFinish: 0x03,
      cfgKeepAlive: 0x04,
      cfgPong: 0x05,
      cfgResPack: 0x06,
      cfgKnownPacks: 0x07,
      cbCfgCookie: 0x00,
      cbCfgPluginMsg: 0x01,
      cbCfgDisconnect: 0x02,
      cbCfgFinish: 0x03,
      cbCfgKeepAlive: 0x04,
      cbCfgPing: 0x05,
      cbCfgResPack: 0x09,
      cbCfgKnownPacks: 0x0e,
      sbConfirmTp: 0x00,
      sbChatCommand: 0x04,
      sbChunkBatchRecv: 0x08,
      sbClientStatus: 0x09,
      sbKeepAlive: 0x18,
      sbPlayerPosRot: 0x1b,
      sbPong: 0x27,
      sbSwingArm: 0x36,
      cbChunkBatchFinished: 0x0c,
      cbDisconnect: 0x1d,
      cbKeepAlive: 0x26,
      cbPing: 0x35,
      cbSyncPos: 0x40,
      cbSetHealth: 0x5d,
      cbStartConfig: 0x69,
    };
  }
  // 1.20.3 - 1.20.4 (765)
  return {
    name: '1.20.4 (765)',
    cfgClientInfo: 0x00,
    cfgPluginMsg: 0x01,
    cfgAckFinish: 0x02,
    cfgKeepAlive: 0x03,
    cfgPong: 0x04,
    cfgResPack: 0x04,
    cfgKnownPacks: null,
    cbCfgCookie: null,
    cbCfgPluginMsg: 0x00,
    cbCfgDisconnect: 0x01,
    cbCfgFinish: 0x02,
    cbCfgKeepAlive: 0x03,
    cbCfgPing: 0x04,
    cbCfgResPack: 0x05,
    cbCfgKnownPacks: null,
    sbConfirmTp: 0x00,
    sbChatCommand: 0x04,
    sbChunkBatchRecv: 0x07,
    sbClientStatus: 0x08,
    sbKeepAlive: 0x15,
    sbPlayerPosRot: 0x18,
    sbPong: 0x24,
    sbSwingArm: 0x33,
    cbChunkBatchFinished: 0x0c,
    cbDisconnect: 0x1b,
    cbKeepAlive: 0x24,
    cbPing: 0x33,
    cbSyncPos: 0x3e,
    cbSetHealth: 0x5b,
    cbStartConfig: 0x67,
  };
}

// ---------------- Main Bot Loop ----------------
function createBot() {
  const protocol = CONFIG.protocolCandidates[candidateIndex % CONFIG.protocolCandidates.length];
  const pktMap = getPacketMap(protocol);

  console.log('----------------------------------------------------------------');
  console.log(`[Bot] Connecting to ${CONFIG.host}:${CONFIG.port} using ${pktMap.name}...`);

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
  let joinTimestamp = 0;

  const pos = { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true, ready: false, toggle: false };

  const scheduleReconnect = (reason) => {
    if (reconnecting) return;
    reconnecting = true;
    if (antiAfkTimer) clearInterval(antiAfkTimer);
    socket.destroy();

    // If bot disconnected within 5 seconds of joining, rotate protocol candidate!
    const survivalMs = joinTimestamp > 0 ? Date.now() - joinTimestamp : 0;
    if (survivalMs < 5000) {
      candidateIndex++;
      console.log(`[Bot] Dropped immediately (${survivalMs}ms). Rotating protocol candidate to ${getPacketMap(CONFIG.protocolCandidates[candidateIndex % CONFIG.protocolCandidates.length]).name}...`);
    } else {
      reconnectAttempts = 0;
    }

    const delay = Math.min(
      CONFIG.baseReconnectDelayMs * Math.pow(1.3, reconnectAttempts),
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
    console.log(`[Bot] TCP Connected! Sending Handshake & Login Start...`);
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

      // ---------------- STATE: LOGIN ----------------
      if (state === 'login') {
        if (id === 0x00) {
          console.log('[Login] Kicked:', body.toString('utf8'));
          scheduleReconnect('Kicked during login');
          return;
        } else if (id === 0x01) {
          console.log('[Login] Server requires Microsoft authentication (online-mode=true).');
          scheduleReconnect('Online mode enabled');
          return;
        } else if (id === 0x02) {
          console.log('[Login] Success! Sending Login Acknowledged (0x03)...');
          socket.write(makePacket(0x03, Buffer.alloc(0), threshold));
          state = 'config';

          // Send Brand + Client Information
          socket.write(
            makePacket(pktMap.cfgPluginMsg, Buffer.concat([writeString('minecraft:brand'), writeString('vanilla')]), threshold)
          );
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
          socket.write(makePacket(pktMap.cfgClientInfo, clientInfo, threshold));
        } else if (id === 0x03) {
          const threshRes = readVarInt(body, 0);
          if (threshRes) threshold = threshRes.value;
        }
      }

      // ---------------- STATE: CONFIGURATION ----------------
      else if (state === 'config') {
        if (id === pktMap.cbCfgDisconnect) {
          console.log('[Config] Kicked:', body.toString('utf8'));
          scheduleReconnect('Kicked during config');
          return;
        } else if (id === pktMap.cbCfgKeepAlive) {
          socket.write(makePacket(pktMap.cfgKeepAlive, body, threshold));
        } else if (id === pktMap.cbCfgPing) {
          socket.write(makePacket(pktMap.cfgPong, body, threshold));
        } else if (id === pktMap.cbCfgResPack) {
          const uuid = body.subarray(0, 16);
          socket.write(makePacket(pktMap.cfgResPack, Buffer.concat([uuid, writeVarInt(3)]), threshold));
          socket.write(makePacket(pktMap.cfgResPack, Buffer.concat([uuid, writeVarInt(0)]), threshold));
        } else if (pktMap.cbCfgKnownPacks !== null && id === pktMap.cbCfgKnownPacks) {
          console.log('[Config] Replying to Known Packs...');
          socket.write(makePacket(pktMap.cfgKnownPacks, writeVarInt(0), threshold));
        } else if (id === pktMap.cbCfgFinish) {
          console.log(`[Play] Finish Configuration received -> Sending Ack (0x${pktMap.cfgAckFinish.toString(16)})!`);
          socket.write(makePacket(pktMap.cfgAckFinish, Buffer.alloc(0), threshold));
          state = 'play';
          joinTimestamp = Date.now();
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
        }
      }

      // ---------------- STATE: PLAY ----------------
      else if (state === 'play') {
        playPacketCount++;
        if (CONFIG.debugPackets && playPacketCount <= 25) {
          console.log(`[Play-Debug #${playPacketCount}] Packet 0x${id.toString(16)} (${body.length} bytes)`);
        }

        if (id === pktMap.cbKeepAlive && body.length === 8) {
          socket.write(makePacket(pktMap.sbKeepAlive, body, threshold));
        } else if (id === pktMap.cbPing && body.length === 4) {
          socket.write(makePacket(pktMap.sbPong, body, threshold));
        } else if (id === pktMap.cbChunkBatchFinished) {
          // Crucial for 1.20.2+: Acknowledge chunk batch so server keeps streaming world & keeps connection alive!
          socket.write(makePacket(pktMap.sbChunkBatchRecv, writeFloat(20.0), threshold));
        } else if (id === pktMap.cbSyncPos && body.length >= 34) {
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
              socket.write(makePacket(pktMap.sbConfirmTp, writeVarInt(tpId.value), threshold));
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
              socket.write(makePacket(pktMap.sbConfirmTp, writeVarInt(tpId.value), threshold));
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
          console.log('[Play] Server switching back to Configuration state...');
          state = 'config';
          socket.write(makePacket(protocol >= 768 ? 0x0d : 0x0c, Buffer.alloc(0), threshold));
        } else if (id === pktMap.cbDisconnect) {
          console.log('[Play] Kicked from server:', body.toString('utf8'));
          scheduleReconnect('Kicked from server');
          return;
        }
      }
    }
  });

  socket.on('end', () => console.log('[Socket] Remote server sent FIN (end of stream)'));
  socket.on('timeout', () => scheduleReconnect('Socket timeout'));
  socket.on('close', (hadError) => scheduleReconnect(`Connection closed (hadError=${hadError})`));
  socket.on('error', (err) => scheduleReconnect(`Socket error: ${err.message}`));
}

createBot();
