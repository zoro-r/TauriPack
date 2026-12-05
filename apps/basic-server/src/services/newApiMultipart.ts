import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import busboy from 'busboy';

interface MultipartPart {
  name: string;
  value: Buffer | { path: string; filename?: string; mimeType: string };
}

const escapeParameter = (value: string) => value.replace(/\\/g, '\\\\').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');

async function* writeParts(parts: MultipartPart[], boundary: string) {
  for (const { name, value } of parts) {
    const disposition = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeParameter(name)}"`;
    if (Buffer.isBuffer(value)) {
      yield Buffer.from(`${disposition}\r\n\r\n`);
      yield value;
    } else {
      const filename = value.filename === undefined ? '' : `; filename="${escapeParameter(value.filename)}"`;
      yield Buffer.from(`${disposition}${filename}\r\nContent-Type: ${value.mimeType}\r\n\r\n`);
      yield* createReadStream(value.path);
    }
    yield Buffer.from('\r\n');
  }
  yield Buffer.from(`--${boundary}--\r\n`);
}

export const withNewApiMultipartAliases = async (
  input: Readable,
  contentType: string,
  aliases: ReadonlyMap<string, string>,
  forward: (request: { rawBody: Readable; contentType: string; contentLength?: string }) => Promise<void>
) => {
  const parser = busboy({ headers: { 'content-type': contentType }, defParamCharset: 'utf8' });
  const directory = await mkdtemp(join(tmpdir(), 'newapi-edit-'));
  const parts: MultipartPart[] = [];
  const writes: Promise<void>[] = [];
  parser.on('field', (name, value, info) => {
    if (info.valueTruncated) {
      parser.destroy(new Error('图片编辑请求的表单字段过长'));
      return;
    }
    parts.push({ name, value: Buffer.from(name === 'model' ? aliases.get(value) ?? value : value) });
  });
  parser.on('file', (name, file, info) => {
    const path = join(directory, String(parts.length));
    parts.push({ name, value: { path, ...info } });
    const write = pipeline(file, createWriteStream(path));
    write.catch((error) => parser.destroy(error));
    writes.push(write);
  });

  const abort = (error: Error) => parser.destroy(error);
  input.on('error', abort);
  const parsed = finished(parser, { cleanup: true });
  try {
    if (input.destroyed) parser.destroy(new Error('图片编辑请求已中断'));
    else input.pipe(parser);
    await parsed;
    await Promise.all(writes);
    const boundary = `newapi-${randomBytes(24).toString('hex')}`;
    const rawBody = Readable.from(writeParts(parts, boundary), { objectMode: false });
    try {
      await forward({ rawBody, contentType: `multipart/form-data; boundary=${boundary}`, contentLength: undefined });
    } finally {
      rawBody.destroy();
    }
  } finally {
    input.removeListener('error', abort);
    input.unpipe(parser);
    await Promise.allSettled(writes);
    await rm(directory, { recursive: true, force: true });
  }
};
