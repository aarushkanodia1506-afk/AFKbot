const mineflayer = require('mineflayer');

function createBot() {
  const bot = mineflayer.createBot({
    host: 'blazex1506.mcsh.gg',
    port: 25565,
    username: 'AFKBot',
    version: '26.1'
  });

  // Automatically accept the server resource pack prompt ("Yes")
  bot.on('resourcePack', () => {
    console.log('Resource pack requested. Accepting...');
    bot.acceptResourcePack();
  });

  bot.once('spawn', () => {
    console.log('Bot joined the server!');

    // Wait 3 seconds, then register and log in for SparkLogin
    setTimeout(() => {
      bot.chat('/register BotPass123 BotPass123');
      setTimeout(() => {
        bot.chat('/login BotPass123');
      }, 2500);
    }, 3000);

    // Jump every 30 seconds to stay active
    setInterval(() => {
      bot.setControlState('jump', true);
      setTimeout(() => bot.setControlState('jump', false), 500);
    }, 30000);
  });

  bot.on('end', (reason) => {
    console.log('Disconnected:', reason, 'Reconnecting in 10s...');
    setTimeout(createBot, 10000);
  });

  bot.on('error', (err) => console.log('Error:', err.message));
}

createBot();
