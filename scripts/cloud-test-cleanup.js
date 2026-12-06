const assert = require("assert");
const fs = require("fs");
const net = require("net");

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bindAndRelease(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });
}

async function assertPortReleased(port, label = `port ${port}`) {
  let lastError = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await bindAndRelease(Number(port));
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== "EADDRINUSE") throw error;
      await delay(100);
    }
  }
  throw new Error(`${label} was not released after test cleanup: ${lastError?.message || lastError}`);
}

function assertPathRemoved(target, label = target) {
  assert(!fs.existsSync(target), `${label} must be removed after test cleanup.`);
}

module.exports = { assertPathRemoved, assertPortReleased };
