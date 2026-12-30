const net = require('net');
const crypto = require('crypto');

const HOST = 'blazex1506.mcsh.gg';
const PORT = 25565;
const USERNAME = 'AFKBot';
const PROTOCOL = 775; // Minecraft 26.1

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

function makePacket(id, data = Buffer.alloc(0)) {
  const payload = Buffer.concat([writeVarInt(id), data]);
  return Buffer.concat([writeVarInt(payload.length), payload]);
}

function offlineUUID(name) {
  const hash = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return hash;
}

function sendChat(socket, msg) {
  const timestamp = BigInt(Date.now());
  const salt = BigInt(0);
  const sigFlag = Buffer.from([0x00]); // No signature
  const msgCount = writeVarInt(0);
  const ack = Buffer.alloc(3); // 20-bit fixed bitset (3 bytes)
  const checksum = Buffer.from([0x00]);
  const buf = Buffer.alloc(16);
  buf.writeBigInt64BE(timestamp, 0);
  buf.writeBigInt64BE(salt, 8);
  socket.write(makePacket(0x08, Buffer.concat([writeString(msg), buf, sigFlag, msgCount, ack, checksum])));
}

function createBot() {
  const socket = net.createConnection({ host: HOST, port: PORT });
  let state = 'login';
  let recvBuf = Buffer.alloc(0);
  let keepAliveTimer = null;

  socket.on('connect', () => {
    console.log('Connected to server! Sending handshake...');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(PORT, 0);
    socket.write(makePacket(0x00, Buffer.concat([writeVarInt(PROTOCOL), writeString(HOST), portBuf, writeVarInt(2)])));
    socket.write(makePacket(0x00, Buffer.concat([writeString(USERNAME), offlineUUID(USERNAME)])));
  });

  socket.on('data', (chunk) => {
    recvBuf = Buffer.concat([recvBuf, chunk]);
    while (true) {
      const lenRes = readVarInt(recvBuf, 0);
      if (!lenRes || recvBuf.length < lenRes.size + lenRes.value) break;
      const packetData = recvBuf.subarray(lenRes.size, lenRes.size + lenRes.value);
      recvBuf = recvBuf.subarray(lenRes.size + lenRes.value);

      const idRes = readVarInt(packetData, 0);
      if (!idRes) continue;
      const id = idRes.value;
      const body = packetData.subarray(idRes.size);

      if (state === 'login') {
        if (id === 0x00) {
          console.log('Kicked during login:', body.toString('utf8'));
        } else if (id === 0x02) {
          console.log('Login success! Entering configuration...');
          socket.write(makePacket(0x03)); // Login Acknowledged
          state = 'config';
        }
      } else if (state === 'config') {
        if (id === 0x04) { // Keep Alive (Config)
          socket.write(makePacket(0x04, body));
        } else if (id === 0x09) { // Add Resource Pack (Config)
          const uuid = body.subarray(0, 16);
          console.log('Resource pack requested. Accepting...');
          socket.write(makePacket(0x06, Buffer.concat([uuid, writeVarInt(3)]))); // Accepted
          socket.write(makePacket(0x06, Buffer.concat([uuid, writeVarInt(0)]))); // Loaded
        } else if (id === 0x03) { // Finish Configuration
          console.log('Bot joined the server!');
          socket.write(makePacket(0x03)); // Acknowledge Finish Configuration
          state = 'play';

          // Register and log in for SparkLogin
          setTimeout(() => {
            sendChat(socket, '/register BotPass123 BotPass123');
            setTimeout(() => sendChat(socket, '/login BotPass123'), 2500);
          }, 3000);

          // Swing arm every 30s to avoid idle kicks
          keepAliveTimer = setInterval(() => {
            if (state === 'play') socket.write(makePacket(0x3C, writeVarInt(0)));
          }, 30000);
        } else if (id === 0x0E) { // Known Packs
          socket.write(makePacket(0x07, writeVarInt(0)));
        }
      } else if (state === 'play') {
        if (id === 0x2B) { // Keep Alive (Play)
          socket.write(makePacket(0x1B, body));
        } else if (id === 0x46) { // Synchronize Player Position
          const tpId = readVarInt(body, 0);
          if (tpId) socket.write(makePacket(0x00, writeVarInt(tpId.value))); // Confirm Teleportation
        } else if (id === 0x20) { // Disconnect (Play)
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
}

createBot();
