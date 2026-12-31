const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');

// ================= CONFIGURATION =================
const HOST = 'blazex1506.mcsh.gg';
const PORT = 25565;
const USERNAME = 'AFKBot';
const PASSWORD = 'BotPass123';
const PROTOCOL_VERSION = 765; // Minecraft 1.20.4 (100% static packet IDs via ViaBackwards)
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
  // 0x04 = Serverbound Chat Command in Protocol 765 (1.20.4)
  socket.write(makePacket(0x04, writeString(cleanCmd), threshold));
}

function createBot() {
  const socket = net.createConnection({ host: HOST, port: PORT });
  let state = 'login';
  let threshold = -1;
  let recvBuf = Buffer.alloc(0);
  let reconnecting = false;

  const scheduleReconnect = () => {
    if (reconnecting) return;
    reconnecting = true;
    socket.destroy();
    console.log(`Disconnected. Reconnecting in ${RECONNECT_DELAY / 1000}s...`);
    setTimeout(createBot, RECONNECT_DELAY);
  };

  socket.on('connect', () => {
    console.log('Connected! Logging in as Minecraft 1.20.4 (Protocol 765)...');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(PORT, 0);
    socket.write(makePacket(0x00, Buffer.concat([writeVarInt(PROTOCOL_VERSION), writeString(HOST), portBuf, writeVarInt(2)]), -1));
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

          socket.write(makePacket(0x01, Buffer.concat([writeString('minecraft:brand'), writeString('vanilla')]), threshold));
          const clientInfo = Buffer.concat([
            writeString('en_US'), Buffer.from([0x04]), writeVarInt(0),
            Buffer.from([0x01]), Buffer.from([0x7F]), writeVarInt(1), Buffer.from([0x00])
          ]);
          socket.write(makePacket(0x00, clientInfo, threshold));
        } else if (id === 0x03) {
          const threshRes = readVarInt(body, 0);
          if (threshRes) threshold = threshRes.value;
        }
      } else if (state === 'config') {
        if (id === 0x01) {
          console.log('Kicked during config:', body.toString('utf8'));
        } else if (id === 0x03) {
          // Config KeepAlive (0x03 -> 0x03)
          socket.write(makePacket(0x03, body, threshold));
        } else if (id === 0x05) {
          // Resource Pack Push -> Accept (3) + Loaded (0) on 0x04
          const uuid = body.subarray(0, 16);
          socket.write(makePacket(0x04, Buffer.concat([uuid, writeVarInt(3)]), threshold));
          socket.write(makePacket(0x04, Buffer.concat([uuid, writeVarInt(0)]), threshold));
        } else if (id === 0x02) {
          // Finish Configuration (0x02 -> 0x02 in Protocol 765)
          console.log('Bot joined the server!');
          socket.write(makePacket(0x02, Buffer.alloc(0), threshold));
          state = 'play';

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
        if (id === 0x24 && body.length === 8) {
          // Clientbound KeepAlive (0x24) -> Serverbound KeepAlive (0x15)
          console.log('KeepAlive received -> replying 0x15');
          socket.write(makePacket(0x15, body, threshold));
        } else if (id === 0x3E) {
          // Synchronize Player Position (0x3E) -> Confirm Teleportation (0x00)
          const tpId = readVarInt(body, 33); // x(8)+y(8)+z(8)+yaw(4)+pitch(4)+flags(1) = 33 bytes
          if (tpId) {
            socket.write(makePacket(0x00, writeVarInt(tpId.value), threshold));
          }
        } else if (id === 0x1B) {
          // Play Disconnect (0x1B in Protocol 765)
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
}

createBot();
