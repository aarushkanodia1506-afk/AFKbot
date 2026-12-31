const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');

// ================= CONFIGURATION =================
const HOST = 'blazex1506.mcsh.gg';
const PORT = 25565;
const USERNAME = 'AFKBot';
const PASSWORD = 'BotPass123';
const RECONNECT_DELAY = 10000;
// =================================================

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
  let numRead = 0, result = 0, read;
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

function sendCommand(socket, cmd, threshold) {
  const cleanCmd = cmd.startsWith('/') ? cmd.slice(1) : cmd;
  socket.write(makePacket(0x07, writeString(cleanCmd), threshold));
}

function pingServer(callback) {
  const s = net.createConnection({ host: HOST, port: PORT });
  let buf = Buffer.alloc(0);
  s.setTimeout(5000);

  s.on('connect', () => {
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(PORT, 0);
    s.write(makePacket(0x00, Buffer.concat([writeVarInt(775), writeString(HOST), portBuf, writeVarInt(1)]), -1));
    s.write(makePacket(0x00, Buffer.alloc(0), -1));
  });

  s.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const lenRes = readVarInt(buf, 0);
    if (!lenRes || buf.length < lenRes.size + lenRes.value) return;
    const pkt = buf.subarray(lenRes.size, lenRes.size + lenRes.value);
    const idRes = readVarInt(pkt, 0);
    if (idRes && idRes.value === 0x00) {
      const strLen = readVarInt(pkt, idRes.size);
      const jsonStr = pkt.subarray(idRes.size + strLen.size, idRes.size + strLen.size + strLen.value).toString('utf8');
      s.destroy();
      try {
        const info = JSON.parse(jsonStr);
        console.log('Server Ping Info -> Version:', info.version.name, '| Protocol:', info.version.protocol);
        callback(info.version.protocol);
      } catch (e) {
        callback(775);
      }
    }
  });

  s.on('timeout', () => { console.log('Ping timed out'); s.destroy(); callback(null); });
  s.on('error', (err) => { console.log('Ping error:', err.message); callback(null); });
  s.on('close', () => {});
}

function createBot() {
  pingServer((detectedProtocol) => {
    if (!detectedProtocol) return setTimeout(createBot, RECONNECT_DELAY);

    const socket = net.createConnection({ host: HOST, port: PORT });
    let state = 'login';
    let threshold = -1;
    let recvBuf = Buffer.alloc(0);
    let reconnecting = false;
    let posX = 0, posY = 64, posZ = 0, yaw = 0, pitch = 0;
    let tickTimer = null;

    const scheduleReconnect = () => {
      if (reconnecting) return;
      reconnecting = true;
      clearInterval(tickTimer);
      socket.destroy();
      console.log(`Disconnected. Reconnecting in ${RECONNECT_DELAY / 1000}s...`);
      setTimeout(createBot, RECONNECT_DELAY);
    };

    socket.on('connect', () => {
      console.log('Connected! Logging in with protocol', detectedProtocol);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(PORT, 0);
      socket.write(makePacket(0x00, Buffer.concat([writeVarInt(detectedProtocol), writeString(HOST), portBuf, writeVarInt(2)]), -1));
      socket.write(makePacket(0x00, Buffer.concat([writeString(USERNAME), offlineUUID(USERNAME)]), -1));
    });

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (true) {
        const lenRes = readVarInt(recvBuf, 0);
        if (!lenRes || recvBuf.length < lenRes.size + lenRes.value) break;
        let rawPkt = recvBuf.subarray(lenRes.size, lenRes.size + lenRes.value);
        recvBuf = recvBuf.subarray(lenRes.size + lenRes.value);

        let packetData = rawPkt;
        if (threshold >= 0) {
          const dataLenRes = readVarInt(rawPkt, 0);
          if (!dataLenRes) continue;
          const compressedBody = rawPkt.subarray(dataLenRes.size);
          packetData = dataLenRes.value === 0 ? compressedBody : zlib.inflateSync(compressedBody);
        }

        const idRes = readVarInt(packetData, 0);
        if (!idRes) continue;
        const id = idRes.value;
        const body = packetData.subarray(idRes.size);

        if (state === 'login') {
          if (id === 0x00) {
            console.log('Kicked during login:', body.toString('utf8'));
          } else if (id === 0x02) {
            console.log('Login success! Entering configuration...');
            socket.write(makePacket(0x03, Buffer.alloc(0), threshold));
            state = 'config';

            socket.write(makePacket(0x02, Buffer.concat([writeString('minecraft:brand'), writeString('vanilla')]), threshold));
            const clientInfo = Buffer.concat([
              writeString('en_US'), Buffer.from([0x04]), writeVarInt(0),
              Buffer.from([0x01]), Buffer.from([0x7F]), writeVarInt(1), Buffer.from([0x00, 0x01, 0x00])
            ]);
            socket.write(makePacket(0x00, clientInfo, threshold));
          } else if (id === 0x03) {
            const threshRes = readVarInt(body, 0);
            if (threshRes) threshold = threshRes.value;
          }
        } else if (state === 'config') {
          if (id === 0x02) {
            console.log('Kicked during config:', body.toString('utf8'));
          } else if (id === 0x04) {
            socket.write(makePacket(0x04, body, threshold));
          } else if (id === 0x0E) {
            socket.write(makePacket(0x07, writeVarInt(0), threshold));
          } else if (id === 0x09) {
            const uuid = body.subarray(0, 16);
            console.log('Resource pack requested. Accepting...');
            socket.write(makePacket(0x06, Buffer.concat([uuid, writeVarInt(3)]), threshold));
            socket.write(makePacket(0x06, Buffer.concat([uuid, writeVarInt(0)]), threshold));
          } else if (id === 0x03) {
            console.log('Bot joined the server!');
            socket.write(makePacket(0x03, Buffer.alloc(0), threshold));
            state = 'play';

            setTimeout(() => {
              if (!socket.destroyed) {
                sendCommand(socket, `register ${PASSWORD} ${PASSWORD}`, threshold);
                setTimeout(() => {
                  if (!socket.destroyed) sendCommand(socket, `login ${PASSWORD}`, threshold);
                }, 2000);
              }
            }, 3000);

            // Send player position heartbeat every 1s (20 ticks) so Paper processes KeepAlive and player ticks
            clearInterval(tickTimer);
            tickTimer = setInterval(() => {
              if (socket.destroyed || state !== 'play') return;
              const posRot = Buffer.alloc(33);
              posRot.writeDoubleBE(posX, 0);
              posRot.writeDoubleBE(posY, 8);
              posRot.writeDoubleBE(posZ, 16);
              posRot.writeFloatBE(yaw, 24);
              posRot.writeFloatBE(pitch, 28);
              posRot.writeUInt8(0x01, 32); // flags: onGround = true
              socket.write(makePacket(0x1E, posRot, threshold));
            }, 1000);
          }
        } else if (state === 'play') {
          // Protocol 775 Clientbound KeepAlive is 0x2B (8-byte Long) -> Serverbound KeepAlive is 0x1C
          if (id === 0x2B && body.length === 8) {
            console.log('KeepAlive received (0x2b) -> replying 0x1C');
            socket.write(makePacket(0x1C, body, threshold));
          } else if ((id === 0x41 || id === 0x46) && body.length >= 26) {
            // Synchronize Player Position -> Confirm Teleportation (0x00) + Echo Position/Rotation (0x1E)
            const tpId = readVarInt(body, 0);
            if (tpId) {
              const off = tpId.size;
              if (body.length >= off + 56) {
                // Protocol 775 format: tpId (VarInt), x(8), y(8), z(8), vx(8), vy(8), vz(8), yaw(4), pitch(4), flags(4)
                posX = body.readDoubleBE(off);
                posY = body.readDoubleBE(off + 8);
                posZ = body.readDoubleBE(off + 16);
                yaw = body.readFloatBE(off + 48);
                pitch = body.readFloatBE(off + 52);
              }
              console.log(`Teleport confirmed (ID ${tpId.value}) at ${posX.toFixed(1)}, ${posY.toFixed(1)}, ${posZ.toFixed(1)}`);
              socket.write(makePacket(0x00, writeVarInt(tpId.value), threshold));

              const posRot = Buffer.alloc(33);
              posRot.writeDoubleBE(posX, 0);
              posRot.writeDoubleBE(posY, 8);
              posRot.writeDoubleBE(posZ, 16);
              posRot.writeFloatBE(yaw, 24);
              posRot.writeFloatBE(pitch, 28);
              posRot.writeUInt8(0x01, 32);
              socket.write(makePacket(0x1E, posRot, threshold));
            }
          } else if (id === 0x20 && body.length > 8) {
            console.log('Kicked from server:', body.toString('utf8'));
          }
        }
      }
    });

    socket.on('close', scheduleReconnect);
    socket.on('error', (err) => {
      console.log('Error:', err.message);
      scheduleReconnect();
    });
  });
}

createBot();
