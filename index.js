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
    let playJoinTime = 0;

    const scheduleReconnect = () => {
      if (reconnecting) return;
      reconnecting = true;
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
            playJoinTime = Date.now();

            setTimeout(() => {
              if (!socket.destroyed) {
                sendCommand(socket, `register ${PASSWORD} ${PASSWORD}`, threshold);
                setTimeout(() => {
                  if (!socket.destroyed) sendCommand(socket, `login ${PASSWORD}`, threshold);
                }, 2000);
              }
            }, 3000);
          }
        } else if (state === 'play') {
          // Print non-chunk packets during first 5 seconds so we see exact KeepAlive & Position IDs
          if (Date.now() - playJoinTime < 5000 && body.length < 200) {
            console.log(`[PLAY PKT] id=0x${id.toString(16)} len=${body.length}`);
          }

          // Synchronize Player Position in Protocol 775 is always 61 bytes (VarInt tpId + 6 doubles + 2 floats + int flags)
          if (body.length >= 60 && body.length <= 65 && id >= 0x40 && id <= 0x48) {
            const tpId = readVarInt(body, 0);
            if (tpId && tpId.value >= 0 && tpId.value < 100) {
              console.log(`Confirming spawn teleport ID ${tpId.value} (from packet 0x${id.toString(16)})`);
              socket.write(makePacket(0x00, writeVarInt(tpId.value), threshold));
            }
          }

          // Clientbound KeepAlive in Protocol 775 (0x2B or 0x26 or 0x27, 8-byte Long) -> 0x1C
          if (body.length === 8 && (id === 0x2B || id === 0x26 || id === 0x27 || id === 0x28)) {
            console.log(`KeepAlive received (0x${id.toString(16)}) -> replying 0x1C`);
            socket.write(makePacket(0x1C, body, threshold));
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
