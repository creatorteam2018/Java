import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isFragmentDropHash,
  isStaticNoteFile,
  packFragmentDrop,
  packStaticDrop,
  peekFragmentMode,
  readStaticDropHeader,
  unpackFragmentDrop,
  unpackStaticDrop,
} from './staticDrop';
import { RAW_CHUNK_SIZE } from './crypto';

test('static .note container packs and unpacks password-protected multi-chunk payload', async () => {
  const repeated = 'line-item-alpha-beta-gamma-0123456789\n'.repeat(Math.ceil((RAW_CHUNK_SIZE + 50_000) / 38));
  const srcBlob = new Blob([repeated], { type: 'text/plain;charset=utf-8' });

  const packed = await packStaticDrop({
    blob: srcBlob,
    title: 'Big Log',
    fileName: 'big.log',
    mimeType: 'text/plain;charset=utf-8',
    password: 'my-test-password',
    enableCompression: true,
    iterations: 10_000,
  });

  assert.equal(packed.keyBase64, null);
  assert.equal(await isStaticNoteFile(packed.fileBlob), true);
  assert.ok(packed.fileBlob.size < srcBlob.size * 0.1);

  const { header } = await readStaticDropHeader(packed.fileBlob);
  assert.equal(header.mode, 'password');
  assert.equal(header.chunkCount, 2);

  await assert.rejects(() =>
    unpackStaticDrop({ fileBlob: packed.fileBlob, password: 'wrong-password' }),
  );

  const unpacked = await unpackStaticDrop({
    fileBlob: packed.fileBlob,
    password: 'my-test-password',
  });
  assert.equal(unpacked.meta.title, 'Big Log');
  assert.equal(unpacked.meta.fileName, 'big.log');
  assert.equal(await unpacked.blob.text(), repeated);
});

test('static .note container works with random key and blocks tampering', async () => {
  const text = 'Key-mode note payload for offline file transfer';
  const packed = await packStaticDrop({
    blob: new Blob([text], { type: 'text/plain' }),
    title: 'Secret',
    fileName: null,
    mimeType: 'text/plain',
    enableCompression: true,
  });

  assert.ok(packed.keyBase64 && packed.keyBase64.length >= 40);

  const unpacked = await unpackStaticDrop({
    fileBlob: packed.fileBlob,
    keyBase64: packed.keyBase64!,
  });
  assert.equal(unpacked.inlineText, text);

  // Flip a byte near the end inside the encrypted metadata
  const raw = new Uint8Array(await packed.fileBlob.arrayBuffer());
  raw[raw.length - 1] ^= 0xff;
  await assert.rejects(() =>
    unpackStaticDrop({
      fileBlob: new Blob([raw]),
      keyBase64: packed.keyBase64!,
    }),
  );
});

test('zero-server URL fragment drop works with key and password modes', async () => {
  const sampleText = 'Hello from GitHub Pages with zero backend server! '.repeat(40);
  const keyPacked = await packFragmentDrop({ text: sampleText, title: 'Quick' });
  assert.equal(isFragmentDropHash(keyPacked.hash), true);
  assert.equal(peekFragmentMode(keyPacked.hash), 'key');
  assert.equal(keyPacked.hash.includes('Hello'), false);

  const keyDecoded = await unpackFragmentDrop(`https://user.github.io/notes/${keyPacked.hash}`);
  assert.equal(keyDecoded.title, 'Quick');
  assert.equal(keyDecoded.text, sampleText);

  const pwPacked = await packFragmentDrop({
    text: sampleText,
    title: 'Locked',
    password: 'open-sesame',
    iterations: 10_000,
  });
  assert.equal(peekFragmentMode(pwPacked.hash), 'password');
  await assert.rejects(() => unpackFragmentDrop(pwPacked.hash, 'nope'));
  const pwDecoded = await unpackFragmentDrop(pwPacked.hash, 'open-sesame');
  assert.equal(pwDecoded.title, 'Locked');
  assert.equal(pwDecoded.text, sampleText);
});
