const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { chromium } = require('playwright');

const partSize = 5 * 1024 * 1024;
const filename = 'A file + 1.bmp';
const key = 'server-owned/fixture.bin';
const uploadId = 'upload-1';

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function openUploader(t, handleApi) {
  const origin = await listen(t, async (req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'session=test; HttpOnly' });
      return res.end('<!DOCTYPE html><title>EvaporateJS test</title>');
    }
    if (req.method !== 'POST' || !req.url.startsWith('/api/') || req.headers.cookie !== 'session=test') {
      res.writeHead(404).end();
      return;
    }
    const body = JSON.parse(await readBody(req));
    const result = await handleApi(req.url, body, res);
    if (res.writableEnded) return;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(origin);
  await page.evaluate(() => { window.originalXHR = XMLHttpRequest; });
  await page.addScriptTag({ path: require.resolve('..') });
  await page.evaluate(async size => {
    window.uploader = await Evaporate.create({
      multipartEndpoint: '/api', partSize: size, maxConcurrentParts: 1, logging: false,
      maxRetryBackoffSecs: 0.01
    });
  }, partSize);
  return page;
}

test('refreshes expired part descriptors and replays the manifest after a truncated completion response', { timeout: 20000 }, async t => {
  const firstPart = Buffer.alloc(partSize, 0xa9);
  const tail = Buffer.from([0, 255, 7]);
  const checksum = createHash('sha256').update(firstPart).digest('base64');
  const expiredChecksum = Buffer.alloc(32).toString('base64');
  const signatures = [];
  const puts = [];
  const calls = [];
  const manifests = [];
  const pathFor = (part, attempt) =>
    '/objects/a%2Fb%20c?repeated=2&repeated=1&sig=a%2bb%2Fc%3D&part=' + part + '&attempt=' + attempt;
  const storage = await listen(t, async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'PUT');
    res.setHeader('Access-Control-Allow-Headers', 'x-amz-checksum-sha256');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    puts.push({ method: req.method, url: req.url, headers: req.headers, body: await readBody(req) });
    if (puts.length === 1) {
      return res.writeHead(403, { 'Content-Type': 'application/xml' })
        .end('<Error><Code>RequestExpired</Code><Message>Request has expired</Message></Error>');
    }
    res.writeHead(200, { ETag: '"opaque-' + puts.length + '"' }).end();
  });
  const page = await openUploader(t, (path, body, res) => {
    calls.push({ path, body });
    if (path === '/api/start') return { key, uploadId };
    if (path === '/api/sign') {
      const urls = body.partNumbers.map(partNumber => {
        const attempt = signatures.filter(part => part === partNumber).length + 1;
        signatures.push(partNumber);
        const descriptor = { partNumber, url: storage + pathFor(partNumber, attempt) };
        if (partNumber === 1) descriptor.checksumSHA256 = attempt === 1 ? expiredChecksum : checksum;
        return descriptor;
      });
      return { urls };
    }
    if (path === '/api/complete') {
      manifests.push(body);
      if (manifests.length === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"key":');
        return;
      }
      return { key };
    }
    return {};
  });
  const result = await page.evaluate(async ({ filename, partSize }) => {
    const file = new File([new Uint8Array(partSize).fill(0xa9), Uint8Array.of(0, 255, 7)], filename);
    const completions = [];
    const resolved = await uploader.add({
      name: file.name, file,
      complete(xhr, objectKey) {
        completions.push({ native: xhr instanceof window.originalXHR, objectKey, body: JSON.parse(xhr.responseText) });
      }
    });
    return { resolved, completions, originalConstructor: window.originalXHR === XMLHttpRequest };
  }, { filename, partSize });
  assert.deepEqual(result, {
    resolved: key, completions: [{ native: true, objectKey: key, body: { key } }], originalConstructor: true
  });
  const requestId = calls[0].body.requestId;
  assert.match(requestId, /^[a-zA-Z0-9_-]{16,128}$/);
  assert.deepEqual(calls[0], { path: '/api/start', body: { requestId, name: filename, size: partSize + tail.length, partSize } });
  assert.deepEqual(signatures, [1, 1, 2]);
  for (const { body } of calls.filter(call => call.path === '/api/sign')) {
    assert.deepEqual(body, { requestId, key, uploadId, partNumbers: [body.partNumbers[0]] });
  }
  assert.deepEqual(puts.map(put => put.url), [pathFor(1, 1), pathFor(1, 2), pathFor(2, 1)]);
  assert.deepEqual(puts.map(put => put.headers['x-amz-checksum-sha256']), [expiredChecksum, checksum, undefined]);
  assert.deepEqual(puts.map(put => put.method), ['PUT', 'PUT', 'PUT']);
  for (const put of puts) {
    assert.equal(put.headers.authorization, undefined);
    assert.equal(put.headers.cookie, undefined);
  }
  assert.deepEqual(puts.map(put => put.body), [firstPart, firstPart, tail]);
  assert.equal(manifests.length, 2);
  assert.deepEqual(manifests[0], manifests[1]);
  assert.deepEqual(calls.at(-1), { path: '/api/complete', body: {
    requestId, key, uploadId, parts: [
      { partNumber: 1, etag: '"opaque-2"' }, { partNumber: 2, etag: '"opaque-3"' }
    ]
  } });
});

test('cancel finds the server upload by request ID while the start response is outstanding', { timeout: 10000 }, async t => {
  const received = Promise.withResolvers();
  const started = Promise.withResolvers();
  const calls = [];
  const page = await openUploader(t, (path, body) => {
    calls.push({ path, body });
    if (path === '/api/start') {
      received.resolve();
      return started.promise;
    }
    return {};
  });
  try {
    await page.evaluate(name => {
      const file = new File(['fixture'], name);
      window.addResult = uploader.add({ name, file, started(id) { window.fileId = id; } })
        .then(() => 'completed', () => 'rejected');
    }, filename);
    await received.promise;
    const result = await page.evaluate(async () => {
      await uploader.cancel(window.fileId);
      return window.addResult;
    });
    assert.equal(result, 'rejected');
    assert.deepEqual(calls.map(call => call.path), ['/api/start', '/api/abort']);
    assert.deepEqual(calls[1].body, { requestId: calls[0].body.requestId, name: filename });
  } finally {
    started.resolve({ key, uploadId });
  }
});

test('cancel from started(id) releases the file before the backend starts an upload', { timeout: 10000 }, async t => {
  const calls = [];
  const page = await openUploader(t, (path, body) => {
    calls.push({ path, body });
    return {};
  });
  const result = await page.evaluate(async name => {
    let cancel, cancelled = 0;
    const file = new File(['fixture'], name);
    const add = uploader.add({
      name, file,
      started(id) { cancel = uploader.cancel(id); },
      cancelled() { cancelled++; }
    }).then(() => 'completed', () => 'rejected');
    const outcome = await add;
    await cancel;
    return { outcome, cancelled, active: uploader.evaporatingCount };
  }, filename);
  assert.deepEqual(result, { outcome: 'rejected', cancelled: 1, active: 0 });
  assert.deepEqual(calls, []);
});

test('unsupported pause and resume reject without changing the endpoint session', { timeout: 10000 }, async t => {
  const page = await openUploader(t, () => assert.fail('Unexpected API request'));
  for (const method of ['pause', 'resume']) {
    const error = await page.evaluate(async method => {
      try { await uploader[method](); }
      catch (error) { return error.message; }
    }, method);
    assert.match(error, new RegExp(method));
  }
});

test('a progress callback can repeat cancellation during part cleanup', { timeout: 10000 }, async t => {
  const signing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const page = await openUploader(t, (path) => {
    calls.push(path);
    if (path === '/api/start') return { key, uploadId: 'upload' };
    if (path === '/api/sign') {
      signing.resolve();
      return release.promise;
    }
    return {};
  });
  try {
    await page.evaluate(name => {
      let id;
      window.cancelCount = 0;
      window.addResult = uploader.add({
        name, file: new File(['part'], name),
        started(fileId) { id = fileId; },
        progress() {
          if (window.cancelling && !window.repeated) {
            window.repeated = true;
            window.otherCancel = uploader.cancel(id);
          }
        },
        cancelled() { window.cancelCount++; }
      }).then(() => 'completed', () => 'rejected');
    }, filename);
    await signing.promise;
    const result = await page.evaluate(async () => {
      window.cancelling = true;
      await uploader.cancel();
      await window.otherCancel;
      return [await window.addResult, window.repeated, window.cancelCount];
    });
    assert.deepEqual(result, ['rejected', true, 1]);
    assert.deepEqual(calls, ['/api/start', '/api/sign', '/api/abort']);
  } finally { release.resolve({urls: []}); }
});
