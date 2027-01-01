import { setTimeout as delay } from 'node:timers/promises';

// The Windows launcher starts the server in another console. A process on
// the same port may answer even if that new server has already exited.
async function waitForDashboard(port) {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('PORT must be an integer between 1 and 65535.');
  const url = `http://127.0.0.1:${port}/api/health`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'manual' });
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw new Error(`Cannot verify the service on port ${port}. Check the port and try again.`);
      await delay(250);
      continue;
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok === true && body.app === 'repo-dashboard') return;
    throw new Error(`Port ${port} is in use by another service. Close that service or choose a different PORT.`);
  }
  throw new Error(`The dashboard did not become ready on port ${port}.`);
}

try {
  await waitForDashboard(process.env.PORT || '8787');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
