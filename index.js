const { acquireRuntimeLock } = require('./src/runtime-lock');

acquireRuntimeLock(__dirname).then((release) => {
  try { require('./src/index.js'); } catch (error) { void release(); throw error; }
}).catch((error) => {
  console.error(error.message);
  process.exit(1);
});

