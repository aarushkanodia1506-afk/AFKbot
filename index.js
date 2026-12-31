const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');

const HOST = 'blazex1506.mcsh.gg';
const PORT = 25565;
const USERNAME = 'AFKBot';
const PASSWORD = 'BotPass123';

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

// Build network-format unnamed NBT Compound for SparkLogin dialog inputs
function buildDialogNBT(fields) {
  const parts = [Buffer.from([0x0A])]; // TAG_Compound (unnamed in network NBT)
  for (const [key, val] of Object.entries(fields)) {
    const kBuf = Buffer.from(key, 'utf8');
    const vBuf = Buffer.from(val, 'utf8');
    const kLen = Buffer.alloc(2);
    kLen.writeUInt16BE(kBuf.length, 0);
    const vLen = Buffer.alloc(2);
    vLen.writeUInt16BE(vBuf.length, 0);
    parts.push(Buffer.from([0x08]), kLen, kBuf, vLen, vBuf); // TAG_String
  }
  parts.push(Buffer.from([0x00])); // TAG_End
  return Buffer.concat(parts);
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
    if (!detectedProtocol) return setTimeout(createBot, 10000);

    const socket = net.createConnection({ host: HOST, port: PORT });
    let state = 'login';
    let threshold = -1;
    let recvBuf = Buffer.alloc(0);
    let keepAliveTimer = null;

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
            socket.write(makePacket(0x04, body, threshold)); // Keep Alive
          } else if (id === 0x0E) {
            socket.write(makePacket(0x07, writeVarInt(0), threshold)); // Known Packs
          } else if (id === 0x09) {
            const uuid = body.subarray(0, 16);
            console.log('Resource pack requested. Accepting...');
            socket.write(makePacket(0x06, Buffer.concat([uuid, writeVarInt(3)]), threshold));
            socket.write(makePacket(0x06, Buffer.concat([uuid, writeVarInt(0)]), threshold));
          } else if (id === 0x12) {
            // Detect SparkLogin dialog action ID dynamically (register_submit or login_submit)
            const rawStr = body.toString('utf8');
            const match = rawStr.match(/sparklogin:[a-z0-9_]+submit[a-z0-9_]*/i) || rawStr.match(/sparklogin:[a-z0-9_]+/i);
            const actionId = match ? match[0] : 'sparklogin:register_submit';
            console.log('Submitting SparkLogin dialog:', actionId);

            const nbtPayload = actionId.includes('register')
              ? buildDialogNBT({ password: PASSWORD, confirm_password: PASSWORD })
              : buildDialogNBT({ password: PASSWORD });

            // Send Custom Click Action (0x08 in Configuration state)
            socket.write(makePacket(0x08, Buffer.concat([writeString(actionId), nbtPayload]), threshold));
          } else if (id === 0x03) {
            console.log('Bot joined the server!');
            socket.write(makePacket(0x03, Buffer.alloc(0), threshold)); // Acknowledge Finish Configuration
            state = 'play';

            keepAliveTimer = setInterval(() => {
              if (state === 'play') socket.write(makePacket(0x3C, writeVarInt(0), threshold));
            }, 30000);
          }
        } else if (state === 'play') {
          if (id === 0x2B) {
            socket.write(makePacket(0x1B, body, threshold)); // Keep Alive (Play)
          } else if (id === 0x46) {
            const tpId = readVarInt(body, 0);
            if (tpId) socket.write(makePacket(0x00, writeVarInt(tpId.value), threshold)); // Confirm Teleport
          } else if (id === 0x20) {
            console.log('Kicked from server:', body.toString('utf8'));
          }
        }
      }
    });

    socket.on('close', () => {
      if (keepAliveTimer) clearInterval(keepAliveTimer);
      console.log('Disconnected. Reconnecting in 10s...');
      setTimeout(createBot, 10000);
    });

    socket.on('error', (err) => console.log('Error:', err.message));
  });
}

createBot();
