// Development-only Electron integration test. Not included in installed builds.
const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
app.setAppPath(root);
process.argv.push('--smoke');
require('../out/main/index.js');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, seconds = 30) {
  for (let i = 0; i < seconds * 5; i++) { const value = await fn(); if (value) return value; await wait(200); }
  throw new Error(`Timed out waiting for ${label}`);
}
async function main() {
  await app.whenReady();
  const window = await until(() => BrowserWindow.getAllWindows()[0], 'window');
  window.webContents.on('preload-error', (_event, file, error) => console.error('Preload error', file, error));
  window.webContents.on('did-fail-load', (_event, code, reason) => console.error('Load error', code, reason));
  window.webContents.on('render-process-gone', (_event, details) => console.error('Renderer gone', details));
  window.webContents.on('console-message', event => { if (event.level === 'error') console.error('Renderer:', event.message); });
  await until(() => !window.webContents.isLoading(), 'page load');
  await until(() => window.webContents.executeJavaScript('Boolean(window.desktop && document.querySelector(".app"))'), 'React and preload');
  const errors = [];
  window.webContents.on('console-message', event => { if (event.level === 'error') { errors.push(event.message); console.error('Renderer:', event.message); } });
  const evaluate = async code => {
    try { return await window.webContents.executeJavaScript(code); }
    catch (error) { throw new Error(`Renderer test failed for ${code.slice(0, 200)}: ${error.message}`); }
  };
  const screenshot = async name => {
    await wait(300);
    const image = await window.webContents.capturePage();
    await fs.writeFile(path.join(root, '.test-output', `${name}.png`), image.toPNG());
  };
  await fs.mkdir(path.join(root, '.test-output'), { recursive: true });
  await screenshot('01-empty');
  assert.equal(await evaluate('document.querySelector(".primary").disabled'), true);
  const fixture = path.join(root, 'tests/fixtures/example.heic');
  const output = await fs.mkdtemp(path.join(root, '.test-output', 'ui-output-'));
  await evaluate(`(async()=>window.desktop.saveSettings({...(await window.desktop.snapshot()).settings, outputMode: 'custom', outputPath: ${JSON.stringify(output)}, recycleOriginals: false}))()`);
  await evaluate(`window.desktop.add([${JSON.stringify(fixture)}])`);
  await until(() => evaluate('document.querySelectorAll(".file-row").length === 1'), 'queue row');
  await screenshot('02-queued');
  const queuedFootnote = await evaluate('document.querySelector(".queue-footnote").textContent');
  assert.ok(queuedFootnote.includes('1 photo ·') && !queuedFootnote.includes('1 photos'), `Expected singular "1 photo" in footnote, got: ${queuedFootnote}`);
  await evaluate('document.querySelector(".conversion-actions .primary").click()');
  await until(() => evaluate('(async()=> {const s=await window.desktop.snapshot();return s.finishedAt && !s.running})()'), 'batch completion', 90);
  const complete = await evaluate('window.desktop.snapshot()');
  assert.equal(complete.photos[0].status, 'done', complete.photos[0].error);
  assert.equal(complete.photos[0].warning, undefined);
  await until(() => evaluate('Boolean(document.querySelector(".summary-dialog")?.open)'), 'summary popup');
  assert.ok(await evaluate('document.querySelector(".summary-dialog")?.textContent.includes("Open folder output")'), 'Summary dialog should expose Open folder output');
  await screenshot('03-complete');
  await evaluate('[...document.querySelectorAll(".summary-dialog button")].find(b => b.textContent === "Close").click()');
  await until(() => evaluate('!document.querySelector(".summary-dialog")?.open'), 'summary popup closes');
  await evaluate('document.querySelector(".advanced-button").click()');
  await until(() => evaluate('document.querySelector("dialog").open'), 'settings dialog');
  await screenshot('04-settings');
  await evaluate('document.querySelector(".dialog-header .icon-button").click()');
  // Test virtualization against a synthetic 10,000-item snapshot; no fake files are converted.
  const large = { ...complete, photos: Array.from({ length: 10000 }, (_, i) => ({ ...complete.photos[0], id: `virtual-${i}`, name: `IMG_${String(i).padStart(5,'0')}.heic`, status: 'queued', outputPath: undefined, outputSize: undefined })), batchIds: [], startedAt: 0, finishedAt: 0 };
  window.webContents.send('state', large);
  await until(() => evaluate('document.querySelector(".count").textContent === "10000"'), '10,000-photo snapshot');
  await wait(400);
  const rendered = await until(() => evaluate('document.querySelectorAll(".file-row").length'), 'virtual rows');
  console.log(`Virtual rows: ${rendered}`);
  assert.ok(rendered > 0 && rendered < 30, `Expected virtualization, got ${rendered} rendered rows`);
  await screenshot('05-large-queue');
  await evaluate(`(() => {
    const infos = document.querySelectorAll('.file-info');
    infos[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    infos[3].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  })()`);
  const rangeSelected = await evaluate('document.querySelectorAll(".file-row.selected").length');
  assert.equal(rangeSelected, 4, `Expected Shift+Click on .file-info to select 4 rows, got ${rangeSelected}`);
  const uxSnapshot = {
    ...complete,
    photos: [
      { ...complete.photos[0], id: 'ux-ready', name: 'ready.heic', status: 'queued', warning: undefined, outputPath: undefined, outputSize: undefined },
      { ...complete.photos[0], id: 'ux-skipped', name: 'skipped.heic', status: 'skipped', warning: undefined },
      { ...complete.photos[0], id: 'ux-recycle', name: 'recycle.heic', status: 'done', warning: 'JPEG saved. The original could not be moved to the Recycle Bin.' },
      { ...complete.photos[0], id: 'ux-unchanged', name: 'unchanged.heic', status: 'done', copiedUnchanged: true, warning: 'JPEG copied unchanged, including existing metadata. Metadata removal applies only to HEIC/HEIF conversion. Original kept.' },
      { ...complete.photos[0], id: 'ux-hdr', name: 'hdr.heic', status: 'done', warning: 'HDR HEIC converted to standard dynamic range (SDR) JPEG.' },
      { ...complete.photos[0], id: 'ux-meta', name: 'meta.heic', status: 'done', warning: 'Some metadata could not be preserved: GPSLatitude. Original kept.' },
    ],
  };
  window.webContents.send('state', uxSnapshot);
  await until(() => evaluate('document.querySelectorAll(".file-row").length === 6'), 'UX status snapshot');
  const statusMap = await evaluate(`Object.fromEntries([...document.querySelectorAll('.file-row')].map(r => [r.querySelector('.file-info strong').textContent, r.querySelector('.status > span:last-child').textContent]))`);
  assert.notEqual(statusMap['recycle.heic'], 'Check metadata', 'Recycle Bin warning must not say Check metadata');
  assert.equal(statusMap['recycle.heic'], 'Original kept');
  assert.equal(statusMap['unchanged.heic'], 'Copied unchanged');
  assert.equal(statusMap['hdr.heic'], 'HDR to SDR');
  assert.equal(statusMap['meta.heic'], 'Check metadata');
  const skippedTabFound = await evaluate(`(() => {
    const tab = [...document.querySelectorAll('.tab')].find(b => b.textContent.includes('Skipped'));
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  assert.equal(skippedTabFound, true, 'Skipped tab should exist');
  await until(() => evaluate('document.querySelectorAll(".file-row").length === 1 && document.querySelector(".file-info strong").textContent === "skipped.heic"'), 'Skipped tab filter');
  await evaluate(`([...document.querySelectorAll('.tab')].find(b => b.textContent.includes('All photos'))).click()`);
  window.webContents.send('state', complete);
  // Narrow layout: every important action must stay inside the viewport.
  window.setSize(760, 620);
  await wait(500);
  const overflow = await evaluate('document.documentElement.scrollWidth > window.innerWidth');
  assert.equal(overflow, false, 'Horizontal overflow at minimum size');
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".brand-divider")).display'), 'none', 'Brand divider should hide at compact width');
  await screenshot('06-compact');
  window.setSize(1120, 800);
  await evaluate('document.querySelector("[aria-label=\\"Toggle theme\\"]").click()');
  await until(() => evaluate('document.documentElement.dataset.theme === "light"'), 'light theme toggle');
  await wait(300);
  await screenshot('07-light');
  await evaluate('document.querySelector("[aria-label=\\"Toggle theme\\"]").click()');
  await until(() => evaluate('document.documentElement.dataset.theme === "dark"'), 'dark theme toggle');
  // Real mixed batch: a damaged HEIC must not stop good photos.
  await evaluate(`window.desktop.remove(${JSON.stringify(complete.photos.map(p => p.id))})`);
  const batchDirectory = await fs.mkdtemp(path.join(root, '.test-output', 'ui-batch-'));
  const mixed = [path.join(batchDirectory, 'good-a.heic'), path.join(batchDirectory, 'good-b.heic'), path.join(batchDirectory, 'damaged.heic')];
  await fs.copyFile(fixture, mixed[0]); await fs.copyFile(fixture, mixed[1]);
  const corrupt = Buffer.alloc(32); corrupt.writeUInt32BE(32); corrupt.write('ftyp', 4); corrupt.write('heic', 8); await fs.writeFile(mixed[2], corrupt);
  await evaluate(`window.desktop.add(${JSON.stringify([...mixed, mixed[0]])})`);
  assert.equal((await evaluate('window.desktop.snapshot()')).photos.length, 3, 'Paths should be deduplicated');
  await evaluate('window.desktop.start()');
  await until(() => evaluate('(async()=>!(await window.desktop.snapshot()).running)()'), 'mixed batch', 90);
  const mixedState = await evaluate('window.desktop.snapshot()');
  assert.equal(mixedState.photos.filter(p => p.status === 'done').length, 2);
  assert.equal(mixedState.photos.filter(p => p.status === 'error').length, 1);
  await until(() => evaluate('Boolean(document.querySelector(".summary-dialog")?.open)'), 'mixed summary popup');
  const summaryText = await evaluate('document.querySelector(".summary-dialog")?.textContent || ""');
  assert.ok(summaryText.includes('damaged.heic'), 'Summary dialog should list damaged.heic under Failed files');
  assert.ok(summaryText.includes('Copy failed list') && summaryText.includes('Save report'), 'Summary dialog should expose Copy failed list and Save report');
  await screenshot('08-errors');
  const failedId = mixedState.photos.find(p => p.status === 'error').id;
  await evaluate(`window.desktop.retry([${JSON.stringify(failedId)}])`);
  assert.equal((await evaluate('window.desktop.snapshot()')).photos.find(p => p.id === failedId).status, 'queued');
  await evaluate(`window.desktop.remove(${JSON.stringify(mixedState.photos.map(p => p.id))})`);
  const cancellation = [];
  for (let i = 0; i < 8; i++) { const file = path.join(batchDirectory, `stop-${i}.heic`); await fs.copyFile(fixture, file); cancellation.push(file); }
  await evaluate(`window.desktop.add(${JSON.stringify(cancellation)})`);
  await evaluate('window.desktop.start()');
  await until(() => evaluate('(async()=> (await window.desktop.snapshot()).running)()'), 'running state');
  assert.equal(await evaluate('document.querySelector("[aria-label=\\"Toggle theme\\"]").disabled'), false, 'Theme toggle should remain enabled while running');
  await evaluate('(async()=>window.desktop.saveSettings({...(await window.desktop.snapshot()).settings, theme: "light", autoCheckUpdates: false}))()');
  await assert.rejects(
    evaluate('(async()=>window.desktop.saveSettings({...(await window.desktop.snapshot()).settings, quality: 50}))()'),
    /Conversion settings are locked during conversion/
  );
  await evaluate('(async()=>window.desktop.saveSettings({...(await window.desktop.snapshot()).settings, theme: "dark", autoCheckUpdates: true}))()');
  await evaluate('window.desktop.cancel()');
  await until(() => evaluate('(async()=>!(await window.desktop.snapshot()).running)()'), 'safe cancellation', 90);
  const stopped = await evaluate('window.desktop.snapshot()');
  assert.ok(stopped.photos.some(p => p.status === 'cancelled'), 'Unstarted photos should be resumable');
  assert.ok(stopped.photos.every(p => ['done', 'cancelled'].includes(p.status)), 'Active photos should finish safely');
  assert.equal((await fs.readdir(output)).some(name => name.startsWith('.heic2jpg-')), false, 'No temporary files should remain');
  await screenshot('09-stopped');
  assert.equal(errors.length, 0, errors.join('\n'));
  const report = { realConversion: true, metadataWarnings: complete.photos[0].warning || null, virtualQueueSize: 10000, renderedRows: rendered, minimumLayoutOverflow: overflow, mixedBatch: { saved: 2, errors: 1 }, retry: true, cancellation: { finished: stopped.photos.filter(p => p.status === 'done').length, resumable: stopped.photos.filter(p => p.status === 'cancelled').length }, rendererErrors: errors, screenshots: 9, output: complete.photos[0].outputPath };
  await fs.writeFile(path.join(root, '.test-output/ui-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  app.exit(0);
}
main().catch(async error => { console.error(error); await fs.writeFile(path.join(root, '.test-output/smoke-error.txt'), error.stack || String(error)); app.exit(1); });
