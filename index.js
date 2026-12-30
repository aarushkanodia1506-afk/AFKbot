const mc = require('minecraft-protocol');

function createBot() {
  const client = mc.createClient({
    host: 'blazex1506.mcsh.gg',
    port: 25565,
    username: 'AFKBot',
    version: '26.1',
    auth: 'offline'
  });

  // Automatically accept the server resource pack prompt ("Yes")
  client.on('add_resource_pack', (packet) => {
    console.log('Resource pack requested. Accepting...');
    client.write('resource_pack_receive', {
      uuid: packet.uuid,
      result: 3 // Accepted
    });
    setTimeout(() => {
      client.write('resource_pack_receive', {
        uuid: packet.uuid,
        result: 0 // Successfully loaded
      });
    }, 1000);
  });

  client.on('login', () => {
    console.log('Bot joined the server!');

    // Wait 3 seconds, then register and log in for SparkLogin
    setTimeout(() => {
      client.chat('/register BotPass123 BotPass123');
      setTimeout(() => {
        client.chat('/login BotPass123');
      }, 2500);
    }, 3000);

    // Send a subtle arm swing every 30 seconds to prevent idle kicks
    setInterval(() => {
      client.write('arm_animation', { hand: 0 });
    }, 30000);
  });

  client.on('disconnect', (packet) => {
    console.log('Kicked by server:', JSON.stringify(packet.reason));
  });

  client.on('end', (reason) => {
    console.log('Disconnected:', reason, 'Reconnecting in 10s...');
    setTimeout(createBot, 10000);
  });

  client.on('error', (err) => console.log('Error:', err.message));
}

createBot();
