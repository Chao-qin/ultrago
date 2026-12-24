import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extensionArgs } from '../src/chrome-install.mjs';

for (const platform of ['darwin', 'win32']) {
  test(platform + ' uses only an existing recent Chrome profile for extension setup', async t => {
    const home = await mkdtemp(join(tmpdir(), 'chrome-install-'));
    t.after(() => rm(home, { recursive: true }));
    const root = join(home, platform === 'darwin' ? 'Library/Application Support/Google/Chrome' : 'Google/Chrome/User Data');
    const args = () => extensionArgs(platform, home, { LOCALAPPDATA: home }, 'file:///chrome-install.html');
    const fallback = ['file:///chrome-install.html'];
    assert.deepEqual(await args(), fallback);
    await mkdir(root, { recursive: true });
    const state = join(root, 'Local State');
    await writeFile(state, '{');
    assert.deepEqual(await args(), fallback);
    for (const name of ['Default', 'Profile 3']) {
      const set = entry => writeFile(state, JSON.stringify({ profile: { last_used: name, info_cache: { [name]: entry } } }));
      await set({});
      assert.deepEqual(await args(), fallback);
      await mkdir(join(root, name));
      await writeFile(join(root, name, 'Preferences'), '{}');
      assert.deepEqual(await args(), ['--profile-directory=' + name, ...fallback]);
      for (const entry of [undefined, { is_omitted: true }, { signin_required: true }]) {
        await set(entry);
        assert.deepEqual(await args(), fallback);
      }
    }
  });
}

test('guide keeps manual instructions and scopes Mac navigation to the new tab', async t => {
  const { prepareGuide, navigateGuide } = await import('../src/chrome-navigation.mjs');
  const { readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'guide test-'));
  t.after(() => rm(dir, { recursive: true }));
  const first = await prepareGuide(dir);
  const next = await prepareGuide(dir);
  assert.notEqual(first.title, next.title);
  const html = await readFile(new URL(next.url), 'utf8');
  assert.ok(html.includes(next.title));
  assert.ok(html.includes('chrome://extensions/'));
  assert.ok(html.includes('开发者模式'));
  let invocation;
  await navigateGuide(next, '/chrome', 'darwin', async (...args) => { invocation = args; });
  assert.equal(invocation[0], '/usr/bin/osascript');
  assert.deepEqual(invocation[1].slice(-2), [next.title, next.url]);
});

test('Windows navigation passes guide and Chrome identity outside the script', async () => {
  const { navigateGuide } = await import('../src/chrome-navigation.mjs');
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  let invocation;
  const url = 'file:///C:/User%20Data/chrome-install.html';
  await navigateGuide({ title: 'UltraGo-test', url }, chrome, 'win32', async (...args) => { invocation = args; }, 'C:\\Windows');
  const [shell, args, options] = invocation;
  assert.ok(shell.endsWith('powershell.exe'));
  assert.equal(options.env.UG_CHROME, chrome);
  assert.equal(options.env.UG_URL, url);
  assert.equal(options.env.UG_TITLE, 'UltraGo-test');
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.ok(script.includes('GetForegroundWindow'));
  assert.ok(script.includes('HasKeyboardFocus'));
  assert.ok(script.includes('$env:UG_URL'));
  assert.ok(!script.includes('*chrome-install.html'));
  assert.ok(!script.includes(chrome));
});

test('assistance uses only the tab returned by Chrome and never runs after failed navigation', async () => {
  const { navigateGuide } = await import('../src/chrome-navigation.mjs');
  for (const id of ['', '471']) {
    const calls = [];
    const result = await navigateGuide({ title: 'guide', url: 'file:///guide', assist: true }, '/chrome', 'darwin', async (_, args) => {
      calls.push(args);
      return { stdout: calls.length === 1 ? id : 'opened\n' };
    });
    assert.equal(result, id ? 'opened' : 'manual');
    assert.equal(calls.length, id ? 2 : 1);
    if (id) assert.equal(calls[1].at(-1), id);
  }
});

test('Windows manual and drag launches never toggle developer mode', async () => {
  const { navigateGuide } = await import('../src/chrome-navigation.mjs');
  for (const assist of [false, true]) {
    const result = await navigateGuide({ title: 'guide', url: 'file:///guide', assist }, 'chrome.exe', 'win32', async (_, args) => {
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.equal(script.includes('$pattern.Toggle()'), assist);
      assert.equal(script.includes('InvokePattern'), assist);
      return { stdout: assist ? 'opened\r\n' : '' };
    }, 'C:\\Windows');
    assert.equal(result, assist ? 'opened' : 'manual');
  }
});
