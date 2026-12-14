import { createKernel } from '/kernel/index.js';
import { createKernelModel } from '/ui/slicc-kernel-model.js';
import { surfaces } from '/ui/slicc-ui.js';

async function install(root, name) {
  const modules = await root.getDirectoryHandle('node_modules', { create: true });
  const scope = await modules.getDirectoryHandle('@ai-ecoverse', { create: true });
  const dir = await scope.getDirectoryHandle(`wasm-${name}`, { create: true });
  const bin = await dir.getDirectoryHandle('bin', { create: true });
  for (const file of ['package.json', `bin/${name}`, `bin/${name}.wasm`]) {
    const res = await fetch(`/wasm-${name}/${file}`);
    if (!res.ok) throw new Error(`Missing ${file}`);
    const handle = await (file === 'package.json' ? dir : bin).getFileHandle(
      file.split('/').at(-1),
      { create: true }
    );
    await res.body.pipeTo(await handle.createWritable());
  }
}

const root = await navigator.storage.getDirectory();
await install(root, 'bash');
await install(root, 'coreutils');
const kernel = await createKernel({ root });
const model = createKernelModel({
  kernel,
  root,
  terminals: { cwd: '/home', env: { PS1: '\\[\\e[1;36m\\]slicc \\w $ \\[\\e[0m\\]' } },
  files: { hide: ['/node_modules', '/.slicc-unlinked'] },
});
model.settings.models = () => [{ id: 'demo', label: 'Scripted demo', provider: 'Demo' }];
model.settings.update({ color: 'dark', model: 'demo' });
const shops = ['Pier', 'Park'];
const flavors = ['Mango', 'Mint', 'Berry'];
const stock = [
  [1, 9, 6],
  [8, 2, 11],
];
const inventory = shops.map((name, i) => ({
  name,
  items: flavors.map((flavor, j) => ({ name: flavor, count: stock[i][j] })),
}));
for (const { name: shop, items } of inventory) {
  const rows = items.map(({ name, count }) => `${count}\t${name}\t${shop}\n`);
  await model.files.write(`/home/${shop.toLowerCase()}.tsv`, rows.join(''));
}
await model.files.refresh();
const prompt = 'Build a restock app from both shop tabs. What should we churn next?';
const agent = model.agent;
const cone = {
  name: 'Cone',
  id: 'cone',
  kind: 'cone',
  parentId: null,
  status: 'working',
  model: 'demo',
  contextFill: 0,
  unread: 0,
};
const helpers = shops.map((shop) => ({
  ...cone,
  name: shop,
  id: `scoop:${shop.toLowerCase()}`,
  kind: 'scoop',
  parentId: cone.id,
  title: `Read ${shop} inventory`,
}));
const ask = { id: 'request', role: 'user', text: prompt, createdAt: Date.now() };
const reply = {
  id: 'response',
  role: 'assistant',
  status: 'done',
  createdAt: ask.createdAt,
  parts: [
    { type: 'text', text: 'I’ll check both shops in parallel.' },
    ...helpers.map(({ name }) => ({
      type: 'delegation',
      kind: 'scoop',
      scoop: name,
      text: `Read the ${name} tab`,
    })),
  ],
};
agent.active = () => cone.id;
function delegate(count) {
  const scoops = helpers.slice(0, count);
  agent.list = () => [cone, ...scoops];
  agent.messages = () =>
    count ? [ask, { ...reply, parts: reply.parts.slice(0, 1 + count) }] : [ask];
  agent.emit('agents', agent.list());
  agent.emit('messages', cone.id);
}
delegate(0);
const app = document.createElement('slicc-app');
app.fontBase = null;
app.variableFont = null;
app.surfaces = surfaces.filter(({ id }) =>
  ['agents', 'chat', 'files', 'terminal', 'browser', 'memory'].includes(id)
);
app.model = model;
document.body.append(app);
await app.updateComplete;
const theme = app.shadowRoot.querySelector('.swc-theme').style;
theme.setProperty('--swc-sans-font-family-stack', 'Outfit');
theme.setProperty('--swc-code-font-family-stack', 'JetBrains');
await Promise.all(
  ['500 16px Outfit', '700 16px Outfit', '16px JetBrains'].map((face) => document.fonts.load(face))
);

async function openBoard(html) {
  await model.files.write('/home/sprinkles/batch.shtml', html);
  const board = {
    id: 'batch',
    name: 'batch',
    title: 'Batch board',
    icon: 'sparkles',
    agentId: cone.id,
    html,
  };
  model.sprinkles.list = () => [board];
  model.sprinkles.call = async (id, method, args) => {
    if (id === board.id && method === 'readFile' && args[0] === '/home/stock.tsv')
      return model.files.read(args[0]);
    return null;
  };
  model.sprinkles.emit('sprinkles', [board]);
  await app.updateComplete;
  app.show('sprinkle:batch');
}

async function schedule() {
  const job = '0 8 * * * agent send cone --lick=cron "Refresh the batch board"';
  const result = await kernel.run(['bash', '-c', 'echo "$1" | crontab -', 'bash', job]);
  if (result.status !== 0) throw new Error(result.stderr);
  app.dock.reveal('terminal:term-1');
}

window.session = { app, model, inventory, prompt, delegate, openBoard, schedule };
