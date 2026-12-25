import assert from 'node:assert/strict';
import test from 'node:test';
import { describePostAttachments, getMixedPostAttachments, processPostAttachments } from '../src/lib/post-attachments.js';

const file = (file_key, file_name, is_folder = false) => ({ file_key, file_name, is_folder });
const image = image_key => ({ tag: 'img', image_key });
const buildPath = (name, index) => '/' + index + '-' + name;

test('only posts with a valid file or folder use mixed attachment handling', () => {
  for (const body of [
    { content: [[image('picture')]] },
    { content: [[{ tag: 'text', text: 'Caption' }]] },
    { files: { file_key: 'invalid-container' } },
    { files: [{ file_name: 'missing-key' }] },
  ]) {
    assert.equal(getMixedPostAttachments(body), null);
  }
  assert.deepEqual(getMixedPostAttachments({ content: [[{ tag: 'file', ...file('inline', 'inline.pdf') }]] }),
    [{ type: 'file', key: 'inline', name: 'inline.pdf' }]);
  assert.deepEqual(getMixedPostAttachments({ files: [file('dir', 'reports', true)] }),
    [{ type: 'folder', key: 'dir', name: 'reports' }]);
});

test('top-level files can be attached without a nonempty content paragraph', () => {
  for (const content of [undefined, [], [[]]]) {
    assert.deepEqual(getMixedPostAttachments({ content, files: [file('report', 'report.pdf')] }),
      [{ type: 'file', key: 'report', name: 'report.pdf' }]);
  }
});

test('inline and top-level entries for the same key are downloaded and listed once', async () => {
  const items = getMixedPostAttachments({
    content: [[{ tag: 'file', ...file('report', 'inline.pdf') }]],
    files: [file('report', 'report.pdf')],
  });
  const downloaded = [];
  const { lines, paths } = await processPostAttachments({
    messageId: 'om_example', items, buildPath,
    download: async (_id, item) => {
      downloaded.push(item.key);
      return { success: true };
    },
  });
  assert.deepEqual(downloaded, ['report']);
  assert.deepEqual(paths, ['/1-report.pdf']);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /report\.pdf.*\/1-report\.pdf/);
});

test('invalid attachment keys use no slots in the cap', async () => {
  const items = getMixedPostAttachments({
    content: [[image(), image(' '), image('picture'), { tag: 'file', ...file('', 'invalid') }]],
    files: [null, file(' ', 'invalid'), file('report', 'report.pdf')],
  });
  assert.deepEqual(items.map(item => item.key), ['picture', 'report']);
  const { paths } = await processPostAttachments({
    messageId: 'om_example', items, buildPath, download: async () => ({ success: true }),
  });
  assert.deepEqual(paths, ['/1-image.png', '/2-report.pdf']);
});

test('images, files and folders share ten slots in display order with an overflow count', async () => {
  const files = Array.from({ length: 10 }, (_, index) => file('file' + index, 'report' + index));
  const items = getMixedPostAttachments({
    content: [[image('image1'), image('image2')]],
    files: [file('folder', 'reports', true), ...files],
  });
  const requests = [];
  let downloading = false;
  const { lines, paths } = await processPostAttachments({
    messageId: 'om_example', items, buildPath,
    download: async (_id, item) => {
      assert.equal(downloading, false, 'downloads must be serial');
      downloading = true;
      await Promise.resolve();
      requests.push(item.key);
      downloading = false;
      return { success: true };
    },
  });
  assert.deepEqual(requests, ['image1', 'image2', ...files.slice(0, 7).map(item => item.file_key)]);
  assert.equal(paths.length, 9);
  assert.match(lines[2], /^\[folder: reports/);
  assert.match(lines.at(-1), /^\[3 more attachments\b/);
});

test('attachment failures report their type and reason and allow later downloads', async () => {
  const items = getMixedPostAttachments({
    content: [[image('picture')]],
    files: [file('path', 'bad-path.pdf'), file('download', 'bad-download.pdf'), file('good', 'report.pdf')],
  });
  const reasons = [];
  const { failures, lines, paths } = await processPostAttachments({
    messageId: 'om_example', items,
    buildPath: (name, index) => {
      if (name === 'bad-path.pdf') throw new Error('invalid path');
      return buildPath(name, index);
    },
    download: async (_id, item) => {
      if (item.type === 'image') return { success: false, message: 'resource unavailable' };
      if (item.key === 'download') throw new Error('download error');
      return { success: true };
    },
    onFailure: (item, reason) => reasons.push([item.key, reason]),
  });
  assert.deepEqual(reasons, [
    ['picture', 'resource unavailable'],
    ['path', 'invalid path'],
    ['download', 'download error'],
  ]);
  assert.deepEqual(failures, items.slice(0, 3));
  assert.deepEqual(paths, ['/4-report.pdf']);
  assert.match(lines[0], /^\[image download failed\b/);
  assert.match(lines[1], /^\[file download failed\b/);
  assert.match(lines[3], /\/4-report\.pdf/);
});

test('smart mode supplies metadata without creating paths or downloading', async () => {
  const extraFiles = Array.from({ length: 8 }, (_, index) => file(`extra${index}`, `extra${index}.pdf`));
  const items = getMixedPostAttachments({
    content: [[image('picture')]],
    files: [file('report', 'report.pdf'), file('folder', 'reports', true), ...extraFiles],
  });
  const { lines, paths, failures } = await processPostAttachments({
    messageId: 'om_example', items, mode: 'smart',
    buildPath: () => assert.fail('smart mode must not build paths'),
    download: async () => assert.fail('smart mode must not download'),
    onFailure: () => assert.fail('smart mode must not report a download failure'),
  });
  assert.deepEqual(paths, []);
  assert.deepEqual(failures, []);
  assert.deepEqual(lines, describePostAttachments(items, 'om_example'));
  assert.equal(lines.length, 11);
  assert.match(lines[0], /image_key: picture, msg_id: om_example/);
  assert.match(lines[1], /file_key: report, msg_id: om_example/);
  assert.match(lines[2], /^\[folder: reports/);
  assert.match(lines[9], /file_key: extra6\b/);
  assert.equal(lines[10], '[1 more attachment not processed]');
});

test('each attachment slot passes its own path to download and reports that path', async () => {
  const items = getMixedPostAttachments({
    files: [file('first', 'report.pdf'), file('second', 'report.pdf')],
  });
  const requestedPaths = [];
  const { lines, paths } = await processPostAttachments({
    messageId: 'om_example', items, buildPath,
    download: async (_id, _item, localPath) => {
      requestedPaths.push(localPath);
      return { success: true };
    },
  });
  assert.equal(new Set(requestedPaths).size, 2);
  assert.deepEqual(paths, requestedPaths);
  assert.deepEqual(lines, requestedPaths.map(localPath => `[file: report.pdf, saved: ${localPath}]`));
});
