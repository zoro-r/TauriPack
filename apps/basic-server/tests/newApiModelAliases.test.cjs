const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test, before, after } = require('node:test');
const Koa = require('koa');
const Router = require('@koa/router');
const bodyParser = require('koa-bodyparser');

require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const registerNewApiRoutes = require('../src/routers/newApi').default;
const auth = require('../src/middleware/auth');
const authService = require('../src/services/authService');
const userModel = require('../src/models/User').default;
const accountModel = require('../src/models/NewApiAccount').default;
const configModel = require('../src/models/NewApiModelAliasConfig').default;
const sessionStore = require('../src/services/newApiSessionStore');
const { getNewApiModelAliases } = require('../src/services/newApiModelAliases');

const aliasConfig = JSON.stringify({ 'chat-fast': 'upstream-chat', studio: 'upstream-image', hidden: 'private-model' });
const catalog = ['upstream-chat', 'upstream-image'].map((id) => ({ id, object: 'model', owned_by: 'upstream' }));
const bodyParts = [];
let url;
let upstream;
let appServer;
let finishStream;
let storedConfig;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

const respond = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

async function respondAsUpstream(req, res) {
  if (req.url === '/api/channel/models_enabled' && req.headers.authorization === 'Bearer test-admin') {
    respond(res, 200, { success: true, data: catalog.map(({ id }) => id) });
    return;
  }
  if (req.url === '/api/user/7' && req.headers.authorization === 'Bearer test-admin') {
    respond(res, 200, { success: true, data: { id: 7, username: 'test-user' } });
    return;
  }
  if (req.url === '/api/user/models' && req.headers.authorization === 'Bearer account-session') {
    respond(res, 200, { success: true, data: ['upstream-chat'] });
    return;
  }
  if (!['Bearer allowed', 'Bearer restricted'].includes(req.headers.authorization)) {
    respond(res, 401, { error: { message: 'invalid key' } });
    return;
  }
  if (req.url === '/v1/models') {
    respond(res, 200, { object: 'list', data: req.headers.authorization === 'Bearer allowed' ? catalog : catalog.slice(0, 1) });
    return;
  }

  const bytes = [];
  for await (const chunk of req) bytes.push(chunk);
  const body = Buffer.concat(bytes);
  if (req.url === '/v1/images/edits' && req.headers['content-type'].startsWith('multipart/form-data')) {
    const parts = await new Response(body, { headers: req.headers }).formData();
    bodyParts.push({ body, contentType: req.headers['content-type'], parts });
    respond(res, 200, { model: parts.get('model') });
    return;
  }

  const input = JSON.parse(body);
  if (req.headers.authorization === 'Bearer restricted' && input.model !== 'upstream-chat') {
    respond(res, 403, { error: { message: 'model not allowed' } });
    return;
  }
  if (input.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ model: input.model })}\n\n`);
    finishStream = () => res.end('data: [DONE]\n\n');
    return;
  }
  respond(res, 200, input);
}

before(async () => {
  configModel.findById = () => ({ lean: async () => structuredClone(storedConfig) });
  configModel.findOneAndUpdate = (filter, update, options) => ({ lean: async () => {
    if (storedConfig && storedConfig.revision !== filter.revision) {
      if (options.upsert) throw Object.assign(new Error('duplicate _id'), { code: 11000 });
      return null;
    }
    if (!storedConfig && !options.upsert) return null;
    storedConfig = { revision: filter.revision + update.$inc.revision, ...structuredClone(update.$set) };
    return structuredClone(storedConfig);
  } });
  upstream = http.createServer((req, res) => {
    respondAsUpstream(req, res).catch((error) => respond(res, 500, { error: { message: error.message } }));
  });
  Object.assign(process.env, {
    NEW_API_BASE_URL: await listen(upstream),
    NEW_API_ADMIN_KEY: 'test-admin',
    NEW_API_ADMIN_USER_ID: '1',
    NEW_API_MANAGED_USER_SECRET: 'test-secret',
    NEW_API_MODEL_ALIASES: aliasConfig
  });
  const app = new Koa();
  const router = new Router();
  registerNewApiRoutes(router);
  app.use(bodyParser());
  app.use(router.routes());
  appServer = http.createServer(app.callback());
  url = `${await listen(appServer)}/api/newapi/v1`;
});

after(async () => {
  for (const server of [appServer, upstream]) server?.closeAllConnections();
  await Promise.all([appServer, upstream].filter(Boolean).map((server) => new Promise((resolve) => server.close(resolve))));
});

const request = (path, key = 'allowed', body, signal) => fetch(`${url}${path}`, {
  headers: { authorization: `Bearer ${key}`, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
  method: body ? 'POST' : 'GET',
  body: body instanceof FormData || !body ? body : JSON.stringify(body),
  signal
});

test('models lists aliases only when the key can use their target, and propagates authentication errors', async () => {
  const response = await request('/models');
  const models = await response.json();
  assert.equal(models.object, 'list');
  assert.deepEqual(models.data, [...catalog, { ...catalog[0], id: 'chat-fast' }, { ...catalog[1], id: 'studio' }]);
  const limited = await request('/models', 'restricted');
  assert.deepEqual((await limited.json()).data.map(({ id }) => id), ['upstream-chat', 'chat-fast']);
  const invalid = await request('/models', 'invalid');
  assert.equal(invalid.status, 401);
  assert.deepEqual(await invalid.json(), { error: { message: 'invalid key' } });
});

test('the signed-in API page lists aliases from the account model catalog', async (t) => {
  t.mock.method(auth, 'requireUser', async () => ({ _id: 'test-user' }));
  t.mock.method(accountModel, 'findOne', () => ({ lean: async () => ({ newApiUserId: '7' }) }));
  t.mock.method(sessionStore, 'withStoredManagedSession', async (_scope, _secret, callback) => callback({
    session: { bearerToken: 'account-session', cookie: '', expiresAt: Date.now() + 60_000 }
  }));
  const response = await fetch(`${url.replace(/\/v1$/, '')}/models`);
  assert.deepEqual((await response.json()).data, ['upstream-chat', 'chat-fast']);
});

test('JSON aliases work for chat, generation and edits while preserving upstream restrictions and request fields', async () => {
  for (const [path, model, expected] of [
    ['/chat/completions', 'chat-fast', 'upstream-chat'],
    ['/images/generations', 'studio', 'upstream-image'],
    ['/images/edits', 'studio', 'upstream-image'],
    ['/chat/completions', 'upstream-chat', 'upstream-chat'],
    ['/chat/completions', 'unknown', 'unknown']
  ]) {
    const response = await request(path, 'allowed', { model, prompt: 'studio' });
    assert.deepEqual(await response.json(), { model: expected, prompt: 'studio' });
  }
  const denied = await request('/images/generations', 'restricted', { model: 'studio' });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: { message: 'model not allowed' } });
});

test('chat forwards the first SSE event before the upstream finishes', async () => {
  try {
    const response = await request('/chat/completions', 'allowed', { model: 'chat-fast', stream: true }, AbortSignal.timeout(3000));
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: {"model":"upstream-chat"}\n\n');
    finishStream();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: [DONE]\n\n');
    assert.equal((await reader.read()).done, true);
  } finally {
    finishStream?.();
  }
});

const makeImageForm = (model) => {
  const form = new FormData();
  form.append('image[]', new Blob([Uint8Array.of(0, 255, 32)], { type: 'image/png' }), '原图.png');
  form.append('image[]', new Blob([Uint8Array.of(42)], { type: 'image/webp' }), 'second.webp');
  form.append('prompt', '编辑 studio 封面');
  form.append('model', model);
  return form;
};

test('multipart edits resolve a model after image parts and preserve repeated files, types and bytes', async () => {
  const response = await request('/images/edits', 'allowed', makeImageForm('studio'));
  assert.deepEqual(await response.json(), { model: 'upstream-image' });
  const { parts } = bodyParts.at(-1);
  assert.equal(parts.get('prompt'), '编辑 studio 封面');
  const files = parts.getAll('image[]');
  assert.deepEqual(files.map((file) => [file.name, file.type]), [['原图.png', 'image/png'], ['second.webp', 'image/webp']]);
  assert.deepEqual(new Uint8Array(await files[0].arrayBuffer()), Uint8Array.of(0, 255, 32));
  assert.deepEqual(new Uint8Array(await files[1].arrayBuffer()), Uint8Array.of(42));
});

test('an empty configuration leaves the catalog and requests unchanged', async () => {
  delete process.env.NEW_API_MODEL_ALIASES;
  try {
    const response = await request('/models');
    assert.deepEqual((await response.json()).data, catalog);
    const edit = await request('/images/edits', 'allowed', makeImageForm('studio'));
    assert.deepEqual(await edit.json(), { model: 'studio' });
    assert.doesNotMatch(bodyParts.at(-1).contentType, /boundary=newapi-/);
  } finally {
    process.env.NEW_API_MODEL_ALIASES = aliasConfig;
  }
});

test('a malformed mapping cannot introduce chained aliases or multiple upstream model IDs', async () => {
  try {
    for (const value of ['[]', '{"a":"b","b":"c"}', '{"a":"model-1,model-2"}']) {
      process.env.NEW_API_MODEL_ALIASES = value;
      await assert.rejects(getNewApiModelAliases(), /NEW_API_MODEL_ALIASES/);
    }
  } finally {
    process.env.NEW_API_MODEL_ALIASES = aliasConfig;
  }
});

test('alias settings require the administrator role and activate a saved revision for the API', async (t) => {
  t.mock.method(authService, 'verifyAccessToken', async (token) => ({ sub: token }));
  t.mock.method(userModel, 'findById', async (id) => ({ _id: id, role: id === 'admin-session' ? 'admin' : 'user' }));
  t.mock.method(accountModel, 'findOne', () => ({ lean: async () => null }));
  const endpoint = new URL('/api/admin/newapi/model-aliases', url);
  const settings = async (token, data) => {
    const response = await fetch(endpoint, {
      method: data ? 'PUT' : 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: data && JSON.stringify(data)
    });
    return response.json();
  };
  const update = { revision: 0, aliases: [{ alias: 'quick', model: 'upstream-chat' }] };

  for (const [token, canManage] of [['admin-session', true], ['user-session', false]]) {
    const overview = await fetch(new URL('/api/newapi/account', url), { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await overview.json()).data.canManageModelAliases, canManage);
  }
  assert.match((await settings()).error, /未登录/);
  assert.match((await settings('user-session')).error, /管理员权限/);
  assert.match((await settings('user-session', update)).error, /管理员权限/);
  assert.equal(storedConfig, undefined);
  const initial = (await settings('admin-session')).data;
  assert.equal(initial.revision, 0);
  assert.equal(initial.aliases[0].alias, 'chat-fast');
  assert.deepEqual(initial.availableModels, ['upstream-chat', 'upstream-image']);

  for (const [aliases, error] of [
    [[...update.aliases, ...update.aliases], /重复/],
    [[{ alias: 'quick', model: 'missing-model' }], /未在上游启用/],
    [[{ alias: 'upstream-image', model: 'upstream-chat' }], /与上游模型 ID 冲突/]
  ]) {
    assert.match((await settings('admin-session', { revision: 0, aliases })).error, error);
  }

  const firstSave = await Promise.all([settings('admin-session', update), settings('admin-session', update)]);
  assert.deepEqual(firstSave.find(({ code }) => code === 200).data, { revision: 1, aliases: update.aliases });
  assert.match(firstSave.find(({ code }) => code !== 200).error, /已被其他管理员更新/);
  assert.equal(storedConfig.updatedBy, 'admin-session');
  const chat = await request('/chat/completions', 'allowed', { model: 'quick' });
  assert.equal((await chat.json()).model, 'upstream-chat');
  const models = await request('/models');
  assert.deepEqual((await models.json()).data.map(({ id }) => id), ['upstream-chat', 'upstream-image', 'quick']);

  assert.equal((await settings('admin-session', { revision: 1, aliases: [] })).code, 200);
  assert.equal((await getNewApiModelAliases()).size, 0);
});
