import { jest } from '@jest/globals';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

jest.setTimeout(20_000);

const repository = dirname(fileURLToPath(import.meta.url));
let certificateDirectory;
let certificatePath;
let tlsOptions;

// Throwaway self-signed loopback certificate, so no private key is committed.
beforeAll(async () => {
  certificateDirectory = await mkdtemp(join(tmpdir(), 'amazon-ecr-login-proxy-cert-'));
  certificatePath = join(certificateDirectory, 'cert.pem');
  const keyPath = join(certificateDirectory, 'key.pem');
  const configPath = join(certificateDirectory, 'openssl.cnf');
  // An explicit config avoids depending on the local OpenSSL default config.
  await writeFile(configPath, [
    '[req]', 'distinguished_name = dn', 'x509_extensions = ext', 'prompt = no',
    '[dn]', 'CN = 127.0.0.1',
    '[ext]', 'subjectAltName = IP:127.0.0.1,DNS:localhost', ''
  ].join('\n'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', configPath, '-keyout', keyPath, '-out', certificatePath
  ], { stdio: 'ignore' });
  tlsOptions = { cert: readFileSync(certificatePath), key: readFileSync(keyPath) };
});

afterAll(async () => {
  await rm(certificateDirectory, { recursive: true, force: true });
});
const registry = '123456789012.dkr.ecr.us-east-1.amazonaws.com';
const originPassword = 'trusted-origin-password';
const proxyPassword = 'proxy-password';
const tokenResponse = (password, endpoint = `https://${registry}`) => ({
  authorizationData: [{
    authorizationToken: Buffer.from(`AWS:${password}`).toString('base64'),
    proxyEndpoint: endpoint
  }]
});
const proxyBody = JSON.stringify(
  tokenResponse(proxyPassword, 'https://registry.proxy.example'));
const servers = [];

async function listen(server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  // Certificate-rejection tests deliberately abort the server-side handshake.
  server.on('tlsClientError', () => {});
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  servers.push({ server, sockets });
  return server.address().port;
}

afterEach(async () => {
  for (const { server, sockets } of servers.splice(0).reverse()) {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

function proxyReply(statusCode, body) {
  return `HTTP/1.1 ${statusCode} Proxy response\r\n` +
    'Content-Type: application/x-amz-json-1.1\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n\r\n${body}`;
}

async function startProxy({
  statusCode = 202,
  body = proxyBody,
  secure = false,
  originPort
} = {}) {
  const server = secure ? https.createServer(tlsOptions) : http.createServer();
  const requests = [];
  server.on('request', (_request, response) => {
    response.writeHead(502);
    response.end('Expected CONNECT');
  });
  server.on('connect', (request, socket, head) => {
    requests.push({ target: request.url, headers: request.headers });
    if (originPort === undefined) {
      socket.end(proxyReply(statusCode, body));
      return;
    }

    // The test proxy can only tunnel to the test's loopback TLS server.
    if (request.url !== `127.0.0.1:${originPort}`) {
      socket.end(proxyReply(502, 'Unexpected tunnel target'));
      return;
    }
    const upstream = net.connect(originPort, '127.0.0.1');
    upstream.on('error', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  const port = await listen(server);
  return { url: `${secure ? 'https' : 'http'}://127.0.0.1:${port}`, requests };
}

async function startOrigin() {
  const requests = [];
  const server = https.createServer(tlsOptions, (request, response) => {
    requests.push({ headers: request.headers });
    request.resume();
    request.once('end', () => {
      response.writeHead(200, {
        'Content-Type': 'application/x-amz-json-1.1',
        'Connection': 'close'
      });
      response.end(JSON.stringify(tokenResponse(originPassword)));
    });
  });
  return { port: await listen(server), requests };
}

async function readTextOrEmpty(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function runAction(entrypoint, {
  proxyUrl,
  proxyFromEnv = false,
  trustCertificate = false,
  endpoint,
  registryType = 'private',
  tokenType = 'regional-token',
  registries = ''
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'amazon-ecr-login-proxy-test-'));
  try {
    const bin = join(directory, 'bin');
    const outputFile = join(directory, 'output');
    const dockerArgsFile = join(directory, 'docker-args');
    const configFile = join(directory, 'empty-aws-config');
    await mkdir(bin);
    await writeFile(outputFile, '');
    await writeFile(configFile, '');
    await writeFile(join(bin, 'docker'),
      '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$ECR_TEST_DOCKER_ARGS"\nexit 0\n',
      { mode: 0o755 });

    // Do not inherit real credentials, SDK endpoint overrides, or TLS settings.
    const env = {
      PATH: bin,
      AWS_ACCESS_KEY_ID: 'mock-access-key-id',
      AWS_SECRET_ACCESS_KEY: 'mock-secret-access-key',
      AWS_REGION: 'us-east-1',
      AWS_CONFIG_FILE: configFile,
      AWS_SHARED_CREDENTIALS_FILE: configFile,
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_MAX_ATTEMPTS: '1',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STATE: join(directory, 'state'),
      ECR_TEST_DOCKER_ARGS: dockerArgsFile,
      'INPUT_HTTP-PROXY': proxyFromEnv ? '' : (proxyUrl || ''),
      'INPUT_MASK-PASSWORD': 'true',
      'INPUT_REGISTRY-TYPE': registryType,
      'INPUT_ECR-PRIVATE-TOKEN-TYPE': tokenType,
      'INPUT_REGISTRIES': registries,
      'INPUT_SKIP-LOGOUT': 'true'
    };
    // Some Node distributions need these paths to load their native libraries.
    for (const name of ['LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    if (proxyFromEnv) env.HTTP_PROXY = proxyUrl;
    if (endpoint) env.AWS_ENDPOINT_URL_ECR = endpoint;
    if (trustCertificate) env.NODE_EXTRA_CA_CERTS = certificatePath;

    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entrypoint], {
        cwd: repository,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let logs = '';
      child.stdout.on('data', (data) => { logs += data.toString(); });
      child.stderr.on('data', (data) => { logs += data.toString(); });
      const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
      child.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once('close', (exitCode, signal) => {
        clearTimeout(timeout);
        if (signal) {
          reject(new Error(`Action terminated with ${signal}:\n${logs}`));
        } else {
          resolve({ exitCode, logs });
        }
      });
    });
    return {
      ...result,
      output: await readTextOrEmpty(outputFile),
      dockerArgs: (await readTextOrEmpty(dockerArgsFile)).split('\n').filter(Boolean)
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function expectRefused(result, statusCode) {
  expect(result.exitCode).toBe(1);
  expect(result.logs).toMatch(new RegExp(`Proxy CONNECT to \\S+:\\d+ failed with HTTP ${statusCode}`));
  expect(result.dockerArgs).toEqual([]);
  expect(result.output).toBe('');
}

function expectOriginLogin(result) {
  expect(result.exitCode).toBe(0);
  expect(result.dockerArgs).toEqual([
    'login', '-u', 'AWS', '-p', originPassword, `https://${registry}`
  ]);
  expect(result.output).toContain('registry<<');
  expect(result.output).toContain(registry);
}

describe('CONNECT handling', () => {
  const entrypoint = join(repository, 'index.js');

  test.each([201, 202, 204, 206, 299, 403, 407])(
    'rejects CONNECT status %i before Docker login or outputs', async (statusCode) => {
      const proxy = await startProxy({ statusCode });
      const result = await runAction(entrypoint, { proxyUrl: proxy.url });

      expectRefused(result, statusCode);
      expect(proxy.requests).toHaveLength(1);
      expect(proxy.requests[0].headers).not.toHaveProperty('authorization');
    });

  test('rejects a non-200 CONNECT from a trusted HTTPS proxy', async () => {
    const proxy = await startProxy({ secure: true });
    const result = await runAction(entrypoint, {
      proxyUrl: proxy.url,
      trustCertificate: true
    });

    expectRefused(result, 202);
    expect(proxy.requests).toHaveLength(1);
  });

  test('rejects a non-200 CONNECT when the proxy comes from the environment', async () => {
    const proxy = await startProxy();
    const result = await runAction(entrypoint, {
      proxyUrl: proxy.url,
      proxyFromEnv: true
    });

    expectRefused(result, 202);
    expect(proxy.requests).toHaveLength(1);
  });

  test.each([
    {
      name: 'ECR Public',
      inputs: { registryType: 'public' },
      body: JSON.stringify({
        authorizationData: {
          authorizationToken: Buffer.from(`AWS:${proxyPassword}`).toString('base64')
        }
      })
    },
    {
      name: 'Sign-in for a global ECR token',
      inputs: { tokenType: 'global-token', registries: '123456789012' },
      body: JSON.stringify({
        access_token: proxyPassword,
        token_type: 'Bearer',
        expires_in: 3600
      })
    }
  ])('rejects a non-200 CONNECT during $name', async ({ inputs, body }) => {
    const proxy = await startProxy({ body });
    const result = await runAction(entrypoint, { proxyUrl: proxy.url, ...inputs });

    expectRefused(result, 202);
    expect(proxy.requests).toHaveLength(1);
  });

  test('logs in using a trusted origin through a 200 TLS tunnel', async () => {
    const origin = await startOrigin();
    const proxy = await startProxy({ originPort: origin.port });
    const result = await runAction(entrypoint, {
      proxyUrl: proxy.url,
      trustCertificate: true,
      endpoint: `https://127.0.0.1:${origin.port}`
    });

    expectOriginLogin(result);
    expect(proxy.requests).toHaveLength(1);
    expect(proxy.requests[0].headers).not.toHaveProperty('authorization');
    expect(origin.requests).toHaveLength(1);
    expect(origin.requests[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  test('rejects an untrusted origin certificate after CONNECT 200', async () => {
    const origin = await startOrigin();
    const proxy = await startProxy({ originPort: origin.port });
    const result = await runAction(entrypoint, {
      proxyUrl: proxy.url,
      endpoint: `https://127.0.0.1:${origin.port}`
    });

    expect(result.exitCode).toBe(1);
    expect(result.logs).toMatch(/certificate/i);
    expect(result.dockerArgs).toEqual([]);
    expect(result.output).toBe('');
    expect(proxy.requests).toHaveLength(1);
    expect(origin.requests).toHaveLength(0);
  });

  test('rejects a plaintext reply after CONNECT 200', async () => {
    const proxy = await startProxy({ statusCode: 200 });
    const result = await runAction(entrypoint, { proxyUrl: proxy.url });

    expect(result.exitCode).toBe(1);
    expect(result.dockerArgs).toEqual([]);
    expect(result.output).toBe('');
    expect(proxy.requests).toHaveLength(1);
  });

  test('preserves direct TLS requests without a proxy', async () => {
    const origin = await startOrigin();
    const result = await runAction(entrypoint, {
      trustCertificate: true,
      endpoint: `https://127.0.0.1:${origin.port}`
    });

    expectOriginLogin(result);
    expect(origin.requests).toHaveLength(1);
  });
});
