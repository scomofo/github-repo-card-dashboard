import http from 'node:http';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

// Connect only to literal loopback addresses. Never resolve "localhost" via
// external DNS, copy browser headers, disable TLS checks or follow redirects.
function requestStatus(url, address, method, signal) {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise(resolve => {
    const request = client.request({
      hostname: address, port: url.port || undefined, method, signal, agent: false,
      path: url.pathname + url.search, headers: { Host: url.host }
    }, response => {
      resolve(response.statusCode);
      response.destroy();
    });
    request.on('error', () => resolve(0));
    request.end();
  });
}

export async function checkLocalUrl(value, { signal, timeoutMs = 1200 } = {}) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
  const addresses = url.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [url.hostname.replace(/[\[\]]/g, '')];
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for (const address of addresses) {
      if (signal?.aborted || controller.signal.aborted) return false;
      let status = await requestStatus(url, address, 'HEAD', controller.signal);
      if (status === 405 || status === 501) status = await requestStatus(url, address, 'GET', controller.signal);
      if (status) return status >= 200 && status < 300;
    }
    return false;
  } catch { return false; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function waitForLocalUrl(url, { signal, timeoutMs = 20000 }) {
  const deadline = Date.now() + timeoutMs;
  let pause = 200;
  while (!signal.aborted && Date.now() < deadline) {
    if (await checkLocalUrl(url, { signal, timeoutMs: Math.min(1200, deadline - Date.now()) })) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(remaining, pause), undefined, { signal }).catch(() => {});
    pause = Math.min(pause * 2, 1500);
  }
  return false;
}
